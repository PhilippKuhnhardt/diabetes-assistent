// The entry form: a meal with carbs and insulin (or a correction alone), sport or basal. What it shows
// beyond the typed values comes from the server (/api/entry/preview): snack assignment, closing the
// previous meal, split, basal chip, place, day type and the dose help (web/ui/dose.tsx). One call
// (/api/entry) saves the entry, the basal riding along and the chosen dose, which the server re-checks.
// app.tsx mounts the form, passes the day and settings, and talks to it through `control`
// (refresh, tick, choose, applyAgent, submit), since the minute tick, "+" and the agent live outside.

import { useEffect, useRef, useState } from "preact/hooks";
import type {
  AgentView,
  BasalSaved,
  DayPayload,
  DoseOption,
  DoseView,
  EntryPreview,
  EntrySaved,
  Settings,
} from "../api.ts";
import type { ChatResult } from "./agent-chat.tsx";
import { type DayTypeKey, DayTypeSwitch } from "./day.tsx";
import { DoseHelp, firstPart, type ShownDose, type SliderChoice, sliderUnits } from "./dose.tsx";
import { CHAT_ENTRY, dropDraft, MAX_AGE_MS } from "./drafts.ts";
import css from "./entry.module.css";
import { t } from "./i18n.ts";
import {
  ApiError,
  currentPosition,
  errorText,
  glNum,
  localInputTime,
  NO_ANSWER,
  names,
  num,
  type Position,
  positionDenied,
  post,
  sportKinds,
  sportOptions,
  timeOnly,
  toast,
  toInstant,
  UNIT,
} from "./lib.tsx";
import { mealChat } from "./main.tsx";
import {
  CERTAINTY_LEVELS,
  CertaintySlider,
  FactorChips,
  FatLevel,
  type FatLevelKey,
  SurchargeChoice,
  type SurchargeMode,
} from "./meal-fields.tsx";
import { SportEffectFields, type SportFields, sportFields, sportValues } from "./sport.tsx";
import { glField, mmol, toMgdl } from "./units.ts";
import { dropUnsent, keepUnsent, type UnsentPayload } from "./unsent.tsx";

const ENTRY_TIME_HOLD_MS = 10 * 60000;
const POSITION_MAX_AGE_MS = 2 * 60000;
const positionHints = { denied: t("entry.positionDenied"), failed: t("entry.positionFailed") };
const nowTime = () => localInputTime(new Date()).slice(11, 16);

type EntryKind = "meal" | "exercise" | "basal";
type DoseVariant = DoseOption["variant"];
type Changed = Partial<Record<DoseVariant, ShownDose>>;

