// What every part of the page shares: the API call, the toast, number and time formats of the page's
// language, the names of meals and sport kinds, and a few small components (icons, badges, the exclusion
// button). Components only draw what the server sends (AGENTS.md: "web/ only draws"); no domain rule lives here.

import type { JSX } from "preact";
import type { MealCalculation } from "../api.ts";
import type { Certainty, Num, Settings } from "../types.ts";
import { locale, t } from "./i18n.ts";
import css from "./lib.module.css";
import { factorValue, GLUCOSE_UNIT, glValue, gramsPerIe, mmol, units } from "./units.ts";

export const MINUTE = 60000;
export const names: Record<string, string> = {
  breakfast: t("meal.breakfast"),
  lunch: t("meal.lunch"),
  dinner: t("meal.dinner"),
};
export const CERTAINTY_LABELS: Record<Certainty, string> = {
  weighed: t("certainty.weighed"),
  known: t("certainty.known"),
  unsure: t("certainty.unsure"),
};
// Meal factors picked on a carb entry; shown as icons wherever the meal or entry appears.
export const MEAL_FACTORS: Record<MealFactor, string> = {
  alcohol: t("factor.alcohol"),
  fat_protein: t("factor.fat_protein"),
  fast: t("factor.fast"),
};
export type MealFactor = "alcohol" | "fat_protein" | "fast";
/** The meal factor marks an entry or meal carries. */
export type FactorMarks = Partial<Record<MealFactor, boolean>>;
// Sport kinds: the built-in ones, then the user's own (setting `sport_custom`). `sportNames` holds every kind,
// hidden ones too, so older sessions keep their name; `sportKinds` lists the ones the entry form offers.
// Both are filled in place by setSportKinds when app.tsx loads the settings.
export const BUILTIN_SPORT_KINDS = ["jogging", "gym", "light_cardio", "racing"];
export const sportKinds = [...BUILTIN_SPORT_KINDS];
export const sportNames: Record<string, string> = Object.fromEntries(
  BUILTIN_SPORT_KINDS.map(kind => [kind, t(`sport.kinds.${kind}`)]),
);
export function setSportKinds(settings: Pick<Settings, "sport_custom" | "sport_hidden"> | null): void {
  const custom = settings?.sport_custom || {};
  const hidden = new Set(settings?.sport_hidden || []);
  Object.assign(sportNames, custom);
  sportKinds.splice(
    0,
    sportKinds.length,
    ...[...BUILTIN_SPORT_KINDS, ...Object.keys(custom)].filter(kind => !hidden.has(kind)),
  );
}
// The kinds a picker offers: the visible ones plus the one an entry already has.
export const sportOptions = (current?: string | null): [string, string][] =>
  [...sportKinds, ...(current && !sportKinds.includes(current) ? [current] : [])].map(kind => [
    kind,
    sportNames[kind] || kind,
  ]);
// When the second part of a split dose is due, as the dose help and "Wirkt noch" word it.
// Units as the page's language writes them: IE/U, the carb unit (KE/CU 10 g, BE 12 g or grams), the factor in
// the chosen form (IE/KE, IE/BE or g/IE, web/ui/units.ts) and the glucose unit.
const CARB_UNIT_KEY: Record<string, string> = { ke: "carbUnit", be: "carbUnitBe", g: "carbUnitG" };
const FACTOR_KEY: Record<string, string> = { ke: "factor", be: "factorBe", g: "factorG" };
export const UNIT = {
  insulin: t("unit.insulin"),
  carbUnit: t(`unit.${CARB_UNIT_KEY[units.carbs]}`),
  factor: t(`unit.${FACTOR_KEY[units.carbs]}`),
  glucose: GLUCOSE_UNIT,
};
export const SPLIT_TIMING: Record<string, string> = {
  early: t("split.early"),
  due: t("split.due"),
  wait: t("split.wait"),
  later: "",
};

// ---- API ----
// The app version the page was loaded with; a different one after a deploy marks an update as waiting.
let appVersion: string | null = null;
let updateWaiting = false;
export const appUpdateWaiting = () => updateWaiting;

