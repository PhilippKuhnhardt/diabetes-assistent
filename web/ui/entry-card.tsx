// One saved entry as a card (concept 2026-11-18), instead of the old "Eintrag bearbeiten" form.
// Meals, snacks, carbs and corrections show their numbers as tiles (KH with a small certainty
// meter, IE, the meal's factor), what was eaten, the meal marks and a grouped list for time, place,
// dish and note; "Nachbessern" continues the agent chat. Sport has its kind, start, duration, effect
// (standard, own value, none) and effect duration; basal its units. Saving and deleting stay in
// app.tsx (onSave, onDelete), which knows the day and redraws it.

import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AgentSession, AgentView, FpeView, Named, TimelineItem } from "../api.ts";
import type { Num } from "../types.ts";
import type { ChatResult } from "./agent-chat.tsx";
import { chatForEvent } from "./drafts.ts";
import css from "./entry-card.module.css";
import { t } from "./i18n.ts";
import { api, errorText, factorNum, num, sportOptions, toast, UNIT } from "./lib.tsx";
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
import { SportEffectFields, type SportFields, SportShares, sportFields, sportValues } from "./sport.tsx";

const KIND_TITLES: Record<string, string> = Object.fromEntries(
  ["meal", "snack", "carbs", "correction", "exercise", "basal"].map(kind => [kind, t(`card.kinds.${kind}`)]),
);
const fmt = (value: Num, digits = 1) => num(value, digits);
const parse = (text: string | null | undefined) =>
  Number(
    String(text ?? "")
      .replace(",", ".")
      .trim(),
  );
const blank = (value: Num | null | undefined) => (value == null || Number(value) === 0 ? "" : fmt(value));

function Meter({
  level,
  onClick,
}: {
  level: number | null;
  onClick: (event: JSX.TargetedMouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      class="meter"
      data-level={level == null ? "" : CERTAINTY_LEVELS[level]}
      onClick={onClick}
      aria-label={t("card.certaintyChange", {
        level: level == null ? t("card.certaintyUnset") : t(`card.certaintyLevels.${CERTAINTY_LEVELS[level]}`),
      })}
    >
      {[0, 1, 2].map(index => (
        <i key={index} class={level != null && index <= level ? css.on : ""} />
      ))}
    </button>
  );
}

const Row = ({ label, children, hint }: { label: string; children: ComponentChildren; hint?: string }) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: the input comes in as children
  <label class={css.cardRow}>
    <span>{label}</span>
    {children}
    {hint && <small>{hint}</small>}
  </label>
);

/** A saved entry as the card opens it: its timeline row with the clock time and title to show. */
export type CardItem = TimelineItem & { time: string; title?: string };

/** What the card shows and edits, as typed. */
interface CardValues {
  at: string;
  carbs: string;
  insulin: string;
  level: number | null;
  fat: boolean;
  fast: boolean;
  description: string;
  dish: string;
  place: string;
  notes: string;
  session: string | null;
  portion?: number;
  surchargeMode: SurchargeMode;
  fpeLevel: FatLevelKey | null;
  sportKind: string;
  duration: string;
  sportFx: SportFields;
  units: string;
}

/** What the card saves (POST /api/entry/edit without the ids app.tsx adds). */
export type CardSave = Record<string, unknown> & { at: string; notes: string };

function initial(item: CardItem): CardValues {
  const sport = item.kind === "exercise";
  return {
    at: item.time,
    carbs: blank(item.carbs),
    insulin: blank(item.insulin),
    level: item.carbs_certainty ? CERTAINTY_LEVELS.indexOf(item.carbs_certainty) : null,
    fat: Boolean(item.fat_protein),
    fast: Boolean(item.fast),
    description: item.description || "",
    dish: item.dish?.name || "",
    place: item.place ? String(item.place.id) : "",
    notes: item.notes || "",
    session: null,
    // Static or calculated fat/protein surcharge (app/fpe.py); the calculated one needs the agent's estimate.
    surchargeMode: item.surcharge ? "fpe" : "static",
    // Without the agent's estimate: the fat/protein level the server read from the saved entry.
    fpeLevel: item.fpe_level ?? null,
    sportKind: item.sport_kind || "jogging",
    duration: item.duration_minutes ? String(Number(item.duration_minutes)) : "",
    sportFx: sportFields(sport ? item : null),
    units: item.kind === "basal" ? fmt(item.basal_units ?? 0) : "",
  };
}

