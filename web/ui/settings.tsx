// "Mehr": profile and model settings. Wide screens show every panel; phones show a list of pages and
// one page at a time (app.tsx keeps which page is open and marks #settings-view for the CSS).
// Every value comes from /api/settings and its neighbours; saving sends it back and the server checks it.
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type {
  AgentView,
  IcScheduleItem,
  IsfScheduleItem,
  NotificationsView,
  PlacesView,
  PlaceView,
  SettingRange,
  SettingsView as SettingsData,
  Travel,
  Vacation as VacationState,
} from "../api.ts";
import type { Num } from "../types.ts";
import { LANGUAGES, lang, locale, setLanguage, storedLanguage, t } from "./i18n.ts";
import {
  api,
  BUILTIN_SPORT_KINDS,
  busy,
  clockMinute,
  currentPosition,
  errorText,
  gl,
  glNum,
  localInputTime,
  MINUTE,
  minuteClock,
  num,
  type Position,
  pickerMinimum,
  positionDenied,
  post,
  signedPercent,
  sportChange,
  toast,
  toInstant,
  UNIT,
} from "./lib.tsx";
import css from "./settings.module.css";
import { ThemePanel } from "./theme.tsx";
import { factorToUnitsPerKe, factorValue, glField, glInput, gramsPerIe, toMgdl } from "./units.ts";

// The pages in the order they appear; `form` pages belong to the model form and its save button.
export type SettingsPage =
  | "nightscout"
  | "timezone"
  | "vacation"
  | "notify"
  | "agent"
  | "places"
  | "language"
  | "theme"
  | "isf"
  | "ic"
  | "target"
  | "dose"
  | "meals"
  | "sport";
const page = (id: SettingsPage): [SettingsPage, string] => [id, t(`settings.pages.${id}`)];
export const SETTINGS_PAGES: { group: string; form?: boolean; pages: [SettingsPage, string][] }[] = [
  {
    group: t("settings.groups.general"),
    pages: (["nightscout", "timezone", "vacation", "notify", "agent", "places", "language", "theme"] as const).map(
      page,
    ),
  },
  { group: t("settings.groups.profile"), pages: (["isf", "ic", "target"] as const).map(page) },
  { group: t("settings.groups.model"), form: true, pages: (["dose", "meals", "sport"] as const).map(page) },
];
export const FORM_PAGES = new Set<string>(
  SETTINGS_PAGES.filter(group => group.form).flatMap(group => group.pages.map(([id]) => id)),
);

/** What a reload after a change should refresh besides the settings. */
type Reload = (options: { day: boolean }) => Promise<unknown>;
/** The settings page shown on a phone (null: the list of pages). */
type Page = string | null;

const osmLink = (lat: number, lon: number) =>
  `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=18/${lat}/${lon}`;
const stamp = (value: string) => new Date(value).toLocaleString(locale);

function Panel({
  id,
  page,
  title,
  unit,
  className = "",
  children,
}: {
  id: string;
  page: Page;
  title: string;
  unit?: string;
  className?: string;
  children?: ComponentChildren;
}) {
  return (
    <section class={`panel ${className}${page === id ? " is-current" : ""}`} data-settings-page={id}>
      <h2>
        {title}
        {unit && (
          <>
            {" "}
            <span class={css.unit}>{unit}</span>
          </>
        )}
      </h2>
      {children}
    </section>
  );
}

export function SettingsIndex({ onOpen }: { onOpen: (page: SettingsPage) => void }) {
  return SETTINGS_PAGES.map(group => (
    <div key={group.group} class={css.settingsIndexGroup}>
      <h2>{group.group}</h2>
      {group.pages.map(([id, title]) => (
        <button key={id} type="button" class={css.settingsIndexItem} data-settings-open={id} onClick={() => onOpen(id)}>
          {title}
        </button>
      ))}
    </div>
  ));
}

// ---- Allgemein ----
function Nightscout({ page, data, onReload }: { page: Page; data: SettingsData; onReload: Reload }) {
  const [test, setTest] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const profile = data.settings.nightscout_profile;
  const source =
    (data.profile_sync_error ? `${data.profile_sync_error} · ` : "") +
    (profile
      ? t("settings.ns.profile", { name: profile.profile_name, since: stamp(profile.start_at) }) +
        (profile.timezone ? ` · ${profile.timezone}` : "")
      : t("settings.ns.noProfile")) +
    (data.profile_sync_at ? ` · ${t("settings.ns.lastSync", { at: stamp(data.profile_sync_at) })}` : "");
  async function testConnection() {
    setTest(t("settings.ns.testing"));
    try {
      setTest((await api<{ message: string }>("/api/test-connection")).message);
    } catch (error) {
      setTest(errorText(error));
    }
  }
  async function syncProfile(event: JSX.TargetedMouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    button.disabled = true;
    setStatus(t("settings.ns.syncing"));
    try {
      const result = await post<{ message: string }>("/api/profile/sync", {});
      setStatus(null);
      await onReload({ day: true });
      toast(result.message);
    } catch (error) {
      setStatus(errorText(error));
      toast(errorText(error), true);
    } finally {
      button.disabled = false;
    }
  }
  return (
    <Panel id="nightscout" page={page} title="Nightscout">
      <p id="nightscout-location" class={css.mono} hidden={data.connected}>
        {data.connected ? "" : t("settings.ns.setVariables")}
      </p>
      <div class={css.buttonRow}>
        <button id="test-connection" type="button" onClick={testConnection}>
          {t("settings.ns.test")}
        </button>
        <button type="button" id="sync-profile" onClick={syncProfile}>
          {t("settings.ns.sync")}
        </button>
      </div>
      <p id="test-result" class="hint">
        {test}
      </p>
      <p id="isf-sync-status" class="hint">
        {status ?? source}
      </p>
    </Panel>
  );
}

function zoneOffsetMinutes(zone: string, at = new Date()): number | null {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
        .formatToParts(at)
        .map(part => [part.type, part.value]),
    );
    const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    return Math.round((wall - Math.floor(at.getTime() / 60000) * 60000) / 60000);
  } catch {
    return null;
  }
}

export function zoneText(zone: string): string {
  const offset = zoneOffsetMinutes(zone);
  if (offset == null) return zone;
  const sign = offset < 0 ? "−" : "+";
  const hours = Math.floor(Math.abs(offset) / 60),
    minutes = Math.abs(offset) % 60;
  return `${zone} (UTC${sign}${hours}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""})`;
}

