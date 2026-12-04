// The entry form: a meal with carbs and insulin (or a correction alone), sport or basal. What it shows
// beyond the typed values comes from the server (/api/entry/preview): snack assignment, closing the
// previous meal, split, basal chip, place, day type and the dose help (web/ui/dose.tsx). One call
// (/api/entry) saves the entry, the basal riding along and the chosen dose, which the server re-checks.
// app.tsx mounts the form, passes the day and settings, and talks to it through `control`
// (refresh, tick, choose, applyAgent, submit), since the minute tick, "+" and the agent live outside.
//
// The parts: entry-state.ts holds the state and what follows from it, entry-actions.ts what the form
// does (preview, dose, agent, save), entry-save.ts the save request. This file draws, one component per
// part of the form: kind, chips, carbs, basal, sport, influences, dose, note and the save button.

import { useEffect, useRef, useState } from "preact/hooks";
import { DayTypeSwitch } from "./day.tsx";
import { DoseHelp } from "./dose.tsx";
import css from "./entry.module.css";
import { createEntryForm, type EntryProps, type EntryRefs, type EntryForm as Form } from "./entry-actions.ts";
import {
  basalOffer,
  type EntryKind,
  type FormState,
  fingerActive,
  isToday,
  placeId,
  storeSurchargeMode,
  submitLabel,
} from "./entry-state.ts";
import { t } from "./i18n.ts";
import { names, num, sportOptions, timeOnly, UNIT } from "./lib.tsx";
import { CertaintySlider, FactorChips, FatLevel, SurchargeChoice } from "./meal-fields.tsx";
import { SportEffectFields } from "./sport.tsx";
import { glField, mmol } from "./units.ts";

export { deleteBasal, saveBasal } from "./entry-save.ts";
export type { PreviewView } from "./entry-state.ts";

const positionHints = { denied: t("entry.positionDenied"), failed: t("entry.positionFailed") };

/** How app.tsx reaches the form: filled in by the form on each draw (onManualKind comes from app.tsx). */
export interface EntryControl {
  onManualKind?: () => void;
  refresh?: () => void;
  preview?: () => Promise<unknown>;
  schedule?: (delay?: number) => void;
  tick?: () => void;
  sync?: () => void;
  release?: () => void;
  reset?: () => void;
  choose?: (kind: string, focus: string | null) => void;
  openAgent?: () => void;
  submit?: () => Promise<void>;
  idle?: () => boolean;
  restored?: () => boolean;
}

// The outside world (minute tick, "+", the agent, Ctrl+Enter) reaches the form through `control`.
function bindControl(control: EntryControl, form: Form, refs: EntryRefs) {
  Object.assign(control, {
    refresh: () => {
      if (!document.hidden && isToday(form.formDay()) && !form.state().saving) form.refreshPreview();
    },
    preview: form.refreshPreview,
    schedule: form.schedule,
    tick: () => form.syncTime({ preview: false }),
    sync: () => form.syncTime(),
    release: () => {
      if (form.state().timeTouched) form.set({ timeTouched: false, timeOpen: false });
    },
    reset: form.reset,
    choose(kind: string, focus: string | null) {
      form.setKind(kind === "exercise" || kind === "basal" ? kind : "meal");
      const targets: Record<string, { current: HTMLElement | null }> = {
        meal: refs.carbs,
        manual: refs.carbs,
        exercise: refs.sport,
        basal: refs.basal,
      };
      const target = focus ? targets[focus] : undefined;
      setTimeout(() => target?.current?.focus());
    },
    openAgent: form.openAgent,
    submit: form.save,
    idle: () =>
      !(["carbs", "insulin", "finger", "notes", "duration", "agent"] as const).some(name => form.state()[name]),
    // Whether the form came back from a draft when the page loaded (app.tsx then opens it again).
    restored: form.restored,
  });
}

/** One controller per mounted form; each `set` draws the form again. */
function useEntryForm(props: EntryProps, control: EntryControl | undefined) {
  const [, redraw] = useState(0);
  const latest = useRef(props);
  latest.current = props;
  const refs: EntryRefs = {
    carbs: useRef<HTMLInputElement>(null),
    insulin: useRef<HTMLInputElement>(null),
    basal: useRef<HTMLInputElement>(null),
    time: useRef<HTMLInputElement>(null),
    finger: useRef<HTMLInputElement>(null),
    notes: useRef<HTMLInputElement>(null),
    sport: useRef<HTMLSelectElement>(null),
    form: useRef<HTMLFormElement>(null),
  };
  const controller = useRef<Form | null>(null);
  if (!controller.current)
    controller.current = createEntryForm(
      () => latest.current,
      refs,
      () => redraw(n => n + 1),
    );
  const form = controller.current;
  if (control) bindControl(control, form, refs);
  useEffect(() => {
    form.schedule(0);
  }, [props.day]);
  return { form, refs };
}