export function EntryCard({
  item,
  dateLabel,
  factor,
  places,
  dishes,
  sportDefaults,
  agentInfo,
  instant,
  guard,
  onSave,
  onDelete,
  onDose,
  onClose,
}: {
  item: CardItem;
  dateLabel: string;
  factor: number | null;
  places: Named[];
  dishes: Named[];
  sportDefaults: Record<string, { effect?: Num | null; minutes?: Num | null }>;
  agentInfo: AgentView | null;
  instant: (time: string) => string | null;
  guard?: { check: () => boolean };
  onSave: (values: CardSave) => Promise<unknown>;
  onDelete: () => Promise<unknown>;
  onDose: (() => void) | null;
  onClose: () => void;
}) {
  const [v, setV] = useState(() => initial(item));
  // What the card showed when it opened: closing with anything else asks first (user request 2026-11-30,
  // e.g. an estimate taken over from "Nachbessern" but not saved yet).
  const start = useRef(JSON.stringify(initial(item)));
  const [showCertainty, setShowCertainty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [photos, setPhotos] = useState<string[]>([]);
  const [fpe, setFpe] = useState<FpeView | null>(null);
  const set = (patch: Partial<CardValues>) => setV(current => ({ ...current, ...patch }));
  const kind = item.kind;
  const sport = kind === "exercise";
  const basal = kind === "basal";
  const food = !sport && !basal;
  const carbs = parse(v.carbs) || 0;
  const eats = food && carbs > 0;
  const title = item.title || KIND_TITLES[kind] || t("card.entry");
  const changed = () => JSON.stringify(v) !== start.current;
  const mayClose = () => !changed() || window.confirm(t("card.loseConfirm"));
  if (guard) guard.check = mayClose;
  const close = () => {
    if (mayClose()) onClose();
  };

  // Photos of the agent's estimate head the card.
  useEffect(() => {
    if (!food || !item.event_id) return;
    let live = true;
    api<AgentSession>(`/api/agent/session?event_id=${encodeURIComponent(item.event_id)}`)
      .then(data => {
        const found = data.session;
        if (live) setFpe(found?.fpe || null);
        if (live && found?.photos)
          setPhotos(
            Array.from(
              { length: found.photos },
              (_, index) => `/api/agent/photo?session=${encodeURIComponent(found.session_id)}&n=${index}`,
            ),
          );
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  function refine() {
    if (!agentInfo?.available) {
      toast(t("entry.agentMissing"), true);
      return;
    }
    mealChat.open({
      info: agentInfo,
      eventId: item.event_id || null,
      sessionId: v.session || null,
      draftKey: item.event_id ? chatForEvent(item.event_id) : null,
      initialText: v.description,
      previousCarbs: carbs || "",
      context: () => ({ at: instant(v.at), placeId: v.place || null }),
      onApply: (result: ChatResult) => {
        set({
          carbs: String(result.carbs),
          portion: result.portion ?? 1,
          level: CERTAINTY_LEVELS.indexOf(result.certainty),
          fast: result.fast,
          dish: result.estimate.dish?.name || "",
          description: result.estimate.description,
          session: result.session,
        });
        // A new estimate brings new fat and protein: show the calculated surcharge it gives.
        api<AgentSession>(
          `/api/agent/session?session_id=${encodeURIComponent(result.session ?? "")}&portion=${result.portion ?? 1}`,
        )
          .then(data => setFpe(data.session?.fpe || null))
          .catch(() => {});
      },
    });
  }

  async function save(event: JSX.TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    await submit();
  }

  // Saves what the card shows (app.tsx closes the card on success); true when it was saved.
  async function submit() {
    if (busy) return false;
    setBusy(true);
    let saved = false;
    try {
      await onSave({
        at: v.at,
        notes: v.notes,
        ...(sport
          ? {
              sport_kind: v.sportKind,
              duration_minutes: parse(v.duration) || 0,
              // The signed glucose change as shown (− lowers); null: the kind's setting.
              sport_effect_change_mgdl: sportValues(v.sportFx).change,
              sport_minutes: sportValues(v.sportFx).minutes,
            }
          : basal
            ? { units: parse(v.units) || 0 }
            : {
                carbs,
                insulin: parse(v.insulin) || 0,
                carbs_certainty: v.level == null ? (item.carbs_certainty ?? null) : CERTAINTY_LEVELS[v.level],
                fat_protein: v.fat,
                fast: v.fast,
                place_id: v.place || null,
                dish_name: v.dish,
                description: v.description,
                // Any carb entry whose estimate gives a calculated surcharge can switch (meal or snack alike,
                // user request 2026-11-21); otherwise the saved one stays.
                surcharge_mode: fpe ? v.surchargeMode : null,
                // A changed level rewrites the saved surcharge; an untouched one keeps it.
                fpe_level: !fpe && v.fpeLevel && v.fpeLevel !== item.fpe_level ? v.fpeLevel : null,
                agent_session: v.session,
                ...(v.portion != null ? { portion: v.portion } : {}),
              }),
      });
      saved = true;
    } catch (error) {
      toast(errorText(error), true);
    }
    setBusy(false);
    return saved;
  }

  // Insulin now, on top of what this entry has (0 or already injected): changes on the card are saved
  // first, so the dose help counts the carbs as they now are; then the manual entry opens at now.
  async function dose() {
    if (changed()) {
      if (!(await submit())) return;
    } else onClose();
    onDose?.();
  }

  async function remove() {
    if (!armed) {
      setArmed(true);
      return;
    }
    setBusy(true);
    try {
      await onDelete();
    } catch (error) {
      toast(errorText(error), true);
      setArmed(false);
    }
    setBusy(false);
  }

  const defaults = sportDefaults[v.sportKind] || {};
  return (
    <form class={css.entrySheet} onSubmit={save}>
      <div class={`section-head ${css.cardHead}`}>
        <div>
          <h2 id="edit-dialog-title">{title}</h2>
          <span class={css.cardDate}>{dateLabel}</span>
        </div>
        <button type="button" class="quiet" aria-label={t("common.close")} onClick={close}>
          ×
        </button>
      </div>
      <div class={css.cardBody}>
        {photos.length > 0 && (
          <div class={`${css.cardPhotos}${photos.length > 1 ? ` ${css.many}` : ""}`}>
            {photos.map((photo, index) => (
              <img key={photo} src={photo} alt={t("chat.photo", { n: index + 1 })} />
            ))}
          </div>
        )}
        {food && (
          <>
            <div class={`${css.cardTiles}${kind === "meal" ? "" : ` ${css.two}`}`}>
              <label class={css.tile}>
                <small>{t("card.carbs")}</small>
                <span class={css.tileValue}>
                  <input
                    inputmode="decimal"
                    aria-label={t("card.carbsIn")}
                    value={v.carbs}
                    placeholder="0"
                    onInput={event => set({ carbs: event.currentTarget.value })}
                  />
                  <small>g</small>
                </span>
                {eats && (
                  <Meter
                    level={v.level}
                    onClick={event => {
                      event.preventDefault();
                      setShowCertainty(!showCertainty);
                    }}
                  />
                )}
              </label>
              <label class={css.tile}>
                <small>{t("card.insulin")}</small>
                <span class={css.tileValue}>
                  <input
                    inputmode="decimal"
                    aria-label={t("dose.insulinIn", { unit: UNIT.insulin })}
                    value={v.insulin}
                    placeholder="0"
                    onInput={event => set({ insulin: event.currentTarget.value })}
                  />
                  <small>{UNIT.insulin}</small>
                </span>
              </label>
              {kind === "meal" && (
                <div class={css.tile}>
                  <small>{t("card.factor")}</small>
                  <span class={css.tileValue}>
                    <b>{factor == null ? "–" : factorNum(factor)}</b>
                    <small>{UNIT.factor}</small>
                  </span>
                </div>
              )}
            </div>
            {onDose && (
              <div class={css.cardDose}>
                <button type="button" class="chip" disabled={busy} onClick={dose}>
                  {parse(v.insulin) > 0 ? t("card.doseMore") : t("card.doseNow")}
                </button>
                <small>{t("card.doseHint")}</small>
              </div>
            )}
            {eats && showCertainty && (
              <div class={css.cardCertainty}>
                <CertaintySlider level={v.level ?? 1} onChange={level => set({ level })} />
              </div>
            )}
          </>
        )}
        {eats && (
          <div class={css.cardFood}>
            <textarea
              rows={4}
              maxlength={1000}
              placeholder={t("card.whatWasIt")}
              aria-label={t("card.description")}
              value={v.description}
              onInput={event => set({ description: event.currentTarget.value })}
            />
            <div class="entry-chips">
              <FactorChips fast={v.fast} onFast={fast => set({ fast })} />
              <button type="button" class={`chip agent-chip ${css.cardRefine}`} onClick={refine}>
                {t("entry.refine")}
              </button>
            </div>
          </div>
        )}
        {eats && !fpe && v.fpeLevel && <FatLevel value={v.fpeLevel} onChange={fpeLevel => set({ fpeLevel })} />}
        {eats && fpe && (
          <SurchargeChoice
            mode={v.surchargeMode}
            calculated={fpe}
            fat={v.fat}
            staticMgdl={fpe.static_mgdl?.[v.fat ? "fat" : "plain"]}
            onChange={surchargeMode => set({ surchargeMode })}
          />
        )}
        {sport && (
          <>
            <div class={css.cardList}>
              <Row label={t("entry.sportKind")}>
                <select value={v.sportKind} onChange={event => set({ sportKind: event.currentTarget.value })}>
                  {sportOptions(v.sportKind).map(([key, name]) => (
                    <option key={key} value={key}>
                      {name}
                    </option>
                  ))}
                </select>
              </Row>
              <Row label={t("card.start")}>
                <input
                  type="time"
                  step="60"
                  required
                  value={v.at}
                  onInput={event => set({ at: event.currentTarget.value })}
                />
              </Row>
              <Row label={t("window.duration")}>
                <span class="card-number">
                  <input
                    inputmode="numeric"
                    required
                    value={v.duration}
                    onInput={event => set({ duration: event.currentTarget.value })}
                    aria-label={t("card.durationIn")}
                  />
                  <small>min</small>
                </span>
              </Row>
            </div>
            <SportEffectFields fields={v.sportFx} defaults={defaults} onChange={sportFx => set({ sportFx })} />
            {item.sport_shares && <SportShares item={item} />}
          </>
        )}
        {basal && (
          <div class={`${css.cardTiles} ${css.one}`}>
            <label class={css.tile}>
              <small>{t("entryKind.basal")}</small>
              <span class={css.tileValue}>
                <input
                  inputmode="decimal"
                  required
                  aria-label={t("card.basalIn", { unit: UNIT.insulin })}
                  value={v.units}
                  onInput={event => set({ units: event.currentTarget.value })}
                />
                <small>{UNIT.insulin}</small>
              </span>
            </label>
          </div>
        )}
        <div class={css.cardList}>
          {!sport && (
            <Row label={t("card.time")}>
              <input
                type="time"
                step="60"
                required
                value={v.at}
                onInput={event => set({ at: event.currentTarget.value })}
              />
            </Row>
          )}
          {eats && places.length > 0 && (
            <Row label={t("common.place")}>
              <select value={v.place} onChange={event => set({ place: event.currentTarget.value })}>
                <option value="">{t("card.noPlace")}</option>
                {places.map(place => (
                  <option key={place.id} value={String(place.id)}>
                    {place.name}
                  </option>
                ))}
              </select>
            </Row>
          )}
          {eats && (
            <Row label={t("common.dish")}>
              <input
                type="text"
                maxlength={60}
                list="card-dish-options"
                autocomplete="off"
                placeholder={t("card.none")}
                value={v.dish}
                onInput={event => set({ dish: event.currentTarget.value })}
              />
              <datalist id="card-dish-options">
                {dishes.map(dish => (
                  <option key={dish.id} value={dish.name} />
                ))}
              </datalist>
            </Row>
          )}
          <Row label={t("common.note")}>
            <input
              type="text"
              maxlength={500}
              placeholder={t("common.optional")}
              value={v.notes}
              onInput={event => set({ notes: event.currentTarget.value })}
            />
          </Row>
        </div>
        <button
          type="button"
          class={`${css.cardDelete}${armed ? ` ${css.armed}` : ""}`}
          disabled={busy}
          onClick={remove}
        >
          {armed ? t("common.reallyDelete") : t("card.delete")}
        </button>
      </div>
      <div class={css.cardFoot}>
        <button class="primary" type="submit" disabled={busy}>
          {busy ? t("common.saving") : t("common.save")}
        </button>
      </div>
    </form>
  );
}
