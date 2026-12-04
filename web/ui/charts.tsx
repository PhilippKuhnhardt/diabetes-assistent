// Glucose charts: the day overview ("Verlauf", "Tag durchgehen"), each meal's curve with its counted
// window, and the interactive window editor. The server sends readings with their colour tone, target
// bands, events and each meal's window; the chart only places them. Chart units equal CSS pixels at
// the measured width, so text and touch targets keep their size.
import { Fragment, type JSX, type RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type {
  DayMeal,
  DayPayload,
  DayTreatment,
  EditorReading,
  EntryPoint,
  TargetBand,
  WindowReading,
} from "../api.ts";
import css from "./charts.module.css";
import { t } from "./i18n.ts";
import { MINUTE, num, sportNames, timeOnly, UNIT } from "./lib.tsx";
import { prefs } from "./prefs.ts";
import { MGDL_PER_MMOL, mmol } from "./units.ts";

// Grid lines every 50 mg/dL, or every 3 mmol/L.
const GRID_STEP = mmol ? 3 * MGDL_PER_MMOL : 50;
const gridLabel = (g: number) => (mmol ? String(Math.round(g / MGDL_PER_MMOL)) : String(g));

/** Where a chart draws, in CSS pixels at the measured width. */
export interface Layout {
  width: number;
  left: number;
  right: number;
  plotTop: number;
  plotBottom: number;
  height: number;
  compact?: boolean;
  lanes: { insulin: number; carbs: number; sport: number };
}

/** A meal's counted window in milliseconds, with the CGM value at both handles. */
export interface MealRange {
  mealAt: number;
  start: number;
  end: number;
  autoStart: number;
  autoEnd: number;
  manual: boolean;
  startGlucose: WindowReading | null;
  endGlucose: WindowReading | null;
  sourceId: string | null;
}

/** What a chart shows of a window: a meal's, or the whole day (start and end infinite). */
export type ChartRange = Pick<MealRange, "mealAt" | "start" | "end"> & Partial<MealRange>;

/** The time span a chart shows, in milliseconds. */
export interface View {
  from: number;
  to: number;
}

/** A glucose point in milliseconds and mg/dL. */
export interface Point {
  t: number;
  g: number;
  tone: string;
}

/** An event in the chart's lanes. */
export type ChartEvent =
  | { kind: "sport"; t: number; end: number; label: string; id?: undefined }
  | { kind: "insulin" | "carbs"; id: string; t: number; amount: number; rapid?: boolean; end?: undefined };

/** A manual window's limits in milliseconds. */
export interface Limits {
  lead: number;
  lag: number;
  min: number;
  max: number;
}

interface Scales {
  x: (t: number) => number;
  y: (g: number) => number;
  top: number;
  bottom: number;
}

export function chartLayout(width: number): Layout {
  const clamped = Math.max(300, Math.min(900, Math.round(width || 600)));
  return {
    width: clamped,
    left: 36,
    right: clamped - 12,
    plotTop: 70,
    plotBottom: 258,
    height: 284,
    lanes: { insulin: 14, carbs: 34, sport: 46 },
  };
}

// Verlauf's meal cards: the same chart, lower, with its event lanes kept.
export function compactLayout(width: number): Layout {
  const clamped = Math.max(260, Math.min(900, Math.round(width || 600)));
  return {
    width: clamped,
    left: 30,
    right: clamped - 8,
    plotTop: 50,
    plotBottom: 150,
    height: 172,
    compact: true,
    lanes: { insulin: 10, carbs: 26, sport: 34 },
  };
}

// The width of an element, kept current while it is resized, opened (a <details>) or shown again.
export function useWidth<T extends HTMLElement = HTMLDivElement>(): [RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const observer = new ResizeObserver(() => setWidth(node.clientWidth));
    observer.observe(node);
    setWidth(node.clientWidth);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export function glucosePoints(entries: EntryPoint[]): Point[] {
  return entries
    .map(point => ({ t: new Date(point.at).getTime(), g: Number(point.sgv), tone: point.tone }))
    .filter(point => Number.isFinite(point.g))
    .sort((a, b) => a.t - b.t);
}

// The server sends each meal's counted window and the CGM value at both ends.
export function mealWindow(meal: Pick<DayMeal, "at" | "window" | "source_id">): MealRange {
  const window = meal.window;
  const time = (value: string) => new Date(value).getTime();
  return {
    mealAt: time(meal.at),
    start: time(window.start),
    end: time(window.end),
    autoStart: time(window.auto_start),
    autoEnd: time(window.auto_end),
    manual: window.manual,
    startGlucose: window.start_glucose,
    endGlucose: window.end_glucose,
    sourceId: meal.source_id || null,
  };
}

export function chartEvents(treatments: DayTreatment[]): ChartEvent[] {
  return treatments.flatMap((item): ChartEvent[] => {
    const at = new Date(item.at).getTime();
    if (item.eventType === "Exercise") {
      return [
        {
          kind: "sport",
          t: at,
          end: at + Number(item.duration || 0) * MINUTE,
          label: (item.sport_type && sportNames[item.sport_type]) || t("sport.sport"),
        },
      ];
    }
    const result: ChartEvent[] = [];
    if (Number(item.insulin) > 0)
      result.push({ kind: "insulin", id: item.id, t: at, amount: Number(item.insulin), rapid: Boolean(item.rapid) });
    if (Number(item.carbs) > 0) result.push({ kind: "carbs", id: item.id, t: at, amount: Number(item.carbs) });
    return result;
  });
}

// The server's limits for a manual meal window, in milliseconds.
export function windowLimits(dayData: Pick<DayPayload, "window_limits"> | null | undefined): Limits {
  const limits = dayData?.window_limits || { lead_minutes: 120, lag_minutes: 120, min_minutes: 30, max_minutes: 600 };
  return {
    lead: limits.lead_minutes * MINUTE,
    lag: limits.lag_minutes * MINUTE,
    min: limits.min_minutes * MINUTE,
    max: limits.max_minutes * MINUTE,
  };
}

export function chartView(
  range: Pick<MealRange, "start" | "end" | "autoStart" | "autoEnd" | "mealAt">,
  limits: Limits,
): View {
  const from = Math.min(range.start, range.autoStart) - 45 * MINUTE;
  const to = Math.max(range.end, range.autoEnd, range.mealAt + 240 * MINUTE) + 75 * MINUTE;
  return {
    from: Math.max(from, range.mealAt - limits.lead - 30 * MINUTE),
    to: Math.min(to, range.mealAt + limits.max + 60 * MINUTE),
  };
}

export function chartScales(layout: Layout, view: View, points: Point[]): Scales {
  const visible = points.filter(point => point.t >= view.from && point.t <= view.to).map(point => point.g);
  const top = Math.max(300, Math.ceil((Math.max(0, ...visible) + 20) / 50) * 50);
  const bottom = Math.min(40, Math.floor((Math.min(400, ...visible) - 10) / 10) * 10);
  return {
    x: (t: number) => layout.left + ((t - view.from) / (view.to - view.from)) * (layout.right - layout.left),
    y: (g: number) => layout.plotBottom - ((g - bottom) / (top - bottom)) * (layout.plotBottom - layout.plotTop),
    top,
    bottom,
  };
}

// The meal's own entry (carbs and bolus) always counts, even when the start was moved after it.
export const windowIncludes = (range: ChartRange, event: ChartEvent): boolean =>
  Boolean(range.sourceId && event.id === range.sourceId) || (event.t >= range.start && event.t < range.end);

const ICONS: Record<"insulin" | "carbs", JSX.Element> = {
  insulin: <path d="M-5 5l3-3m-1-1 6-6 3 3-6 6zM4-7l3 3M5-8l3 3" />,
  carbs: <path d="M0-3c-2-2-6-1-6 3s3 7 6 7 6-3 6-7-4-5-6-3zM0-3c0-2 1-4 3-5" />,
};

function EventLanes({
  events,
  scales,
  view,
  range,
  layout,
}: {
  events: ChartEvent[];
  scales: Scales;
  view: View;
  range: ChartRange;
  layout: Layout;
}) {
  const labelEnds: Partial<Record<ChartEvent["kind"], number>> = {};
  const shown = events
    .filter(event => (event.end || event.t) >= view.from && event.t <= view.to)
    .sort((a, b) => a.t - b.t);
  const iconsCovered = (kind: ChartEvent["kind"], from: number, to: number, own: ChartEvent) =>
    shown.some(
      other => other !== own && other.kind === kind && scales.x(other.t) + 8 > from && scales.x(other.t) - 8 < to,
    );
  return shown.map(event => {
    const x = scales.x(Math.max(event.t, view.from));
    const included = windowIncludes(range, event) ? ` ${css.isIncluded}` : "";
    if (event.kind === "sport") {
      const width = Math.max(4, scales.x(Math.min(event.end, view.to)) - x);
      const top = layout.lanes.sport;
      return (
        <g key={`sport-${event.t}`} class={`${css.chartEvent} ${css.sport}${included}`}>
          <rect x={x.toFixed(1)} y={top} width={width.toFixed(1)} height="14" rx="4" />
          <text x={(x + 4).toFixed(1)} y={top + 11}>
            {event.label}
          </text>
        </g>
      );
    }
    const y = layout.lanes[event.kind];
    const label = event.kind === "insulin" ? `${num(event.amount, 1)} ${UNIT.insulin}` : `${num(event.amount, 0)} g`;
    // Labels near the right edge flip left; a label that would overlap its lane neighbour is left out.
    const labelWidth = label.length * 6;
    const flip = x + 10 + labelWidth > layout.right;
    const textStart = flip ? x - 10 - labelWidth : x + 10;
    const showLabel =
      textStart >= (labelEnds[event.kind] ?? -Infinity) &&
      !iconsCovered(event.kind, textStart, textStart + labelWidth, event);
    if (showLabel) labelEnds[event.kind] = textStart + labelWidth + 4;
    return (
      <g
        key={`${event.kind}-${event.id}`}
        class={`${css.chartEvent} ${css[event.kind]}${event.rapid === false ? ` ${css.nonRapid}` : ""}${included}`}
      >
        <line x1={x.toFixed(1)} y1={y + 9} x2={x.toFixed(1)} y2={layout.plotBottom} class={css.eventGuide} />
        <g transform={`translate(${x.toFixed(1)} ${y})`}>{ICONS[event.kind]}</g>
        {showLabel && (
          <text x={(flip ? x - 10 : x + 10).toFixed(1)} y={y + 4} text-anchor={flip ? "end" : undefined}>
            {label}
          </text>
        )}
      </g>
    );
  });
}

type HandleName = "start" | "end";
/** A handle's glucose: the server's window reading, or the editor's reading at the minute. */
type HandleReading = Pick<EditorReading, "tone"> & { value: string | null };

function Handle({
  name,
  at,
  scales,
  layout,
  interactive,
  reading,
  active,
  snapped,
}: {
  name: HandleName;
  at: number;
  scales: Scales;
  layout: Layout;
  interactive: boolean;
  reading: HandleReading | null | undefined;
  active: boolean;
  snapped: boolean;
}) {
  const value = reading?.value != null ? Number(reading.value) : null;
  const dotY = value == null ? layout.plotBottom : scales.y(value);
  const label = name === "start" ? t("window.startHandle") : t("window.endHandle");
  return (
    <g
      class={`${css.windowHandle}${active ? ` ${css.isActive}` : ""}${snapped ? ` ${css.isSnapped}` : ""}`}
      data-handle={name}
      transform={`translate(${scales.x(at).toFixed(1)} 0)`}
      // Only the editor's handles are sliders; the meal card's curve only shows them.
      {...(interactive
        ? {
            tabindex: 0,
            role: "slider",
            "aria-label": label,
            "aria-valuetext": t("common.clock", { time: timeOnly(at) }),
          }
        : {})}
    >
      <line class={css.handleLine} x1="0" y1={layout.plotTop - 6} x2="0" y2={interactive ? 290 : layout.plotBottom} />
      <circle
        class={css.handleDot}
        data-tone={reading?.tone || "none"}
        cx="0"
        cy={dotY.toFixed(1)}
        r={interactive ? 7 : 4.5}
        hidden={value == null}
      />
      {interactive && (
        <>
          <rect class={css.handleHit} x="-24" y="62" width="48" height="262" />
          <g class={css.handleKnob}>
            <rect x="-21" y="288" width="42" height="30" rx="15" />
            <path d="M-5 297v12M0 297v12M5 297v12" />
          </g>
        </>
      )}
    </g>
  );
}

// One chart. `range` is a meal window (or {start: -Infinity, end: Infinity, mealAt} for the day),
// `overview` draws the day without a window, `editor` adds the window editor's handles and readings.
// `sport` lists sessions acting on a meal ({from, until} of their effect): a blue band along the bottom, darker
// where it lies inside the window, so the share a meal takes is visible.
/** The window editor's part of a chart: its readings, the handle moved and where handles snapped. */
export interface EditorState {
  reading: (t: number) => EditorReading | null;
  active: HandleName;
  snapped: Partial<Record<HandleName, { t: number; label: string } | null>>;
}

export function GlucoseChart({
  layout,
  range,
  view,
  entries,
  treatments,
  bands,
  overview,
  clipId,
  editor,
  sport,
}: {
  layout: Layout;
  range: ChartRange;
  view: View;
  entries: EntryPoint[];
  treatments: DayTreatment[];
  bands: TargetBand[] | null | undefined;
  overview?: boolean;
  clipId?: string;
  editor?: EditorState;
  sport?: { from: number; until: number }[];
}) {
  const interactive = Boolean(editor);
  const points = glucosePoints(entries);
  const scales = chartScales(layout, view, points);
  const visible = points.filter(point => point.t >= view.from - 10 * MINUTE && point.t <= view.to + 10 * MINUTE);
  const height = interactive ? 324 : layout.height;
  const { left, right, plotTop, plotBottom, width } = layout;
  const grid: number[] = [];
  for (let g = Math.ceil(scales.bottom / GRID_STEP) * GRID_STEP; g <= scales.top; g += GRID_STEP) grid.push(g);
  const hour = 60 * MINUTE;
  const step =
    [1, 2, 3, 6]
      .map(hours => hours * hour)
      .find(candidate => ((view.to - view.from) / candidate) * 48 <= right - left) || 6 * hour;
  const ticks: number[] = [];
  for (let t = Math.ceil(view.from / step) * step; t <= view.to; t += step) ticks.push(t);
  const limit = (g: number, className: string) =>
    g > scales.bottom && g < scales.top ? (
      <line class={className} x1={left} x2={right} y1={scales.y(g).toFixed(1)} y2={scales.y(g).toFixed(1)} />
    ) : null;
  const segments: string[][] = [];
  let segment: string[] = [];
  visible.forEach((point, index) => {
    if (index && point.t - visible[index - 1].t > 15 * MINUTE) {
      segments.push(segment);
      segment = [];
    }
    segment.push(`${scales.x(point.t).toFixed(1)},${scales.y(point.g).toFixed(1)}`);
  });
  segments.push(segment);
  const last = visible.filter(point => point.t <= view.to).pop();
  const bandRects = (bands || []).map(band => {
    const from = Math.max(new Date(band.from).getTime(), view.from),
      to = Math.min(new Date(band.to).getTime(), view.to);
    const high = Math.min(Number(band.high_mgdl), scales.top),
      low = Math.max(Number(band.low_mgdl), scales.bottom);
    if (to <= from || high <= low) return null;
    return (
      <rect
        key={band.from}
        class={css.targetBand}
        x={scales.x(from).toFixed(1)}
        y={scales.y(high).toFixed(1)}
        width={(scales.x(to) - scales.x(from)).toFixed(1)}
        height={(scales.y(low) - scales.y(high)).toFixed(1)}
      />
    );
  });
  const label = overview
    ? t("chart.overviewLabel", { from: timeOnly(view.from), to: timeOnly(view.to) })
    : t("chart.windowLabel", { from: timeOnly(range.start), to: timeOnly(range.end) });
  const clip = clipId || (overview ? "overview-clip" : interactive ? "editor-clip" : `chart-clip-${range.mealAt}`);
  const reading = (name: HandleName) =>
    editor ? editor.reading(range[name]) : name === "start" ? range.startGlucose : range.endGlucose;
  return (
    <svg
      class={`${css.windowChartSvg}${interactive ? " is-interactive" : ""}`}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={label}
    >
      <defs>
        <clipPath id={clip}>
          <rect x={left} y="0" width={right - left} height={height} />
        </clipPath>
      </defs>
      <rect class={css.plotBg} x={left} y={plotTop} width={right - left} height={plotBottom - plotTop} />
      <g clip-path={`url(#${clip})`}>
        {bandRects}
        {grid.map(g => (
          <line key={g} class={css.grid} x1={left} x2={right} y1={scales.y(g).toFixed(1)} y2={scales.y(g).toFixed(1)} />
        ))}
        {limit(prefs.highMgdl, css.limitHigh)}
        {limit(prefs.lowMgdl, css.limitLow)}
        {!overview && (
          <rect
            class={css.windowShade}
            x={scales.x(range.start).toFixed(1)}
            y={plotTop - 6}
            width={(scales.x(range.end) - scales.x(range.start)).toFixed(1)}
            height={plotBottom - plotTop + 6}
          />
        )}
        {!overview &&
          (range.manual || interactive) &&
          (range.autoStart !== range.start || range.autoEnd !== range.end) &&
          [range.autoStart ?? range.start, range.autoEnd ?? range.end].map(t => (
            <line
              key={t}
              class={css.autoMarker}
              x1={scales.x(t).toFixed(1)}
              x2={scales.x(t).toFixed(1)}
              y1={plotTop}
              y2={plotBottom}
            />
          ))}
        {(sport || []).map(band => {
          const from = Math.max(band.from, view.from),
            to = Math.min(band.until, view.to);
          const inFrom = Math.max(from, range.start),
            inTo = Math.min(to, range.end);
          if (to <= from) return null;
          return (
            <g key={band.from} class={css.sportBand}>
              <rect
                x={scales.x(from).toFixed(1)}
                y={plotBottom - 7}
                width={(scales.x(to) - scales.x(from)).toFixed(1)}
                height="7"
              />
              {inTo > inFrom && (
                <rect
                  class={css.isInside}
                  x={scales.x(inFrom).toFixed(1)}
                  y={plotBottom - 7}
                  width={(scales.x(inTo) - scales.x(inFrom)).toFixed(1)}
                  height="7"
                />
              )}
            </g>
          );
        })}
        <EventLanes events={chartEvents(treatments)} scales={scales} view={view} range={range} layout={layout} />
        {segments
          .filter(item => item.length > 1)
          .map(item => (
            <polyline key={item[0]} class={css.curve} points={item.join(" ")} />
          ))}
        {overview
          ? last && (
              <circle
                class={css.handleDot}
                data-tone={last.tone || "none"}
                cx={scales.x(last.t).toFixed(1)}
                cy={scales.y(last.g).toFixed(1)}
                r="4.5"
              />
            )
          : (["start", "end"] as const).map(name => (
              <Handle
                key={name}
                name={name}
                at={range[name]}
                scales={scales}
                layout={layout}
                interactive={interactive}
                reading={reading(name)}
                active={editor?.active === name}
                snapped={Boolean(editor?.snapped[name])}
              />
            ))}
      </g>
      <line class="axis" x1={left} x2={right} y1={plotBottom} y2={plotBottom} />
      {ticks.map(t => (
        <Fragment key={t}>
          <line
            class={css.tick}
            x1={scales.x(t).toFixed(1)}
            x2={scales.x(t).toFixed(1)}
            y1={plotBottom}
            y2={plotBottom + 5}
          />
          <text class="x-label" x={scales.x(t).toFixed(1)} y={plotBottom + 19} text-anchor="middle">
            {timeOnly(t)}
          </text>
        </Fragment>
      ))}
      {grid.map(g => (
        <text key={g} class="y-label" x={left - 6} y={(scales.y(g) + 4).toFixed(1)} text-anchor="end">
          {gridLabel(g)}
        </text>
      ))}
      {!layout.compact && (
        <text class={css.yUnit} x="2" y={plotTop - 16}>
          {UNIT.glucose}
        </text>
      )}
    </svg>
  );
}

// The day as one chart: today the last hours up to now, otherwise the whole day.
export function DayChart({
  data,
  view,
  clipId,
  className,
  id,
}: {
  data: DayPayload | null | undefined;
  view: View;
  clipId?: string;
  className?: string;
  id?: string;
}) {
  const [ref, width] = useWidth();
  return (
    <div id={id} class={className} ref={ref}>
      {width > 0 && data && (
        <GlucoseChart
          layout={chartLayout(width)}
          range={{ start: -Infinity, end: Infinity, mealAt: view.from }}
          view={view}
          entries={data.entries}
          treatments={data.treatments}
          bands={data.target_bands}
          overview
          clipId={clipId}
        />
      )}
    </div>
  );
}

// A meal's curve with its counted window; drawn once its block is open and has a width.
export function MealChart({ meal, data, compact }: { meal: DayMeal; data: DayPayload; compact?: boolean }) {
  const [ref, width] = useWidth();
  const range = mealWindow(meal);
  const sport = (meal.sport?.events || [])
    .filter(event => event.effect_from && event.effect_until)
    .map(event => ({ from: new Date(event.effect_from).getTime(), until: new Date(event.effect_until).getTime() }));
  return (
    <div data-meal-id={meal.id} ref={ref}>
      {width > 0 && (
        <GlucoseChart
          layout={compact ? compactLayout(width) : chartLayout(width)}
          sport={sport}
          range={range}
          view={chartView(range, windowLimits(data))}
          entries={data.entries}
          treatments={data.treatments}
          bands={data.target_bands}
        />
      )}
    </div>
  );
}