/** The agent's estimate the form took over (only fills the form; the dose help calculates as always). */
interface EntryAgent {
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

interface FormState {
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

type DraftField = keyof FormState;

/** How app.tsx reaches the form: filled in by the form on each draw (onManualKind comes from app.tsx). */
export interface EntryControl {
  onManualKind?: () => void;
  refresh?: () => void;
  preview?: () => Promise<PreviewView | null>;
  schedule?: (delay?: number) => void;
  tick?: () => FormState;
  sync?: () => FormState;
  release?: () => void;
  reset?: () => void;
  choose?: (kind: string, focus: string | null) => void;
  openAgent?: () => void;
  submit?: () => Promise<void>;
  idle?: () => boolean;
  restored?: () => boolean;
}

/** Marks an unanswered save as kept on the device (web/ui/unsent.tsx) in its message. */
function keptUnsent(error: unknown, path: string, payload: UnsentPayload): void {
  if (error instanceof ApiError && error.code != null && NO_ANSWER.has(error.code)) {
    keepUnsent(path, payload);
    error.message = t("unsent.kept", { error: error.message });
  }
}

// A basal dose with its own event id, kept until it is saved so a retry cannot store it twice.
export async function saveBasal(
  at: string,
  units: number,
  notes = "",
  pending: { id?: string | null } = {},
): Promise<BasalSaved> {
  const event_id = pending.id || crypto.randomUUID();
  pending.id = event_id;
  const payload = { at, units, event_id, notes };
  let result: BasalSaved;
  try {
    result = await post<BasalSaved>("/api/basal", payload);
  } catch (error) {
    keptUnsent(error, "/api/basal", payload);
    throw error;
  }
  dropUnsent(event_id);
  pending.id = null;
  return result;
}

export const deleteBasal = (id: string) => post("/api/basal/delete", { id });

const doseShown = (option: DoseOption): ShownDose => ({ units: option.units, later_units: option.later_units ?? null });
const sameDose = (a: ShownDose, b: ShownDose) =>
  Number(a.units) === Number(b.units) &&
  (a.later_units == null
    ? b.later_units == null
    : b.later_units != null && Number(a.later_units) === Number(b.later_units));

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
function storeSurchargeMode(mode: SurchargeMode) {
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
const FORM_DRAFT_FIELDS: DraftField[] = [
  "carbs",
  "certainty",
  "certaintyUnset",
  "fast",
  "fpeLevel",
  "agent",
  "notes",
  "place",
];

function loadFormDraft(day: string): Partial<FormState> | null {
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

function keepFormDraft(day: string, s: FormState) {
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

function blank(kind: EntryKind = "meal"): FormState {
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

export function EntryForm({
  day,
  today,
  settings,
  agentInfo,
  connected,
  control,
  onPreview,
  onSaved,
  onReloadDay,
  onFired,
  onDayView,
  onGlucose,
}: {
  day: string;
  today: string;
  settings: Settings | null;
  agentInfo: AgentView | null;
  connected: boolean;
  control?: EntryControl;
  onPreview: (preview: PreviewView | null) => void;
  onSaved: (result: EntrySaved | BasalSaved, dayView: DayPayload | null) => Promise<void>;
  onReloadDay: () => Promise<void>;
  onFired: () => void;
  onDayView?: (dayView: DayPayload) => void;
  onGlucose: () => void;
}) {
  const store = useRef<FormState | null>(null);
  const restored = useRef(false);
  if (!store.current) {
    const draft = day === today ? loadFormDraft(day) : null;
    store.current = { ...blank(), ...(draft || {}) };
    restored.current = Boolean(draft);
  }
  const [, redraw] = useState(0);
  const latest = {
    day,
    today,
    settings,
    agentInfo,
    connected,
    onPreview,
    onSaved,
    onReloadDay,
    onFired,
    onDayView,
    onGlucose,
  };
  const props = useRef(latest);
  props.current = latest;
  const refs = {
    carbs: useRef<HTMLInputElement>(null),
    insulin: useRef<HTMLInputElement>(null),
    basal: useRef<HTMLInputElement>(null),
    time: useRef<HTMLInputElement>(null),
    finger: useRef<HTMLInputElement>(null),
    notes: useRef<HTMLInputElement>(null),
    sport: useRef<HTMLSelectElement>(null),
    form: useRef<HTMLFormElement>(null),
  };
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    requestId = useRef(0),
    activityAt = useRef(0),
    doseSeen = useRef<{ key: string; doses: Changed } | null>(null),
    pending = useRef<{ event: string | null; basal: { id?: string | null } }>({ event: null, basal: {} });
  const f: FormState = store.current;
  const state = (): FormState => store.current ?? f;
  const set = (patch: Partial<FormState> | ((s: FormState) => Partial<FormState>)) => {
    const now = state();
    store.current = { ...now, ...(typeof patch === "function" ? patch(now) : patch) };
    keepFormDraft(props.current.day, store.current);
    redraw(n => n + 1);
  };

  const basalDefault = () => {
    const units = Number(props.current.settings?.basal_default_units ?? 0);
    return Number.isFinite(units) && units > 0 ? units : 0;
  };
  const sportDefaults = (kind: string) => ({
    effect: props.current.settings?.sport_effects_mgdl?.[kind] ?? 0,
    minutes: props.current.settings?.sport_durations_minutes?.[kind] ?? 300,
  });
  const isToday = () => props.current.day === props.current.today;
  const fingerActive = (s: FormState) => s.kind === "meal" && isToday();
  const current = (s = state()) =>
    s.preview && s.preview.day === props.current.day && s.preview.mode === s.kind ? s.preview : null;
  const doseHelp = (s = state()): DoseView | null => {
    const dose = current(s)?.dose;
    return dose && "options" in dose && dose.options ? dose : null;
  };
  const placeId = (s = state()): number | "none" | null => {
    if (!(Number(s.carbs) > 0)) return null;
    // "none" tells the server that no place was chosen on purpose (no place factor).
    if (s.place === "none") return "none";
    return s.place ?? current(s)?.place?.place_id ?? null;
  };
  const certaintyValue = (s: FormState) => (s.certaintyUnset ? null : CERTAINTY_LEVELS[s.certainty]);

  // "jetzt" follows the clock; a typed time holds while the form is used and expires 10 min after the last touch.
  function syncTime({ preview = true } = {}) {
    let s = state();
    if (s.timeTouched && Date.now() - activityAt.current > ENTRY_TIME_HOLD_MS)
      s = { ...s, timeTouched: false, timeOpen: false };
    if (!s.timeTouched) {
      const time = nowTime();
      const changed = s.at !== time;
      s = { ...s, at: time };
      if (changed && preview) schedule(0);
    }
    if (s !== store.current) set(s);
    return s;
  }

  function previewRequest() {
    const s = syncTime({ preview: false });
    const { day } = props.current;
    let at: string | null = null;
    try {
      at = toInstant(day, s.at);
    } catch (_) {
      /* The time field is incomplete. */
    }
    const carbs = Number(s.carbs) > 0;
    return {
      day,
      at,
      mode: s.kind,
      carbs: s.carbs,
      as: s.entryAs || null,
      finger_mgdl: fingerActive(s) && s.finger ? toMgdl(s.finger) : null,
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
      place_id: placeId(s),
    };
  }

  // What the user typed, without the clock: a preview for the same input that shows other doses was
  // recalculated from newer data (CGM, entries, profile), and those options are marked.
  const inputKey = (body: { at: string | null }, s: FormState) =>
    JSON.stringify({ ...body, at: s.timeTouched ? body.at : null });

  // The doses seen for this input stay the reference until the input changes or an option is tapped.
  function changedDoses(help: DoseView, key: string): Changed {
    const shown = Object.fromEntries(help.options.map(option => [option.variant, doseShown(option)]));
    if (!doseSeen.current || doseSeen.current.key !== key) {
      doseSeen.current = { key, doses: shown };
      return {};
    }
    const changed: Changed = {};
    for (const [variant, dose] of Object.entries(shown) as [DoseVariant, ShownDose][]) {
      const before = doseSeen.current.doses[variant];
      if (before && !sameDose(before, dose)) changed[variant] = before;
    }
    return changed;
  }

  // A chosen suggestion fills the insulin field and follows recalculations until the field is edited;
  // the slider fills it while it follows (with a split: the part given now).
  function settleDose(s: FormState): FormState {
    const help = doseHelp(s);
    const next = { ...s };
    if (help?.slider) {
      const key = current(s)?.inputKey ?? null;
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

  async function refreshPreview() {
    clearTimeout(timer.current);
    const id = ++requestId.current;
    const body = previewRequest();
    if (body.mode === "meal" && !doseHelp() && !state().doseNote && body.day === props.current.today)
      set({ doseNote: t("entry.calculating") });
    try {
      const data = await post<EntryPreview>("/api/entry/preview", body);
      if (id !== requestId.current) return null;
      const preview: PreviewView = {
        ...data,
        mode: body.mode,
        inputKey: inputKey(body, state()),
        loadedAt: Date.now(),
      };
      set(s => {
        const next = { ...s, preview, busy: false, doseNote: ("message" in data.dose && data.dose.message) || "" };
        const help = doseHelp(next);
        next.doseChanged = help ? changedDoses(help, preview.inputKey) : {};
        return settleDose(next);
      });
      props.current.onPreview(preview);
      return preview;
    } catch (error) {
      if (id === requestId.current) {
        set({ preview: null, busy: false, doseNote: body.mode === "meal" ? errorText(error) : "" });
        props.current.onPreview(null);
      }
      return null;
    }
  }

  function schedule(delay = 350) {
    clearTimeout(timer.current);
    requestId.current++;
    if (state().kind === "meal" && !state().busy) set({ busy: true });
    timer.current = setTimeout(refreshPreview, delay);
  }

  function requestPosition() {
    const s = state();
    if (s.kind !== "meal" || !(Number(s.carbs) > 0) || s.timeTouched || !isToday() || s.positionPending) return;
    if (s.position && Date.now() - s.positionAt < POSITION_MAX_AGE_MS) return;
    set({ positionPending: true });
    currentPosition()
      .then(position => set({ position, positionAt: Date.now(), positionError: null }))
      .catch(error => set({ positionError: positionDenied(error) ? "denied" : "failed" }))
      .finally(() => {
        set({ positionPending: false });
        schedule(0);
      });
  }

  function setKind(kind: EntryKind) {
    set(s => {
      const next = { ...s, kind };
      if (kind === "basal" && !next.basalUnits && basalDefault() > 0) next.basalUnits = String(basalDefault());
      return next;
    });
    refs.carbs.current?.setCustomValidity("");
    schedule(0);
  }

  function reset() {
    pending.current = { event: null, basal: {} };
    // A saved entry changes what still acts: the next suggestions are new, not "changed".
    doseSeen.current = null;
    refs.carbs.current?.setCustomValidity("");
    const next = { ...blank(state().kind), preview: state().preview };
    if (next.kind === "basal" && basalDefault() > 0) next.basalUnits = String(basalDefault());
    store.current = next;
    dropDraft(CHAT_ENTRY);
    set({});
    schedule(0);
  }

  // Undo deletes the just-saved Nightscout entry and puts its values back into the form for correction.
  async function undoEntry(
    id: string,
    restore: { day: string; time: string; carbs: string; insulin: string; notes: string },
  ) {
    try {
      await post("/api/treatment/delete", { id, day: restore.day });
      if (props.current.day === restore.day) {
        await props.current.onReloadDay();
        const s = state();
        // Only an untouched form takes it back; the slider's suggested IE do not count as typed.
        if (s.kind === "meal" && !s.carbs && (!s.insulin || s.slider?.follow !== false)) {
          activityAt.current = Date.now();
          set({
            at: restore.time,
            timeTouched: true,
            carbs: restore.carbs,
            insulin: restore.insulin,
            notes: restore.notes,
            doseChoice: null,
            slider: restore.insulin === "" ? null : { units: Number(restore.insulin), follow: false },
          });
          await refreshPreview();
        }
      }
      toast(t("entry.removed"));
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  async function saveBasalEntry(s: FormState) {
    const units = Number(s.basalUnits);
    if (!(units > 0 && units <= 100 && Number.isInteger(units * 2))) {
      refs.basal.current?.setCustomValidity(
        t("entry.basalInvalid", { low: num(0.5, 1), high: 100, unit: UNIT.insulin }),
      );
      refs.basal.current?.reportValidity();
      return;
    }
    let at: string;
    try {
      at = toInstant(props.current.day, s.at);
    } catch (error) {
      toast(errorText(error), true);
      return;
    }
    set({ saving: true });
    try {
      const result = await saveBasal(at, units, s.notes, pending.current.basal);
      reset();
      await props.current.onSaved(result, null);
      const undo = async () => {
        try {
          await deleteBasal(result.id);
          if (props.current.day === result.day) await props.current.onReloadDay();
          toast(t("entry.basalRemoved"));
        } catch (error) {
          toast(errorText(error), true);
        }
      };
      toast(
        t(result.nightscout_synced ? "entry.basalSaved" : "entry.basalSavedLocal", {
          units: num(units, 1),
          unit: UNIT.insulin,
        }),
        !result.nightscout_synced && Boolean(props.current.connected),
        { label: t("common.undo"), run: undo },
      );
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      set({ saving: false });
    }
  }

  // One call saves the entry, the basal riding along and the confirmed sport; the server decides
  // meal or snack and re-checks a tapped suggestion against the current one.
  async function save() {
    if (state().saving) return;
    const s = syncTime({ preview: false });
    const mode = s.kind;
    if (mode === "basal") return saveBasalEntry(s);
    const carbs = mode === "meal" ? Number(s.carbs || 0) : 0;
    const insulin = mode === "meal" ? Number(s.insulin || 0) : 0;
    const finger = mode === "meal" && fingerActive(s) ? Number(s.finger || 0) : 0;
    if (mode === "meal" && carbs <= 0 && insulin <= 0 && !finger) {
      refs.carbs.current?.setCustomValidity(t("entry.needsValues"));
      refs.carbs.current?.reportValidity();
      return;
    }
    if (mode === "exercise" && !refs.form.current?.reportValidity()) return;
    let at: string;
    try {
      at = toInstant(props.current.day, s.at);
    } catch (error) {
      toast(errorText(error), true);
      return;
    }
    const help = doseHelp(s);
    const basalUnits = entryBasalUnits(s);
    const chosenOption =
      mode === "meal" && s.doseChoice && help ? help.options.find(option => option.variant === s.doseChoice) : null;
    const chosen = chosenOption?.units ?? null;
    const sport = sportValues(s.sportFx);
    const payload = {
      ...previewRequest(),
      at,
      carbs: s.carbs,
      insulin: s.insulin,
      with_basal: basalUnits > 0,
      sport_kind: s.sportKind,
      // Only an own value is stored on the session; Standard keeps following the setting of its kind.
      sport_effect_mgdl: mode === "exercise" && sport.change !== null ? String(sport.change) : null,
      sport_minutes: mode === "exercise" ? sport.minutes : null,
      duration_minutes: s.duration || 0,
      notes: s.notes,
      carbs_certainty: carbs > 0 ? certaintyValue(s) : null,
      fast: carbs > 0 && s.fast,
      event_id: pending.current.event || crypto.randomUUID(),
      basal_event_id: basalUnits > 0 ? pending.current.basal.id || crypto.randomUUID() : null,
      dose_check: chosen != null && Number(chosen) === insulin ? help?.check : null,
      dose_variant: s.doseChoice || null,
      dose_shown: chosenOption && Number(chosenOption.units) === insulin ? doseShown(chosenOption) : null,
      // A split meal dosed on the slider: the total, of which the insulin field holds the first part.
      dose_total_units:
        mode === "meal" && help?.slider?.first_percent != null && s.slider?.follow !== false
          ? sliderUnits(help.slider, s.slider)
          : null,
      // What the agent's estimate named; the carbs themselves are whatever the form holds now.
      ...(mode === "meal" && carbs > 0 && s.agent
        ? {
            dish_name: s.agent.dish_name,
            description: s.agent.description,
            agent_session: s.agent.session_id,
            portion: s.agent.portion ?? 1,
          }
        : {}),
    };
    pending.current.event = payload.event_id;
    pending.current.basal.id = payload.basal_event_id;
    set({ saving: true });
    try {
      let result: EntrySaved;
      try {
        result = await post<EntrySaved>("/api/entry", payload);
      } catch (error) {
        if (error instanceof ApiError && error.code === "dose_changed") {
          // The tapped dose is no longer current: the new one is shown marked and has to be tapped again,
          // so an old dose cannot be confirmed by accident.
          set(state => ({ doseChoice: null, insulin: Number(state.insulin) === Number(chosen) ? "" : state.insulin }));
          await refreshPreview();
          document.getElementById("dose-result")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } else if (error instanceof ApiError && error.code != null && NO_ANSWER.has(error.code)) {
          // No answer: maybe saved, maybe not. The device keeps it until it is sent or discarded by hand.
          keptUnsent(error, "/api/entry", payload);
        } else if (payload.dose_check) await refreshPreview();
        throw error;
      }
      dropUnsent(payload.event_id);
      const restore = { day: result.day, time: s.at, carbs: s.carbs, insulin: s.insulin, notes: s.notes };
      reset();
      await props.current.onSaved(result, result.day_view);
      const basal = result.basal;
      const what =
        (result.kind === "exercise"
          ? t("sport.sport")
          : [
              result.finger_mgdl != null ? t("entry.bg", { value: glNum(result.finger_mgdl, 0) }) : "",
              carbs > 0 ? `${num(carbs, 0)} g` : "",
              insulin > 0 ? `${num(insulin, 2)} ${UNIT.insulin}` : "",
            ]
              .filter(Boolean)
              .join(" + ")) + (basal ? ` + ${t("entryKind.basal")} ${num(basal.units, 1)} ${UNIT.insulin}` : "");
      const message =
        t("entry.saved", { what }) +
        (result.split_units
          ? ` · ${t("entry.splitNoted", { units: num(result.split_units, 1), unit: UNIT.insulin })}`
          : "") +
        (basal && !basal.nightscout_synced ? ` · ${t("entry.basalLocal")}` : "") +
        (result.basal_error ? ` · ${t("entry.basalError", { error: result.basal_error })}` : "");
      const undo = async () => {
        if (basal) await deleteBasal(basal.id).catch(error => toast(errorText(error), true));
        if (result.id) await undoEntry(result.id, restore);
        else if (basal) await props.current.onReloadDay();
      };
      toast(message, Boolean(result.basal_error), result.id || basal ? { label: t("common.undo"), run: undo } : null);
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      set({ saving: false });
    }
  }

  // The server offers the usual basal dose with an entry before breakfast end while the day has none.
  const previewBasalUnits = (s: FormState) => (s.kind === "meal" ? Number(current(s)?.basal_units ?? 0) : 0);
  const entryBasalUnits = (s: FormState) => (previewBasalUnits(s) > 0 && s.withBasal ? previewBasalUnits(s) : 0);

  function openAgent() {
    const { agentInfo } = props.current;
    if (!agentInfo?.available) {
      toast(t("entry.agentMissing"), true);
      return;
    }
    props.current.onGlucose();
    mealChat.open({
      info: agentInfo,
      previousCarbs: state().carbs,
      sessionId: state().agent?.session_id || null,
      draftKey: CHAT_ENTRY,
      context: () => {
        let at: string | null = null;
        try {
          at = toInstant(props.current.day, state().at);
        } catch (_) {
          /* Without a valid time the server takes now. */
        }
        const id = placeId();
        return { at, placeId: id === "none" ? null : id };
      },
      // Fire and forget: the server estimates and saves the meal without insulin; the form starts over.
      fire: {
        options: () => ({ surcharge_mode: state().surchargeMode, place_id: state().place ?? null }),
        onFired: () => {
          reset();
          props.current.onFired();
        },
      },
      onApply: applyAgent,
    });
  }

  // The agent only fills the form; the dose help calculates as always.
  function applyAgent({ session, estimate, carbs, portion, fat_g, protein_g, certainty, fast }: ChatResult) {
    const index = CERTAINTY_LEVELS.indexOf(certainty);
    set({
      carbs: String(carbs),
      certainty: index < 0 ? 1 : index,
      certaintyUnset: certainty !== undefined && index < 0,
      fast: Boolean(fast),
      agent: {
        session_id: session,
        dish_name: estimate.dish?.name || "",
        description: estimate.description,
        // Fat and protein scaled by the portion picked in the chat.
        fat_g: fat_g ?? null,
        protein_g: protein_g ?? null,
        portion: portion ?? 1,
        range: `${estimate.carbs_low_g}–${estimate.carbs_high_g} g`,
      },
    });
    requestPosition();
    schedule(0);
  }

  async function chooseDayType(value: DayTypeKey) {
    set({ dayTypeSaving: true });
    try {
      await post("/api/analysis/day-type", { day: props.current.day, day_type: value });
      await refreshPreview();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      set({ dayTypeSaving: false });
    }
  }

  // A tapped suggestion saves carbs and that dose directly in Nightscout; the toast offers undo.
  function chooseDose(variant: DoseVariant) {
    const help = doseHelp();
    if (!help || state().saving) return;
    doseSeen.current = doseSeen.current && {
      ...doseSeen.current,
      doses: Object.fromEntries(help.options.map(option => [option.variant, doseShown(option)])),
    };
    refs.carbs.current?.setCustomValidity("");
    set(s => settleDose({ ...s, doseChoice: variant, doseChanged: {} }));
    if (state().insulin === "") return;
    save();
  }

  function slide(units: number) {
    refs.carbs.current?.setCustomValidity("");
    set(s => settleDose({ ...s, slider: { units, follow: true }, doseChoice: null }));
  }

  // "0" beside the slider: no insulin until the slider moves or IE are typed; a second tap goes back
  // to the recommendation.
  function zeroDose() {
    refs.carbs.current?.setCustomValidity("");
    set(s =>
      settleDose({ ...s, slider: s.slider?.zero ? null : { units: 0, follow: true, zero: true }, doseChoice: null }),
    );
  }

  // Own IE: the slider shows where they land (as a total without a split) and stops filling the field;
  // an emptied field hands the dose back to the slider.
  function typeInsulin(value: string) {
    refs.carbs.current?.setCustomValidity("");
    const help = doseHelp();
    const own = Number(value);
    set(s => ({
      insulin: value,
      doseChoice: null,
      slider:
        value === ""
          ? null
          : { units: help?.slider?.first_percent == null && own >= 0 ? own : s.slider?.units, follow: false },
    }));
  }

  // The outside world (minute tick, "+", the agent, Ctrl+Enter) reaches the form through `control`.
  if (control)
    Object.assign(control, {
      refresh: () => {
        if (!document.hidden && isToday() && !state().saving) refreshPreview();
      },
      preview: refreshPreview,
      schedule,
      tick: () => syncTime({ preview: false }),
      sync: () => syncTime(),
      release: () => {
        if (state().timeTouched) set({ timeTouched: false, timeOpen: false });
      },
      reset,
      choose(kind: string, focus: string | null) {
        setKind(kind === "exercise" || kind === "basal" ? kind : "meal");
        const targets: Record<string, { current: HTMLElement | null }> = {
          meal: refs.carbs,
          manual: refs.carbs,
          exercise: refs.sport,
          basal: refs.basal,
        };
        const target = focus ? targets[focus] : undefined;
        setTimeout(() => target?.current?.focus());
      },
      openAgent,
      submit: save,
      idle: () => !(["carbs", "insulin", "finger", "notes", "duration", "agent"] as const).some(name => state()[name]),
      // Whether the form came back from a draft when the page loaded (app.tsx then opens it again).
      restored: () => restored.current,
    });

  useEffect(() => {
    schedule(0);
  }, [day]);

  // ---- Drawing ----
  const preview = current(f);
  const help = doseHelp(f);
  const meal = f.kind === "meal";
  const choice = meal && typeof help?.surcharge_choice === "object" ? help.surcharge_choice : null;
  const assignment = meal ? preview?.assignment : null;
  const close = assignment?.close;
  const split = meal ? preview?.split : null;
  const place = meal ? preview?.place : null;
  const dayType = meal ? preview?.day_type : null;
  const basalOffer = previewBasalUnits(f);
  const fingerOpen = fingerActive(f) && (f.fingerOpen || Boolean(f.finger) || Boolean(help?.finger_offer));
  const timeOpen = f.timeOpen || day !== today;
  const noteOpen = f.noteOpen || Boolean(f.notes);
  // The manual entry ("KE & IE") shows its fields right away, not only once carbs are typed.
  const quality = meal && (document.getElementById("entry-drawer")?.dataset.quick === "manual" || Number(f.carbs) > 0);
  const selectedPlace = placeId(f);
  const chips = place ? place.options.filter(option => option.quick || option.id === selectedPlace) : [];
  const more = place ? place.options.filter(option => !chips.includes(option)) : [];
  // Only what needs a look gets a line: no places yet, no position, or a position that is no place yet.
  const placeHint = !place
    ? ""
    : !place.options.length
      ? t("entry.noPlaces")
      : f.place !== undefined || f.positionPending || place.status === "matched"
        ? ""
        : place.status === "none" && f.positionError
          ? positionHints[f.positionError]
          : place.status === "unknown"
            ? place.hint
            : "";
  const submitLabel = (() => {
    if (f.kind === "exercise") return t("entry.saveSport");
    if (f.kind === "basal") {
      const units = Number(f.basalUnits);
      return Number.isFinite(units) && units > 0
        ? t("entry.saveThis", { what: `${t("entryKind.basal")} ${num(units, 1)} ${UNIT.insulin}` })
        : t("entry.saveBasal");
    }
    const parts = [
      Number(f.carbs) > 0 ? `${num(f.carbs, 0)} g` : "",
      Number(f.insulin) > 0 ? `${num(f.insulin, 2)} ${UNIT.insulin}` : "",
    ].filter(Boolean);
    const basal = entryBasalUnits(f);
    if (parts.length && basal > 0) parts.push(`${t("entryKind.basal")} ${num(basal, 1)} ${UNIT.insulin}`);
    return parts.length ? t("entry.saveThis", { what: parts.join(" + ") }) : t("entry.saveNightscout");
  })();
  const touch = () => {
    activityAt.current = Date.now();
  };
  const typeCarbs = (value: string) => {
    refs.carbs.current?.setCustomValidity("");
    set({ carbs: value });
    requestPosition();
    schedule();
  };
  const toggle = (patch: Partial<FormState>, delay = 0) => {
    set(patch);
    schedule(delay);
  };

  return (
    <form
      id="entry-form"
      ref={refs.form}
      onSubmit={event => {
        event.preventDefault();
        save();
      }}
      onFocusIn={() => syncTime()}
      onInputCapture={touch}
      onChangeCapture={touch}
      onPointerDownCapture={touch}
      onKeyDownCapture={touch}
    >
      <div class={`entry-switch ${css.entryModeSwitch}`} role="group" aria-label={t("entry.kind")}>
        {(
          [
            ["meal", t("entry.kinds.meal")],
            ["exercise", t("entry.kinds.exercise")],
            ["basal", t("entry.kinds.basal")],
          ] as const
        ).map(([kind, label]) => (
          <button
            key={kind}
            type="button"
            class="entry-mode"
            data-entry-mode={kind}
            aria-pressed={f.kind === kind}
            onClick={event => {
              setKind(kind);
              if (event.isTrusted) control?.onManualKind?.();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <input type="hidden" name="kind" id="entry-kind" value={f.kind} />
      <div class="entry-chips">
        <button
          type="button"
          id="entry-time-chip"
          class="chip"
          aria-controls="entry-time-field"
          aria-expanded={timeOpen}
          hidden={timeOpen}
          onClick={() => {
            set({ timeOpen: true });
            setTimeout(() => refs.time.current?.focus());
          }}
        >
          {t("entry.timeChip", { time: (f.timeTouched ? "" : t("entry.nowPrefix")) + (f.at || "—") })}
        </button>
        {assignment && (
          <button
            type="button"
            id="entry-assign-chip"
            class="chip"
            title={t("entry.assignTitle")}
            disabled={Boolean(assignment.own_meal_taken)}
            onClick={() => toggle({ entryAs: assignment.snack ? "meal" : "snack" })}
          >
            {t("entry.countsAs", {
              what:
                (assignment.snack
                  ? assignment.meal
                    ? t("entry.snackOf", { meal: names[assignment.meal], time: timeOnly(assignment.at ?? "") })
                    : t("entry.snackAlone")
                  : t("entry.ownMeal", { meal: names[assignment.own_meal] })) +
                (assignment.own_meal_taken ? ` ${t("entry.mealTaken", { meal: names[assignment.own_meal] })}` : " ⇄"),
            })}
          </button>
        )}
        {close && (
          <button
            type="button"
            id="entry-close-chip"
            class="chip"
            title={t("entry.closeTitle")}
            aria-pressed={Boolean(close.active)}
            onClick={() => toggle({ closeMeal: !close.active })}
          >
            {close.active
              ? t("entry.closeActive", { meal: names[close.meal], time: timeOnly(close.at), end: timeOnly(close.end) })
              : t("entry.closeOffer", { meal: names[close.meal], time: timeOnly(close.at) })}
          </button>
        )}
        {split && (
          <button
            type="button"
            id="entry-split-chip"
            class="chip"
            title={t("entry.splitTitle")}
            aria-pressed={Boolean(split.active)}
            onClick={() => toggle({ split: !split.active })}
          >
            {split.active
              ? t("entry.splitOn", {
                  first: split.first_percent,
                  rest: 100 - split.first_percent,
                  time: timeOnly(split.due_at),
                })
              : t("entry.splitOff")}
          </button>
        )}
        {basalOffer > 0 && (
          <label id="entry-basal-option" class="chip chip-toggle">
            <input
              type="checkbox"
              name="with_basal"
              checked={f.withBasal}
              onChange={event => set({ withBasal: event.currentTarget.checked })}
            />{" "}
            <span id="entry-basal-hint">
              + {t("entryKind.basal")} {num(basalOffer, 1)} {UNIT.insulin}
            </span>
          </label>
        )}
      </div>
      <label id="entry-time-field" hidden={!timeOpen}>
        {t("entry.time")}
        <input
          type="time"
          name="at"
          id="entry-time"
          step="60"
          required
          ref={refs.time}
          value={f.at}
          onInput={event => {
            activityAt.current = Date.now();
            set({ at: event.currentTarget.value, timeTouched: true });
            schedule(0);
          }}
        />
      </label>
      <section id="entry-meal-fields" class={css.entryCard} aria-label={t("entry.food")} hidden={!meal}>
        <p class={css.entryCardTitle}>{t("entry.food")}</p>
        <div class={css.agentEntry}>
          {f.agent && (
            <p id="entry-agent-summary" class={css.agentSummary}>
              <strong>{f.agent.dish_name || t("entry.noDish")}</strong>
              <span>{t("entry.estimated", { range: f.agent.range })}</span>
            </p>
          )}
          <div class="entry-chips">
            <button type="button" id="entry-agent-open" class="chip agent-chip" onClick={openAgent}>
              {f.agent ? t("entry.refine") : t("entry.estimate")}
            </button>
            {f.agent && (
              <button
                type="button"
                id="entry-agent-clear"
                class={`chip ${css.quietChip}`}
                title={t("entry.discardEstimate")}
                onClick={() => set({ agent: null })}
              >
                {t("entry.discard")}
              </button>
            )}
          </div>
        </div>
        <div class="entry-carbs-row">
          <label id="entry-carbs-field">
            {t("entryKind.carbs")} <span>g</span>
            <input
              name="carbs"
              type="number"
              min="0"
              max="500"
              step="1"
              inputmode="decimal"
              ref={refs.carbs}
              value={f.carbs}
              disabled={!meal}
              onInput={event => typeCarbs(event.currentTarget.value)}
            />
          </label>
          <div id="entry-factors" class={`entry-chips ${css.entryFactorChips}`} hidden={!quality}>
            <FactorChips fast={f.fast} onFast={fast => set({ fast })} />
          </div>
        </div>
        <div id="entry-quality" class={`entry-chips ${css.entryQualityRow}`} hidden={!quality}>
          <CertaintySlider
            level={f.certainty}
            onChange={certainty => set({ certainty, certaintyUnset: false })}
            onCommit={() => schedule(0)}
          />
        </div>
        {place && (
          <div id="entry-place" class={css.entryPlace}>
            <div id="entry-place-chips" class="entry-chips" role="group" aria-label={t("common.place")}>
              {chips.map(option => (
                <button
                  key={option.id}
                  type="button"
                  class={`chip ${css.placeChip}`}
                  data-place-id={option.id}
                  aria-pressed={option.id === selectedPlace}
                  onClick={() => toggle({ place: selectedPlace === option.id ? "none" : option.id })}
                >
                  {option.name}
                </button>
              ))}
              {more.length > 0 && (
                <select
                  class={`chip ${css.placeMore}`}
                  aria-label={t("entry.morePlaces")}
                  value=""
                  onChange={event => {
                    if (event.currentTarget.value) toggle({ place: Number(event.currentTarget.value) });
                  }}
                >
                  <option value="">{t("entry.more")}</option>
                  {more.map(option => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {placeHint && (
              <p id="entry-place-hint" class="hint">
                {t("entry.placeHint", { hint: placeHint })}
              </p>
            )}
          </div>
        )}
      </section>
      <label id="entry-basal-field" hidden={f.kind !== "basal"}>
        {t("entryKind.basal")} <span>{UNIT.insulin}</span>
        <input
          name="basal_units"
          type="number"
          min="0.5"
          max="100"
          step="0.5"
          inputmode="decimal"
          ref={refs.basal}
          value={f.basalUnits}
          disabled={f.kind !== "basal"}
          required={f.kind === "basal"}
          onInput={event => {
            event.currentTarget.setCustomValidity("");
            set({ basalUnits: event.currentTarget.value });
          }}
        />
      </label>
      <label id="entry-sport-field" hidden={f.kind !== "exercise"}>
        {t("entry.sportKind")}
        <select
          name="sport_kind"
          ref={refs.sport}
          disabled={f.kind !== "exercise"}
          onChange={event => set({ sportKind: event.currentTarget.value })}
        >
          {sportOptions(f.sportKind).map(([kind, label]) => (
            <option key={kind} value={kind} selected={f.sportKind === kind}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label id="entry-duration-field" hidden={f.kind !== "exercise"}>
        {t("window.duration")} <span>{t("entry.minutes")}</span>
        <input
          name="duration_minutes"
          type="number"
          min="1"
          max="1440"
          step="1"
          value={f.duration}
          disabled={f.kind !== "exercise"}
          required={f.kind === "exercise"}
          onInput={event => set({ duration: event.currentTarget.value })}
        />
      </label>
      {f.kind === "exercise" && (
        <SportEffectFields
          id="entry-sport-effect-field"
          fields={f.sportFx}
          defaults={sportDefaults(f.sportKind)}
          onChange={sportFx => set({ sportFx })}
        />
      )}
      <section id="entry-influences" class={css.entryCard} aria-label={t("entry.influences")} hidden={!dayType}>
        <p class={css.entryCardTitle}>{t("entry.influences")}</p>
        {dayType && (
          <div id="entry-day-type" class="entry-day-type">
            <DayTypeSwitch
              label={t("entry.dayTypeLabel")}
              value={dayType.value}
              data="day-type"
              disabled={f.dayTypeSaving}
              onChoose={chooseDayType}
              hintId="entry-day-type-hint"
              hint={dayType.source}
            />
          </div>
        )}
      </section>
      <section
        id="entry-dose"
        class={`${css.entryCard} ${css.entryDoseCard}`}
        aria-label={t("entry.dose")}
        hidden={!meal}
      >
        <label id="entry-finger-field" hidden={!fingerOpen}>
          {t("entry.finger")} <span>{UNIT.glucose}</span>
          <input
            name="finger_mgdl"
            type="number"
            {...glField(20, 600)}
            inputmode={mmol ? "decimal" : "numeric"}
            ref={refs.finger}
            value={f.finger}
            disabled={!fingerActive(f)}
            onInput={event => {
              refs.carbs.current?.setCustomValidity("");
              set({ finger: event.currentTarget.value });
              schedule();
            }}
          />
        </label>
        {meal && Number(f.carbs) > 0 && !f.agent && help?.surcharge_levels && (
          <FatLevel value={f.fpeLevel} onChange={fpeLevel => toggle({ fpeLevel })} />
        )}
        {choice && (
          <SurchargeChoice
            mode={choice.mode}
            staticMgdl={choice.static_mgdl}
            fat={choice.static_fat}
            splitNote
            calculated={{
              fpe: choice.fpe,
              mgdl: choice.fpe_mgdl,
              minutes: choice.fpe_minutes,
              fat_g: choice.fat_g,
              protein_g: choice.protein_g,
            }}
            onChange={mode => {
              storeSurchargeMode(mode);
              toggle({ surchargeMode: mode });
            }}
          />
        )}
        <div id="dose-result" class="help-result" aria-live="polite" aria-busy={meal && f.busy ? "true" : undefined}>
          <DoseHelp
            help={help}
            note={f.doseNote}
            changed={f.doseChanged}
            choice={f.doseChoice}
            chosen={f.slider}
            onChoose={chooseDose}
            onSlide={slide}
            onZero={zeroDose}
          />
        </div>
        <label id="entry-insulin-field">
          {t("entry.ownUnits", { unit: UNIT.insulin })}
          <input
            name="insulin"
            type="number"
            min="0"
            max="100"
            step="0.5"
            inputmode="decimal"
            ref={refs.insulin}
            value={f.insulin}
            disabled={!meal}
            onInput={event => typeInsulin(event.currentTarget.value)}
          />
        </label>
      </section>
      <label id="entry-note-field" hidden={!noteOpen}>
        {t("common.note")} <span>{t("common.optional")}</span>
        <input
          name="notes"
          type="text"
          maxlength={500}
          ref={refs.notes}
          value={f.notes}
          onInput={event => set({ notes: event.currentTarget.value })}
        />
      </label>
      <div class="entry-chips">
        <button
          type="button"
          id="entry-finger-chip"
          class={`chip ${css.quietChip}`}
          aria-controls="entry-finger-field"
          aria-expanded={fingerOpen}
          hidden={!fingerActive(f) || fingerOpen}
          onClick={() => {
            set({ fingerOpen: true });
            setTimeout(() => refs.finger.current?.focus());
          }}
        >
          + {t("entryKind.finger")}
        </button>
        <button
          type="button"
          id="entry-note-chip"
          class={`chip ${css.quietChip}`}
          aria-controls="entry-note-field"
          aria-expanded={noteOpen}
          hidden={noteOpen}
          onClick={() => {
            set({ noteOpen: true });
            setTimeout(() => refs.notes.current?.focus());
          }}
        >
          + {t("common.note")}
        </button>
      </div>
      <div class={`form-actions ${css.entryActions}`}>
        <button class="primary" type="submit" id="entry-submit" disabled={f.saving}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