// Whether the server answered the last call. A call that gets no answer (no network, the proxy fails,
// timeout) marks the page offline until the next answer; app.tsx shows it and nothing old looks current.
// Only the latest call that settled counts: an answer to a call sent before a failed one must not mark the
// page online again (flaky click test 2026-12-04: a slow preview answered after the save failed offline).
let online = true;
let calls = 0;
let settled = 0;
export const isOnline = () => online;
function setOnline(value: boolean, call: number): void {
  if (call < settled) return;
  settled = call;
  if (value === online) return;
  online = value;
  window.dispatchEvent(new CustomEvent("connection:change", { detail: { online } }));
}

// Reads wait at most 30 s, writes 60 s (a Nightscout write can take two 18-s reads); `timeout: null`
// waits as long as it takes (the meal agent). A write that timed out may still have been saved: retrying
// with the same event id never stores it twice (the server checks Nightscout).
const READ_TIMEOUT_MS = 30000;
const WRITE_TIMEOUT_MS = 60000;
// Codes of a call that got no usable answer: the entry may or may not have reached the server.
export const NO_ANSWER = new Set(["offline", "timeout", "bad_response"]);

/** An API call that failed: `code` names why (NO_ANSWER codes, or the server's own code such as dose_changed). */
export class ApiError extends Error {
  code: string | null;
  constructor(message: string, code: string | null) {
    super(message);
    this.code = code;
  }
}

/** A thrown value as text for a toast. */
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** The code of a failed API call, if it was one. */
export const errorCode = (error: unknown): string | null => (error instanceof ApiError ? error.code : null);

export interface ApiOptions extends RequestInit {
  /** Milliseconds before the call counts as unanswered; null waits as long as it takes. */
  timeout?: number | null;
}

/** Calls the server; the type parameter names the answer's shape. */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const { timeout = (options.method || "GET") === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS, ...init } = options;
  const call = ++calls;
  const controller = new AbortController();
  const timer = timeout ? setTimeout(() => controller.abort(), timeout) : null;
  let response: Response;
  try {
    response = await fetch(path, {
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      signal: controller.signal,
      ...init,
    });
  } catch {
    setOnline(false, call);
    throw controller.signal.aborted
      ? new ApiError(t("common.timeout"), "timeout")
      : new ApiError(t("common.offline"), "offline");
  } finally {
    if (timer) clearTimeout(timer);
  }
  const version = response.headers.get("X-App-Version");
  if (version && !appVersion) appVersion = version;
  else if (version && version !== appVersion) updateWaiting = true;
  let data: T & { error?: string; code?: string };
  try {
    data = await response.json();
  } catch {
    // Not our JSON: a proxy or gateway answered (502/504 during a deploy) or the body broke off.
    setOnline(false, call);
    throw new ApiError(t("common.badResponse", { status: response.status }), "bad_response");
  }
  setOnline(true, call);
  if (!response.ok) {
    throw new ApiError(data.error || t("common.requestFailed"), data.code || null);
  }
  return data;
}

export const post = <T = unknown>(path: string, body: unknown): Promise<T> =>
  api<T>(path, { method: "POST", body: JSON.stringify(body) });

// ---- Toast ----
let toastTimeout: ReturnType<typeof setTimeout> | undefined;
// An optional action (e.g. "Rückgängig") adds a button and keeps the toast visible longer.
export function toast(message: string, error = false, action: { label: string; run: () => void } | null = null): void {
  const node = document.getElementById("toast");
  if (!node) return;
  node.textContent = message;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "toast-action";
    button.textContent = action.label;
    button.addEventListener(
      "click",
      () => {
        node.classList.remove("visible", "has-action");
        action.run();
      },
      { once: true },
    );
    node.append(" ", button);
  }
  node.classList.toggle("error", error);
  node.classList.toggle("has-action", Boolean(action));
  node.classList.add("visible");
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => node.classList.remove("visible", "has-action"), action ? 12000 : 4500);
}

