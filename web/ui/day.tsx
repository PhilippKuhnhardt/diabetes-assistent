// "Verlauf" (formerly "Tag durchgehen", redesigned 2026-11-23): the place to page through past days and
// the only place a day's data is maintained (page roles, AGENTS.md). A week strip picks the day; each main
// meal is a card with the entries the server grouped under it, its curve and counted window ("Passt"
// checks it, "Zeitraum anpassen" opens the window editor) and exclusion; sport sessions are cards of their
// own (the day's chart, effects and night cards were removed 2026-11-23). Everything shown comes from the day payload
// (/api/day) and the week (/api/days/week); actions post and then reload the day.

import type { ComponentChildren, JSX } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  DayMeal,
  DayPayload,
  EditorReading,
  MealCalculation,
  SportEvent,
  TimelineItem,
  WeekDay,
  WeekView,
  WindowEditor as WindowEditorView,
  WindowPreview,
} from "../api.ts";
import {
  chartEvents,
  chartLayout,
  chartView,
  type EditorState,
  GlucoseChart,
  MealChart,
  mealWindow,
  useWidth,
  windowLimits,
} from "./charts.tsx";
import css from "./day.module.css";
import { t } from "./i18n.ts";
import {
  api,
  dayDate,
  errorText,
  FactorIcons,
  factorNum,
  factorOf,
  gl,
  glNum,
  Icon,
  MINUTE,
  names,
  num,
  post,
  signedChange,
  sportChange,
  sportNames,
  timeOnly,
  toast,
  trendSymbol,
  UNIT,
} from "./lib.tsx";
import { signedMgdl, sportSummary } from "./sport.tsx";

const entryLabels: Record<string, string> = Object.fromEntries(
  ["finger", "basal", "meal", "snack", "carbs", "correction", "exercise", "other"].map(kind => [
    kind,
    t(`entryKind.${kind}`),
  ]),
);

export function entryLabel(item: TimelineItem, data: DayPayload): string {
  if (item.kind === "exercise") return (item.sport_kind && sportNames[item.sport_kind]) || t("sport.sport");
  const meal = item.kind === "meal" ? data.meals.find(row => row.source_id === item.id) : null;
  return meal ? names[meal.meal] : entryLabels[item.kind];
}

export const dayTypeSources: Record<string, string> = {
  weekday: t("dayType.sources.weekday"),
  vacation: t("dayType.sources.vacation"),
  manual: t("dayType.sources.manual"),
};

// Local midnight to midnight of the shown day as the server counts it (travel days are shorter or longer).
export function dayBounds(data: DayPayload | null | undefined, day: string): { dayStart: number; dayEnd: number } {
  if (data?.day === day && data.day_start && data.day_end) {
    return { dayStart: new Date(data.day_start).getTime(), dayEnd: new Date(data.day_end).getTime() };
  }
  const dayStart = new Date(`${day}T00:00:00`).getTime();
  const next = new Date(dayStart + 36 * 60 * MINUTE);
  return { dayStart, dayEnd: new Date(`${next.toLocaleDateString("sv-SE")}T00:00:00`).getTime() };
}

// Runs an action from a button: the button waits, errors become a toast.
async function act(event: JSX.TargetedMouseEvent<HTMLButtonElement>, action: () => Promise<unknown>): Promise<void> {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    toast(errorText(error), true);
  } finally {
    button.disabled = false;
  }
}

// ---- Verlauf: a week strip to pick the day, then the day's meals as
// cards with their curve and counted window ("Passt" checks it, "Zeitraum anpassen" opens the editor),
// sport sessions as cards of their own between them.

const sumOf = (items: TimelineItem[], key: "carbs" | "insulin") =>
  items.reduce((sum, item) => sum + (Number(item[key]) || 0), 0);

// What a meal is called beyond its kind: the dish, else the description of its own entry. Often long, so
// the card clamps it to two lines and the entry list below shows each in full.
function mealName(meal: DayMeal, items: TimelineItem[]): string {
  const own = items.find(item => item.id === meal.source_id) || items[0];
  return meal.dish?.name || own?.dish?.name || own?.description || "";
}

// One entry inside a meal or loose in the day: tap opens its card; a blood glucose reading can only be deleted.
/** What the day's cards need from the page: the day, reload, editing entries and opening the window editor. */
interface DayContext {
  day: string;
  reload: () => Promise<unknown>;
  onEdit: (id: string) => void;
  onAnalysisChanged: () => void;
  openEditor: (meal: DayMeal) => void;
  sessions: Set<string>;
}