export function deviceZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

// The phone's clock differs from the app's: the diary and the settings offer the switch.
export const deviceZoneDiffers = (travel: Travel | null | undefined): boolean => {
  const device = deviceZone();
  return Boolean(device && travel && zoneOffsetMinutes(device) !== zoneOffsetMinutes(travel.current));
};

/** A switch of the local clock: a zone ('' = home) or undoing the last switch, optionally from an instant. */
export type ZoneSwitch = { zone?: string; undo?: boolean; at?: string };

function Timezone({
  page,
  travel,
  onSwitchZone,
}: {
  page: Page;
  travel: Travel | null;
  onSwitchZone: (payload: ZoneSwitch) => Promise<boolean>;
}) {
  const [at, setAt] = useState("");
  if (!travel) return <Panel id="timezone" page={page} title={t("settings.pages.timezone")} />;
  const device = deviceZone();
  const differs = deviceZoneDiffers(travel);
  const last = travel.switches?.[travel.switches.length - 1];
  const since = last
    ? " " +
      t("settings.tz.since", {
        at: new Date(last.at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }),
      })
    : "";
  const now = new Date();
  const run = (event: JSX.TargetedMouseEvent<HTMLButtonElement>, payload: ZoneSwitch) =>
    busy(event, async () => {
      if (at && !payload.undo) payload.at = new Date(at).toISOString();
      if (await onSwitchZone(payload)) setAt("");
    });
  return (
    <Panel id="timezone" page={page} title={t("settings.pages.timezone")}>
      <p id="timezone-status" class="hint">
        {t("settings.tz.status", {
          zone: zoneText(travel.current),
          home:
            travel.current !== travel.home ? `${since}, ${t("settings.tz.home", { zone: zoneText(travel.home) })}` : "",
        })}
        {differs && device ? ` ${t("settings.tz.device", { zone: zoneText(device) })}` : ""}
      </p>
      <label>
        {t("settings.tz.validFrom")}
        <input
          type="datetime-local"
          id="timezone-at"
          value={at}
          onInput={event => setAt(event.currentTarget.value)}
          max={localInputTime(now)}
          min={localInputTime(new Date(now.getTime() - (travel.backdate_days ?? 14) * 24 * 60 * MINUTE))}
        />
      </label>
      <div class={css.timezoneActions}>
        {differs && device && device !== travel.home && (
          <button type="button" id="timezone-device" onClick={event => run(event, { zone: device })}>
            {t("settings.tz.toDevice", { zone: device })}
          </button>
        )}
        {travel.current !== travel.home && (
          <button type="button" id="timezone-home" class="quiet" onClick={event => run(event, { zone: "" })}>
            {t("settings.tz.toHome", { zone: travel.home })}
          </button>
        )}
        {travel.switches.length > 0 && (
          <button type="button" id="timezone-undo" class="quiet" onClick={event => run(event, { undo: true })}>
            {t("settings.tz.undo")}
          </button>
        )}
      </div>
    </Panel>
  );
}