/** What every part draws from. */
interface Part {
  form: Form;
  s: FormState;
  refs: EntryRefs;
}

export function EntryForm({ control, ...props }: EntryProps & { control?: EntryControl }) {
  const { form, refs } = useEntryForm(props, control);
  const s = form.state();
  const meal = s.kind === "meal";
  const help = form.help();
  const fingerOpen =
    fingerActive(s, form.formDay()) && (s.fingerOpen || Boolean(s.finger) || Boolean(help?.finger_offer));
  const timeOpen = s.timeOpen || props.day !== props.today;
  const noteOpen = s.noteOpen || Boolean(s.notes);
  const part = { form, s, refs };

  return (
    <form
      id="entry-form"
      ref={refs.form}
      onSubmit={event => {
        event.preventDefault();
        form.save();
      }}
      onFocusIn={() => form.syncTime()}
      onInputCapture={form.touch}
      onChangeCapture={form.touch}
      onPointerDownCapture={form.touch}
      onKeyDownCapture={form.touch}
    >
      <KindSwitch {...part} onManualKind={() => control?.onManualKind?.()} />
      <input type="hidden" name="kind" id="entry-kind" value={s.kind} />
      <EntryChips {...part} timeOpen={timeOpen} />
      <TimeField {...part} open={timeOpen} />
      <CarbsCard {...part} />
      <BasalField {...part} />
      <SportFields {...part} />
      <InfluencesCard {...part} />
      <DoseCard {...part} hidden={!meal} fingerOpen={fingerOpen} />
      <NoteField {...part} open={noteOpen} />
      <MoreChips {...part} fingerOpen={fingerOpen} noteOpen={noteOpen} />
      <SaveBar {...part} />
    </form>
  );
}

const KINDS: readonly [EntryKind, string][] = [
  ["meal", t("entry.kinds.meal")],
  ["exercise", t("entry.kinds.exercise")],
  ["basal", t("entry.kinds.basal")],
];

