// What the entry form (web/ui/entry.tsx) does: one controller per form holds the state and the actions
// that change it, ask the server for the preview (snack assignment, dose help, place) and save.
// The state lives here and not in useState because the preview and save calls read it again after
// each await; `set` stores a change, keeps the draft and asks the form to draw.

import type { AgentView, BasalSaved, DayPayload, EntryPreview, EntrySaved, Settings } from "../api.ts";
import type { ChatResult } from "./agent-chat.tsx";
import type { DayTypeKey } from "./day.tsx";
import { CHAT_ENTRY, dropDraft } from "./drafts.ts";
import { deleteBasal, entryPayload, keptUnsent, type PendingIds, saveBasal, savedMessage } from "./entry-save.ts";
import {
  blank,
  type Changed,
  changedDoses,
  current,
  type DosesSeen,
  type DoseVariant,
  doseHelp,
  type EntryKind,
  entryBasalUnits,
  type FormDay,
  type FormState,
  fingerActive,
  inputKey,
  isToday,
  keepFormDraft,
  loadFormDraft,
  nowTime,
  type PreviewView,
  placeId,
  previewBody,
  settleDose,
  shownDoses,
} from "./entry-state.ts";
import { t } from "./i18n.ts";
import {
  ApiError,
  currentPosition,
  errorText,
  NO_ANSWER,
  num,
  positionDenied,
  post,
  toast,
  toInstant,
  UNIT,
} from "./lib.tsx";
import { mealChat } from "./main.tsx";
import { CERTAINTY_LEVELS } from "./meal-fields.tsx";
import { dropUnsent } from "./unsent.tsx";

const ENTRY_TIME_HOLD_MS = 10 * 60000;
const POSITION_MAX_AGE_MS = 2 * 60000;

/** What app.tsx hands the form. */
export interface EntryProps {
  day: string;
  today: string;
  settings: Settings | null;
  agentInfo: AgentView | null;
  connected: boolean;
  onPreview: (preview: PreviewView | null) => void;
  onSaved: (result: EntrySaved | BasalSaved, dayView: DayPayload | null) => Promise<void>;
  onReloadDay: () => Promise<void>;
  onFired: () => void;
  onDayView?: (dayView: DayPayload) => void;
  onGlucose: () => void;
}

type Ref<T> = { current: T | null };

/** The form's fields the actions focus or mark invalid. */
export interface EntryRefs {
  carbs: Ref<HTMLInputElement>;
  insulin: Ref<HTMLInputElement>;
  basal: Ref<HTMLInputElement>;
  time: Ref<HTMLInputElement>;
  finger: Ref<HTMLInputElement>;
  notes: Ref<HTMLInputElement>;
  sport: Ref<HTMLSelectElement>;
  form: Ref<HTMLFormElement>;
}

type Patch = Partial<FormState> | ((s: FormState) => Partial<FormState>);

export type EntryForm = ReturnType<typeof createEntryForm>;