function EntryRow({ item, data, ctx }: { item: TimelineItem; data: DayPayload; ctx: DayContext }) {
  const label = entryLabel(item, data);
  const amounts = [
    Number(item.carbs) ? `${num(item.carbs ?? 0)} g` : "",
    Number(item.insulin) ? `${num(item.insulin ?? 0)} ${UNIT.insulin}` : "",
    item.kind === "basal"
      ? `${num(item.basal_units ?? 0)} ${UNIT.insulin}${item.nightscout_synced ? "" : ` · ${t("history.localOnly")}`}`
      : "",
    item.kind === "finger" && item.glucose_mgdl != null ? gl(item.glucose_mgdl, 0) : "",
  ]
    .filter(Boolean)
    .join(" + ");
  const detail = item.description || item.notes || "";
  if (item.kind === "finger") {
    const remove = (event: JSX.TargetedMouseEvent<HTMLButtonElement>) => {
      if (!window.confirm(t("history.confirmFingerDelete", { time: timeOnly(item.at) }))) return;
      return act(event, async () => {
        await post("/api/treatment/delete", { id: item.id, day: ctx.day });
        toast(t("common.deletedFromNightscout"));
        await ctx.reload();
      });
    };
    return (
      <li class="history-entry">
        <div class={`${css.historyEntryRow} ${css.withAction}`}>
          <time>{timeOnly(item.at)}</time>
          <b>{label}</b>
          <span>{amounts}</span>
          <button
            type="button"
            class="delete-treatment quiet"
            aria-label={t("history.deleteFinger", { time: timeOnly(item.at) })}
            onClick={remove}
          >
            {t("common.delete")}
          </button>
        </div>
      </li>
    );
  }
  const editable = item.kind !== "other";
  return (
    <li class="history-entry">
      <button
        type="button"
        class={`${css.historyEntryRow} edit-entry`}
        data-id={item.id}
        disabled={!editable}
        aria-label={t(editable ? "common.editAt" : "common.itemAt", { label, time: timeOnly(item.at) })}
        onClick={() => ctx.onEdit(item.id)}
      >
        <time>{timeOnly(item.at)}</time>
        <b>
          {label}
          <FactorIcons marks={item} />
        </b>
        <span>{amounts}</span>
        {detail && <small>{detail}</small>}
      </button>
    </li>
  );
}

function Calculation({ result }: { result: MealCalculation | undefined }) {
  if (!result || !("start" in result)) return <p class="hint">{result?.reason || t("history.noCalculation")}</p>;
  const parts = [
    t("history.carbsInWindow", { grams: num(result.carbs_total) }),
    `${num(result.rapid_units_in_window, 2)} ${UNIT.insulin}`,
    result.delta_mgdl != null ? `ΔG ${signedChange(result.delta_mgdl, 0)}` : "",
    Number(result.sport_effect_mgdl)
      ? `${t("sport.sport")} ${signedChange(sportChange(result.sport_effect_mgdl), 0)}`
      : "",
    result.basal_drift_applied && Math.abs(Number(result.basal_drift_mgdl)) >= 1
      ? t("history.basalDrift", { mgdl: signedChange(result.basal_drift_mgdl, 0) })
      : "",
    Number(result.prior_insulin_effect_mgdl) >= 1
      ? t("history.priorInsulin", { mgdl: glNum(result.prior_insulin_effect_mgdl, 0) })
      : "",
  ].filter(Boolean);
  return (
    <p class={css.historyCalc}>
      {parts.join(" · ")}
      {result.reason && (
        <>
          <br />
          {result.reason}
        </>
      )}
    </p>
  );
}

// A session acting on this meal: its share and where it comes from; a tap opens the session.
function SportChip({ event, ctx }: { event: SportEvent; ctx: DayContext }) {
  const text =
    t("sport.sport") +
    " " +
    signedMgdl(sportChange(event.effect_mgdl)) +
    " · " +
    ((event.kind && sportNames[event.kind]) || t("sport.sport")) +
    " " +
    (event.previous_day ? t("history.previousDay") : timeOnly(event.at));
  const own = ctx.sessions.has(event.id);
  return own ? (
    <button type="button" class={`chip ${css.sportChip}`} onClick={() => ctx.onEdit(event.id)}>
      {text}
    </button>
  ) : (
    <span class={`chip ${css.sportChip}`}>{text}</span>
  );
}

