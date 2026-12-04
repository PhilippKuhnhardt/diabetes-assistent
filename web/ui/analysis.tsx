// "Analyse": evaluates several days and is read-only (page roles, AGENTS.md; exclusion and day type
// moved to "Verlauf" 2026-11-26). Three sub-pages: Werte (the chosen period), Automatik (how the Automatik would have done,
// with "Übernehmen" for a settings change the server attaches) and Gerichte (the dish catalogue).
// The summary comes from /api/summary; every number, verdict and best cell is the server's.
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type {
  BasalDriftNight,
  BasalDriftOverview,
  DayTypeRatios,
  Derivation as DerivationData,
  Dish as DishData,
  DishesView,
  Explanation,
  MatrixCell,
  MatrixRow,
  MealGroup,
  MealItem,
  MissCell,
  Misses as MissesData,
  NightOverview,
  Settings,
  SettingsPatch,
  SettingsView,
  SportAnalysis as SportAnalysisData,
  Summary,
  TradeoffOption,
  Tradeoffs as TradeoffsData,
  Trend as TrendData,
  VariantStats,
} from "../api.ts";
import type { MealKind, Num } from "../types.ts";
import css from "./analysis.module.css";
import { locale, t } from "./i18n.ts";
import {
  api,
  CERTAINTY_LABELS,
  dayDate,
  errorText,
  factorNum,
  gl,
  glNum,
  Icon,
  MEAL_FACTORS,
  names,
  num,
  post,
  signedChange,
  signedPercent,
  timeOnly,
  toast,
  UNIT,
} from "./lib.tsx";
import { carbUnitGrams } from "./units.ts";

export type AnalysisTab = "werte" | "automatik" | "gerichte";
const TABS: [AnalysisTab, string][] = [
  ["werte", t("analysis.tabs.werte")],
  ["automatik", t("analysis.tabs.automatik")],
  ["gerichte", t("analysis.tabs.gerichte")],
];
const PERIODS = [1, 3, 7, 14, 30].map(count => [count, t("common.days", { count })] as const);
/** The color of a tuning row's verdict ("none" stays plain). */
const VERDICT: Record<string, string> = { better: css.verdictBetter, shift: css.verdictShift };
const mealsText = (count: number) => t("common.meals", { count });

const Empty = ({ children }: { children: ComponentChildren }) => <div class="empty">{children}</div>;
const Section = ({
  title,
  hint,
  children,
  className = `${css.analysisList} panel`,
}: {
  title: string;
  hint: string | { text: string; role: JSX.AriaRole };
  children: ComponentChildren;
  className?: string;
}) => (
  <section class={className}>
    <div class="section-head">
      <h2>{title}</h2>
      <span class="hint" role={typeof hint === "string" ? undefined : hint.role}>
        {typeof hint === "string" ? hint : hint.text}
      </span>
    </div>
    {children}
  </section>
);
const Table = ({
  head,
  children,
  compact,
}: {
  head: ComponentChildren;
  children: ComponentChildren;
  compact?: boolean;
}) => (
  <div class={css.tableWrap}>
    <table class={`analysis-table${compact ? ` ${css.compact}` : ""}`}>
      <thead>
        <tr>{head}</tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  </div>
);

// ---- Werte ----
// What happened in the chosen period, read only (user requests 2026-11-26/27): exclusion and day type are
// set in "Verlauf"; here the questions are how far meals ended from what the Automatik expected, what
// sport really did and how glucose runs on the basal alone. One sub-section at a time (Mahlzeiten,
// Sport, Basal), long lists start with the newest entries, and every row is a grid with the values
// right-aligned in fixed columns, so the page lines up and needs little scrolling on a phone.
type WerteSection = "meals" | "sport" | "basal";
const SECTIONS: WerteSection[] = ["meals", "sport", "basal"];
const MEALS: MealKind[] = ["breakfast", "lunch", "dinner"];
type Value = Num | null | undefined;
const LIST_START = 6;
const MISS_SCALE = 100; // mg/dL of typical miss that fill a bar
const whole = (value: Value): number | null => (value == null ? null : Math.round(Number(value)));
const miss = (value: Value) => (value == null ? "—" : `±${glNum(value, 0)}`);
// A signed change without unit (the unit stands in the column head or the line below).
const signedNum = (value: Value) => {
  const rounded = whole(value);
  return rounded == null ? "—" : (rounded > 0 ? "+" : "") + glNum(rounded, 0);
};
const shortDay = (day: string) => dayDate(day, { weekday: "short", day: "numeric", month: "numeric" });
const tone = (value: Value) =>
  value == null || whole(value) === 0 ? "" : Number(value) > 0 ? ` ${css.isUp}` : ` ${css.isDown}`;

// A signed glucose change as plain coloured text (no pill), whole mg/dL: amber higher, blue lower.
const Change = ({ value }: { value: Value }) =>
  value == null ? "—" : <span class={`${css.change}${tone(value)}`}>{signedNum(value)}</span>;

// The newest entries first; the rest behind one button.
function ShowMore<T>({
  items,
  render,
  limit = LIST_START,
}: {
  items: T[];
  render: (item: T) => JSX.Element;
  limit?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, limit);
  return (
    <>
      {shown.map(render)}
      {items.length > limit && !all && (
        <li class={css.showMoreRow}>
          <button type="button" class={`quiet ${css.showMore}`} onClick={() => setAll(true)}>
            {t("analysis.showAll", { count: items.length })}
          </button>
        </li>
      )}
    </>
  );
}

const Card = ({
  title,
  hint,
  id,
  children,
}: {
  title: string;
  hint?: string;
  id?: string;
  children: ComponentChildren;
}) => (
  <section class={css.werteCard} id={id}>
    <header>
      <h2>{title}</h2>
      {hint && <p class="hint">{hint}</p>}
    </header>
    {children}
  </section>
);

// Two key numbers side by side.
const Pair = ({ items }: { items: [string, ComponentChildren, ComponentChildren?][] }) => (
  <div class={css.wertePair}>
    {items.map(([label, value, note]) => (
      <div key={label}>
        <span>{label}</span>
        <strong>{value}</strong>
        {note && <small>{note}</small>}
      </div>
    ))}
  </div>
);

// Which way a set of meals typically ended against the Automatik's expectation.
function Tendency({ value }: { value: Value }) {
  const rounded = whole(value);
  if (rounded == null) return null;
  if (Math.abs(rounded) < 5) return <small class={css.tendency}>{t("analysis.miss.even")}</small>;
  return (
    <small class={`${css.tendency}${tone(rounded)}`}>
      {t(rounded > 0 ? "analysis.miss.higher" : "analysis.miss.lower", { value: gl(Math.abs(rounded), 0) })}
    </small>
  );
}

// One line of the typical miss: label and count, a bar for the size with its direction, the value.
const MissRow = ({ label, row }: { label: string; row: MissCell }) => (
  <li class={css.missRow}>
    <span class={css.missLabel}>
      <b>{label}</b>
      <small>{mealsText(row.count)}</small>
    </span>
    <span class={css.missBar}>
      <span class="meter">
        <span style={{ width: `${Math.min(100, (Number(row.median_abs_deviation_mgdl ?? 0) / MISS_SCALE) * 100)}%` }} />
      </span>
      <Tendency value={row.median_deviation_mgdl} />
    </span>
    <span class={css.missValue}>
      <strong>{miss(row.median_abs_deviation_mgdl)}</strong>
      <small>{row.median_abs_deviation_mgdl == null ? "" : UNIT.glucose}</small>
    </span>
  </li>
);

// How far each meal kind ended from the Automatik's expectation.
function MealMisses({ groups }: { groups: Record<MealKind, MealGroup> }) {
  const rows = MEALS.map((kind): [string, MissCell] => [
    names[kind],
    {
      count: groups[kind].expected_count || 0,
      median_abs_deviation_mgdl: groups[kind].median_abs_deviation_mgdl,
      median_deviation_mgdl: groups[kind].median_deviation_mgdl,
    },
  ]);
  const total = rows.reduce((sum, [, row]) => sum + row.count, 0);
  return (
    <Card id="summary" title={t("analysis.miss.title")} hint={t("analysis.miss.hint", { meals: mealsText(total) })}>
      <ul class={css.missList}>
        {rows.map(([label, row]) => (
          <MissRow key={label} label={label} row={row} />
        ))}
      </ul>
    </Card>
  );
}

