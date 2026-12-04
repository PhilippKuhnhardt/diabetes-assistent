// "Heute": the chart of the last hours with what still acts ("Wirkt noch"), the entries of the last three
// hours and today's meals and sport. The server sends the day and the forecast (`on_board` of
// /api/entry/preview); these components only draw them. Open tasks of past days live in Verlauf's week
// strip and day cards (the former "Zu erledigen" list was removed 2026-11-23).

import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { DayMeal, DayPayload, DayTreatment, OnBoard, TimelineItem } from "../api.ts";
import type { Num } from "../types.ts";
import { DayChart, glucosePoints, type View } from "./charts.tsx";
import { dayBounds, entryLabel, type MealBlock, mealBlocks } from "./day.tsx";
import { t } from "./i18n.ts";
import {
  FactorIcons,
  factorNum,
  factorOf,
  gl,
  glNum,
  MINUTE,
  names,
  num,
  SPLIT_TIMING,
  sportNames,
  timeOnly,
  UNIT,
} from "./lib.tsx";
import { sportSummary } from "./sport.tsx";
import css from "./today.module.css";

export type OverviewHours = 3 | 6 | 24;
const HOURS: [OverviewHours, string][] = [
  [3, "3 h"],
  [6, "6 h"],
  [24, t("today.wholeDay")],
];

// Today's "Wirkt noch" card: what still lowers and raises glucose and the expected value after it.
export function ActiveCard({ active, id = "day-overview-active" }: { active: OnBoard; id?: string }) {
  const until = (value: string | null) => (value ? t("today.until", { time: timeOnly(value) }) : t("today.actsNoMore"));
  const nothing = !active.lowering_until && !active.raising_until;
  const value = (sign: string, mgdl: Num | null) => (
    <>
      {sign + glNum(mgdl, 0)} <small>{UNIT.glucose}</small>
    </>
  );
  const Item = ({
    label,
    strong,
    lines,
    className = "",
  }: {
    label: string;
    strong: ComponentChildren;
    lines: string[];
    className?: string;
  }) => (
    <div class={`${css.activeItem}${className}`}>
      <span>{label}</span>
      <strong>{strong}</strong>
      {lines.map(line => (
        <small key={line}>{line}</small>
      ))}
    </div>
  );
  const split = active.split_plan;
  return (
    <div id={id} class={css.activeCard} role="group" aria-label={t("today.activeLabel")} aria-live="polite">
      <Item
        label={t("today.lowering")}
        strong={value("−", active.lowering_mgdl)}
        lines={[
          t("today.insulinLine", { units: num(active.insulin_units, 1), unit: UNIT.insulin }),
          ...active.sports
            .filter(row => Number(row.remaining_mgdl) > 0)
            .map(
              row =>
                (sportNames[row.kind] || t("sport.sport")) +
                " " +
                timeOnly(row.at) +
                " −" +
                glNum(row.remaining_mgdl, 0),
            ),
          ...(Number(active.drift_mgdl) <= -1 ? [t("today.driftLine", { mgdl: glNum(active.drift_mgdl, 0) })] : []),
          until(active.lowering_until),
        ]}
      />
      <Item
        label={t("today.raising")}
        strong={value("+", active.raising_mgdl)}
        lines={[
          t("today.carbsLine", { grams: num(active.carbs_remaining_g, 0), mgdl: glNum(active.carbs_mgdl, 0) }),
          t("today.surchargeLine", { mgdl: glNum(active.surcharge_mgdl, 0) }),
          ...(Number(active.drift_mgdl) >= 1
            ? [t("today.driftLine", { mgdl: `+${glNum(active.drift_mgdl, 0)}` })]
            : []),
          until(active.raising_until),
        ]}
      />
      <Item
        label={t("today.expected")}
        className={` ${css.expected}`}
        strong={active.expected_mgdl == null ? "—" : value("≈ ", active.expected_mgdl)}
        lines={
          active.expected_mgdl == null
            ? [t("today.noCgm")]
            : [
                active.expected_at ? t("today.at", { time: timeOnly(active.expected_at) }) : t("today.now"),
                t("today.likely", {
                  low: glNum(active.expected_low_mgdl, 0),
                  high: glNum(active.expected_high_mgdl, 0),
                }),
              ]
        }
      />
      {nothing && <p class="hint">{t("today.nothingActs")}</p>}
      {split && (
        <p class="hint">
          {t("today.splitPlanned", {
            units: num(split.units, 1),
            unit: UNIT.insulin,
            time: timeOnly(split.due_at),
            state:
              split.state === "later"
                ? ""
                : " (" +
                  (split.state === "wait"
                    ? t("today.waitUntil", { wait: SPLIT_TIMING.wait, time: timeOnly(split.latest_at) })
                    : SPLIT_TIMING[split.state]) +
                  ")",
          })}
        </p>
      )}
      {active.fresh_meal_at && <p class="hint">{t("today.freshMeal", { time: timeOnly(active.fresh_meal_at) })}</p>}
    </div>
  );
}