function MealCard({
  meal,
  items,
  data,
  ctx,
}: {
  meal: DayMeal;
  items: TimelineItem[];
  data: DayPayload;
  ctx: DayContext;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const range = mealWindow(meal);
  const calc = meal.calculation;
  const review = meal.review;
  const factor = factorOf(calc);
  const entries = items.filter(item => item.kind !== "exercise");
  const running = !review.checkable;
  const task = review.open.length > 0 && !review.checked && !meal.excluded;
  const name = mealName(meal, entries);
  const hasCurve = data.entries.some(point => {
    const t = new Date(point.at).getTime();
    return t >= range.start - 30 * MINUTE && t <= range.end + 30 * MINUTE;
  });
  // "Passt" and "Ausklammern" are the two answers to a finished meal; once one is given, its state button
  // takes both places and a tap takes the answer back.
  const choosing = review.checkable && !review.checked && !meal.excluded && review.excludable;
  async function send(path: string, body: Record<string, unknown>) {
    setSaving(true);
    try {
      await post(path, { meal_id: meal.id, day: ctx.day, ...body });
      await ctx.reload();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setSaving(false);
    }
  }
  const check = () => send("/api/analysis/window-check", { checked: !review.checked });
  const exclude = () => send("/api/analysis/exclusion", { excluded: !meal.excluded });
  const listId = `meal-entries-${meal.id}`;
  return (
    <article
      class={
        css.historyMeal +
        (task ? ` ${css.needsCheck}` : "") +
        (review.checked ? ` ${css.isChecked}` : "") +
        (meal.excluded ? ` ${css.isExcluded}` : "")
      }
      id={`meal-${meal.id}`}
    >
      <div class={css.historyMealHead}>
        <div class="history-meal-title">
          <b class={css.mealType}>{names[meal.meal]}</b>
          <time>{timeOnly(meal.at)}</time>
          <FactorIcons marks={meal.quality} />
        </div>
        <span class={`${css.historyFactor}${factor == null ? ` ${css.isMissing}` : ""}`}>
          {factor != null ? (
            <>
              {factorNum(factor)} <small>{UNIT.factor}</small>
            </>
          ) : running ? (
            <small>{t("history.running")}</small>
          ) : (
            "—"
          )}
        </span>
        {name && (
          <p class={css.historyMealName} title={name}>
            {name}
          </p>
        )}
      </div>
      <div class={css.historyMealMeta}>
        <span>
          {t("history.mealTotals", {
            grams: num(sumOf(entries, "carbs"), 0),
            units: num(sumOf(entries, "insulin"), 1),
            unit: UNIT.insulin,
          })}
        </span>
        <span class={css.dayMealWindow}>
          {`${timeOnly(range.start)}–${timeOnly(range.end)}${range.manual ? ` · ${t("history.manual")}` : ""}`}
        </span>
        {meal.sport.events.map(event => (
          <SportChip key={event.id} event={event} ctx={ctx} />
        ))}
        {meal.vacation && (
          <span class={css.historyMealFlag} title={t("history.vacationTitle")}>
            {t("history.vacation")}
          </span>
        )}
      </div>
      {task && <p class={css.historyTask}>{t("history.task", { reason: calc.reason || t("history.noFactor") })}</p>}
      {hasCurve ? (
        <div class={`${css.mealChart} ${css.historyChart}`}>
          <MealChart meal={meal} data={data} compact />
        </div>
      ) : (
        <p class="hint">{t("history.noCurve")}</p>
      )}
      <div
        class={`${css.historyActions}${choosing ? ` ${css.hasChoice}` : ""}${meal.excluded ? ` ${css.isExcluded}` : ""}`}
      >
        {meal.excluded ? (
          <button
            type="button"
            class={`${css.windowCheck} ${css.isExcluded}`}
            aria-pressed="true"
            title={t("exclude.include")}
            disabled={saving}
            onClick={exclude}
          >
            {t("exclude.excluded")}
          </button>
        ) : (
          review.checkable && (
            <button
              type="button"
              class={`${css.windowCheck}${review.checked ? ` ${css.isChecked}` : " primary"}`}
              aria-pressed={Boolean(review.checked)}
              disabled={saving}
              onClick={check}
            >
              {review.checked ? (
                <>
                  <Icon name="check" /> {t("history.checked")}
                </>
              ) : (
                t("history.fits")
              )}
            </button>
          )
        )}
        {choosing && (
          <button type="button" aria-pressed="false" title={t("exclude.exclude")} disabled={saving} onClick={exclude}>
            {t("history.exclude")}
          </button>
        )}
        {hasCurve && (
          <button
            type="button"
            class="open-window-editor"
            aria-label={t("window.adjust")}
            onClick={() => ctx.openEditor(meal)}
          >
            {t("window.short")}
            <span class={css.wideOnly}>{t("window.shortRest")}</span>
          </button>
        )}
        <button
          type="button"
          class={css.historyMoreEntries}
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(!open)}
        >
          {t("history.entriesCount", { count: entries.length })}
        </button>
      </div>
      <div id={listId} class={css.historyMealDetails} hidden={!open}>
        <ul class={css.historyEntries}>
          {entries.map(item => (
            <EntryRow key={item.id} item={item} data={data} ctx={ctx} />
          ))}
        </ul>
        <Calculation result={calc} />
        {meal.notes && <p class={css.mealNote}>{meal.notes}</p>}
      </div>
    </article>
  );
}