// The miss week by week per meal kind (user question 2026-11-27): the Automatik adapts by itself, so a
// miss that keeps the same sign for weeks means it follows too slowly. Bars above the line ended higher.
function Trend({ trend }: { trend: TrendData | undefined }) {
  if (!trend?.weeks?.length) return null;
  const weeks = trend.weeks;
  const label = (week: { start: string }) => dayDate(week.start, { day: "numeric", month: "numeric" });
  const column = (cell: MissCell, index: number) => {
    const value = cell.median_deviation_mgdl == null ? null : Number(cell.median_deviation_mgdl);
    const height = value == null ? 0 : Math.max(4, Math.min(100, (Math.abs(value) / MISS_SCALE) * 100));
    return (
      <span
        key={index}
        class={css.trendWeek}
        title={value == null ? "—" : `${signedChange(whole(value), 0)} · ${mealsText(cell.count)}`}
      >
        <span class={css.trendUp}>
          {value != null && value > 0 && <i class={css.isUp} style={{ height: `${height}%` }} />}
        </span>
        <span class={css.trendDown}>
          {value != null && value <= 0 && <i class={css.isDown} style={{ height: `${height}%` }} />}
        </span>
      </span>
    );
  };
  return (
    <Card id="trend" title={t("analysis.trend.title")} hint={t("analysis.trend.hint", { weeks: weeks.length })}>
      <ul class={css.trendList}>
        {MEALS.map(kind => {
          const row = trend.kinds[kind];
          return (
            <li class={css.trendRow} key={kind}>
              <span class={css.missLabel}>
                <b>{names[kind]}</b>
                <small
                  class={
                    row.drift
                      ? `${css.tendency}${row.drift === "up" ? ` ${css.isUp}` : ` ${css.isDown}`}`
                      : css.tendency
                  }
                >
                  {row.drift ? t(`analysis.trend.${row.drift}`) : t("analysis.trend.none")}
                </small>
              </span>
              <span
                class={css.trendWeeks}
                role="img"
                aria-label={row.weeks
                  .map(
                    (cell, index) =>
                      label(weeks[index]) +
                      " " +
                      (cell.median_deviation_mgdl == null ? "—" : signedChange(whole(cell.median_deviation_mgdl), 0)),
                  )
                  .join(", ")}
              >
                {row.weeks.map(column)}
              </span>
            </li>
          );
        })}
      </ul>
      <div class={css.trendAxis}>
        <span>{label(weeks[0])}</span>
        <span>{t("analysis.trend.lastWeek")}</span>
      </div>
    </Card>
  );
}

// The same miss split by carb certainty and the "Schnell" mark (user decision 2026-11-27): do unsure
// estimates or fast meals end further from what the Automatik expected?
function Misses({ misses }: { misses: Partial<MissesData> }) {
  const certainty = (["weighed", "known", "unsure", "none"] as const).flatMap((level): [string, MissCell][] => {
    const row = misses.certainty?.[level];
    return row ? [[level === "none" ? t("analysis.misses.noCertainty") : CERTAINTY_LABELS[level], row]] : [];
  });
  const fast = (
    [
      [MEAL_FACTORS.fast, misses.fast?.fast],
      [t("analysis.misses.notFast"), misses.fast?.other],
    ] as const
  ).flatMap(([label, row]): [string, MissCell][] => (row ? [[label, row]] : []));
  if (!certainty.length && !fast.length) return null;
  return (
    <Card id="misses" title={t("analysis.misses.title")}>
      {certainty.length > 0 && (
        <>
          <h3 class={css.werteSub}>{t("analysis.misses.certainty")}</h3>
          <ul class={css.missList}>
            {certainty.map(([label, row]) => (
              <MissRow key={label} label={label} row={row} />
            ))}
          </ul>
        </>
      )}
      {fast.length > 0 && (
        <>
          <h3 class={css.werteSub}>{MEAL_FACTORS.fast}</h3>
          <Pair
            items={fast.map(([label, row]): [string, ComponentChildren, ComponentChildren] => [
              `${label} · ${row.count}`,
              miss(row.median_abs_deviation_mgdl),
              <Tendency key="tendency" value={row.median_deviation_mgdl} />,
            ])}
          />
        </>
      )}
    </Card>
  );
}

// Every meal, newest first: what it was, and how far it ended from the expectation. A tap opens the day.
type OpenMeal = (day: string, mealId: string) => void;
type MealRow = MealItem & { kind: MealKind };

function Calculations({ groups, onOpenMeal }: { groups: Record<MealKind, MealGroup>; onOpenMeal: OpenMeal }) {
  const rows: MealRow[] = MEALS.flatMap(kind => groups[kind].calculations.map(item => ({ ...item, kind }))).sort(
    (a, b) => (b.at ?? "").localeCompare(a.at ?? ""),
  );
  const row = (item: MealRow) => {
    const blocked = item.units_per_ke == null;
    const facts =
      item.units_per_ke == null
        ? [t("analysis.notCalculable", { reason: item.reason || t("analysis.noFactor") })]
        : [
            item.carbs_total == null ? null : `${num(item.carbs_total, 0)} g`,
            item.rapid_units_in_window == null ? null : `${num(item.rapid_units_in_window)} ${UNIT.insulin}`,
            factorNum(item.units_per_ke) +
              " " +
              UNIT.factor +
              (item.expected_units_per_ke != null
                ? ` ${t("analysis.automatikWas", { value: factorNum(item.expected_units_per_ke) })}`
                : ""),
          ];
    const marks = [
      item.certainty && CERTAINTY_LABELS[item.certainty],
      item.fast && MEAL_FACTORS.fast,
      item.excluded && !blocked && t("exclude.excluded"),
      item.strong_outlier && t("analysis.outlier"),
      item.manual_window && t("analysis.manualWindow"),
    ];
    return (
      <li key={item.id}>
        <button
          type="button"
          class={`${css.mealMiss} open-meal-day${blocked || item.excluded ? ` ${css.isMuted}` : ""}`}
          title={t("analysis.openDay")}
          onClick={() => onOpenMeal(item.day, item.id)}
        >
          <span class={css.mealMissText}>
            <small>
              {shortDay(item.day)} · {names[item.kind]} · {item.at ? timeOnly(item.at) : ""}
            </small>
            <b>{item.dish || names[item.kind]}</b>
            <small>{[...facts, ...marks].filter(Boolean).join(" · ")}</small>
          </span>
          <span class={css.missValue}>
            <strong>
              <Change value={item.deviation_mgdl} />
            </strong>
            <small>{item.deviation_mgdl == null ? "" : UNIT.glucose}</small>
          </span>
          <Icon name="chevron" />
        </button>
      </li>
    );
  };
  return (
    <Card title={t("analysis.meals.title")} hint={t("analysis.meals.hint")}>
      {rows.length ? (
        <ul class={css.werteList} id="calculations">
          <ShowMore items={rows} render={row} />
        </ul>
      ) : (
        <Empty>{t("analysis.noMeals")}</Empty>
      )}
    </Card>
  );
}

// Per sport kind: what the factors assumed for sport against what the meals measured, with "Übernehmen"
// for a standard that fits the measurements better (user decision 2026-11-27).
/** Saves a settings change the analysis attached. */
type Apply = (
  event: JSX.TargetedMouseEvent<HTMLButtonElement>,
  change: SettingsPatch | Record<string, unknown>,
) => void;