// What happened in the last three hours, newest first, as context for the next decision.
// A chip of an entry the card can edit opens it, like the rows of today's meals.
/** An entry of the last hours: a treatment of the day, or a basal dose from the local record. */
type RecentItem = Partial<DayTreatment> & { id: string; at: string; basal?: Num };

function Recent({
  treatments,
  data,
  onEdit,
}: {
  treatments: RecentItem[];
  data: DayPayload;
  onEdit: (id: string) => void;
}) {
  const editable = (item: RecentItem) =>
    data.timeline.some(row => row.id === item.id && row.kind !== "other" && row.kind !== "finger");
  const now = Date.now();
  const items = treatments
    .filter(item => {
      const t = new Date(item.at).getTime();
      return t <= now && t >= now - 180 * MINUTE;
    })
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .map(item => {
      const parts =
        item.eventType === "Exercise"
          ? [
              ((item.sport_type && sportNames[item.sport_type]) || t("sport.sport")) +
                (Number(item.duration) ? ` ${num(item.duration ?? 0, 0)} min` : ""),
            ]
          : item.basal
            ? [`${t("entryKind.basal")} ${num(item.basal, 1)} ${UNIT.insulin}`]
            : item.finger_mgdl
              ? [`${t("entryKind.finger")} ${gl(item.finger_mgdl, 0)}`]
              : [
                  Number(item.carbs) > 0 ? `${num(item.carbs ?? 0, 0)} g` : "",
                  Number(item.insulin) > 0 ? `${num(item.insulin ?? 0, 2)} ${UNIT.insulin}` : "",
                ].filter(Boolean);
      if (!parts.length) return null;
      const content = (
        <>
          <time>{timeOnly(item.at)}</time> {parts.join(" + ")}
          <FactorIcons marks={item} />
        </>
      );
      return item.id && editable(item) ? (
        <button
          key={item.id}
          type="button"
          class={css.recentChip}
          aria-label={t("common.editAt", { label: parts.join(" + "), time: timeOnly(item.at) })}
          onClick={() => onEdit(item.id)}
        >
          {content}
        </button>
      ) : (
        <span key={item.id} class={css.recentChip}>
          {content}
        </span>
      );
    })
    .filter(Boolean);
  return (
    <div id="day-overview-recent" class={css.overviewRecent} role="group" aria-label={t("today.recentLabel")}>
      {items.length ? (
        <>
          <span class={css.recentLabel}>{t("today.recent")}</span>
          {items}
        </>
      ) : (
        <span class={css.recentLabel}>{t("today.recentNone")}</span>
      )}
    </div>
  );
}

// Today's meals in short: time, carbs, insulin and the factor once it is known.
// Each row sums all entries the server grouped under the meal (`meal_id`, as in "Verlauf") and unfolds to
// them, each tappable to correct it; the meal still running is unfolded.
const sumOf = (items: TimelineItem[], key: "carbs" | "insulin") =>
  items.reduce((sum, item) => sum + (Number(item[key]) || 0), 0);
const amounts = (item: TimelineItem) =>
  [
    Number(item.carbs) > 0 ? `${num(item.carbs ?? 0, 0)} g` : "",
    Number(item.insulin) > 0 ? `${num(item.insulin ?? 0, 1)} ${UNIT.insulin}` : "",
    item.kind === "exercise" ? `${num(item.duration_minutes ?? 0, 0)} min` : "",
  ].filter(Boolean);