// ---- Numbers and times ----
export const num = (value: Num | null | undefined, digits = 2): string =>
  Number(value).toLocaleString(locale, { maximumFractionDigits: digits, minimumFractionDigits: 0 });
// A glucose value or change from the server (mg/dL) in the display unit: number text, with unit, signed.
export const glNum = (mgdl: Num | null | undefined, digits = 0): string =>
  mgdl == null || mgdl === "" || !Number.isFinite(Number(mgdl))
    ? "—"
    : glValue(mgdl).toLocaleString(
        locale,
        mmol ? { minimumFractionDigits: 1, maximumFractionDigits: 1 } : { maximumFractionDigits: digits },
      );
export const gl = (mgdl: Num | null | undefined, digits = 0): string => `${glNum(mgdl, digits)} ${GLUCOSE_UNIT}`;
// A meal factor from the server (IE per KE) in the chosen form.
export const factorNum = (value: Num): string =>
  factorValue(value).toLocaleString(
    locale,
    gramsPerIe
      ? { minimumFractionDigits: 0, maximumFractionDigits: 1 }
      : { minimumFractionDigits: 1, maximumFractionDigits: 2 },
  );
// A glucose change in mg/dL from the server, signed and in the display unit.
export const signedChange = (value: Num | null | undefined, digits = 1): string =>
  value == null ? "—" : `${(Number(value) > 0 ? "+" : "") + glNum(value, digits)} ${GLUCOSE_UNIT}`;
// The API stores a sport effect as glucose drop; the UI shows the signed glucose change.
export const sportChange = (effect: Num | null | undefined): number => -Number(effect || 0);
export const timeOnly = (value: string | number | Date): string =>
  new Date(value).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// A place factor as a signed percentage: 0.85 -> "−15 %".
export function signedPercent(scale: Num): string {
  const value = Math.round((Number(scale) - 1) * 100);
  return `${(value > 0 ? "+" : value < 0 ? "−" : "±") + Math.abs(value)} %`;
}
export const dayDate = (day: string, options?: Intl.DateTimeFormatOptions): string =>
  new Date(`${day}T12:00:00`).toLocaleDateString(locale, options);
export const minuteClock = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
export function clockMinute(value: string): number {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export const localInputTime = (date: Date): string => {
  const d = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
};

export const toInstant = (date: string, clock: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock))
    throw new Error(t("common.timeFormat"));
  const parsed = new Date(`${date}T${clock}:00`);
  if (!Number.isFinite(parsed.getTime()) || localInputTime(parsed) !== `${date}T${clock}`)
    throw new Error(t("common.timeMissing"));
  return parsed.toISOString();
};

// Keep an existing fractional value valid while number-input arrows use the requested step.
export function pickerMinimum(value: number, step: number, positive = false): number {
  const remainder = Number((((value % step) + step) % step).toFixed(2));
  return positive && remainder === 0 ? step : remainder;
}

const trendSymbols: Record<string, string> = { up_fast: "↑", up: "↗", flat: "→", down: "↘", down_fast: "↓" };
export const trendSymbol = (direction: string | null | undefined): string =>
  (direction && trendSymbols[direction]) || "";

// The browser position for the place suggestion and for adding a spot to a place.
/** A browser position as the place suggestion reads it. */
export interface Position {
  lat: number;
  lon: number;
  accuracy_m: number;
  captured_at: string;
}

/** Why the browser gave no position: GeolocationPositionError's code (1 = refused), 0 without geolocation. */
export class PositionError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
/** Whether a failed position lookup was refused by the user. */
export const positionDenied = (error: unknown): boolean => error instanceof PositionError && error.code === 1;

export function currentPosition(): Promise<Position> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new PositionError(0, ""));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      position =>
        resolve({
          lat: position.coords.latitude,
          lon: position.coords.longitude,
          accuracy_m: Math.round(position.coords.accuracy),
          captured_at: new Date(position.timestamp).toISOString(),
        }),
      error => reject(new PositionError(error.code, error.message)),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  });
}