function Vacation({
  page,
  vacation,
  today,
  onVacation,
}: {
  page: Page;
  vacation: VacationState | null;
  today: string;
  onVacation: (state: VacationState) => Promise<unknown>;
}) {
  const [day, setDay] = useState(today);
  const [saving, setSaving] = useState(false);
  const dateText = (value: string) => new Date(`${value}T12:00`).toLocaleDateString(locale);
  const earliest = new Date(`${today}T12:00`);
  earliest.setDate(earliest.getDate() - (vacation?.backdate_days ?? 14));
  const past = (vacation?.periods || []).flatMap(period =>
    period.end_day ? [`${dateText(period.start_day)}–${dateText(period.end_day)}`] : [],
  );
  async function toggle(event: JSX.TargetedEvent<HTMLInputElement>) {
    const active = event.currentTarget.checked;
    setSaving(true);
    try {
      const data = await post<VacationState>("/api/vacation", { active, day: day || null });
      toast(data.active ? t("settings.vacation.started") : t("settings.vacation.ended"));
      setDay(today);
      await onVacation(data);
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Panel id="vacation" page={page} title={t("settings.pages.vacation")}>
      <label>
        <span id="vacation-day-label">
          {vacation?.active ? t("settings.vacation.firstBack") : t("settings.vacation.firstDay")}
        </span>
        <input
          type="date"
          id="vacation-day"
          value={day}
          max={today}
          min={earliest.toLocaleDateString("sv-SE")}
          onInput={event => setDay(event.currentTarget.value)}
        />
      </label>
      <label class={css.checkLabel}>
        <input
          type="checkbox"
          id="vacation-toggle"
          checked={Boolean(vacation?.active)}
          disabled={saving}
          onChange={toggle}
        />{" "}
        {t("settings.vacation.active")}
      </label>
      <p id="vacation-status" class="hint">
        {(vacation?.active
          ? t("settings.vacation.activeSince", { day: dateText(vacation.since ?? today) })
          : t("settings.vacation.weekdays")) +
          (past.length ? ` ${t("settings.vacation.past", { list: past.join(", ") })}` : "")}
      </p>
    </Panel>
  );
}

// Pause after the trigger, in minutes: low after eating, high after an injection.
const NOTIFY_PAUSES: Record<string, string> = {
  low: t("settings.notify.pauseLow"),
  high: t("settings.notify.pauseHigh"),
};
const NOTIFY_KINDS = ["basal", "split", "low", "high", "check"].map(kind => [kind, t(`settings.notify.kinds.${kind}`)]);

function Notifications({ page }: { page: Page }) {
  const [data, setData] = useState<NotificationsView | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const load = () =>
    api<NotificationsView>("/api/notifications")
      .then(setData)
      .catch(failure => setError(errorText(failure)));
  useEffect(() => {
    load();
  }, []);
  async function save(kind: string, body: Record<string, unknown>) {
    setSaving(kind);
    try {
      setData(await post<NotificationsView>("/api/notifications", { kind, ...body }));
    } catch (failure) {
      toast(errorText(failure), true);
      load();
    } finally {
      setSaving(null);
    }
  }
  const sendTest = (event: JSX.TargetedMouseEvent<HTMLButtonElement>) =>
    busy(event, async () => toast((await post<{ message: string }>("/api/notifications/test", {})).message));
  return (
    <Panel id="notify" page={page} title={t("settings.pages.notify")}>
      <p id="notify-status" class={`hint ${css.notifyStatus}`}>
        {data ? (data.configured ? t("settings.notify.ready") : t("settings.notify.missing")) : error}
      </p>
      {NOTIFY_KINDS.map(([kind, label]) => (
        <div key={kind} class={css.notifyOption}>
          <label class={css.checkLabel}>
            <input
              type="checkbox"
              class="notify-toggle"
              data-kind={kind}
              checked={Boolean(data?.enabled[kind])}
              disabled={!data || saving === kind}
              onChange={event => save(kind, { enabled: event.currentTarget.checked })}
            />{" "}
            {label}
          </label>
          {kind === "basal" && (
            <p id="notify-basal-hint" class="hint">
              {data ? t("settings.notify.basalHint", { time: data.basal_after }) : ""}
            </p>
          )}
          {NOTIFY_PAUSES[kind] && (
            <label class={css.notifyPause}>
              {NOTIFY_PAUSES[kind]}
              <input
                type="number"
                class="notify-pause-input"
                data-kind={kind}
                min="0"
                max="180"
                step="5"
                inputmode="numeric"
                value={data ? String(data.pauses[kind]) : ""}
                disabled={!data || saving === kind}
                onChange={event => save(kind, { pause_minutes: Number(event.currentTarget.value) })}
              />{" "}
              min
            </label>
          )}
          <select
            class={css.notifyPriority}
            data-kind={kind}
            aria-label={t("settings.notify.levelFor", { label })}
            value={data ? String(data.priorities[kind]) : ""}
            disabled={!data || saving === kind}
            onChange={event => save(kind, { priority: Number(event.currentTarget.value) })}
          >
            {(data?.priority_options || []).map(option => (
              <option key={option.value} value={String(option.value)}>
                {t("settings.notify.level", { label: option.label })}
              </option>
            ))}
          </select>
        </div>
      ))}
      <button type="button" id="notify-test" disabled={!data?.configured} onClick={sendTest}>
        {t("settings.notify.test")}
      </button>
      <ul id="notify-recent" class="hint">
        {(data?.recent || []).map(item => (
          <li key={item.sent_at + item.kind}>
            {new Date(item.sent_at).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })} · {item.label}:{" "}
            {item.message}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** A model a provider offers, as the settings' pick list reads it. */
interface ProviderModel {
  id: string;
  name: string;
  image?: boolean;
  audio?: boolean;
}

function Agent({ page, info, onInfo }: { page: Page; info: AgentView | null; onInfo: (info: AgentView) => void }) {
  const [models, setModels] = useState<{ image: ProviderModel[]; audio: ProviderModel[] }>({ image: [], audio: [] });
  if (!info) return <Panel id="agent" page={page} title={t("settings.pages.agent")} className={css.agentPanel} />;
  const ready = info.providers.filter(item => item.configured);
  const current = info.providers.find(item => item.id === info.provider);
  const kinds: Record<string, string> = {
    estimate: t("settings.agent.estimates"),
    transcribe: t("settings.agent.transcriptions"),
  };
  async function save(body: Record<string, unknown>) {
    if (!info) return;
    try {
      onInfo(await post<AgentView>("/api/agent/settings", body));
    } catch (error) {
      toast(errorText(error), true);
      onInfo({ ...info });
    }
  }
  type ModelList = { provider: string; models: ProviderModel[] };
  const loadModels = (event: JSX.TargetedMouseEvent<HTMLButtonElement>) =>
    busy(event, async () => {
      const provider = info.provider;
      const data = await api<ModelList>(`/api/agent/models?provider=${encodeURIComponent(provider)}`);
      const audio =
        provider === "openrouter" || !info.transcribe_available
          ? data.models
          : (await api<ModelList>("/api/agent/models?provider=openrouter")).models;
      setModels({
        image: data.models.filter(model => model.image !== false),
        audio: audio.filter(model => model.audio),
      });
      toast(t("settings.agent.modelsLoaded", { count: data.models.length }));
    });
  return (
    <Panel id="agent" page={page} title={t("settings.pages.agent")} className={css.agentPanel}>
      <p id="agent-settings-status" class="hint">
        {!ready.length ? t("settings.agent.noProvider") : info.available ? "" : t("settings.agent.pickModel")}
      </p>
      <label>
        {t("settings.agent.provider")}
        <select
          id="agent-provider"
          value={info.provider || ""}
          disabled={!ready.length}
          onChange={event => save({ provider: event.currentTarget.value })}
        >
          {info.providers.map(item => (
            <option key={item.id} value={item.id} disabled={!item.configured}>
              {item.label}
              {item.configured ? "" : ` ${t("settings.agent.noKey")}`}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("settings.agent.model")}
        <input
          type="text"
          id="agent-model"
          maxlength={120}
          list="agent-model-options"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          value={current?.model || ""}
          disabled={!current}
          onChange={event => save({ [`model_${info.provider}`]: event.currentTarget.value })}
        />
      </label>
      <datalist id="agent-model-options">
        {models.image.map(model => (
          <option key={model.id} value={model.id}>
            {model.name}
          </option>
        ))}
      </datalist>
      <label class={css.checkLabel}>
        <input
          type="checkbox"
          id="agent-web-search"
          checked={info.web_search}
          onChange={event => save({ web_search: event.currentTarget.checked })}
        />{" "}
        {t("settings.agent.webSearch")}
      </label>
      <label>
        {t("settings.agent.voiceModel")} <span>{t("settings.agent.viaOpenRouter")}</span>
        <input
          type="text"
          id="agent-transcribe-model"
          maxlength={120}
          list="agent-audio-options"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          value={info.transcribe_model}
          disabled={!info.transcribe_available}
          onChange={event => save({ transcribe_model: event.currentTarget.value })}
        />
      </label>
      <datalist id="agent-audio-options">
        {models.audio.map(model => (
          <option key={model.id} value={model.id}>
            {model.name}
          </option>
        ))}
      </datalist>
      <div class={css.buttonRow}>
        <button type="button" id="agent-models-load" disabled={!current} onClick={loadModels}>
          {t("settings.agent.loadModels")}
        </button>
      </div>
      <p id="agent-usage" class="hint">
        {info.usage_month.length
          ? t("settings.agent.thisMonth") +
            " " +
            info.usage_month
              .map(
                row =>
                  t("settings.agent.usageRow", {
                    calls: row.calls,
                    kind: kinds[row.kind] || row.kind,
                    model: row.model,
                    tokens: num(((row.input_tokens ?? 0) + (row.output_tokens ?? 0)) / 1000, 0),
                  }) +
                  (row.cost_usd != null ? `, ${num(row.cost_usd, 2)} $` : "") +
                  ")",
              )
              .join("; ")
          : ""}
      </p>
    </Panel>
  );
}

// Places: chips with the spots the user defines, and the fallback place for anywhere else.
/** One change in the place management; true when the server took it. */
type PlaceAction = (body: Record<string, unknown>) => Promise<boolean>;

function Place({ place, act, maxAccuracy }: { place: PlaceView; act: PlaceAction; maxAccuracy: number }) {
  const [coords, setCoords] = useState("");
  const toggle = (action: string, key: string) => (event: JSX.TargetedEvent<HTMLInputElement>) =>
    act({ action, id: place.id, [key]: event.currentTarget.checked });
  const here = (event: JSX.TargetedMouseEvent<HTMLButtonElement>) =>
    busy(event, async () => {
      let position: Position;
      try {
        position = await currentPosition();
      } catch (error) {
        throw new Error(
          positionDenied(error) ? t("settings.places.denied") : errorText(error) || t("settings.places.failed"),
        );
      }
      if (position.accuracy_m > maxAccuracy)
        throw new Error(t("settings.places.inaccurate", { meters: position.accuracy_m }));
      await act({ action: "add_spot", place_id: place.id, lat: position.lat, lon: position.lon });
    });
  const factor = place.factor;
  return (
    <div class={css.placeItem}>
      <div class={css.placeHead}>
        <input
          type="text"
          class={css.placeName}
          maxlength={40}
          value={place.name}
          aria-label={t("settings.places.name")}
          onChange={event => act({ action: "rename", id: place.id, name: event.currentTarget.value })}
        />
        <span class="hint">{t("common.entries", { count: place.count })}</span>
        <label class={`${css.checkLabel} ${css.placeQuick}`}>
          <input type="checkbox" class="place-quick-toggle" checked={place.quick} onChange={toggle("quick", "quick")} />{" "}
          {t("settings.places.quick")}
        </label>
        <label class={`${css.checkLabel} ${css.placeQuick}`}>
          <input
            type="checkbox"
            class="place-fallback-toggle"
            checked={place.fallback}
            onChange={toggle("fallback", "fallback")}
          />{" "}
          {t("settings.places.fallback")}
        </label>
        <label class={`${css.checkLabel} ${css.placeQuick}`}>
          <input
            type="checkbox"
            class="place-adjust-toggle"
            checked={place.adjust}
            onChange={toggle("adjust", "adjust")}
          />{" "}
          {t("settings.places.adjust")}
        </label>
        <button
          type="button"
          class="quiet delete-treatment"
          onClick={() =>
            confirm(t("settings.places.confirmDelete", { name: place.name })) && act({ action: "delete", id: place.id })
          }
        >
          {t("common.delete")}
        </button>
      </div>
      {place.adjust && (
        <p class="hint">
          {factor?.scale != null
            ? t("settings.places.factor", {
                value: signedPercent(factor.scale),
                count: factor.count,
                days: factor.days,
              })
            : t("settings.places.factorPending", {
                min: factor?.min_meals ?? 3,
                days: factor?.days ?? 60,
                count: factor?.count ?? 0,
              })}
        </p>
      )}
      {place.spots.length ? (
        <ul class={css.placeSpots}>
          {place.spots.map((spot, index) => (
            <li key={spot.id} class={css.placeSpot}>
              <a href={osmLink(spot.lat, spot.lon)} target="_blank" rel="noopener">
                {t("settings.places.spot", { n: index + 1 })}
              </a>
              <button type="button" class="quiet" onClick={() => act({ action: "delete_spot", spot_id: spot.id })}>
                {t("settings.places.remove")}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p class="hint">{place.fallback ? t("settings.places.fallbackHint") : t("settings.places.noSpot")}</p>
      )}
      <div class={css.placeCoords}>
        <button type="button" class="quiet" onClick={here}>
          + {t("settings.places.here")}
        </button>
        <input
          type="text"
          class="place-coords-input"
          inputmode="decimal"
          placeholder={t("settings.places.coordsPlaceholder")}
          aria-label={t("settings.places.coords")}
          value={coords}
          onInput={event => setCoords(event.currentTarget.value)}
        />
        <button
          type="button"
          class="quiet"
          onClick={async () => {
            if (await act({ action: "add_spot", place_id: place.id, coordinates: coords })) setCoords("");
          }}
        >
          {t("settings.places.add")}
        </button>
      </div>
    </div>
  );
}

function Places({ page, onPlacesChanged }: { page: Page; onPlacesChanged: () => void }) {
  const [data, setData] = useState<PlacesView | null>(null);
  const [name, setName] = useState("");
  useEffect(() => {
    api<PlacesView>("/api/places")
      .then(setData)
      .catch(error => toast(errorText(error), true));
  }, []);
  async function act(body: Record<string, unknown>) {
    try {
      setData(await post<PlacesView>("/api/places", body));
      onPlacesChanged();
      return true;
    } catch (error) {
      toast(errorText(error), true);
      setData(current => current && { ...current });
      return false;
    }
  }
  return (
    <Panel id="places" page={page} title={t("settings.pages.places")} className="places-panel">
      <div id="places-list" aria-live="polite">
        {data &&
          (data.places.length ? (
            data.places.map(place => <Place key={place.id} place={place} act={act} maxAccuracy={data.max_accuracy_m} />)
          ) : (
            <p class="hint">{t("settings.places.none")}</p>
          ))}
      </div>
      <form
        id="place-new"
        class={css.placeNew}
        onSubmit={async event => {
          event.preventDefault();
          if (await act({ action: "create", name })) setName("");
        }}
      >
        <input
          name="name"
          type="text"
          maxlength={40}
          placeholder={t("settings.places.newPlaceholder")}
          aria-label={t("settings.places.newName")}
          required
          value={name}
          onInput={event => setName(event.currentTarget.value)}
        />
        <button type="submit">{t("settings.places.create")}</button>
      </form>
    </Panel>
  );
}

// Language of the page (German default, English): "automatic" follows the browser; a choice is stored on
// this device and the page reloads in that language (web/ui/i18n.ts).
function Language({ page }: { page: Page }) {
  const stored = storedLanguage();
  return (
    <Panel id="language" page={page} title={t("settings.pages.language")}>
      <label>
        {t("settings.language.label")}
        <select
          id="language-select"
          value={stored || ""}
          onChange={event => {
            const code = event.currentTarget.value;
            setLanguage(code === "de" || code === "en" ? code : null);
          }}
        >
          <option value="">
            {t("settings.language.auto", { language: LANGUAGES.find(([code]) => code === lang)?.[1] || lang })}
          </option>
          {LANGUAGES.map(([code, name]) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p class="hint">{t("settings.language.hint")}</p>
    </Panel>
  );
}

// ---- Nightscout-Profil ----
// The schedules are edited here and saved to Nightscout; I:C shows IE/KE and keeps Nightscout's g/IE
// for rows that were not changed, so a save does not round them.
function Schedule({
  id,
  page,
  title,
  unit,
  rows,
  kind,
  profileId,
  onReload,
  onSaved,
}: {
  id: SettingsPage;
  page: Page;
  title: string;
  unit: string;
  rows: (IsfScheduleItem | IcScheduleItem)[];
  kind: "isf" | "ic";
  profileId: string | undefined;
  onReload: Reload;
  onSaved: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<string | null>(null);
  const isIc = kind === "ic";
  async function save(event?: JSX.TargetedMouseEvent<HTMLButtonElement>) {
    const button = event?.currentTarget;
    const inputs = [...(list.current?.querySelectorAll("input") ?? [])];
    if (button?.disabled || !inputs.every(input => input.reportValidity())) return;
    if (button) button.disabled = true;
    setStatus(t("settings.schedule.saving"));
    try {
      const result = await post<{ message: string }>(`/api/profile/${kind}`, {
        profile_id: profileId,
        [isIc ? "ic_schedule" : "isf_schedule"]: inputs.map(input => {
          const start_minute = Number(input.dataset.startMinute);
          if (!isIc) return { start_minute, mgdl_per_unit: glucoseValue(input) };
          if (Number(input.value) === Number(input.dataset.originalDisplay))
            return { start_minute, grams_per_unit: input.dataset.gramsPerUnit };
          return gramsPerIe
            ? { start_minute, grams_per_unit: input.value }
            : { start_minute, units_per_ke: String(factorToUnitsPerKe(input.value)) };
        }),
      });
      await onReload({ day: false });
      onSaved();
      setStatus(result.message);
      toast(result.message);
    } catch (error) {
      setStatus(errorText(error));
      toast(errorText(error), true);
    } finally {
      if (button) button.disabled = false;
    }
  }
  const onKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      save();
    }
  };
  return (
    <Panel id={id} page={page} title={title} unit={unit}>
      <div
        id={`${kind}-rows`}
        ref={list}
        role="group"
        aria-label={title}
        aria-live={isIc ? undefined : "polite"}
        onKeyDown={onKeyDown}
      >
        {rows.length ? (
          <div class={css.isfTable}>
            <div class={css.isfTableHead}>
              <span>{t("settings.schedule.from")}</span>
              <span>{isIc ? `${t("settings.pages.ic")} (${UNIT.factor})` : t("settings.pages.isf")}</span>
            </div>
            {rows.map(row => {
              const start = Number(row.start_minute);
              const time = minuteClock(start);
              if (!("grams_per_unit" in row))
                return (
                  <label key={start} class={css.icRow}>
                    <span>{time}</span>
                    <input
                      type="number"
                      min="0.001"
                      max="1000"
                      step="any"
                      required
                      data-start-minute={start}
                      data-mgdl={row.mgdl_per_unit}
                      defaultValue={glInput(row.mgdl_per_unit)}
                      aria-label={t("settings.schedule.isfLabel", { time, unit: UNIT.insulin })}
                    />
                  </label>
                );
              const display = Number(factorValue(10 / Number(row.grams_per_unit)).toFixed(gramsPerIe ? 1 : 2));
              return (
                <label key={start} class={css.icRow}>
                  <span>{time}</span>
                  <input
                    type="number"
                    min={pickerMinimum(display, 0.1, true)}
                    max="1000"
                    step="0.1"
                    required
                    data-start-minute={start}
                    data-grams-per-unit={row.grams_per_unit}
                    data-original-display={display}
                    defaultValue={display}
                    aria-label={t("settings.schedule.icLabel", { time, factor: UNIT.factor })}
                    onInput={event => {
                      const input = event.currentTarget,
                        value = Number(input.value);
                      input.min = String(input.value && Number.isFinite(value) ? pickerMinimum(value, 0.1, true) : 0.1);
                    }}
                  />
                </label>
              );
            })}
          </div>
        ) : (
          <p class="hint">{isIc ? t("settings.schedule.noIc") : t("settings.schedule.noIsf")}</p>
        )}
      </div>
      <button type="button" id={`save-${kind}`} disabled={!rows.length} onClick={save}>
        {t("entry.saveNightscout")}
      </button>
      {isIc ? (
        <p id="ic-status" class="hint">
          {status}
        </p>
      ) : (
        status && <p class="hint">{status}</p>
      )}
    </Panel>
  );
}

// ---- Modell ----
const SPORT_LABELS: Record<string, string> = Object.fromEntries(
  BUILTIN_SPORT_KINDS.map(kind => [kind, t(`settings.sportShort.${kind}`)]),
);
// A new own kind gets the next free key own_1, own_2, …; the key never changes, the name can.
const nextSportKey = (taken: string[]) => {
  let n = 1;
  while (taken.includes(`own_${n}`)) n += 1;
  return `own_${n}`;
};

// One sport kind: built-in kinds show their name, own kinds an editable one; every kind can be hidden from the
// entry form (never deleted, so recorded sessions keep their name and effect). An unsaved new kind can be dropped.
function SportKindFields({
  kind,
  name,
  own,
  effect,
  minutes,
  shown,
  onDrop,
}: {
  kind: string;
  name: string;
  own: boolean;
  effect: number;
  minutes: number;
  shown: boolean;
  onDrop: (() => void) | null;
}) {
  return (
    <div class="sport-kind">
      <div class={css.sportKindHead}>
        {own ? (
          <input
            name={`sport_name_${kind}`}
            required
            maxlength={40}
            aria-label={t("settings.model.sportName")}
            placeholder={t("settings.model.sportName")}
            defaultValue={name}
          />
        ) : (
          <strong>{name}</strong>
        )}
        <label class={css.checkLabel}>
          <input type="checkbox" name={`sport_show_${kind}`} defaultChecked={shown} /> {t("settings.model.sportShown")}
        </label>
        {onDrop && (
          <button type="button" class="quiet" onClick={onDrop}>
            {t("settings.model.sportDrop")}
          </button>
        )}
      </div>
      <div class={css.fieldPair}>
        <Field label={t("settings.model.sportEffect")} unit={UNIT.glucose}>
          <GlucoseInput name={`sport_${kind}`} range={{ minimum: -500, maximum: 500 }} step={1} defaultValue={effect} />
        </Field>
        <Field label={t("sport.durationTitle")} unit="min">
          <NumberInput name={`sport_minutes_${kind}`} min="30" max="1440" step="1" defaultValue={minutes} />
        </Field>
      </div>
    </div>
  );
}
const Field = ({ label, unit, children }: { label: string; unit?: string; children: ComponentChildren }) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: the input comes in as children
  <label>
    {label}
    {unit && (
      <>
        {" "}
        <span>{unit}</span>
      </>
    )}
    {children}
  </label>
);
const NumberInput = (props: JSX.InputHTMLAttributes<HTMLInputElement>) => <input type="number" required {...props} />;
// A glucose setting (stored in mg/dL) in the display unit. An unchanged field sends its stored value back, so
// rounding to mmol/L never moves a setting nobody touched.
const GlucoseInput = ({
  name,
  range,
  step,
  defaultValue,
}: {
  name: string;
  range: SettingRange;
  step: number;
  defaultValue: Num | null | undefined;
}) => (
  <NumberInput
    name={name}
    {...glField(range.minimum, range.maximum, step)}
    defaultValue={glInput(defaultValue)}
    data-mgdl={defaultValue ?? ""}
  />
);
const glucoseValue = (input: HTMLInputElement): string =>
  input.value !== "" && input.dataset.mgdl !== "" && Number(input.value) === Number(glInput(input.dataset.mgdl))
    ? (input.dataset.mgdl ?? "")
    : String(toMgdl(input.value));
// An uncontrolled select that starts at the stored value (the form is reset by remounting it).
const Choice = ({ name, value, options }: { name: string; value: string; options: [string, string][] }) => (
  <select name={name}>
    {options.map(([key, label]) => (
      <option key={key} value={key} selected={key === value}>
        {label}
      </option>
    ))}
  </select>
);

function ModelForm({ page, data, onReload }: { page: Page; data: SettingsData; onReload: Reload }) {
  const s = data.settings;
  // The server's limits for a setting (SettingsInput), so the page states none of its own.
  const range = (name: string): SettingRange => data.ranges[name] ?? {};
  const bounds = (name: string) => ({ min: range(name).minimum, max: range(name).maximum });
  const ownKinds = Object.keys(s.sport_custom || {});
  const [added, setAdded] = useState<string[]>([]);
  const allKinds = [...BUILTIN_SPORT_KINDS, ...ownKinds, ...added];
  async function submit(event: JSX.TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const elements = event.currentTarget.elements;
    const input = (name: string) => elements.namedItem(name) as HTMLInputElement;
    const value = (name: string) => (elements.namedItem(name) as HTMLInputElement | HTMLSelectElement).value;
    try {
      const payload = {
        window_minutes: Number(value("window_minutes")),
        glucose_unit: value("glucose_unit"),
        carb_unit: value("carb_unit"),
        dose_target_mgdl: glucoseValue(input("dose_target_mgdl")),
        dose_cautious_target_mgdl: glucoseValue(input("dose_cautious_target_mgdl")),
        low_limit_mgdl: glucoseValue(input("low_limit_mgdl")),
        high_limit_mgdl: glucoseValue(input("high_limit_mgdl")),
        auto_method: value("auto_method"),
        auto_percentile: value("auto_percentile"),
        auto_lookback_days: Number(value("auto_lookback_days")),
        auto_half_life_days: value("auto_half_life_days"),
        auto_surcharge_mgdl: glucoseValue(input("auto_surcharge_mgdl")),
        auto_fat_surcharge_mgdl: glucoseValue(input("auto_fat_surcharge_mgdl")),
        fpe_surcharge_mgdl: glucoseValue(input("fpe_surcharge_mgdl")),
        auto_vacation: value("auto_vacation"),
        day_types: input("day_types").checked,
        basal_drift: input("basal_drift").checked,
        basal_default_units: value("basal_default_units"),
        split_min_grams: Number(value("split_min_grams")),
        split_min_units: Number(value("split_min_units")),
        split_first_percent: Number(value("split_first_percent")),
        split_delay_minutes: Number(value("split_delay_minutes")),
        breakfast_end_minute: clockMinute(value("breakfast_end")),
        lunch_end_minute: clockMinute(value("lunch_end")),
        sport_lookback_minutes: Number(value("sport_lookback_minutes")),
        sport_effects_mgdl: Object.fromEntries(
          allKinds.map(kind => [kind, sportChange(glucoseValue(input(`sport_${kind}`)))]),
        ),
        sport_durations_minutes: Object.fromEntries(
          allKinds.map(kind => [kind, Number(value(`sport_minutes_${kind}`))]),
        ),
        sport_custom: Object.fromEntries(
          [...ownKinds, ...added].map(kind => [kind, value(`sport_name_${kind}`).trim()]),
        ),
        sport_hidden: allKinds.filter(kind => !input(`sport_show_${kind}`).checked),
        effective_at: value("effective_date")
          ? toInstant(value("effective_date"), value("effective_time") || "00:00")
          : null,
      };
      await post("/api/settings", payload);
      toast(t("settings.saved"));
      setAdded([]);
      await onReload({ day: true });
    } catch (error) {
      toast(errorText(error), true);
    }
  }
  return (
    <form id="settings-form" onSubmit={submit}>
      <div class={`${css.settingsGrid} ${css.settingsCols}`}>
        <Panel id="dose" page={page} title={t("settings.pages.dose")}>
          <Field label={t("settings.model.glucoseUnit")}>
            <Choice
              name="glucose_unit"
              value={s.glucose_unit}
              options={[
                ["mgdl", "mg/dL"],
                ["mmol", "mmol/L"],
              ]}
            />
          </Field>
          <Field label={t("settings.model.carbUnit")}>
            <Choice
              name="carb_unit"
              value={s.carb_unit}
              options={["ke", "be", "g"].map(key => [key, t(`settings.model.carbUnits.${key}`)])}
            />
          </Field>
          <Field label={t("settings.model.target")} unit={UNIT.glucose}>
            <GlucoseInput
              name="dose_target_mgdl"
              range={range("dose_target_mgdl")}
              step={1}
              defaultValue={s.dose_target_mgdl}
            />
          </Field>
          <Field label={t("settings.model.cautiousTarget")} unit={UNIT.glucose}>
            <GlucoseInput
              name="dose_cautious_target_mgdl"
              range={range("dose_cautious_target_mgdl")}
              step={1}
              defaultValue={s.dose_cautious_target_mgdl}
            />
          </Field>
          <Field label={t("settings.model.lowLimit")} unit={UNIT.glucose}>
            <GlucoseInput
              name="low_limit_mgdl"
              range={range("low_limit_mgdl")}
              step={1}
              defaultValue={s.low_limit_mgdl}
            />
          </Field>
          <Field label={t("settings.model.highLimit")} unit={UNIT.glucose}>
            <GlucoseInput
              name="high_limit_mgdl"
              range={range("high_limit_mgdl")}
              step={1}
              defaultValue={s.high_limit_mgdl}
            />
          </Field>
          <Field label={t("settings.model.method")}>
            <Choice
              name="auto_method"
              value={s.auto_method}
              options={[
                ["percentile", t("analysis.tuning.percentile")],
                ["surcharge", t("settings.model.methodSurcharge")],
              ]}
            />
          </Field>
          <Field label={t("settings.model.mealSurcharge")} unit={UNIT.glucose}>
            <GlucoseInput
              name="auto_surcharge_mgdl"
              range={range("auto_surcharge_mgdl")}
              step={5}
              defaultValue={s.auto_surcharge_mgdl}
            />
          </Field>
          <Field label={t("settings.model.fatSurcharge")} unit={UNIT.glucose}>
            <GlucoseInput
              name="auto_fat_surcharge_mgdl"
              range={range("auto_fat_surcharge_mgdl")}
              step={10}
              defaultValue={s.auto_fat_surcharge_mgdl}
            />
          </Field>
          <Field label={t("settings.model.fpeSurcharge")} unit={UNIT.glucose}>
            <GlucoseInput
              name="fpe_surcharge_mgdl"
              range={range("fpe_surcharge_mgdl")}
              step={1}
              defaultValue={s.fpe_surcharge_mgdl}
            />
          </Field>
          <Field label={t("settings.model.percentile")} unit="%">
            <NumberInput
              name="auto_percentile"
              {...bounds("auto_percentile")}
              step="0.5"
              defaultValue={s.auto_percentile}
            />
          </Field>
          <Field label={t("settings.model.lookback")}>
            <Choice
              name="auto_lookback_days"
              value={String(s.auto_lookback_days)}
              options={[8, 15, 30].map(days => [String(days), t("common.days", { count: days })])}
            />
          </Field>
          <Field label={t("analysis.tuning.half_life")} unit={t("settings.model.daysUnit")}>
            <NumberInput
              name="auto_half_life_days"
              {...bounds("auto_half_life_days")}
              step="0.5"
              defaultValue={s.auto_half_life_days}
            />
          </Field>
          <Field label={t("settings.model.vacation")}>
            <Choice
              name="auto_vacation"
              value={s.auto_vacation}
              options={["separate", "vacation_only", "all"].map(key => [
                key,
                t(`settings.model.vacationOptions.${key}`),
              ])}
            />
          </Field>
          <Field label={t("settings.model.basal")} unit={UNIT.insulin}>
            <NumberInput
              name="basal_default_units"
              {...bounds("basal_default_units")}
              step="0.5"
              defaultValue={s.basal_default_units}
            />
          </Field>
          <Field label={t("settings.model.splitFrom")} unit={t("settings.model.gramsCarbs")}>
            <NumberInput
              name="split_min_grams"
              {...bounds("split_min_grams")}
              step="5"
              defaultValue={s.split_min_grams}
            />
          </Field>
          <Field label={t("settings.model.splitUnits")} unit={UNIT.insulin}>
            <NumberInput
              name="split_min_units"
              {...bounds("split_min_units")}
              step="0.5"
              defaultValue={s.split_min_units}
            />
          </Field>
          <Field label={t("settings.model.splitFirst")} unit="%">
            <NumberInput
              name="split_first_percent"
              {...bounds("split_first_percent")}
              step="5"
              defaultValue={s.split_first_percent}
            />
          </Field>
          <Field label={t("settings.model.splitDelay")} unit="min">
            <NumberInput
              name="split_delay_minutes"
              {...bounds("split_delay_minutes")}
              step="15"
              defaultValue={s.split_delay_minutes}
            />
          </Field>
        </Panel>
        <Panel id="meals" page={page} title={t("settings.pages.meals")}>
          <Field label={t("settings.model.breakfastEnd")} unit="24 h">
            <input
              name="breakfast_end"
              type="time"
              step="60"
              required
              defaultValue={minuteClock(s.breakfast_end_minute)}
            />
          </Field>
          <Field label={t("settings.model.lunchEnd")} unit="24 h">
            <input name="lunch_end" type="time" step="60" required defaultValue={minuteClock(s.lunch_end_minute)} />
          </Field>
          <Field label={t("settings.model.window")} unit="min">
            <NumberInput name="window_minutes" {...bounds("window_minutes")} step="1" defaultValue={s.window_minutes} />
          </Field>
          <label class={css.checkLabel}>
            <input type="checkbox" name="day_types" defaultChecked={s.day_types === true} />{" "}
            {t("settings.model.dayTypes")}
          </label>
          <p class="hint">{t("settings.model.dayTypesHint")}</p>
          <label class={css.checkLabel}>
            <input type="checkbox" name="basal_drift" defaultChecked={s.basal_drift === true} />{" "}
            {t("settings.model.basalDrift")}
          </label>
          <p class="hint">{t("settings.model.basalDriftHint")}</p>
        </Panel>
        <Panel id="sport" page={page} title={t("settings.pages.sport")} unit={t("settings.model.sportUnit")}>
          {allKinds.map(kind => (
            <SportKindFields
              key={kind}
              kind={kind}
              own={!BUILTIN_SPORT_KINDS.includes(kind)}
              name={SPORT_LABELS[kind] ?? s.sport_custom?.[kind] ?? ""}
              shown={!(s.sport_hidden || []).includes(kind)}
              effect={sportChange(s.sport_effects_mgdl[kind] ?? 40)}
              minutes={s.sport_durations_minutes?.[kind] ?? 300}
              onDrop={added.includes(kind) ? () => setAdded(added.filter(item => item !== kind)) : null}
            />
          ))}
          <button
            type="button"
            class={`quiet ${css.sportAdd}`}
            onClick={() => setAdded([...added, nextSportKey(allKinds)])}
          >
            {t("settings.model.sportAdd")}
          </button>
          <Field label={t("settings.model.sportLookback")} unit={t("settings.model.minutesAfter")}>
            <NumberInput
              name="sport_lookback_minutes"
              min="0"
              max="1440"
              step="1"
              defaultValue={s.sport_lookback_minutes}
            />
          </Field>
        </Panel>
      </div>
      <div class={`panel ${css.settingsSave}`}>
        <Field label={t("settings.model.validFrom")} unit={t("common.optional")}>
          <input name="effective_date" type="date" />
        </Field>
        <Field label={t("settings.model.clock")} unit="24 h">
          <input name="effective_time" type="time" step="60" />
        </Field>
        <button type="submit" class="primary">
          {t("settings.model.save")}
        </button>
        <p id="settings-version" class="hint">
          {t("settings.model.version", { version: data.version })}
        </p>
      </div>
    </form>
  );
}

// The whole settings page. `data` is /api/settings; `loadCount` changes with every fresh load, which
// resets the model form to the stored values.
export function SettingsView({
  data,
  loadCount,
  page,
  onPage,
  today,
  agentInfo,
  onAgentInfo,
  onReload,
  onSwitchZone,
  onVacation,
  onPlacesChanged,
  onProfileSaved,
}: {
  data: SettingsData | null;
  loadCount: number;
  page: Page;
  onPage: (page: SettingsPage | null) => void;
  today: string;
  agentInfo: AgentView | null;
  onAgentInfo: (info: AgentView) => void;
  onReload: Reload;
  onSwitchZone: (payload: ZoneSwitch) => Promise<boolean>;
  onVacation: (state: VacationState) => Promise<unknown>;
  onPlacesChanged: () => void;
  onProfileSaved: () => void;
}) {
  if (!data) return null;
  const settings = data.settings;
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{t("settings.title")}</h1>
        </div>
      </div>
      <nav id="settings-index" class={css.settingsIndex} aria-label={t("settings.settings")}>
        <SettingsIndex onOpen={onPage} />
      </nav>
      <button
        type="button"
        id="settings-back"
        class={`quiet ${css.settingsBack}`}
        hidden={!page}
        onClick={() => onPage(null)}
      >
        ‹ {t("settings.settings")}
      </button>
      <div class={`${css.settingsGrid} ${css.settingsTop}`}>
        <Nightscout page={page} data={data} onReload={onReload} />
        <Timezone page={page} travel={data.travel} onSwitchZone={onSwitchZone} />
        <Vacation
          key={`vacation-${loadCount}`}
          page={page}
          vacation={data.vacation}
          today={today}
          onVacation={onVacation}
        />
        <Notifications page={page} />
        <Agent page={page} info={agentInfo} onInfo={onAgentInfo} />
        <Places page={page} onPlacesChanged={onPlacesChanged} />
        <Language page={page} />
        <ThemePanel page={page} />
      </div>
      <h2 class={css.settingsHeading}>{t("settings.groups.profile")}</h2>
      <div class={`${css.settingsGrid} ${css.settingsCols}`} key={`profile-${loadCount}`}>
        <Schedule
          id="isf"
          kind="isf"
          page={page}
          title={t("settings.pages.isf")}
          unit={t("settings.schedule.isfUnit", { unit: UNIT.insulin })}
          rows={settings.isf_schedule || []}
          profileId={settings.nightscout_profile?.profile_id}
          onReload={onReload}
          onSaved={onProfileSaved}
        />
        <Schedule
          id="ic"
          kind="ic"
          page={page}
          title={t("settings.pages.ic")}
          unit={UNIT.factor}
          rows={settings.ic_schedule || []}
          profileId={settings.nightscout_profile?.profile_id}
          onReload={onReload}
          onSaved={onProfileSaved}
        />
        <Panel id="target" page={page} title={t("settings.pages.target")}>
          <div id="target-rows">
            {(settings.target_schedule || []).length ? (
              <div class={css.isfTable}>
                <div class={css.isfTableHead}>
                  <span>{t("settings.schedule.from")}</span>
                  <span>{t("settings.pages.target")}</span>
                </div>
                {(settings.target_schedule || []).map(row => (
                  <div key={row.start_minute} class={css.isfReadonlyRow}>
                    <span>{minuteClock(Number(row.start_minute))}</span>
                    <strong>
                      {glNum(row.low_mgdl, 0)}–{gl(row.high_mgdl, 0)}
                    </strong>
                  </div>
                ))}
              </div>
            ) : (
              <p class="hint">{t("settings.schedule.noTarget")}</p>
            )}
          </div>
        </Panel>
      </div>
      <h2 class={css.settingsHeading}>{t("settings.groups.model")}</h2>
      <ModelForm key={`model-${loadCount}`} page={page} data={data} onReload={onReload} />
      <form id="logout-form" class={css.logoutRow} action="/logout" method="post" hidden={!data.login_required}>
        <button class="quiet" type="submit">
          {t("settings.logout")}
        </button>
      </form>
    </>
  );
}