function KindSwitch({ form, s, onManualKind }: Part & { onManualKind: () => void }) {
  return (
    <div class={`entry-switch ${css.entryModeSwitch}`} role="group" aria-label={t("entry.kind")}>
      {KINDS.map(([kind, label]) => (
        <button
          key={kind}
          type="button"
          class="entry-mode"
          data-entry-mode={kind}
          aria-pressed={s.kind === kind}
          onClick={event => {
            form.setKind(kind);
            if (event.isTrusted) onManualKind();
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Time, how the entry counts (snack or meal), closing the previous meal, split and the basal riding along. */
function EntryChips({ form, s, refs, timeOpen }: Part & { timeOpen: boolean }) {
  const preview = s.kind === "meal" ? form.preview() : null;
  const assignment = preview?.assignment;
  const close = assignment?.close;
  const split = preview?.split;
  const basal = basalOffer(s, form.formDay().day);
  return (
    <div class="entry-chips">
      <button
        type="button"
        id="entry-time-chip"
        class="chip"
        aria-controls="entry-time-field"
        aria-expanded={timeOpen}
        hidden={timeOpen}
        onClick={() => {
          form.set({ timeOpen: true });
          setTimeout(() => refs.time.current?.focus());
        }}
      >
        {t("entry.timeChip", { time: (s.timeTouched ? "" : t("entry.nowPrefix")) + (s.at || "—") })}
      </button>
      {assignment && (
        <button
          type="button"
          id="entry-assign-chip"
          class="chip"
          title={t("entry.assignTitle")}
          disabled={Boolean(assignment.own_meal_taken)}
          onClick={() => form.toggle({ entryAs: assignment.snack ? "meal" : "snack" })}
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
          onClick={() => form.toggle({ closeMeal: !close.active })}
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
          onClick={() => form.toggle({ split: !split.active })}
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
      {basal > 0 && (
        <label id="entry-basal-option" class="chip chip-toggle">
          <input
            type="checkbox"
            name="with_basal"
            checked={s.withBasal}
            onChange={event => form.set({ withBasal: event.currentTarget.checked })}
          />{" "}
          <span id="entry-basal-hint">
            + {t("entryKind.basal")} {num(basal, 1)} {UNIT.insulin}
          </span>
        </label>
      )}
    </div>
  );
}

function TimeField({ form, s, refs, open }: Part & { open: boolean }) {
  return (
    <label id="entry-time-field" hidden={!open}>
      {t("entry.time")}
      <input
        type="time"
        name="at"
        id="entry-time"
        step="60"
        required
        ref={refs.time}
        value={s.at}
        onInput={event => form.typeTime(event.currentTarget.value)}
      />
    </label>
  );
}

/** Kohlenhydrate: the agent's estimate, the carbs with their marks, and the place. */
function CarbsCard({ form, s, refs }: Part) {
  const meal = s.kind === "meal";
  // The manual entry ("KE & IE") shows its fields right away, not only once carbs are typed.
  const quality = meal && (document.getElementById("entry-drawer")?.dataset.quick === "manual" || Number(s.carbs) > 0);
  return (
    <section id="entry-meal-fields" class={css.entryCard} aria-label={t("entry.food")} hidden={!meal}>
      <p class={css.entryCardTitle}>{t("entry.food")}</p>
      <div class={css.agentEntry}>
        {s.agent && (
          <p id="entry-agent-summary" class={css.agentSummary}>
            <strong>{s.agent.dish_name || t("entry.noDish")}</strong>
            <span>{t("entry.estimated", { range: s.agent.range })}</span>
          </p>
        )}
        <div class="entry-chips">
          <button type="button" id="entry-agent-open" class="chip agent-chip" onClick={form.openAgent}>
            {s.agent ? t("entry.refine") : t("entry.estimate")}
          </button>
          {s.agent && (
            <button
              type="button"
              id="entry-agent-clear"
              class={`chip ${css.quietChip}`}
              title={t("entry.discardEstimate")}
              onClick={() => form.set({ agent: null })}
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
            value={s.carbs}
            disabled={!meal}
            onInput={event => form.typeCarbs(event.currentTarget.value)}
          />
        </label>
        <div id="entry-factors" class={`entry-chips ${css.entryFactorChips}`} hidden={!quality}>
          <FactorChips fast={s.fast} onFast={fast => form.set({ fast })} />
        </div>
      </div>
      <div id="entry-quality" class={`entry-chips ${css.entryQualityRow}`} hidden={!quality}>
        <CertaintySlider
          level={s.certainty}
          onChange={certainty => form.set({ certainty, certaintyUnset: false })}
          onCommit={() => form.schedule(0)}
        />
      </div>
      {meal && <PlaceChips form={form} s={s} />}
    </section>
  );
}

/** The place the meal is eaten at: the server's suggestion, quick chips and the rest in a list. */
function PlaceChips({ form, s }: Pick<Part, "form" | "s">) {
  const place = form.preview()?.place;
  if (!place) return null;
  const selected = placeId(s, form.formDay().day);
  const chips = place.options.filter(option => option.quick || option.id === selected);
  const more = place.options.filter(option => !chips.includes(option));
  // Only what needs a look gets a line: no places yet, no position, or a position that is no place yet.
  const hint = !place.options.length
    ? t("entry.noPlaces")
    : s.place !== undefined || s.positionPending || place.status === "matched"
      ? ""
      : place.status === "none" && s.positionError
        ? positionHints[s.positionError]
        : place.status === "unknown"
          ? place.hint
          : "";
  return (
    <div id="entry-place" class={css.entryPlace}>
      <div id="entry-place-chips" class="entry-chips" role="group" aria-label={t("common.place")}>
        {chips.map(option => (
          <button
            key={option.id}
            type="button"
            class={`chip ${css.placeChip}`}
            data-place-id={option.id}
            aria-pressed={option.id === selected}
            onClick={() => form.toggle({ place: selected === option.id ? "none" : option.id })}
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
              if (event.currentTarget.value) form.toggle({ place: Number(event.currentTarget.value) });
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
      {hint && (
        <p id="entry-place-hint" class="hint">
          {t("entry.placeHint", { hint })}
        </p>
      )}
    </div>
  );
}

/** Basal on its own. */
function BasalField({ form, s, refs }: Part) {
  const basal = s.kind === "basal";
  return (
    <label id="entry-basal-field" hidden={!basal}>
      {t("entryKind.basal")} <span>{UNIT.insulin}</span>
      <input
        name="basal_units"
        type="number"
        min="0.5"
        max="100"
        step="0.5"
        inputmode="decimal"
        ref={refs.basal}
        value={s.basalUnits}
        disabled={!basal}
        required={basal}
        onInput={event => {
          event.currentTarget.setCustomValidity("");
          form.set({ basalUnits: event.currentTarget.value });
        }}
      />
    </label>
  );
}

/** Sport: kind, duration and its effect on the glucose. */
function SportFields({ form, s, refs }: Part) {
  const sport = s.kind === "exercise";
  return (
    <>
      <label id="entry-sport-field" hidden={!sport}>
        {t("entry.sportKind")}
        <select
          name="sport_kind"
          ref={refs.sport}
          disabled={!sport}
          onChange={event => form.set({ sportKind: event.currentTarget.value })}
        >
          {sportOptions(s.sportKind).map(([kind, label]) => (
            <option key={kind} value={kind} selected={s.sportKind === kind}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label id="entry-duration-field" hidden={!sport}>
        {t("window.duration")} <span>{t("entry.minutes")}</span>
        <input
          name="duration_minutes"
          type="number"
          min="1"
          max="1440"
          step="1"
          value={s.duration}
          disabled={!sport}
          required={sport}
          onInput={event => form.set({ duration: event.currentTarget.value })}
        />
      </label>
      {sport && (
        <SportEffectFields
          id="entry-sport-effect-field"
          fields={s.sportFx}
          defaults={form.sportDefaults(s.sportKind)}
          onChange={sportFx => form.set({ sportFx })}
        />
      )}
    </>
  );
}

/** Outside influences on the dose: the day type. */
function InfluencesCard({ form, s }: Part) {
  const dayType = s.kind === "meal" ? form.preview()?.day_type : null;
  return (
    <section id="entry-influences" class={css.entryCard} aria-label={t("entry.influences")} hidden={!dayType}>
      <p class={css.entryCardTitle}>{t("entry.influences")}</p>
      {dayType && (
        <div id="entry-day-type" class="entry-day-type">
          <DayTypeSwitch
            label={t("entry.dayTypeLabel")}
            value={dayType.value}
            data="day-type"
            disabled={s.dayTypeSaving}
            onChoose={form.chooseDayType}
            hintId="entry-day-type-hint"
            hint={dayType.source}
          />
        </div>
      )}
    </section>
  );
}

/** Dosis: finger-stick value, fat/protein surcharge, the dose help and own units. */
function DoseCard({ form, s, refs, hidden, fingerOpen }: Part & { hidden: boolean; fingerOpen: boolean }) {
  const meal = s.kind === "meal";
  const help = form.help();
  const choice = meal && typeof help?.surcharge_choice === "object" ? help.surcharge_choice : null;
  return (
    <section
      id="entry-dose"
      class={`${css.entryCard} ${css.entryDoseCard}`}
      aria-label={t("entry.dose")}
      hidden={hidden}
    >
      <label id="entry-finger-field" hidden={!fingerOpen}>
        {t("entry.finger")} <span>{UNIT.glucose}</span>
        <input
          name="finger_mgdl"
          type="number"
          {...glField(20, 600)}
          inputmode={mmol ? "decimal" : "numeric"}
          ref={refs.finger}
          value={s.finger}
          disabled={!fingerActive(s, form.formDay())}
          onInput={event => form.typeFinger(event.currentTarget.value)}
        />
      </label>
      {meal && Number(s.carbs) > 0 && !s.agent && help?.surcharge_levels && (
        <FatLevel value={s.fpeLevel} onChange={fpeLevel => form.toggle({ fpeLevel })} />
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
            form.toggle({ surchargeMode: mode });
          }}
        />
      )}
      <div id="dose-result" class="help-result" aria-live="polite" aria-busy={meal && s.busy ? "true" : undefined}>
        <DoseHelp
          help={help}
          note={s.doseNote}
          changed={s.doseChanged}
          choice={s.doseChoice}
          chosen={s.slider}
          onChoose={form.chooseDose}
          onSlide={form.slide}
          onZero={form.zeroDose}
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
          value={s.insulin}
          disabled={!meal}
          onInput={event => form.typeInsulin(event.currentTarget.value)}
        />
      </label>
    </section>
  );
}

function NoteField({ form, s, refs, open }: Part & { open: boolean }) {
  return (
    <label id="entry-note-field" hidden={!open}>
      {t("common.note")} <span>{t("common.optional")}</span>
      <input
        name="notes"
        type="text"
        maxlength={500}
        ref={refs.notes}
        value={s.notes}
        onInput={event => form.set({ notes: event.currentTarget.value })}
      />
    </label>
  );
}

/** "+ Finger" and "+ Notiz" open their fields. */
function MoreChips({ form, s, refs, fingerOpen, noteOpen }: Part & { fingerOpen: boolean; noteOpen: boolean }) {
  return (
    <div class="entry-chips">
      <button
        type="button"
        id="entry-finger-chip"
        class={`chip ${css.quietChip}`}
        aria-controls="entry-finger-field"
        aria-expanded={fingerOpen}
        hidden={!fingerActive(s, form.formDay()) || fingerOpen}
        onClick={() => {
          form.set({ fingerOpen: true });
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
          form.set({ noteOpen: true });
          setTimeout(() => refs.notes.current?.focus());
        }}
      >
        + {t("common.note")}
      </button>
    </div>
  );
}

/** Speichern: one button that names what it saves. */
function SaveBar({ form, s }: Part) {
  return (
    <div class={`form-actions ${css.entryActions}`}>
      <button class="primary" type="submit" id="entry-submit" disabled={s.saving}>
        {submitLabel(s, form.formDay().day)}
      </button>
    </div>
  );
}