export function createEntryForm(props: () => EntryProps, refs: EntryRefs, redraw: () => void) {
  const first = props();
  const draft = first.day === first.today ? loadFormDraft(first.day) : null;
  let store: FormState = { ...blank(), ...(draft || {}) };
  const restored = Boolean(draft);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let requestId = 0;
  let activityAt = 0;
  let dosesSeen: DosesSeen = null;
  let pending: PendingIds = { event: null, basal: {} };

  const state = () => store;
  const set = (patch: Patch) => {
    store = { ...store, ...(typeof patch === "function" ? patch(store) : patch) };
    keepFormDraft(props().day, store);
    redraw();
  };
  const formDay = (): FormDay => ({ day: props().day, today: props().today });
  const help = (s = store) => doseHelp(s, props().day);
  const settle = (s: FormState) => settleDose(s, props().day);
  const clearCarbsHint = () => refs.carbs.current?.setCustomValidity("");
  const touch = () => {
    activityAt = Date.now();
  };

  const basalDefault = () => {
    const units = Number(props().settings?.basal_default_units ?? 0);
    return Number.isFinite(units) && units > 0 ? units : 0;
  };
  const sportDefaults = (kind: string) => ({
    effect: props().settings?.sport_effects_mgdl?.[kind] ?? 0,
    minutes: props().settings?.sport_durations_minutes?.[kind] ?? 300,
  });

  // ---- Time and preview ----

  // "jetzt" follows the clock; a typed time holds while the form is used and expires 10 min after the last touch.
  function syncTime({ preview = true } = {}) {
    let s = store;
    if (s.timeTouched && Date.now() - activityAt > ENTRY_TIME_HOLD_MS)
      s = { ...s, timeTouched: false, timeOpen: false };
    if (!s.timeTouched) {
      const time = nowTime();
      const changed = s.at !== time;
      s = { ...s, at: time };
      if (changed && preview) schedule(0);
    }
    if (s !== store) set(s);
    return s;
  }

  const previewRequest = () => previewBody(syncTime({ preview: false }), formDay());

  async function refreshPreview() {
    clearTimeout(timer);
    const id = ++requestId;
    const body = previewRequest();
    if (body.mode === "meal" && !help() && !store.doseNote && body.day === props().today)
      set({ doseNote: t("entry.calculating") });
    try {
      const data = await post<EntryPreview>("/api/entry/preview", body);
      if (id !== requestId) return null;
      const preview: PreviewView = { ...data, mode: body.mode, inputKey: inputKey(body, store), loadedAt: Date.now() };
      set(s => {
        const next = { ...s, preview, busy: false, doseNote: ("message" in data.dose && data.dose.message) || "" };
        const shown = help(next);
        let changed: Changed = {};
        if (shown) ({ changed, seen: dosesSeen } = changedDoses(shown, preview.inputKey, dosesSeen));
        next.doseChanged = changed;
        return settle(next);
      });
      props().onPreview(preview);
      return preview;
    } catch (error) {
      if (id === requestId) {
        set({ preview: null, busy: false, doseNote: body.mode === "meal" ? errorText(error) : "" });
        props().onPreview(null);
      }
      return null;
    }
  }

  function schedule(delay = 350) {
    clearTimeout(timer);
    requestId++;
    if (store.kind === "meal" && !store.busy) set({ busy: true });
    timer = setTimeout(refreshPreview, delay);
  }

  /** A change that the preview has to see. */
  const toggle = (patch: Partial<FormState>, delay = 0) => {
    set(patch);
    schedule(delay);
  };

  // The position only picks the place chip, asked for while a meal is entered for now.
  function requestPosition() {
    const s = store;
    if (s.kind !== "meal" || !(Number(s.carbs) > 0) || s.timeTouched || !isToday(formDay()) || s.positionPending)
      return;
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

  // ---- Typed values ----

  function setKind(kind: EntryKind) {
    set(s => {
      const next = { ...s, kind };
      if (kind === "basal" && !next.basalUnits && basalDefault() > 0) next.basalUnits = String(basalDefault());
      return next;
    });
    clearCarbsHint();
    schedule(0);
  }

  function typeTime(value: string) {
    touch();
    set({ at: value, timeTouched: true });
    schedule(0);
  }

  function typeCarbs(value: string) {
    clearCarbsHint();
    set({ carbs: value });
    requestPosition();
    schedule();
  }

  function typeFinger(value: string) {
    clearCarbsHint();
    set({ finger: value });
    schedule();
  }

  // ---- Dose ----

  // A tapped suggestion saves carbs and that dose directly in Nightscout; the toast offers undo.
  function chooseDose(variant: DoseVariant) {
    const shown = help();
    if (!shown || store.saving) return;
    dosesSeen = dosesSeen && { ...dosesSeen, doses: shownDoses(shown) };
    clearCarbsHint();
    set(s => settle({ ...s, doseChoice: variant, doseChanged: {} }));
    if (store.insulin === "") return;
    save();
  }

  function slide(units: number) {
    clearCarbsHint();
    set(s => settle({ ...s, slider: { units, follow: true }, doseChoice: null }));
  }

  // "0" beside the slider: no insulin until the slider moves or IE are typed; a second tap goes back
  // to the recommendation.
  function zeroDose() {
    clearCarbsHint();
    set(s =>
      settle({ ...s, slider: s.slider?.zero ? null : { units: 0, follow: true, zero: true }, doseChoice: null }),
    );
  }

  // Own IE: the slider shows where they land (as a total without a split) and stops filling the field;
  // an emptied field hands the dose back to the slider.
  function typeInsulin(value: string) {
    clearCarbsHint();
    const slider = help()?.slider;
    const own = Number(value);
    set(s => ({
      insulin: value,
      doseChoice: null,
      slider:
        value === ""
          ? null
          : { units: slider?.first_percent == null && own >= 0 ? own : s.slider?.units, follow: false },
    }));
  }

  async function chooseDayType(value: DayTypeKey) {
    set({ dayTypeSaving: true });
    try {
      await post("/api/analysis/day-type", { day: props().day, day_type: value });
      await refreshPreview();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      set({ dayTypeSaving: false });
    }
  }

  // ---- The meal agent ----

  function openAgent() {
    const { agentInfo } = props();
    if (!agentInfo?.available) {
      toast(t("entry.agentMissing"), true);
      return;
    }
    props().onGlucose();
    mealChat.open({
      info: agentInfo,
      previousCarbs: store.carbs,
      sessionId: store.agent?.session_id || null,
      draftKey: CHAT_ENTRY,
      context: () => {
        let at: string | null = null;
        try {
          at = toInstant(props().day, store.at);
        } catch (_) {
          /* Without a valid time the server takes now. */
        }
        const id = placeId(store, props().day);
        return { at, placeId: id === "none" ? null : id };
      },
      // Fire and forget: the server estimates and saves the meal without insulin; the form starts over.
      fire: {
        options: () => ({ surcharge_mode: store.surchargeMode, place_id: store.place ?? null }),
        onFired: () => {
          reset();
          props().onFired();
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

  // ---- Saving ----

  function reset() {
    pending = { event: null, basal: {} };
    // A saved entry changes what still acts: the next suggestions are new, not "changed".
    dosesSeen = null;
    clearCarbsHint();
    const next = { ...blank(store.kind), preview: store.preview };
    if (next.kind === "basal" && basalDefault() > 0) next.basalUnits = String(basalDefault());
    store = next;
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
      if (props().day === restore.day) {
        await props().onReloadDay();
        const s = store;
        // Only an untouched form takes it back; the slider's suggested IE do not count as typed.
        if (s.kind === "meal" && !s.carbs && (!s.insulin || s.slider?.follow !== false)) {
          touch();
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
      at = toInstant(props().day, s.at);
    } catch (error) {
      toast(errorText(error), true);
      return;
    }
    set({ saving: true });
    try {
      const result = await saveBasal(at, units, s.notes, pending.basal);
      reset();
      await props().onSaved(result, null);
      const undo = async () => {
        try {
          await deleteBasal(result.id);
          if (props().day === result.day) await props().onReloadDay();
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
        !result.nightscout_synced && Boolean(props().connected),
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
    if (store.saving) return;
    const s = syncTime({ preview: false });
    const mode = s.kind;
    if (mode === "basal") return saveBasalEntry(s);
    const carbs = mode === "meal" ? Number(s.carbs || 0) : 0;
    const insulin = mode === "meal" ? Number(s.insulin || 0) : 0;
    const finger = mode === "meal" && fingerActive(s, formDay()) ? Number(s.finger || 0) : 0;
    if (mode === "meal" && carbs <= 0 && insulin <= 0 && !finger) {
      refs.carbs.current?.setCustomValidity(t("entry.needsValues"));
      refs.carbs.current?.reportValidity();
      return;
    }
    if (mode === "exercise" && !refs.form.current?.reportValidity()) return;
    let at: string;
    try {
      at = toInstant(props().day, s.at);
    } catch (error) {
      toast(errorText(error), true);
      return;
    }
    const shown = help(s);
    const chosen =
      mode === "meal" && s.doseChoice && shown
        ? (shown.options.find(option => option.variant === s.doseChoice)?.units ?? null)
        : null;
    const payload = entryPayload(s, {
      ...formDay(),
      at,
      help: shown,
      basalUnits: entryBasalUnits(s, props().day),
      pending,
    });
    pending.event = payload.event_id;
    pending.basal.id = payload.basal_event_id;
    set({ saving: true });
    try {
      let result: EntrySaved;
      try {
        result = await post<EntrySaved>("/api/entry", payload);
      } catch (error) {
        if (error instanceof ApiError && error.code === "dose_changed") {
          // The tapped dose is no longer current: the new one is shown marked and has to be tapped again,
          // so an old dose cannot be confirmed by accident.
          set(now => ({ doseChoice: null, insulin: Number(now.insulin) === Number(chosen) ? "" : now.insulin }));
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
      await props().onSaved(result, result.day_view);
      const basal = result.basal;
      const undo = async () => {
        if (basal) await deleteBasal(basal.id).catch(error => toast(errorText(error), true));
        if (result.id) await undoEntry(result.id, restore);
        else if (basal) await props().onReloadDay();
      };
      toast(
        savedMessage(result, carbs, insulin),
        Boolean(result.basal_error),
        result.id || basal ? { label: t("common.undo"), run: undo } : null,
      );
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      set({ saving: false });
    }
  }

  return {
    state,
    set,
    restored: () => restored,
    preview: () => current(store, props().day),
    help,
    formDay,
    sportDefaults,
    touch,
    syncTime,
    refreshPreview,
    schedule,
    toggle,
    setKind,
    typeTime,
    typeCarbs,
    typeFinger,
    chooseDose,
    slide,
    zeroDose,
    typeInsulin,
    chooseDayType,
    openAgent,
    applyAgent,
    reset,
    save,
  };
}
