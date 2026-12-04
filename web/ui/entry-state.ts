// The entry form's state (web/ui/entry.tsx) and what follows from it without side effects: the blank
// form, the draft kept across reloads, the preview request, the dose the form shows and the save label.
// The actions that change the state and talk to the server are in web/ui/entry-actions.ts.

import type { DoseOption, DoseView, EntryPreview } from "../api.ts";
import { firstPart, type ShownDose, type SliderChoice, sliderUnits } from "./dose.tsx";
import { MAX_AGE_MS } from "./drafts.ts";
import { t } from "./i18n.ts";
import { localInputTime, num, type Position, sportKinds, toInstant, UNIT } from "./lib.tsx";
import { CERTAINTY_LEVELS, type FatLevelKey, type SurchargeMode } from "./meal-fields.tsx";
import { type SportFields, sportFields } from "./sport.tsx";
import { toMgdl } from "./units.ts";

export type EntryKind = "meal" | "exercise" | "basal";
export type DoseVariant = DoseOption["variant"];
export type Changed = Partial<Record<DoseVariant, ShownDose>>;

/** The agent's estimate the form took over (only fills the form; the dose help calculates as always). */
export interface EntryAgent {
  session_id: string | null;
  dish_name: string;
  description: string;
  fat_g: number | null;
  protein_g: number | null;
  portion: number;
  range: string;
}

/** A preview as the form keeps it: for which mode and input it was asked. */
export interface PreviewView extends EntryPreview {
  mode: EntryKind;
  inputKey: string;
  loadedAt: number;
}

export interface FormState {
  kind: EntryKind;
  at: string;
  timeTouched: boolean;
  timeOpen: boolean;
  noteOpen: boolean;
  fingerOpen: boolean;
  carbs: string;
  insulin: string;
  finger: string;
  notes: string;
  certainty: number;
  certaintyUnset: boolean;
  fast: boolean;
  fpeLevel: FatLevelKey;
  withBasal: boolean;
  basalUnits: string;
  sportKind: string;
  duration: string;
  sportFx: SportFields;
  entryAs: "meal" | "snack" | null;
  split: boolean | null;
  closeMeal: boolean;
  /** A place id, "none" for no place on purpose, undefined while the server's suggestion holds. */
  place: number | "none" | undefined;
  agent: EntryAgent | null;
  position: Position | null;
  positionAt: number;
  positionPending: boolean;
  positionError: "denied" | "failed" | null;
  preview: PreviewView | null;
  busy: boolean;
  doseChoice: DoseVariant | null;
  slider: SliderChoice | null;
  sliderKey: string | null;
  doseNote: string;
  doseChanged: Changed;
  saving: boolean;
  dayTypeSaving: boolean;
  surchargeMode: SurchargeMode;
}

/** The day the form enters for and the calendar's today. */
export interface FormDay {
  day: string;
  today: string;
}

export const nowTime = () => localInputTime(new Date()).slice(11, 16);

export function blank(kind: EntryKind = "meal"): FormState {
  return {
    kind,
    at: nowTime(),
    timeTouched: false,
    timeOpen: false,
    noteOpen: false,
    fingerOpen: false,
    carbs: "",
    insulin: "",
    finger: "",
    notes: "",
    certainty: 1,
    certaintyUnset: false,
    fast: false,
    fpeLevel: "normal",
    withBasal: true,
    basalUnits: "",
    sportKind: sportKinds[0] || "jogging",
    duration: "",
    sportFx: sportFields(null),
    entryAs: null,
    split: null,
    closeMeal: false,
    place: undefined,
    agent: null,
    position: null,
    positionAt: 0,
    positionPending: false,
    positionError: null,
    preview: null,
    busy: false,
    doseChoice: null,
    slider: null,
    sliderKey: null,
    doseNote: "",
    doseChanged: {},
    saving: false,
    dayTypeSaving: false,
    surchargeMode: storedSurchargeMode(),
  };
}

// ---- Kept on the device ----

// Which meal surcharge the dose uses while both are compared: the static one
// (80, +120 with "Fettreich") or the one calculated from the agent's fat and protein. The last choice stays.
const SURCHARGE_MODE_KEY = "entrySurchargeMode";
function storedSurchargeMode(): SurchargeMode {
  try {
    return localStorage.getItem(SURCHARGE_MODE_KEY) === "fpe" ? "fpe" : "static";
  } catch (_) {
    return "static";
  }
}
export function storeSurchargeMode(mode: SurchargeMode) {
  try {
    localStorage.setItem(SURCHARGE_MODE_KEY, mode);
  } catch (_) {
    /* Private mode: the choice holds for this form only. */
  }
}