function SportAnalysis({ analysis, apply }: { analysis: SportAnalysisData | undefined; apply: Apply }) {
  const sessions = analysis?.sessions || [];
  const kinds = analysis?.kinds || [];
  if (!sessions.length)
    return (
      <Card title={t("analysis.sportTitle")}>
        <Empty>{t("analysis.noSport")}</Empty>
      </Card>
    );
  const scale = Math.max(
    40,
    ...kinds
      .flatMap(group => [group.median_effect_mgdl, group.median_applied_mgdl])
      .flatMap(value => (value == null ? [] : [Math.abs(Number(value))])),
  );
  const bar = (label: string, value: Value) => (
    <div class={css.sportBar}>
      <span>{label}</span>
      <span class="meter">
        <span
          class={tone(value).trim()}
          style={{ width: value == null ? 0 : `${Math.min(100, (Math.abs(Number(value)) / scale) * 100)}%` }}
        />
      </span>
      <strong>
        <Change value={value} />
      </strong>
    </div>
  );
  const dateTime = (value: string) =>
    new Date(value).toLocaleString(locale, {
      weekday: "short",
      day: "numeric",
      month: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  const rows = sessions.flatMap(session => session.meals.map(meal => ({ session, meal })));
  const alone = sessions.filter(session => !session.meals.length).length;
  return (
    <Card id="sport-kinds" title={t("analysis.sportTitle")} hint={t("analysis.sport.note")}>
      <div class={css.sportKinds}>
        {kinds.map(group => (
          <article class="sport-kind" key={group.kind}>
            <header>
              <b>{group.label}</b>
              <small>
                {t("analysis.sessions", { count: group.session_count })} ·{" "}
                {t("analysis.evaluable", { count: group.effect_count, meals: mealsText(group.meal_count) })}
              </small>
            </header>
            {bar(t("analysis.sport.applied"), group.median_applied_mgdl)}
            {bar(t("analysis.sport.measured"), group.median_effect_mgdl)}
            {group.apply ? (
              <button
                type="button"
                class={`primary ${css.applyButton} ${css.sportApply}`}
                onClick={event => group.apply && apply(event, group.apply)}
              >
                {t("analysis.sport.suggest", {
                  from: signedChange(-Number(group.standard_drop_mgdl), 0),
                  to: signedChange(-Number(group.suggested_drop_mgdl), 0),
                })}
              </button>
            ) : (
              <small class="hint">
                {group.effect_count >= 2 ? t("analysis.sport.fits") : t("analysis.sport.tooFew")}
              </small>
            )}
          </article>
        ))}
      </div>
      {rows.length > 0 && (
        <details class={css.analysisFold}>
          <summary>{t("analysis.sport.details", { count: rows.length })}</summary>
          <div class={css.werteCols}>
            <span>{UNIT.glucose}</span>
            <span>{t("analysis.sport.applied")}</span>
            <span>{t("analysis.sport.measured")}</span>
          </div>
          <ul class={css.werteList}>
            {rows.map(({ session, meal }) => (
              <li class={css.valueRow} key={`${session.id}-${meal.id}`}>
                <span class={css.valueText}>
                  <b>{session.label}</b>
                  <small>
                    {session.end ? `${dateTime(session.start)} · ${session.duration_minutes} min` : ""} ·{" "}
                    {meal.meal ? names[meal.meal] : ""} {timeOnly(meal.start)}
                    {meal.shared ? ` · ${t("analysis.severalSessions")}` : ""}
                    {meal.excluded ? ` · ${t("exclude.excluded")}` : ""}
                    {meal.effect_mgdl == null ? ` · ${meal.reason || t("analysis.notCalculableShort")}` : ""}
                  </small>
                </span>
                <strong>
                  <Change value={meal.applied_mgdl} />
                </strong>
                <strong>
                  <Change value={meal.effect_mgdl} />
                </strong>
              </li>
            ))}
          </ul>
          {alone > 0 && (
            <p class="hint">{t("analysis.sport.noMeal", { count: alone, minutes: analysis?.lookback_minutes })}</p>
          )}
        </details>
      )}
    </Card>
  );
}

// The basal drift (user decision 2026-12-04, replacing the list of stretches without bolus and food):
// how glucose runs per hour at night on the basal alone, the median of the last nights that factors,
// forecast and dose take in, one bar per night with the nights after a basal change marked.
function BasalDrift({ drift }: { drift: BasalDriftOverview }) {
  const nights = drift.nights;
  const rate = drift.rate_mgdl_per_hour == null ? null : Number(drift.rate_mgdl_per_hour);
  const fit = Number(drift.fit_rate_mgdl_per_hour);
  const perHour = t("analysis.drift.perHour", { unit: UNIT.glucose });
  const chart = [...nights].reverse();
  const scale = Math.max(
    10,
    ...chart.flatMap(night => (night.rate_mgdl_per_hour == null ? [] : [Math.abs(Number(night.rate_mgdl_per_hour))])),
  );
  const bar = (night: BasalDriftNight) => {
    const value = night.rate_mgdl_per_hour == null ? null : Number(night.rate_mgdl_per_hour);
    const height = value == null ? 0 : Math.max(4, Math.min(100, (Math.abs(value) / scale) * 100));
    return (
      <span
        key={night.morning}
        class={`${css.trendWeek}${night.basal_changed ? ` ${css.driftChanged}` : ""}`}
        title={`${shortDay(night.morning)} · ${value == null ? "—" : signedNum(value)}`}
      >
        <span class={css.trendUp}>
          {value != null && value > 0 && <i class={css.isUp} style={{ height: `${height}%` }} />}
        </span>
        <span class={css.trendDown}>
          {value != null && value <= 0 && <i class={css.isDown} style={{ height: `${height}%` }} />}
        </span>
      </span>
    );
  };
  return (
    <Card
      id="basal-drift"
      title={t("analysis.drift.title")}
      hint={t(drift.applied ? "analysis.drift.note" : "analysis.drift.noteOff", { nights: drift.nights_per_day })}
    >
      <Pair
        items={[
          [
            t("analysis.drift.rate", { nights: drift.nights_per_day }),
            <Change key="rate" value={rate} />,
            rate != null && Math.abs(rate) <= fit ? `${perHour} · ${t("analysis.drift.fits")}` : perHour,
          ],
          [
            t("analysis.drift.dose", { hours: num(drift.dose_minutes / 60, 0) }),
            <Change key="dose" value={drift.dose_mgdl} />,
            `${UNIT.glucose} · ${t(drift.applied ? "analysis.drift.on" : "analysis.drift.off")}`,
          ],
        ]}
      />
      {nights.length ? (
        <>
          <div
            class={css.driftNights}
            style={{ gridTemplateColumns: `repeat(${chart.length}, minmax(0, 1fr))` }}
            role="img"
            aria-label={`${t("analysis.drift.chart")}: ${chart
              .map(night => `${shortDay(night.morning)} ${signedNum(night.rate_mgdl_per_hour)}`)
              .join(", ")}`}
          >
            {chart.map(bar)}
          </div>
          <div class={css.driftLegend}>
            <span>
              <i class={css.isDown} />
              {t("analysis.drift.falls")}
            </span>
            <span>
              <i class={css.isUp} />
              {t("analysis.drift.rises")}
            </span>
            <span>
              <i class={css.driftChangedKey} />
              {t("analysis.drift.changed")}
            </span>
          </div>
          <div class={css.werteCols}>
            <span>{UNIT.glucose}</span>
            <span>{t("analysis.drift.nightsCol")}</span>
            <span>{t("analysis.drift.rateShort")}</span>
          </div>
          <ul class={css.werteList} id="drift-nights">
            <ShowMore
              items={nights}
              render={night => (
                <li class={css.valueRow} key={night.morning}>
                  <span class={css.valueText}>
                    <b>
                      {shortDay(night.morning)}
                      {night.basal_changed ? ` · ${t("analysis.drift.changed")}` : ""}
                    </b>
                    <small>
                      {[
                        night.rate_mgdl_per_hour == null
                          ? t("analysis.drift.noStretch")
                          : t("analysis.drift.hours", { hours: num(night.hours, 1) }),
                        t("analysis.drift.row", {
                          units: night.basal_units == null ? "—" : `${num(night.basal_units, 1)} ${UNIT.insulin}`,
                          rate: signedNum(night.day_rate_mgdl_per_hour),
                        }),
                      ].join(" · ")}
                    </small>
                  </span>
                  <strong>
                    <Change value={night.rate_mgdl_per_hour == null ? null : night.delta_mgdl} />
                  </strong>
                  <strong>
                    <Change value={night.rate_mgdl_per_hour} />
                  </strong>
                </li>
              )}
            />
          </ul>
        </>
      ) : (
        <Empty>{t("analysis.drift.none")}</Empty>
      )}
    </Card>
  );
}

// Each change of the basal dose against the drift before and after it (user request 2026-12-04): did the
// change stop the drift, was it too little or too much? Only what was measured, never a dose advice.
const VERDICT_TONE: Record<string, string> = {
  fits: css.verdictFits,
  too_little: css.verdictOff,
  too_much: css.verdictOff,
};
function BasalAdjustments({ drift }: { drift: BasalDriftOverview }) {
  const fit = glNum(drift.fit_rate_mgdl_per_hour, 0);
  return (
    <Card
      id="basal-adjustments"
      title={t("analysis.drift.adjustTitle")}
      hint={t("analysis.drift.adjustNote", { needed: drift.nights_per_day })}
    >
      {drift.adjustments.length ? (
        <ul class={css.werteList} id="basal-changes">
          {drift.adjustments.map(item => (
            <li class={css.driftAdjustment} key={item.day}>
              <span class={css.valueText}>
                <b>
                  {shortDay(item.day)} · {num(item.from_units, 1)} → {num(item.to_units, 1)} {UNIT.insulin}
                </b>
                <small>
                  {t("analysis.drift.before")} <Change value={item.before_rate_mgdl_per_hour} /> ·{" "}
                  {item.after_count < item.needed ? (
                    t("analysis.drift.afterCount", { count: item.after_count, needed: item.needed })
                  ) : (
                    <>
                      {t("analysis.drift.after")} <Change value={item.after_rate_mgdl_per_hour} />
                    </>
                  )}{" "}
                  · {t("analysis.drift.perHour", { unit: UNIT.glucose })}
                </small>
              </span>
              <span class={`${css.driftVerdict} ${VERDICT_TONE[item.verdict] ?? ""}`}>
                <b>{t(`analysis.drift.verdict.${item.verdict}`)}</b>
                <small>
                  {t(`analysis.drift.verdict.${item.verdict}Hint`, { needed: item.needed, fit, unit: UNIT.glucose })}
                </small>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>{t("analysis.drift.adjustNone")}</Empty>
      )}
    </Card>
  );
}

// How the nights went (user request 2026-11-26): from three hours after the evening's last rapid dose to
// breakfast or a morning dose, how far glucose fell without bolus insulin and how much it rose again.
function NightSummary({ night }: { night: NightOverview }) {
  const nights = night.nights;
  const complete = nights.filter(item => item.minimum_glucose != null && item.start_glucose != null);
  const missing = nights.filter(item => !(item.minimum_glucose != null && item.start_glucose != null));
  return (
    <Card id="night" title={t("analysis.night.title")} hint={t("analysis.night.note")}>
      <Pair
        items={[
          [
            t("analysis.night.drop"),
            <Change key="drop" value={night.median_drop_mgdl} />,
            t("analysis.night.medianOf", { count: night.count }),
          ],
          [
            t("analysis.night.rise"),
            <Change key="rise" value={night.median_rise_mgdl} />,
            t("analysis.night.medianOf", { count: night.count }),
          ],
        ]}
      />
      {complete.length ? (
        <>
          <div class={css.werteCols}>
            <span>{UNIT.glucose}</span>
            <span>{t("analysis.night.dropShort")}</span>
            <span>{t("analysis.night.riseShort")}</span>
          </div>
          <ul class={css.werteList} id="nights">
            <ShowMore
              items={complete}
              render={item => (
                <li class={`${css.valueRow}${Number(item.carbs_g) > 0 ? ` ${css.isMuted}` : ""}`} key={item.day}>
                  <span class={css.valueText}>
                    <b>{shortDay(item.day)}</b>
                    <small>
                      {[
                        item.basal_units == null
                          ? null
                          : t("analysis.night.basalUnits", { units: `${num(item.basal_units, 1)} ${UNIT.insulin}` }),
                        t("analysis.night.low", {
                          value: glNum(item.minimum_glucose, 0),
                          at: item.minimum_at ? timeOnly(item.minimum_at) : "—",
                        }),
                        item.morning_dose_at && t("analysis.night.morningDose"),
                        Number(item.carbs_g) > 0 && t("analysis.night.carbs", { grams: num(item.carbs_g, 0) }),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </span>
                  <strong>
                    <Change value={item.drop_mgdl} />
                  </strong>
                  <strong>
                    <Change value={item.rise_mgdl} />
                  </strong>
                </li>
              )}
            />
          </ul>
        </>
      ) : (
        <Empty>{t("analysis.night.none")}</Empty>
      )}
      {missing.length > 0 && (
        <details class={css.analysisFold}>
          <summary>{t("analysis.night.missing", { count: missing.length })}</summary>
          <ul class={css.nightMissing}>
            {missing.map(item => (
              <li key={item.day}>
                <b>{shortDay(item.day)}</b> {item.reason || "—"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

function readSection(): WerteSection {
  try {
    const stored = localStorage.getItem("analysis-werte");
    return SECTIONS.find(section => section === stored) ?? "meals";
  } catch {
    return "meals";
  }
}

/** The summary of the chosen period as the page holds it while it loads. */
interface SummaryState {
  data: Summary | null;
  loading: boolean;
  failed: boolean;
}

function Werte({
  days,
  setDays,
  summary,
  onOpenMeal,
  onSettingsChanged,
  reload,
}: {
  days: number;
  setDays: (days: number) => void;
  summary: SummaryState;
  onOpenMeal: OpenMeal;
  onSettingsChanged: () => Promise<unknown>;
  reload: () => Promise<void>;
}) {
  const { data, loading, failed } = summary;
  const [section, setSection] = useState(readSection);
  const [applying, setApplying] = useState(false);
  const pick = (value: WerteSection) => {
    setSection(value);
    try {
      localStorage.setItem("analysis-werte", value);
    } catch {
      /* per-device convenience only */
    }
  };
  // "Übernehmen" on a sport kind saves the standard effect the server attached.
  async function apply(_event: unknown, change: SettingsPatch | Record<string, unknown>) {
    setApplying(true);
    try {
      await post("/api/settings", change);
      toast(t("analysis.sport.saved"));
      await onSettingsChanged();
      await reload();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setApplying(false);
    }
  }
  const notes = [
    data?.profile_sync_error && t("analysis.profileNotUpdated", { error: data.profile_sync_error }),
    data?.sync_error_days?.length && t("analysis.notLoaded", { count: data.sync_error_days.length }),
  ]
    .filter(Boolean)
    .join(" · ");
  const body =
    loading && !data ? (
      <Empty>{t("analysis.loading")}</Empty>
    ) : failed ? (
      <Empty>{t("analysis.failed")}</Empty>
    ) : !data ? null : section === "sport" ? (
      <SportAnalysis analysis={data.sport_analysis} apply={apply} />
    ) : section === "basal" ? (
      <>
        <BasalDrift drift={data.basal_drift} />
        <BasalAdjustments drift={data.basal_drift} />
        <NightSummary night={data.night} />
      </>
    ) : (
      <>
        <MealMisses groups={data.groups} />
        <Trend trend={data.trend} />
        <Misses misses={data.misses || {}} />
        <Calculations groups={data.groups} onOpenMeal={onOpenMeal} />
      </>
    );
  return (
    <div id="analysis-werte" class={`analysis-pane ${css.werte}`} inert={applying}>
      <div class={css.werteHead}>
        <div class={css.sectionTabs} role="tablist" id="werte-sections" aria-label={t("analysis.tabs.werte")}>
          {SECTIONS.map(key => (
            <button
              key={key}
              type="button"
              role="tab"
              data-section={key}
              aria-selected={section === key}
              onClick={() => pick(key)}
            >
              {t(`analysis.sections.${key}`)}
            </button>
          ))}
        </div>
        <label class={css.periodSelect}>
          <select
            id="summary-days"
            aria-label={t("analysis.period")}
            value={String(days)}
            onChange={event => setDays(Number(event.currentTarget.value))}
          >
            {PERIODS.map(([value, label]) => (
              <option key={value} value={String(value)}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {(loading && data) || notes ? (
        <p id="sync-progress" class="hint" role="status">
          {loading && data ? t("analysis.loading") : notes}
        </p>
      ) : null}
      {body}
    </div>
  );
}

// ---- Automatik ----
const tuningLabel = (key: string, value: Num) =>
  key === "basal_drift"
    ? t(Number(value) ? "analysis.tuning.on" : "analysis.off")
    : key === "percentile"
      ? `${num(value, 1)} %`
      : key === "surcharge"
        ? Number(value)
          ? gl(value, 0)
          : t("analysis.off")
        : key === "half_life"
          ? t("common.daysN", { count: Number(value), n: num(value, 1) })
          : t("common.daysN", { count: Number(value), n: num(value, 0) });
const tuningNames: Record<string, string> = Object.fromEntries(
  ["percentile", "surcharge", "half_life", "lookback", "basal_drift"].map(key => [key, t(`analysis.tuning.${key}`)]),
);
const tuningHints: Record<string, string> = Object.fromEntries(
  ["percentile", "surcharge", "half_life", "lookback", "basal_drift"].map(key => [
    key,
    t(`analysis.tuningHints.${key}`),
  ]),
);
const strategyText = (o: TradeoffOption) =>
  num(o.percentile, 1) +
  " % · " +
  (Number(o.surcharge_mgdl) ? `${t("analysis.surcharge")} ${gl(o.surcharge_mgdl, 0)}` : t("analysis.noSurcharge")) +
  " · " +
  t("analysis.tuning.half_life") +
  " " +
  t("analysis.daysShort", { n: num(o.half_life_days, 1) }) +
  " · " +
  t("common.days", { count: o.lookback_days });

function RangeBar({ below, inRange, above }: { below: number; inRange: number; above: number }) {
  const total = below + inRange + above || 1,
    pct = (value: number) => ((value * 100) / total).toFixed(2);
  return (
    <svg
      class={css.rangeBar}
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      role="img"
      aria-label={t("analysis.rangeLabel", { below, inRange, above })}
    >
      <rect class={css.rangeLow} x="0" width={pct(below)} height="8" />
      <rect class={css.rangeOk} x={pct(below)} width={pct(inRange)} height="8" />
      <rect
        class={css.rangeHigh}
        x={(Number(pct(below)) + Number(pct(inRange))).toFixed(2)}
        width={pct(above)}
        height="8"
      />
    </svg>
  );
}
const RangeCounts = ({ o }: { o: Pick<VariantStats, "below" | "in_range" | "above" | "median_glucose"> }) => (
  <span class={css.rangeNums}>
    <span class={css.rangeLow}>{o.below}</span> · <b class={css.rangeOk}>{o.in_range}</b> ·{" "}
    <span class={css.rangeHigh}>{o.above}</span>
    {o.median_glucose != null && (
      <small class={css.rangeMedian}>
        {t("analysis.median")} {gl(o.median_glucose, 0)}
      </small>
    )}
  </span>
);
const Delta = ({ value, label }: { value: Value; label: string }) => (
  <span class={Number(value) < 0 ? css.deltaGood : Number(value) > 0 ? css.deltaBad : ""}>
    {`${(Number(value) > 0 ? "+" : Number(value) < 0 ? "−" : "±") + Math.abs(Number(value))} ${label}`}
  </span>
);

function Explain({ d }: { d: DerivationData }) {
  const surcharge = Number(d.active_surcharge_mgdl);
  const weights = d.weights
    .map(
      item =>
        (item.age_days === 1 ? t("analysis.yesterday") : t("analysis.daysAgo", { count: item.age_days })) +
        " " +
        num(item.weight, 2),
    )
    .join(" · ");
  const exampleName = (item: Explanation) =>
    item.meal === "breakfast" && item.day_type
      ? `${names.breakfast} ${item.day_type === "work" ? t("dayType.work") : t("dayType.free")}`
      : names[item.meal];
  const surchargeNote = surcharge > 0 ? ` + ${t("analysis.explain.doseSurcharge", { mgdl: glNum(surcharge, 0) })}` : "";
  return (
    <>
      <div class={css.automatikChips}>
        {[
          [tuningNames.percentile, `${num(d.percentile, 1)} %`],
          [tuningNames.surcharge, surcharge ? gl(surcharge, 0) : t("analysis.off")],
          [tuningNames.half_life, t("common.daysN", { count: Number(d.half_life_days), n: num(d.half_life_days, 1) })],
          [tuningNames.lookback, t("common.days", { count: d.lookback_days })],
        ].map(([label, value]) => (
          <span key={label} class="chip">
            {label} <b>{value}</b>
          </span>
        ))}
      </div>
      <ol class={css.automatikSteps}>
        <li>{t("analysis.explain.meals", { days: d.lookback_days, weights })}</li>
        {surcharge > 0 && <li>{t("analysis.explain.subtract", { mgdl: glNum(surcharge, 0), factor: UNIT.factor })}</li>}
        <li>{t("analysis.explain.percentile", { percentile: num(d.percentile, 1) })}</li>
        <li>{t("analysis.explain.dose", { surcharge: surchargeNote })}</li>
      </ol>
      <p class="hint">{t("analysis.explain.example")}</p>
      <Table
        compact
        head={
          <>
            <th>{t("analysis.col.meal")}</th>
            <th>{t("analysis.col.meals")}</th>
            <th>{t("card.factor")}</th>
            <th>{t("analysis.col.typical")}</th>
            <th>{t("analysis.col.carbPart")}</th>
            <th>{t("analysis.tuning.surcharge")}</th>
            <th>{t("analysis.col.sum")}</th>
          </>
        }
      >
        {d.examples.map(item =>
          item.units_per_ke == null ? (
            <tr key={exampleName(item)}>
              <td>{exampleName(item)}</td>
              <td>{item.count}</td>
              <td colspan={5} class="hint">
                {t("analysis.tooFew", { min: item.min_meals })}
              </td>
            </tr>
          ) : (
            <tr key={exampleName(item)}>
              <td>{exampleName(item)}</td>
              <td>{item.count}</td>
              <td>
                <b>{factorNum(item.units_per_ke)}</b> {UNIT.factor}
              </td>
              <td>
                {num(item.carbs_g, 0)} g · {t("analysis.isf")} {glNum(item.isf, 0)}
              </td>
              <td>
                {carbUnitGrams == null
                  ? `${num(item.carbs_g, 0)} g ÷ ${factorNum(item.units_per_ke)}`
                  : num(Number(item.carbs_g) / carbUnitGrams, 1) +
                    " " +
                    UNIT.carbUnit +
                    " × " +
                    factorNum(item.units_per_ke)}{" "}
                = {num(item.carb_units, 1)} {UNIT.insulin}
              </td>
              <td>{surcharge ? `+ ${num(item.surcharge_units, 1)} ${UNIT.insulin}` : "—"}</td>
              <td>
                <b>
                  {num(item.total_units, 1)} {UNIT.insulin}
                </b>
              </td>
            </tr>
          ),
        )}
      </Table>
    </>
  );
}

function Tradeoffs({ trade, apply }: { trade: TradeoffsData; apply: Apply }) {
  const current = trade.current;
  const points = trade.cloud;
  const maxX = Math.max(1, ...points.map(p => p.below)),
    maxY = Math.max(1, ...points.map(p => p.above));
  const W = 320,
    H = 200,
    L = 34,
    B = 30,
    x = (v: number) => L + (v / maxX) * (W - L - 12),
    y = (v: number) => H - B - (v / maxY) * (H - B - 12);
  const ticks = (max: number, draw: (v: number) => JSX.Element) =>
    Array.from(new Set([0, Math.round(max / 2), max])).map(draw);
  const value = (o: TradeoffOption, key: string) =>
    key === "percentile"
      ? o.percentile
      : key === "surcharge"
        ? o.surcharge_mgdl
        : key === "half_life"
          ? o.half_life_days
          : o.lookback_days;
  const Option = ({ o, isCurrent }: { o: TradeoffOption; isCurrent?: boolean }) => (
    <li class={`${css.tradeoff}${isCurrent ? ` ${css.isCurrent}` : ""}`}>
      <div class={css.tradeoffHead}>
        <b>
          {isCurrent
            ? t("analysis.current")
            : o.changes.map(key => `${tuningNames[key]} ${tuningLabel(key, value(o, key))}`).join(" · ")}
        </b>
        <small>{strategyText(o)}</small>
        {!isCurrent && (
          <span class={css.tradeoffDelta}>
            <Delta value={o.delta_below} label={t("analysis.tooLow")} /> ·{" "}
            <Delta value={o.delta_above} label={t("analysis.tooHigh")} />
            {o.delta_median_glucose != null &&
              " · " +
                t("analysis.median") +
                " " +
                (Number(o.delta_median_glucose) >= 0 ? "+" : "−") +
                gl(Math.abs(Number(o.delta_median_glucose)), 0)}
          </span>
        )}
      </div>
      <RangeBar below={o.below} inRange={o.in_range} above={o.above} />
      <RangeCounts o={o} />
      {isCurrent ? (
        <span class="hint">{t("analysis.set")}</span>
      ) : (
        <button type="button" class={`quiet ${css.applyButton}`} onClick={event => apply(event, o.apply)}>
          {t("analysis.apply")}
        </button>
      )}
    </li>
  );
  return (
    <div class={css.tradeoffLayout}>
      <svg class={css.tradeoffPlot} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t("analysis.plotLabel")}>
        {ticks(maxX, v => (
          <text key={v} x={x(v)} y={H - B + 16} text-anchor="middle">
            {v}
          </text>
        ))}
        {ticks(maxY, v => (
          <text key={v} x={L - 8} y={y(v) + 4} text-anchor="end">
            {v}
          </text>
        ))}
        <line class="axis" x1={L} y1={H - B} x2={W - 6} y2={H - B} />
        <line class="axis" x1={L} y1={H - B} x2={L} y2="6" />
        <text class="axis-label" x={W - 6} y={H - 2} text-anchor="end">
          {t("analysis.below80", { value: glNum(80) })} →
        </text>
        <text class="axis-label" x={L + 4} y="12">
          {t("analysis.above160", { value: glNum(160) })} ↑
        </text>
        {points.map(p => (
          <circle key={`${p.below}-${p.above}`} class={css.cloud} cx={x(p.below)} cy={y(p.above)} r="3" />
        ))}
        <polyline class={css.line} points={trade.line.map(o => `${x(o.below)},${y(o.above)}`).join(" ")} />
        {trade.line.map(o => (
          <circle key={strategyText(o)} class={css.onLine} cx={x(o.below)} cy={y(o.above)} r="4.5" />
        ))}
        <circle class={css.current} cx={x(current.below)} cy={y(current.above)} r="7" />
      </svg>
      <div>
        <ul class={css.tradeoffList}>
          <Option o={current} isCurrent />
          {trade.line
            .filter(o => o.changes.length)
            .map(o => (
              <Option key={strategyText(o)} o={o} />
            ))}
        </ul>
        <p class="hint">
          {t("analysis.tradeoffHint", {
            meals: trade.meal_count,
            position: trade.line.some(o => !o.changes.length) ? t("analysis.onLine") : t("analysis.offLine"),
          })}
        </p>
      </div>
    </div>
  );
}

function Tuning({ d, apply }: { d: DerivationData; apply: Apply }) {
  const verdictText = (row: DerivationData["tuning"][number]) =>
    row.verdict === "better"
      ? t("analysis.verdict.better", { value: tuningLabel(row.key, row.options.find(o => o.best)?.value ?? "") })
      : row.verdict === "shift"
        ? t("analysis.verdict.shift")
        : t("analysis.verdict.none");
  return (
    <>
      {d.tuning.map(row => (
        <details key={row.key} class={css.tuningRow} open={row.verdict !== "none"}>
          <summary>
            <b>{tuningNames[row.key]}</b>
            <span class={`${css.verdict} ${VERDICT[row.verdict] ?? ""}`}>{verdictText(row)}</span>
            <small>{mealsText(row.meal_count)}</small>
          </summary>
          <p class="hint">{tuningHints[row.key]}</p>
          <ul class={css.tuningOptions}>
            {row.options.map(o => (
              <li key={o.value} class={(o.active ? css.isActive : "") + (o.best ? ` ${css.isBest}` : "")}>
                <span class={css.tuningLabel}>
                  {tuningLabel(row.key, o.value)}
                  {o.active && (
                    <>
                      {" "}
                      <small>{t("analysis.active")}</small>
                    </>
                  )}
                </span>
                <RangeBar below={o.below} inRange={o.in_range} above={o.above} />
                <RangeCounts o={o} />
                {o.active ? (
                  <span />
                ) : (
                  <button type="button" class={`quiet ${css.applyButton}`} onClick={event => apply(event, o.apply)}>
                    {t("analysis.apply")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      ))}
      <p class={`hint ${css.rangeLegend}`}>
        <span class={css.rangeLow}>■ {t("analysis.below80", { value: glNum(80) })}</span>{" "}
        <span class={css.rangeOk}>
          ■ {glNum(80)}–{glNum(160)}
        </span>{" "}
        <span class={css.rangeHigh}>■ {t("analysis.above160", { value: glNum(160) })}</span> ·{" "}
        {t("analysis.tuningLegend", { target: glNum(d.dose_target_mgdl, 0), noise: num(d.tuning[0].noise_meals, 1) })}
      </p>
    </>
  );
}

// Backtest matrix: where the endpoint glucose would have landed with each lookback, weighting
// strength (half-life) and percentile. The server marks the active cell and the best cells.
function Derivation({ d }: { d: DerivationData }) {
  const low = Number(d.glucose_low_mgdl),
    high = Number(d.glucose_high_mgdl);
  const variants = d.variants;
  const percentiles = variants.length ? variants[0].cells.map(cell => cell.percentile) : [];
  const total = variants.length ? variants[0].cells[0].stats.glucose_count : 0;
  if (!total)
    return (
      <p class={`hint ${css.derivationNote}`}>
        {t("analysis.matrix.noHistory", { days: d.backtest_days, min: d.min_meals })}
      </p>
    );
  const strength = (days: Num) => {
    const diff = Number(days) - 7;
    return (
      <>
        {t("analysis.daysShort", { n: num(days, 1) })}
        {diff < 0 ? (
          <>
            {" "}
            <small>{t("analysis.matrix.stronger")}</small>
          </>
        ) : diff > 0 ? (
          <>
            {" "}
            <small>{t("analysis.matrix.weaker")}</small>
          </>
        ) : (
          ""
        )}
      </>
    );
  };
  const Cell = ({ variant, cell }: { variant: MatrixRow; cell: MatrixCell }) => {
    const [below, inRange, above] = (["below", "in_range", "above"] as const).map(key => Number(cell.shares[key]));
    const isBest = cell.best === "overall",
      isPeriodBest = Boolean(cell.best);
    const notes = [
      isBest
        ? t("analysis.matrix.bestOverall")
        : isPeriodBest
          ? t("analysis.matrix.bestPeriod", { days: t("analysis.daysShort", { n: variant.lookback_days }) })
          : "",
      cell.stats.median_abs_deviation == null ? "" : `±${num(Number(cell.stats.median_abs_deviation) * 100, 0)} %`,
    ];
    return (
      <td
        class={
          css.matrixCell +
          (cell.active ? ` ${css.isActive}` : "") +
          (isPeriodBest ? ` ${css.isBest}` : "") +
          (isBest ? ` ${css.isOverallBest}` : "")
        }
      >
        {cell.active && <span class={css.activeBadge}>{t("analysis.matrix.active")}</span>}
        <svg class={css.rangeBar} viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
          <rect class={css.rangeLow} x="0" width={below.toFixed(2)} height="8" />
          <rect class={css.rangeOk} x={below.toFixed(2)} width={inRange.toFixed(2)} height="8" />
          <rect class={css.rangeHigh} x={(below + inRange).toFixed(2)} width={above.toFixed(2)} height="8" />
        </svg>
        <span class={css.rangeNums}>
          <span class={css.rangeLow}>{num(below, 0)}</span> · <b class={css.rangeOk}>{num(inRange, 0)} %</b> ·{" "}
          <span class={css.rangeHigh}>{num(above, 0)}</span>
        </span>
        {cell.stats.mean_glucose != null && (
          <span class={css.rangeGlucose}>
            Ø {glNum(cell.stats.mean_glucose, 0)} · {t("analysis.median")} {gl(cell.stats.median_glucose, 0)}
          </span>
        )}
        <small>{notes.filter(Boolean).join(" · ")}</small>
      </td>
    );
  };
  return (
    <>
      <p class={`hint ${css.derivationNote} ${css.rangeLegend}`}>
        <span class={css.rangeLow}>
          ■ {"<"} {num(low, 0)}
        </span>{" "}
        <span class={css.rangeOk}>
          ■ {num(low, 0)}–{num(high, 0)}
        </span>{" "}
        <span class={css.rangeHigh}>
          ■ {">"} {num(high, 0)}
        </span>{" "}
        · {t("analysis.matrix.legend", { low: num(low, 0) })}
      </p>
      <div class={css.tableWrap}>
        <table class={`analysis-table ${css.compact} ${css.matrix}`}>
          <thead>
            <tr>
              <th>{t("analysis.tuning.lookback")}</th>
              <th>{t("analysis.tuning.half_life")}</th>
              {percentiles.map(value => (
                <th key={value}>
                  {value === "surcharge" ? (
                    <>
                      {num(d.percentile, 1)} % + {t("analysis.surcharge")}{" "}
                      <small>{t("analysis.matrix.perMeal", { mgdl: glNum(d.surcharge_mgdl, 0) })}</small>
                    </>
                  ) : (
                    <>
                      {num(value, 1)} %
                      {Number(value) === 50 && (
                        <>
                          {" "}
                          <small>{t("analysis.median")}</small>
                        </>
                      )}
                    </>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {variants.map((variant, index) => {
              const first = index === 0 || variants[index - 1].lookback_days !== variant.lookback_days;
              return (
                <tr
                  key={`${variant.lookback_days}-${variant.half_life_days}`}
                  class={first ? css.matrixGroup : undefined}
                >
                  <td>{first ? t("common.days", { count: variant.lookback_days }) : ""}</td>
                  <td>{strength(variant.half_life_days)}</td>
                  {variant.cells.map(cell => (
                    <Cell key={cell.percentile} variant={variant} cell={cell} />
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p class={`hint ${css.derivationNote}`}>
        {t("analysis.matrix.note", {
          meals: mealsText(total),
          days: d.backtest_days,
          mgdl: glNum(d.surcharge_mgdl, 0),
          grams: num(d.surcharge_full_grams, 0),
        })}
      </p>
    </>
  );
}

// Information only: how much more insulin per KE breakfast needs on work days than on free days.
function DayTypeRatio({ d }: { d: DayTypeRatios }) {
  const pct = (number: Value) =>
    (Number(number) >= 0 ? "+" : "−") +
    Math.abs(Number(number) * 100).toLocaleString(locale, { maximumFractionDigits: 0 }) +
    " %";
  const value = (median: string | null, count: number) =>
    median == null ? (
      "—"
    ) : (
      <>
        {factorNum(median)} <small>({count})</small>
      </>
    );
  return (
    <>
      <Table
        compact
        head={
          <>
            <th>
              {t("dayType.free")}{" "}
              <small>
                {t("analysis.median")} {UNIT.factor}
              </small>
            </th>
            <th>
              {t("dayType.work")}{" "}
              <small>
                {t("analysis.median")} {UNIT.factor}
              </small>
            </th>
            <th>{t("analysis.stress.surcharge")}</th>
            <th>{t("analysis.stress.perDay")}</th>
          </>
        }
      >
        {Object.entries(d.meals).map(([kind, m]) => (
          <tr key={kind}>
            <td>{value(m.free_median, m.free_count)}</td>
            <td>{value(m.work_median, m.work_count)}</td>
            <td>
              <b>{m.surcharge == null ? "—" : pct(m.surcharge)}</b>
            </td>
            <td class={css.surchargeCell}>
              {m.singles.length ? (
                <>
                  {pct(m.single_median)}{" "}
                  <small>
                    (
                    {t("analysis.stress.singles", {
                      count: m.singles.length,
                      low: pct(m.single_min),
                      high: pct(m.single_max),
                    })}
                    )
                  </small>
                  <br />
                  <small class={css.surchargeDays}>
                    {m.singles
                      .map(
                        item =>
                          dayDate(item.day, { weekday: "short", day: "numeric", month: "numeric" }) +
                          " " +
                          pct(item.surcharge),
                      )
                      .join(" · ")}
                  </small>
                </>
              ) : (
                "—"
              )}
            </td>
          </tr>
        ))}
      </Table>
      <p class={`hint ${css.derivationNote}`}>
        {t("analysis.stress.note", { neighbours: d.neighbours, days: d.reference_days })}
      </p>
    </>
  );
}

function Automatik({
  summary,
  getSettings,
  onSettingsChanged,
  reload,
}: {
  summary: SummaryState;
  getSettings: () => Settings | null | undefined;
  onSettingsChanged: () => Promise<unknown>;
  reload: () => Promise<void>;
}) {
  const { data, loading } = summary;
  const d = data?.suggestion_derivation;
  const [applying, setApplying] = useState(false);
  // Each "Übernehmen" saves the change the server attached; the toast offers the previous values back.
  async function apply(_event: unknown, change: SettingsPatch | Record<string, unknown>) {
    const previous = Object.fromEntries(
      (["auto_percentile", "auto_half_life_days", "auto_lookback_days", "auto_method", "auto_surcharge_mgdl"] as const)
        .map(key => [key, getSettings()?.[key]])
        .filter(([, value]) => value != null),
    );
    const save = async (payload: SettingsPatch | Record<string, unknown>, message: string) => {
      setApplying(true);
      try {
        await post("/api/settings", payload);
        toast(
          message,
          false,
          payload === change ? { label: t("common.undo"), run: () => save(previous, t("analysis.restored")) } : null,
        );
        await onSettingsChanged();
        await reload();
      } catch (error) {
        toast(errorText(error), true);
      } finally {
        setApplying(false);
      }
    };
    await save(change, t("analysis.applied"));
  }
  const trade = d?.tradeoffs;
  return (
    <div id="analysis-automatik" class="analysis-pane" inert={applying}>
      <Section
        title={t("analysis.howItWorks")}
        hint={{ text: loading ? t("analysis.calculating") : "", role: "status" }}
      >
        <div id="automatik-explain">{d?.tuning && <Explain d={d} />}</div>
      </Section>
      <Section title={t("analysis.alternatives")} hint={trade ? mealsText(trade.meal_count) : ""}>
        <div id="automatik-tradeoffs">
          {d?.tuning &&
            trade &&
            (trade.meal_count ? (
              <Tradeoffs trade={trade} apply={apply} />
            ) : (
              <Empty>{t("analysis.noHistory", { days: d.backtest_days, min: d.min_meals })}</Empty>
            ))}
        </div>
      </Section>
      <Section title={t("analysis.whichControl")} hint={trade?.meal_count ? t("analysis.oneAtATime") : ""}>
        <div id="automatik-tuning">{d?.tuning && trade && trade.meal_count > 0 && <Tuning d={d} apply={apply} />}</div>
      </Section>
      <details class={`${css.analysisList} panel ${css.analysisDetails}`}>
        <summary>
          <h2>{t("analysis.allCombinations")}</h2>
          <span class="hint">
            {d
              ? t("analysis.matrix.active") +
                ": " +
                t("analysis.daysShort", { n: d.lookback_days }) +
                " · " +
                t("analysis.tuning.half_life") +
                " " +
                t("analysis.daysShort", { n: num(d.half_life_days, 1) }) +
                " · " +
                num(d.percentile, 1) +
                " %" +
                (d.method === "surcharge" ? ` + ${t("analysis.surcharge")}` : "")
              : ""}
          </span>
        </summary>
        <div id="suggestion-derivation">{d && <Derivation d={d} />}</div>
      </details>
      {data?.day_types !== false && (
        <details class={`${css.analysisList} panel ${css.analysisDetails}`}>
          <summary>
            <h2>{t("analysis.stress.title")}</h2>
            <span class="hint">
              {data?.day_type_ratio ? t("analysis.lastDays", { count: data.day_type_ratio.days }) : ""}
            </span>
          </summary>
          <div id="day-type-ratio">{data?.day_type_ratio && <DayTypeRatio d={data.day_type_ratio} />}</div>
        </details>
      )}
    </div>
  );
}

// ---- Gerichte: each dish with how its main meals turned out ----
const MEAL_NAMES: Record<string, string> = {
  breakfast: t("meal.short.breakfast"),
  lunch: t("meal.short.lunch"),
  dinner: t("meal.short.dinner"),
};

function Dish({
  dish,
  all,
  open,
  onToggle,
  act,
}: {
  dish: DishData;
  all: DishData[];
  open: boolean;
  onToggle: (open: boolean) => void;
  act: (body: Record<string, unknown>) => Promise<void>;
}) {
  const [armed, setArmed] = useState(false);
  const outcome = dish.outcome;
  const others = all.filter(other => other.id !== dish.id);
  return (
    <details class={css.dishItem} open={open} onToggle={event => onToggle(event.currentTarget.open)}>
      <summary>
        <strong>{dish.name}</strong>
        {dish.category && (
          <>
            {" "}
            <span class="place-badge">{dish.category}</span>
          </>
        )}
        {dish.archived && (
          <>
            {" "}
            <span class="outlier-badge">{t("dishes.archived")}</span>
          </>
        )}
        <span class={`hint ${css.dishHint}`}>{dish.hint}</span>
      </summary>
      {outcome.meals > 0 && (
        <p class="hint">
          {t("dishes.outcome", { meals: outcome.meals, valid: outcome.valid })}
          {outcome.delta_mgdl != null &&
            ` · ${t("dishes.medianChange", { value: signedChange(outcome.delta_mgdl, 0) })}`}
          {outcome.end_mgdl != null && ` · ${t("dishes.medianEnd", { value: glNum(outcome.end_mgdl, 0) })}`}
        </p>
      )}
      {dish.history.length ? (
        <Table
          compact
          head={
            <>
              <th>{t("analysis.col.meal")}</th>
              <th>{t("card.carbs")}</th>
              <th>{t("card.insulin")}</th>
              <th>{t("card.factor")}</th>
              <th>{t("dishes.vsUsual")}</th>
              <th>{t("dishes.bg")}</th>
              <th>{t("common.place")}</th>
            </>
          }
        >
          {dish.history.map(row => (
            <tr key={row.meal_id}>
              <td>
                {dayDate(row.day, { day: "numeric", month: "numeric" })} {(row.meal && MEAL_NAMES[row.meal]) || ""}
              </td>
              <td>{row.carbs_g != null ? `${num(row.carbs_g, 0)} g` : "—"}</td>
              <td>{row.rapid_units != null ? `${num(row.rapid_units)} ${UNIT.insulin}` : "—"}</td>
              <td>
                {row.factor != null
                  ? factorNum(row.factor)
                  : row.excluded
                    ? t("history.excluded")
                    : t("dishes.noFactor")}
              </td>
              <td>{row.ratio != null ? signedPercent(row.ratio) : "—"}</td>
              <td>
                {row.g0_mgdl != null && row.g_end_mgdl != null
                  ? `${glNum(row.g0_mgdl, 0)} → ${glNum(row.g_end_mgdl, 0)}`
                  : "—"}
              </td>
              <td>{row.place || ""}</td>
            </tr>
          ))}
        </Table>
      ) : (
        <p class="hint">{t("dishes.noMeals")}</p>
      )}
      <div class={css.dishEdit}>
        <input
          type="text"
          class="dish-name"
          maxlength={60}
          value={dish.name}
          aria-label={t("dishes.name")}
          onChange={event => act({ action: "rename", id: dish.id, name: event.currentTarget.value })}
        />
        <input
          type="text"
          class="dish-category"
          maxlength={40}
          value={dish.category ?? ""}
          placeholder={t("dishes.category")}
          aria-label={t("dishes.category")}
          onChange={event => act({ action: "category", id: dish.id, category: event.currentTarget.value })}
        />
        {others.length > 0 && (
          <select
            class="dish-merge"
            aria-label={t("dishes.mergeWith")}
            value=""
            onChange={event =>
              event.currentTarget.value && act({ action: "merge", id: dish.id, into_id: event.currentTarget.value })
            }
          >
            <option value="">{t("dishes.mergeWithOption")}</option>
            {others.map(other => (
              <option key={other.id} value={String(other.id)}>
                {other.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          class="quiet"
          onClick={() => act({ action: "archive", id: dish.id, archived: !dish.archived })}
        >
          {dish.archived ? t("dishes.unarchive") : t("dishes.archive")}
        </button>
        <button
          type="button"
          class="quiet delete-treatment"
          onClick={() => (armed ? act({ action: "delete", id: dish.id }) : setArmed(true))}
        >
          {armed ? t("common.reallyDelete") : t("common.delete")}
        </button>
      </div>
    </details>
  );
}

function Dishes() {
  const [data, setData] = useState<DishesView | null>(null);
  const [open, setOpen] = useState(() => new Set<number>());
  // Each change sends the action; the answer is the whole catalogue, drawn afresh.
  const act = async (body: Record<string, unknown>) => {
    try {
      setData(await post<DishesView>("/api/dishes", body));
    } catch (error) {
      toast(errorText(error), true);
      setData(current => current && { ...current });
    }
  };
  useEffect(() => {
    api<DishesView>("/api/dishes")
      .then(setData)
      .catch(error => toast(errorText(error), true));
  }, []);
  const dishes = data?.dishes || [];
  return (
    <div id="analysis-gerichte" class="analysis-pane">
      <Section
        title={t("analysis.tabs.gerichte")}
        hint={
          data ? `${t("dishes.count", { count: dishes.length })} · ${t("analysis.lastDays", { count: data.days })}` : ""
        }
      >
        <div id="dishes-list" aria-live="polite">
          {data &&
            (dishes.length ? (
              dishes.map(dish => (
                <Dish
                  key={dish.id}
                  dish={dish}
                  all={dishes}
                  act={act}
                  open={open.has(dish.id)}
                  onToggle={isOpen =>
                    setOpen(current => {
                      const next = new Set(current);
                      if (isOpen) next.add(dish.id);
                      else next.delete(dish.id);
                      return next;
                    })
                  }
                />
              ))
            ) : (
              <p class="hint">{t("dishes.none")}</p>
            ))}
        </div>
      </Section>
    </div>
  );
}

// The whole page. `reloadKey` changes whenever the summary must be fetched again (the page is opened,
// or something it shows changed elsewhere); `tab` and `onTab` keep the sub-page in the URL.
export function AnalysisView({
  tab,
  onTab,
  reloadKey,
  getSettings,
  onSettings,
  onSettingsChanged,
  onOpenMeal,
}: {
  tab: AnalysisTab;
  onTab: (tab: AnalysisTab) => void;
  reloadKey: number;
  getSettings: () => Settings | null | undefined;
  onSettings?: (settings: Settings) => void;
  onSettingsChanged: () => Promise<unknown>;
  onOpenMeal: OpenMeal;
}) {
  const [days, setDays] = useState(14);
  const [summary, setSummary] = useState<SummaryState>({ data: null, loading: true, failed: false });
  const request = useRef(0);
  async function load() {
    const id = ++request.current;
    setSummary(current => ({ ...current, loading: true, failed: false }));
    try {
      const data = await api<Summary>(`/api/summary?days=${days}`, { timeout: null });
      // The summary endpoint may refresh the Nightscout profile before calculating.
      onSettings?.((await api<SettingsView>("/api/settings")).settings);
      if (id === request.current) setSummary({ data, loading: false, failed: false });
    } catch (error) {
      if (id === request.current) setSummary({ data: null, loading: false, failed: true });
      toast(errorText(error), true);
    }
  }
  useEffect(() => {
    load();
  }, [reloadKey, days]);
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{t("analysis.title")}</h1>
        </div>
        <div class={`${css.segmented} analysis-tabs`} role="tablist" aria-label={t("nav.analysis")}>
          {TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              data-analysis-tab={key}
              aria-selected={tab === key}
              onClick={() => onTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {tab === "werte" && (
        <Werte
          days={days}
          setDays={setDays}
          summary={summary}
          onOpenMeal={onOpenMeal}
          onSettingsChanged={onSettingsChanged}
          reload={load}
        />
      )}
      {tab === "automatik" && (
        <Automatik summary={summary} getSettings={getSettings} onSettingsChanged={onSettingsChanged} reload={load} />
      )}
      {tab === "gerichte" && <Dishes />}
    </>
  );
}