// ---- Small components ----
export type IconName = "diary" | "check" | "chevron" | "exclude" | "plus" | "remove" | "alert";
const ICONS: Record<IconName, JSX.Element> = {
  diary: (
    <>
      <path d="M4 4h14a2 2 0 0 1 2 2v14H6a2 2 0 0 1-2-2V4Z" />
      <path d="M8 4v16M11 9h6M11 13h6" />
    </>
  ),
  check: <path d="m4 12 5 5L20 6" />,
  chevron: <path d="m9 6 6 6-6 6" />,
  exclude: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8 8 8 8" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  remove: <path d="M5 12h14" />,
  alert: (
    <>
      <path d="M12 3 2.5 20h19L12 3Z" />
      <path d="M12 10v4M12 17h.01" />
    </>
  ),
};
export const Icon = ({ name }: { name: IconName }) => (
  <svg
    class="ui-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {ICONS[name]}
  </svg>
);

export const GlucoseChange = ({ value }: { value: Num | null | undefined }) =>
  value == null ? (
    "—"
  ) : (
    <span
      class={`${css.glucoseChange} ${Number(value) > 0 ? css.rising : Number(value) < 0 ? css.falling : css.steady}`}
    >
      {signedChange(value)}
    </span>
  );

export function FactorIcons({ marks }: { marks: FactorMarks | null | undefined }) {
  const on = (Object.keys(MEAL_FACTORS) as MealFactor[]).filter(key => marks?.[key]);
  if (!on.length) return null;
  const label = on.map(key => MEAL_FACTORS[key]).join(", ");
  return (
    <span class={css.factorIcons} title={label} role="img" aria-label={label}>
      {on.map(key => (
        <span key={key} class={`factor-icon factor-${key}`} />
      ))}
    </span>
  );
}

export const DishBadge = ({ dish }: { dish: { name: string } | null | undefined }) =>
  dish ? (
    <span class={`place-badge ${css.dishBadge}`} title={t("common.dish")}>
      {dish.name}
    </span>
  ) : null;
export const PlaceBadge = ({ place }: { place: { name: string } | null | undefined }) =>
  place ? (
    <span class="place-badge" title={t("common.place")}>
      {place.name}
    </span>
  ) : null;
export const CertaintyBadge = ({ level }: { level: Certainty | null | undefined }) =>
  level ? <span class={`outlier-badge certainty-${level}`}>{CERTAINTY_LABELS[level]}</span> : null;

// Ausklammern: the server decides which meals can be excluded; the button only flips the mark.
export function ExcludeButton({
  mealId,
  day,
  excluded,
  onDone,
}: {
  mealId: string;
  day: string;
  excluded: boolean;
  onDone?: () => unknown;
}) {
  const label = excluded ? t("exclude.include") : t("exclude.exclude");
  async function flip(event: JSX.TargetedMouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await post("/api/analysis/exclusion", { meal_id: mealId, day, excluded: !excluded });
      await onDone?.();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      button.disabled = false;
    }
  }
  return (
    <button
      type="button"
      class={`${css.excludeMeal}${excluded ? ` ${css.isExcluded}` : ""}`}
      aria-pressed={excluded}
      aria-label={label}
      title={label}
      onClick={flip}
    >
      <Icon name={excluded ? "exclude" : "check"} />
      <span>{excluded ? t("exclude.excluded") : t("exclude.included")}</span>
    </button>
  );
}

// Disables a button while its async action runs; errors become a toast.
export async function busy<T>(
  event: { currentTarget: EventTarget | null } | null | undefined,
  action: () => Promise<T> | T,
): Promise<T | undefined> {
  const button = event?.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null;
  if (button) button.disabled = true;
  try {
    return await action();
  } catch (error) {
    toast(errorText(error), true);
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

/** A meal's factor in IE/KE; null while it is blocked or has none. */
export function factorOf(calculation: MealCalculation): string | null {
  return "settings_version" in calculation ? calculation.factor_units_per_ke : null;
}