// The carb part of an unsaved meal entry survives a reload (user report 2026-11-28: the page was sometimes
// gone in the middle of an entry). Typed insulin and the dose choice do not: the dose help works them out
// afresh. Only today's entry comes back, within the drafts' age limit (web/ui/drafts.ts).
const FORM_DRAFT_KEY = "entryDraft";
const FORM_DRAFT_FIELDS: (keyof FormState)[] = [
  "carbs",
  "certainty",
  "certaintyUnset",
  "fast",
  "fpeLevel",
  "agent",
  "notes",
  "place",
];

export function loadFormDraft(day: string): Partial<FormState> | null {
  try {
    const draft = JSON.parse(localStorage.getItem(FORM_DRAFT_KEY) || "null");
    if (
      draft &&
      draft.day === day &&
      Date.now() - draft.saved_at < MAX_AGE_MS &&
      (draft.values?.carbs || draft.values?.agent)
    )
      return Object.fromEntries(
        FORM_DRAFT_FIELDS.filter(name => name in draft.values).map(name => [name, draft.values[name]]),
      ) as Partial<FormState>;
  } catch (_) {
    /* Private mode or an unreadable draft: start empty. */
  }
  return null;
}

export function keepFormDraft(day: string, s: FormState) {
  try {
    if (s.kind === "meal" && (s.carbs || s.agent))
      localStorage.setItem(
        FORM_DRAFT_KEY,
        JSON.stringify({
          day,
          saved_at: Date.now(),
          values: Object.fromEntries(FORM_DRAFT_FIELDS.map(name => [name, s[name] ?? null])),
        }),
      );
    else localStorage.removeItem(FORM_DRAFT_KEY);
  } catch (_) {
    /* Private mode: the entry holds for this page only. */
  }
}

// ---- What the state shows ----

export const isToday = ({ day, today }: FormDay) => day === today;
/** The finger-stick value belongs to a meal entered for today. */
export const fingerActive = (s: FormState, at: FormDay) => s.kind === "meal" && isToday(at);
/** The preview, if it answers this day and this kind. */
export const current = (s: FormState, day: string) =>
  s.preview && s.preview.day === day && s.preview.mode === s.kind ? s.preview : null;
export function doseHelp(s: FormState, day: string): DoseView | null {
  const dose = current(s, day)?.dose;
  return dose && "options" in dose && dose.options ? dose : null;
}
export function placeId(s: FormState, day: string): number | "none" | null {
  if (!(Number(s.carbs) > 0)) return null;
  // "none" tells the server that no place was chosen on purpose (no place factor).
  if (s.place === "none") return "none";
  return s.place ?? current(s, day)?.place?.place_id ?? null;
}
export const certaintyValue = (s: FormState) => (s.certaintyUnset ? null : CERTAINTY_LEVELS[s.certainty]);
// The server offers the usual basal dose with an entry before breakfast end while the day has none.
export const basalOffer = (s: FormState, day: string) =>
  s.kind === "meal" ? Number(current(s, day)?.basal_units ?? 0) : 0;
export const entryBasalUnits = (s: FormState, day: string) =>
  basalOffer(s, day) > 0 && s.withBasal ? basalOffer(s, day) : 0;

/** The preview request for this state; saving sends the same fields, so the server re-checks the same marks. */
export function previewBody(s: FormState, at: FormDay) {
  const { day } = at;
  let instant: string | null = null;
  try {
    instant = toInstant(day, s.at);
  } catch (_) {
    /* The time field is incomplete. */
  }
  const carbs = Number(s.carbs) > 0;
  return {
    day,
    at: instant,
    mode: s.kind,
    carbs: s.carbs,
    as: s.entryAs || null,
    finger_mgdl: fingerActive(s, at) && s.finger ? toMgdl(s.finger) : null,
    split: s.split ?? null,
    close_meal: Boolean(s.closeMeal),
    // Saving re-checks the shown options with these, so the preview must send the same marks.
    carbs_certainty: carbs ? certaintyValue(s) : null,
    fast: carbs && s.fast,
    // Without the agent's estimate the level (Nichts / Normal / Fett) gives the fat/protein surcharge.
    fpe_level: carbs && !s.agent ? s.fpeLevel : null,
    // The agent's fat and protein estimate offers the calculated surcharge next to the static one.
    fat_g: carbs && s.agent?.fat_g != null ? s.agent.fat_g : null,
    protein_g: carbs && s.agent?.protein_g != null ? s.agent.protein_g : null,
    surcharge_mode: carbs ? s.surchargeMode : null,
    // A position only rides along while the entry is "now" and only picks the chip; the server checks that again.
    position: !s.timeTouched && s.position ? s.position : null,
    place_id: placeId(s, day),
  };
}