// A sport session between the meals: what it does and which meals it reaches; a tap opens its card,
// the same one "Heute" opens (web/ui/sport.tsx).
function SportCard({ item, ctx }: { item: TimelineItem; ctx: DayContext }) {
  const summary = sportSummary(item);
  return (
    <button
      type="button"
      class={`${css.historySport} edit-entry`}
      data-id={item.id}
      onClick={() => ctx.onEdit(item.id)}
      aria-label={t("common.openAt", { label: summary.title, time: timeOnly(item.at) })}
    >
      <time>{timeOnly(item.at)}</time>
      <b>{summary.title}</b>
      <span class={css.historySportEffect}>{summary.effect}</span>
      {summary.parts.length > 0 && (
        <span class={css.historySportParts}>
          {summary.parts.map(part => (
            <span key={part.key} class={part.rest ? "is-rest" : ""}>
              {part.text}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

// The day's entries grouped as the server does it (`meal_id`, day_view.block_meal_id): each main meal with
// its own entry, snacks, corrections and sport in its window; `rest` holds what belongs to no meal.
/** A main meal with the entries the server grouped under it. */
export interface MealBlock {
  meal: DayMeal;
  items: TimelineItem[];
}

export function mealBlocks(data: DayPayload): { blocks: MealBlock[]; rest: TimelineItem[] } {
  const blocks = new Map<string, MealBlock>(data.meals.map(meal => [meal.id, { meal, items: [] }]));
  const rest: TimelineItem[] = [];
  for (const item of data.timeline) {
    const block = item.meal_id ? blocks.get(item.meal_id) : undefined;
    if (block) block.items.push(item);
    else rest.push(item);
  }
  return { blocks: [...blocks.values()], rest };
}

// One chronological list: meal cards, sport cards and the entries that belong to no meal.
/** A row of the day list: a meal, a sport session or a run of entries that belong to no meal. */
type DayRow =
  | { t: number; block: MealBlock; sport?: undefined; item?: undefined }
  | { t: number; sport: TimelineItem; block?: undefined; item?: undefined }
  | { t: number; item: TimelineItem; block?: undefined; sport?: undefined };
type ListRow =
  | Exclude<DayRow, { item: TimelineItem }>
  | { items: TimelineItem[]; block?: undefined; sport?: undefined };

function DayList({ data, ctx }: { data: DayPayload; ctx: DayContext }) {
  if (!data.timeline.length && !data.meals.length) return <div class="empty">{t("history.noEntries")}</div>;
  const { blocks, rest } = mealBlocks(data);
  const sessions = data.timeline.filter(item => item.kind === "exercise");
  const loose = rest.filter(item => item.kind !== "exercise");
  const rows: DayRow[] = [
    ...blocks.map(block => ({ t: new Date(block.meal.at).getTime(), block })),
    ...sessions.map(item => ({ t: new Date(item.at).getTime(), sport: item })),
    ...loose.map(item => ({ t: new Date(item.at).getTime(), item })),
  ].sort((a, b) => a.t - b.t);
  // Entries outside meals that follow each other are one small list.
  const out: ListRow[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (row.item && last && "items" in last) last.items.push(row.item);
    else out.push(row.item ? { items: [row.item] } : row);
  }
  return out.map(row =>
    row.block ? (
      <MealCard key={`meal-${row.block.meal.id}`} meal={row.block.meal} items={row.block.items} data={data} ctx={ctx} />
    ) : row.sport ? (
      <SportCard key={row.sport.id} item={row.sport} ctx={ctx} />
    ) : (
      <ul key={`loose-${row.items[0].id}`} class={`${css.historyLoose} ${css.historyEntries}`}>
        {row.items.map(item => (
          <EntryRow key={item.id} item={item} data={data} ctx={ctx} />
        ))}
      </ul>
    ),
  );
}

// Work or free day for the breakfast factor; the entry form asks it before breakfast, Verlauf any time.
// `data` names the buttons' data attribute (data-<data>=work|free), `hint` the source of the current value.
export type DayTypeKey = "work" | "free";

export function DayTypeSwitch({
  value,
  onChoose,
  disabled,
  label,
  data,
  hint,
  hintId,
  extra = "",
}: {
  value: DayTypeKey | null | undefined;
  onChoose: (value: DayTypeKey) => void;
  disabled?: boolean;
  label: string;
  data: string;
  hint?: string | null;
  hintId?: string;
  extra?: string;
}) {
  return (
    <>
      <div class="entry-switch" role="group" aria-label={label}>
        {(
          [
            ["work", t("dayType.workDay")],
            ["free", t("dayType.freeDay")],
          ] as const
        ).map(([key, text]) => (
          <button
            key={key}
            type="button"
            class={css.dayTypeOption}
            {...{ [`data-${data}`]: key }}
            aria-pressed={value === key}
            disabled={disabled}
            onClick={() => onChoose(key)}
          >
            {text}
          </button>
        ))}
      </div>
      {hintId && (
        <p id={hintId} class="hint">
          {((hint && dayTypeSources[hint]) || "") + extra}
        </p>
      )}
    </>
  );
}

// The day's work/free switch in Verlauf's day head: short, the source as a tooltip.
function HistoryDayType({ data, day, reload }: { data: DayPayload; day: string; reload: () => Promise<unknown> }) {
  const [saving, setSaving] = useState(false);
  if (!data.day_type) return null;
  async function choose(value: DayTypeKey) {
    if (value === data.day_type) return;
    setSaving(true);
    try {
      await post("/api/analysis/day-type", { day, day_type: value });
      await reload();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setSaving(false);
    }
  }
  const title =
    (dayTypeSources[data.day_type_source] || "") +
    (data.vacation && data.day_type_source !== "vacation" ? ` · ${t("dayType.vacationDay")}` : "");
  return (
    <div id="review-day-type" class={css.historyDayType} role="group" aria-label={t("dayType.label")} title={title}>
      {(
        [
          ["work", t("dayType.work")],
          ["free", t("dayType.free")],
        ] as const
      ).map(([key, text]) => (
        <button
          key={key}
          type="button"
          class={css.dayTypeOption}
          data-review-day-type={key}
          aria-pressed={data.day_type === key}
          disabled={saving}
          onClick={() => choose(key)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

// Monday to Sunday of the shown day (GET /api/days/week): a dot per day (green: every meal checked,
// amber: a task open, grey: still to check) and its day type. Arrows move a week.
const plusDays = (date: string, days: number): string =>
  new Date(new Date(`${date}T12:00:00`).getTime() + days * 24 * 60 * MINUTE).toLocaleDateString("sv-SE");
// Monday of a date's week, the key of a week in the strip.
const weekOf = (date: string): string => plusDays(date, -((new Date(`${date}T12:00:00`).getDay() + 6) % 7));

function WeekDays({ rows, day, onDay }: { rows: WeekDay[] | undefined; day: string; onDay: (day: string) => void }) {
  if (!rows)
    return (
      <div class={css.weekDays} aria-hidden="true">
        {Array.from({ length: 7 }, (_, i) => (
          <span key={i} class={`${css.weekDay} ${css.isEmpty}`} />
        ))}
      </div>
    );
  return (
    <div class={css.weekDays} role="group" aria-label={t("week.pickDay")}>
      {rows.map(row => {
        const state = row.future || !row.meals ? "none" : row.done ? "done" : row.tasks ? "open" : "todo";
        const label =
          dayDate(row.day, { weekday: "long", day: "numeric", month: "long" }) +
          (state === "none" ? "" : `, ${t(`week.states.${state}`)}`);
        return (
          <button
            type="button"
            key={row.day}
            class={css.weekDay}
            data-day={row.day}
            data-state={state}
            aria-current={row.day === day ? "date" : undefined}
            aria-label={label}
            disabled={row.future}
            onClick={() => onDay(row.day)}
          >
            <span>{dayDate(row.day, { weekday: "short" }).replace(".", "")}</span>
            <b>{Number(row.day.slice(8))}</b>
            <i class={css.weekDot} aria-hidden="true" />
            <em>
              {row.future || !row.day_type ? "" : row.day_type === "free" ? t("dayType.free") : t("week.workShort")}
            </em>
          </button>
        );
      })}
    </div>
  );
}

// The weeks as one row that follows the finger and snaps to a week: the shown week
// sits between the week before and after (none after the current week), each drawn from /api/days/week; when
// the row comes to rest on a neighbour, that week is shown and the row is re-centred on it.
function WeekStrip({
  day,
  today,
  data,
  onDay,
}: {
  day: string;
  today: string;
  data: DayPayload | null;
  onDay: (day: string) => void;
}) {
  const [weeks, setWeeks] = useState<Record<string, WeekView>>({});
  const current = weekOf(day);
  const atToday = current === weekOf(today);
  const keys = [plusDays(current, -7), current, ...(atToday ? [] : [plusDays(current, 7)])];
  const index = 1;
  useEffect(() => {
    let live = true;
    // The shown week afresh with each loaded day, its neighbours once, so a swipe lands on a drawn week.
    for (const key of keys) {
      if (key !== current && weeks[key]) continue;
      api<WeekView>(`/api/days/week?date=${encodeURIComponent(key)}`)
        .then(result => live && setWeeks(all => ({ ...all, [key]: result })))
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [day, data]);
  const shift = (days: number) => {
    const next = plusDays(day, days);
    onDay(next > today ? today : next);
  };
  const track = useRef<HTMLDivElement>(null);
  const settle = useRef(0);
  useLayoutEffect(() => {
    const el = track.current;
    if (el) el.scrollLeft = index * el.clientWidth;
  }, [current, atToday]);
  useEffect(() => () => clearTimeout(settle.current), []);
  const onScroll = () => {
    clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      const el = track.current;
      if (!el?.clientWidth) return;
      const at = el.scrollLeft / el.clientWidth,
        snapped = Math.round(at);
      if (Math.abs(at - snapped) > 0.02 || snapped === index) return;
      shift((snapped - index) * 7);
    }, 120);
  };
  return (
    <div class={css.weekStrip}>
      <div class={css.weekHead}>
        <button type="button" class="quiet week-prev" aria-label={t("week.previous")} onClick={() => shift(-7)}>
          ‹
        </button>
        <span>{weeks[current] ? t("week.number", { week: weeks[current].week }) : ""}</span>
        <button
          type="button"
          class="quiet week-next"
          aria-label={t("week.next")}
          disabled={atToday}
          onClick={() => shift(7)}
        >
          ›
        </button>
      </div>
      <div class={css.weekTrack} ref={track} onScroll={onScroll}>
        {keys.map(key => (
          <div
            key={key}
            class={`${css.weekPanel}${key === current ? " is-current" : ""}`}
            inert={key !== current}
            aria-hidden={key === current ? undefined : true}
          >
            <WeekDays rows={weeks[key]?.days} day={day} onDay={onDay} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- Window editor: the counted window of one meal, moved by dragging, tapping or nudging. ----
const SNAP_PIXELS = 16;
const readingValue = (reading: { value: string | null } | null | undefined): number | null =>
  reading?.value != null ? Number(reading.value) : null;

type Handle = "start" | "end";
type Snap = { t: number; label: string };
/** The editor's state: both handles, the one being moved and where each snapped. */
interface EditorWindow {
  start: number;
  end: number;
  active: Handle;
  snapped: Partial<Record<Handle, Snap | null>>;
}

function WindowEditor({
  meal,
  readings,
  data,
  day,
  onClose,
  onSaved,
}: {
  meal: DayMeal;
  readings: Map<number, EditorReading>;
  data: DayPayload;
  day: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const chart = useRef<HTMLDivElement | null>(null);
  const base = useMemo(() => mealWindow(meal), [meal]);
  const limits = windowLimits(data);
  const events = useMemo(() => chartEvents(data.treatments), [data]);
  const [ed, setEd] = useState<EditorWindow>({ start: base.start, end: base.end, active: "end", snapped: {} });
  const [view, setView] = useState(() => chartView(base, limits));
  const [summary, setSummary] = useState<WindowPreview | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [ref, measured] = useWidth();
  const drag = useRef<{ handle: Handle; pointerId: number } | null>(null),
    tap = useRef<{ x: number; y: number } | null>(null);
  const layout = chartLayout(measured - 12);
  // A handle clamped to a limit can sit between minutes; it reads the minute it is in.
  const reading = (t: number): EditorReading | null =>
    readings.get(t) || readings.get(Math.floor(t / MINUTE) * MINUTE) || null;
  const range = { ...base, start: ed.start, end: ed.end };

  useEffect(() => {
    dialog.current?.showModal();
    // iOS Safari may still scroll during a handle drag without a non-passive touch listener.
    const stop = (event: TouchEvent) => {
      if (drag.current) event.preventDefault();
    };
    const node = chart.current;
    node?.addEventListener("touchmove", stop, { passive: false });
    return () => node?.removeEventListener("touchmove", stop);
  }, []);

  // The server counts the candidate window (same rule as the factor); the editor asks after each move.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const result = await post<WindowPreview>("/api/analysis/window/preview", {
          meal_id: meal.id,
          day,
          start: new Date(ed.start).toISOString(),
          end: new Date(ed.end).toISOString(),
        });
        if (live) setSummary(result);
      } catch (error) {
        toast(errorText(error), true);
      }
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ed.start, ed.end]);

  const minEnd = (start: number) => Math.max(start, base.mealAt) + limits.min;
  const bounds = (handle: Handle, state: EditorWindow) =>
    handle === "start"
      ? { min: Math.max(base.mealAt - limits.lead, view.from), max: base.mealAt + limits.lag }
      : { min: minEnd(state.start), max: Math.min(state.start + limits.max, view.to) };
  const snapTargets = (): Snap[] => {
    const targets: Snap[] = [
      { t: base.autoStart, label: t("window.defaultStart") },
      { t: base.autoEnd, label: t("window.defaultEnd") },
    ];
    for (const event of events) {
      if (event.kind === "insulin") targets.push({ t: event.t, label: `${num(event.amount, 1)} ${UNIT.insulin}` });
      if (event.kind === "carbs")
        targets.push({ t: event.t, label: t("window.carbs", { grams: num(event.amount, 0) }) });
      if (event.kind === "sport")
        targets.push(
          { t: event.t, label: t("window.sportStart", { label: event.label }) },
          { t: event.end, label: t("window.sportEnd", { label: event.label }) },
        );
    }
    return targets;
  };
  function place(state: EditorWindow, handle: Handle, raw: number, snapTolerance = 0): EditorWindow {
    const { min, max } = bounds(handle, state);
    const clamp = (value: number) => Math.min(max, Math.max(min, value));
    let t = clamp(raw);
    let snapped: Snap | null = null;
    if (snapTolerance) {
      for (const target of snapTargets()) {
        const distance = Math.abs(target.t - t);
        if (
          target.t >= min &&
          target.t <= max &&
          distance <= snapTolerance &&
          (!snapped || distance < Math.abs(snapped.t - t))
        )
          snapped = target;
      }
    }
    t = snapped ? snapped.t : clamp(Math.round(t / MINUTE) * MINUTE);
    if (snapped && state.snapped[handle]?.t !== snapped.t) navigator.vibrate?.(8);
    const next = { ...state, [handle]: t, snapped: { ...state.snapped, [handle]: snapped } };
    if (handle === "start") next.end = Math.min(Math.max(next.end, minEnd(next.start)), next.start + limits.max);
    return next;
  }
  const settle = (next: EditorWindow) => {
    setEd(next);
    setView(chartView({ ...base, start: next.start, end: next.end }, limits));
  };

  function pointerTime(event: PointerEvent): { t: number; msPerPixel: number } {
    const rect = chart.current?.querySelector("svg")?.getBoundingClientRect();
    if (!rect) return { t: ed[ed.active], msPerPixel: 1 };
    const unitsPerPixel = layout.width / rect.width;
    const x = (event.clientX - rect.left) * unitsPerPixel;
    const msPerUnit = (view.to - view.from) / (layout.right - layout.left);
    return { t: view.from + (x - layout.left) * msPerUnit, msPerPixel: msPerUnit * unitsPerPixel };
  }
  const handleOf = (target: EventTarget | null): Handle | undefined => {
    const name = target instanceof Element ? target.closest<SVGElement>("[data-handle]")?.dataset.handle : undefined;
    return name === "start" || name === "end" ? name : undefined;
  };
  function onPointerDown(event: JSX.TargetedPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (!chart.current?.querySelector("svg")) return;
    const { t, msPerPixel } = pointerTime(event);
    let handle = handleOf(event.target);
    if (!handle) {
      const distance = (name: Handle) => Math.abs(ed[name] - t) / msPerPixel;
      const nearest = distance("start") <= distance("end") ? "start" : "end";
      if (distance(nearest) <= 28) handle = nearest;
    }
    if (!handle) {
      tap.current = { x: event.clientX, y: event.clientY };
      return;
    }
    event.preventDefault();
    const chosen = handle;
    drag.current = { handle: chosen, pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    setEd(state => ({ ...state, active: chosen }));
  }
  function onPointerMove(event: JSX.TargetedPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    event.preventDefault();
    const { t, msPerPixel } = pointerTime(event);
    setEd(state => place(state, current.handle, t, SNAP_PIXELS * msPerPixel));
  }
  function onPointerUp(event: JSX.TargetedPointerEvent<HTMLDivElement>) {
    if (drag.current) {
      drag.current = null;
      setDragging(false);
      settle(ed);
      return;
    }
    const start = tap.current;
    tap.current = null;
    if (event.type !== "pointerup" || !start || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8)
      return;
    // A tap moves the selected handle, which works well on small touch screens.
    const { t, msPerPixel } = pointerTime(event);
    settle(place(ed, ed.active, t, SNAP_PIXELS * msPerPixel));
  }
  const nudge = (handle: Handle, minutes: number) => {
    const next = place(ed, handle, ed[handle] + minutes * MINUTE);
    settle({ ...next, active: handle, snapped: { ...next.snapped, [handle]: null } });
  };
  function onKeyDown(event: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    const handle = handleOf(event.target);
    if (!handle || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    nudge(handle, (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 5 : 1));
  }

  const isDefault = ed.start === base.autoStart && ed.end === base.autoEnd;
  const g0 = readingValue(reading(ed.start)),
    g1 = readingValue(reading(ed.end));
  async function save(reset = false) {
    if (!reset && !isDefault && (g0 == null || g1 == null)) {
      toast(t("window.needsCgm"), true);
      return;
    }
    setSaving(true);
    try {
      const body =
        reset || isDefault
          ? { meal_id: meal.id, day, reset: true }
          : { meal_id: meal.id, day, start: new Date(ed.start).toISOString(), end: new Date(ed.end).toISOString() };
      await post("/api/analysis/window", body);
      dialog.current?.close();
      toast("reset" in body ? t("window.resetDone") : t("window.saved"));
      await onSaved();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setSaving(false);
    }
  }

  const active = reading(ed[ed.active]);
  const activeValue = readingValue(active);
  const minutes = Math.round((ed.end - ed.start) / MINUTE);
  const changed = ed.start !== base.start || ed.end !== base.end;
  const Cell = ({ label, value, detail }: { label: ComponentChildren; value: ComponentChildren; detail?: string }) => (
    <div>
      <span>{label}</span>
      <strong>{value}</strong>
      {detail && <small>{detail}</small>}
    </div>
  );
  return (
    <dialog id="window-dialog" ref={dialog} aria-labelledby="window-dialog-title" onClose={onClose}>
      <div class="section-head">
        <div>
          <span id="window-meal-type" class={css.mealType}>
            {names[meal.meal] +
              " · " +
              t("common.clock", { time: timeOnly(meal.at) }) +
              " · " +
              t("window.carbs", { grams: num(meal.carbs) })}
          </span>
          <h2 id="window-dialog-title">{t("window.adjust")}</h2>
        </div>
        <button
          id="close-window"
          type="button"
          class="quiet"
          aria-label={t("common.close")}
          onClick={() => dialog.current?.close()}
        >
          ×
        </button>
      </div>
      <div id="window-readout" class={css.windowReadout} data-tone={active?.tone || "none"} aria-live="polite">
        <span class={css.readoutLabel}>
          {(ed.active === "start" ? t("window.start") : t("window.end")) +
            " · " +
            t("common.clock", { time: timeOnly(ed[ed.active]) })}
          {ed.snapped[ed.active] && ` · ${t("window.snapped", { label: ed.snapped[ed.active]?.label })}`}
        </span>
        <span class={css.readoutValue}>
          <strong>{activeValue == null ? "—" : glNum(activeValue, 0)}</strong>
          <span class={css.readoutTrend}>{activeValue == null ? "" : trendSymbol(active?.trend)}</span>
          <small>{UNIT.glucose}</small>
        </span>
      </div>
      <div class={css.windowHandleSwitch} role="group" aria-label={t("window.pickHandle")}>
        {(
          [
            ["start", t("window.start")],
            ["end", t("window.end")],
          ] as const
        ).map(([handle, label]) => (
          <button
            key={handle}
            type="button"
            data-window-handle={handle}
            aria-pressed={ed.active === handle}
            onClick={() => setEd(state => ({ ...state, active: handle }))}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        id="window-chart"
        // The handles inside are the sliders; the chart takes their drags and keys.
        role="group"
        aria-label={t("window.chart")}
        class={`window-chart${dragging ? " is-dragging" : ""}`}
        ref={node => {
          chart.current = node;
          ref.current = node;
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      >
        {measured > 0 && (
          <GlucoseChart
            layout={layout}
            range={range}
            view={view}
            entries={data.entries}
            treatments={data.treatments}
            bands={data.target_bands}
            editor={{ reading, active: ed.active, snapped: ed.snapped } satisfies EditorState}
          />
        )}
      </div>
      <div class={css.windowNudge} role="group" aria-label={t("window.nudge")}>
        {[-5, -1, 1, 5].map(minutes => (
          <button key={minutes} type="button" data-nudge={minutes} onClick={() => nudge(ed.active, minutes)}>
            {minutes > 0 ? `+${minutes}` : `−${-minutes}`} min
          </button>
        ))}
      </div>
      <div id="window-summary" class="window-summary" aria-live="polite">
        <div class={css.windowFacts}>
          <Cell
            label={t("window.start")}
            value={timeOnly(ed.start)}
            detail={g0 == null ? t("window.noCgm") : gl(g0, 0)}
          />
          <Cell
            label={
              <>
                {t("window.end")} <small>{t("window.exclusive")}</small>
              </>
            }
            value={timeOnly(ed.end)}
            detail={g1 == null ? t("window.noCgm") : gl(g1, 0)}
          />
          <Cell label="ΔG" value={g0 == null || g1 == null ? "—" : signedChange(g1 - g0, 0)} />
          <Cell
            label={t("window.duration")}
            value={`${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`}
          />
          <Cell label={t("window.carbsInWindow")} value={summary ? `${num(summary.carbs_g, 0)} g` : "…"} />
          <Cell
            label={t("window.rapidInsulin")}
            value={summary ? `${num(summary.rapid_units, 1)} ${UNIT.insulin}` : "…"}
          />
        </div>
        <p class={css.windowState}>
          {isDefault ? t("window.automatic") : t("window.manual")}
          {changed && (
            <>
              {" "}
              · <b>{t("window.unsaved")}</b>
            </>
          )}
          {(g0 == null || g1 == null) && (
            <>
              {" "}
              · <span class={css.windowWarning}>{t("window.needsCgm")}</span>
            </>
          )}
        </p>
      </div>
      <div class="form-actions">
        <button id="save-window" class="primary" type="button" disabled={saving} onClick={() => save()}>
          {t("window.save")}
        </button>
        <button
          id="default-window"
          type="button"
          class="quiet"
          onClick={() => settle({ ...ed, start: base.autoStart, end: base.autoEnd, snapped: {} })}
        >
          {t("window.default")}
        </button>
        <button id="cancel-window" type="button" class="quiet" onClick={() => dialog.current?.close()}>
          {t("common.cancel")}
        </button>
      </div>
    </dialog>
  );
}

// The Verlauf page. `status` is "loading" while the day is fetched, "error" when it failed.
export function DayReview({
  data,
  day,
  today,
  status,
  reload,
  onEdit,
  onAnalysisChanged,
  onDay,
}: {
  data: DayPayload | null;
  day: string;
  today: string;
  status: "loading" | "error" | "ready";
  reload: () => Promise<unknown>;
  onEdit: (id: string) => void;
  onAnalysisChanged: () => void;
  onDay: (day: string) => void;
}) {
  const [editor, setEditor] = useState<{ meal: DayMeal; readings: Map<number, EditorReading> } | null>(null);
  const head = (
    <>
      <div class={`section-head ${css.historyHead}`}>
        <h2>{t("nav.history")}</h2>
      </div>
      <WeekStrip day={day} today={today} data={data} onDay={onDay} />
    </>
  );
  if (!data || (data.day !== day && status !== "ready"))
    return (
      <section class={`panel ${css.history}`}>
        {head}
        <div id="timeline" class={css.dayList} aria-live="polite">
          <span id="record-count" class="hint" hidden />
          <div class="empty">{status === "error" ? t("history.loadFailed") : t("history.loading")}</div>
        </div>
      </section>
    );
  async function openEditor(meal: DayMeal) {
    try {
      const result = await api<WindowEditorView>(
        `/api/analysis/window-editor?${new URLSearchParams({ day, meal_id: meal.id })}`,
      );
      setEditor({ meal, readings: new Map(result.readings.map(row => [new Date(row.t).getTime(), row])) });
    } catch (error) {
      toast(errorText(error), true);
    }
  }
  const sessions = new Set(data.timeline.filter(item => item.kind === "exercise").map(item => item.id));
  const ctx: DayContext = { day, reload, onEdit, onAnalysisChanged, openEditor, sessions };
  const review = data.review;
  const total = review.total ?? data.meals.length;
  const tasks = data.meals.filter(meal => meal.review.open.length && !meal.review.checked && !meal.excluded);
  return (
    <section class={`panel ${css.history}`}>
      {head}
      <div class={css.historyDayHead}>
        <h3>{dayDate(day, { weekday: "short", day: "numeric", month: "numeric" })}</h3>
        {total > 0 && (
          <span id="review-summary" class={`chip${review.done ? ` ${css.isOk}` : ""}`}>
            {review.done ? (
              <>
                <Icon name="check" /> {t("history.dayChecked")}
              </>
            ) : (
              t("history.checkedOf", { done: total - (review.unchecked ?? 0), total })
            )}
          </span>
        )}
        <span id="record-count" class="hint">
          {t("common.entries", { count: data.timeline.length })}
        </span>
        <HistoryDayType data={data} day={day} reload={reload} />
      </div>
      {tasks.length > 0 && (
        <ul class={css.historyTasks}>
          {tasks.map(meal => (
            <li key={meal.id}>
              <a href={`#meal-${meal.id}`}>
                <b>{`${names[meal.meal]} ${timeOnly(meal.at)}`}</b>
                <span>{meal.calculation.reason || t("history.noFactor")}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {data.meals
        .flatMap(meal => meal.sport.events)
        .filter(event => event.previous_day)
        .filter((event, index, all) => all.findIndex(other => other.id === event.id) === index)
        .map(event => (
          <p key={event.id} class={css.historyPreviousSport}>
            {t("history.previousSport", {
              sport: (event.kind && sportNames[event.kind]) || t("sport.sport"),
              time: timeOnly(event.at),
            })}
          </p>
        ))}
      <div id="timeline" class={`${css.dayList} ${css.historyList}`} aria-live="polite">
        {status === "error" ? <div class="empty">{t("history.loadFailed")}</div> : <DayList data={data} ctx={ctx} />}
      </div>
      {!review.done && (review.unchecked ?? 0) > 0 && review.checkable && (
        <button
          id="check-day"
          type="button"
          class={`primary ${css.checkDay}`}
          onClick={event =>
            act(event, async () => {
              await post("/api/review/day", { day, checked: true });
              await reload();
              toast(t("history.dayChecked"));
            })
          }
        >
          <Icon name="check" /> {t("history.markDay")}
        </button>
      )}
      {editor && (
        <WindowEditor
          key={editor.meal.id}
          meal={editor.meal}
          readings={editor.readings}
          data={data}
          day={day}
          onClose={() => setEditor(null)}
          onSaved={async () => {
            await reload();
            onAnalysisChanged();
          }}
        />
      )}
    </section>
  );
}