interface TodayProps {
  data: DayPayload;
  onEdit: (id: string) => void;
}

function MealToday({ meal, items, data, onEdit }: TodayProps & { meal: DayMeal; items: TimelineItem[] }) {
  const factor = factorOf(meal.calculation);
  const running = factor == null && new Date(meal.window.end).getTime() > Date.now();
  const [open, setOpen] = useState(Boolean(running));
  // Basal stands on its own and sport has its own row; an entry the card cannot edit is still listed for context.
  const entries = items.filter(item => item.kind !== "basal" && item.kind !== "exercise");
  const carbs = sumOf(entries, "carbs");
  const insulin = sumOf(entries, "insulin");
  const listId = `meal-today-${meal.id}`;
  return (
    <li class={open ? "is-open" : ""}>
      <button
        type="button"
        class={css.mealToday}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
      >
        <time>{timeOnly(meal.at)}</time>
        <b>{names[meal.meal] || t("meal.meal")}</b>
        <span>
          {[
            `${num(carbs, 0)} g`,
            insulin > 0 ? `${num(insulin, 1)} ${UNIT.insulin}` : "",
            entries.length > 1 ? t("common.entries", { count: entries.length }) : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <small>
          {factor != null
            ? `${factorNum(factor)} ${UNIT.factor}`
            : running
              ? t("today.until", { time: timeOnly(meal.window.end) })
              : ""}
        </small>
        <i class={css.mealTodayToggle} aria-hidden="true">
          ›
        </i>
      </button>
      <ul id={listId} class={css.mealTodayEntries} hidden={!open}>
        {entries.map(item => {
          const editable = item.kind !== "other" && item.kind !== "finger";
          const label = entryLabel(item, data);
          return (
            <li key={item.id}>
              <button
                type="button"
                class={css.mealTodayEntry}
                disabled={!editable}
                aria-label={t(editable ? "common.editAt" : "common.itemAt", { label, time: timeOnly(item.at) })}
                onClick={() => onEdit(item.id)}
              >
                <time>{timeOnly(item.at)}</time>
                <b>
                  {label}
                  <FactorIcons marks={item} />
                </b>
                <span>{amounts(item).join(" + ")}</span>
                {item.dish?.name && <small>{item.dish.name}</small>}
              </button>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

// A sport session of today: what it does and which meals it reaches; a tap opens the same card as in Verlauf.
function SportToday({ item, onEdit }: { item: TimelineItem; onEdit: (id: string) => void }) {
  const summary = sportSummary(item);
  return (
    <li>
      <button
        type="button"
        class={`${css.mealToday} ${css.sportToday}`}
        onClick={() => onEdit(item.id)}
        aria-label={t("common.openAt", { label: summary.title, time: timeOnly(item.at) })}
      >
        <time>{timeOnly(item.at)}</time>
        <b>{summary.title}</b>
        <span>{summary.parts.map(part => part.text).join(" · ") || t("today.sportNoMeal")}</span>
        <small>{summary.effect}</small>
        <i class={css.mealTodayToggle} aria-hidden="true">
          ›
        </i>
      </button>
    </li>
  );
}

// A carb entry that belongs to no meal (a small snack after the meal's window, user report 2026-12-01):
// its own row, a tap opens its card.
function LooseToday({ item, data, onEdit }: TodayProps & { item: TimelineItem }) {
  const label = entryLabel(item, data);
  return (
    <li>
      <button
        type="button"
        class={`${css.mealToday} loose-today`}
        onClick={() => onEdit(item.id)}
        aria-label={t("common.editAt", { label, time: timeOnly(item.at) })}
      >
        <time>{timeOnly(item.at)}</time>
        <b>
          {label}
          <FactorIcons marks={item} />
        </b>
        <span>{[...amounts(item), item.dish?.name || ""].filter(Boolean).join(" · ")}</span>
        <small />
        <i class={css.mealTodayToggle} aria-hidden="true">
          ›
        </i>
      </button>
    </li>
  );
}

type TodayRow =
  | { t: number; block: MealBlock; sport?: undefined; item?: undefined }
  | { t: number; sport: TimelineItem; block?: undefined; item?: undefined }
  | { t: number; item: TimelineItem; block?: undefined; sport?: undefined };

function MealsToday({ data, onEdit }: TodayProps) {
  const { blocks, rest } = mealBlocks(data);
  const sessions = data.timeline.filter(item => item.kind === "exercise");
  const loose = rest.filter(
    item => Number(item.carbs) > 0 && item.kind !== "exercise" && item.kind !== "basal" && item.kind !== "other",
  );
  const label = sessions.length ? t("today.mealsAndSport") : t("today.meals");
  if (!blocks.length && !sessions.length && !loose.length)
    return (
      <div class={css.mealsToday}>
        <span class={css.recentLabel}>{t("today.mealsNone")}</span>
      </div>
    );
  const rows: TodayRow[] = [
    ...blocks.map(block => ({ t: new Date(block.meal.at).getTime(), block })),
    ...sessions.map(item => ({ t: new Date(item.at).getTime(), sport: item })),
    ...loose.map(item => ({ t: new Date(item.at).getTime(), item })),
  ].sort((a, b) => a.t - b.t);
  return (
    <div class={css.mealsToday} role="group" aria-label={label}>
      <span class={css.recentLabel}>{label}</span>
      <ul>
        {rows.map(row =>
          row.block ? (
            <MealToday
              key={row.block.meal.id}
              meal={row.block.meal}
              items={row.block.items}
              data={data}
              onEdit={onEdit}
            />
          ) : row.sport ? (
            <SportToday key={row.sport.id} item={row.sport} onEdit={onEdit} />
          ) : row.item ? (
            <LooseToday key={row.item.id} item={row.item} data={data} onEdit={onEdit} />
          ) : null,
        )}
      </ul>
    </div>
  );
}

// Today the last hours up to now (3 h, 6 h or the whole day), other days the whole day.
export function Overview({
  data,
  day,
  today,
  active,
  hours,
  onHours,
  onEdit = () => {},
}: {
  data: DayPayload | null;
  day: string;
  today: string;
  active: OnBoard | null;
  hours: OverviewHours;
  onHours: (hours: OverviewHours) => void;
  onEdit?: (id: string) => void;
}) {
  const isToday = day === today;
  const bounds = dayBounds(data, day);
  let view: View = { from: bounds.dayStart, to: bounds.dayEnd };
  if (isToday) {
    const to = Math.max(Date.now() + 10 * MINUTE, bounds.dayStart + 60 * MINUTE);
    view = { from: Math.max(bounds.dayStart, to - hours * 60 * MINUTE), to };
  }
  const clipped = isToday && hours < 24 && view.from === bounds.dayStart && view.to - view.from < hours * 60 * MINUTE;
  const last = data && glucosePoints(data.entries).some(point => point.t >= view.from && point.t <= view.to);
  // The current value is in the header; the note only explains gaps.
  const note = data
    ? [last ? "" : t("today.noValues"), clipped ? t("today.beforeMidnight") : ""].filter(Boolean).join(" ")
    : "";
  return (
    <div id="day-overview" class={css.dayOverview}>
      <div class="section-head">
        <h2>{t("today.chart")}</h2>
        <div class={css.overviewSpan} role="group" aria-label={t("today.span")}>
          {HOURS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              data-overview-hours={value}
              aria-pressed={value === hours}
              hidden={!isToday}
              onClick={() => onHours(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {data ? (
        <DayChart
          id="day-overview-chart"
          className={css.dayOverviewChart}
          data={data}
          view={view}
          clipId="overview-clip"
        />
      ) : (
        <div class={css.dayOverviewChart} />
      )}
      {isToday && active && <ActiveCard active={active} />}
      {isToday && data && (
        <Recent
          data={data}
          onEdit={onEdit}
          treatments={[
            ...data.treatments,
            ...(data.basal || []).map(dose => ({ id: dose.id, at: dose.at, basal: dose.units })),
          ]}
        />
      )}
      {isToday && data && <MealsToday data={data} onEdit={onEdit} />}
      {note && (
        <p id="day-overview-note" class="hint">
          {note}
        </p>
      )}
    </div>
  );
}