// What the user typed, without the clock: a preview for the same input that shows other doses was
// recalculated from newer data (CGM, entries, profile), and those options are marked.
export const inputKey = (body: { at: string | null }, s: FormState) =>
  JSON.stringify({ ...body, at: s.timeTouched ? body.at : null });

// ---- The dose ----

export const doseShown = (option: DoseOption): ShownDose => ({
  units: option.units,
  later_units: option.later_units ?? null,
});
const sameDose = (a: ShownDose, b: ShownDose) =>
  Number(a.units) === Number(b.units) &&
  (a.later_units == null
    ? b.later_units == null
    : b.later_units != null && Number(a.later_units) === Number(b.later_units));
export const shownDoses = (help: DoseView) =>
  Object.fromEntries(help.options.map(option => [option.variant, doseShown(option)])) as Changed;

/** The doses first seen for one input: the reference that marks options a recalculation changed. */
export type DosesSeen = { key: string; doses: Changed } | null;

// The doses seen for this input stay the reference until the input changes or an option is tapped.
export function changedDoses(help: DoseView, key: string, seen: DosesSeen): { changed: Changed; seen: DosesSeen } {
  const shown = shownDoses(help);
  if (!seen || seen.key !== key) return { changed: {}, seen: { key, doses: shown } };
  const changed: Changed = {};
  for (const [variant, dose] of Object.entries(shown) as [DoseVariant, ShownDose][]) {
    const before = seen.doses[variant];
    if (before && !sameDose(before, dose)) changed[variant] = before;
  }
  return { changed, seen };
}

// A chosen suggestion fills the insulin field and follows recalculations until the field is edited;
// the slider fills it while it follows (with a split: the part given now).
export function settleDose(s: FormState, day: string): FormState {
  const help = doseHelp(s, day);
  const next = { ...s };
  if (help?.slider) {
    const key = current(s, day)?.inputKey ?? null;
    // New input (other carbs, marks, place): the slider starts again at the recommendation.
    if (next.sliderKey !== key) {
      next.sliderKey = key;
      if (next.slider?.follow !== false) next.slider = null;
    }
    if (next.slider?.follow !== false) {
      const units = sliderUnits(help.slider, next.slider, false);
      next.insulin = String(firstPart(help.slider, units) ?? units);
    }
  }
  const option = help?.options.find(item => item.variant === next.doseChoice);
  if (next.doseChoice && help && !option?.savable) next.doseChoice = null;
  if (next.doseChoice && option) next.insulin = String(Number(option.units));
  return next;
}

// ---- Saving ----

/** The save button names what it saves. */
export function submitLabel(s: FormState, day: string): string {
  if (s.kind === "exercise") return t("entry.saveSport");
  if (s.kind === "basal") {
    const units = Number(s.basalUnits);
    return Number.isFinite(units) && units > 0
      ? t("entry.saveThis", { what: `${t("entryKind.basal")} ${num(units, 1)} ${UNIT.insulin}` })
      : t("entry.saveBasal");
  }
  const parts = [
    Number(s.carbs) > 0 ? `${num(s.carbs, 0)} g` : "",
    Number(s.insulin) > 0 ? `${num(s.insulin, 2)} ${UNIT.insulin}` : "",
  ].filter(Boolean);
  const basal = entryBasalUnits(s, day);
  if (parts.length && basal > 0) parts.push(`${t("entryKind.basal")} ${num(basal, 1)} ${UNIT.insulin}`);
  return parts.length ? t("entry.saveThis", { what: parts.join(" + ") }) : t("entry.saveNightscout");
}
