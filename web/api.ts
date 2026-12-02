import type { Certainty, MealKind, Num } from "./types.ts";

// Shapes of the server's API answers as the page reads them, written by hand from the core's structs
// (core/diabetes-core/src, named at each type) and the Python services that pass them on; a changed endpoint
// changes its type here. Numbers the server keeps as Decimal arrive as text, instants as ISO text.

// ---- The diary day (core day.rs DayPayload, with the checks app/services/day_view.py with_checks lays over it) ----

/** A place or dish by id and name. */
export interface Named {
  id: number;
  name: string;
}

/** A calculated fat/protein surcharge as the page shows it. */
export interface SurchargeMark {
  mgdl: string;
  minutes: number;
}

/** A normalized treatment as the day lists it (core model.rs Treatment, plus whether it is rapid insulin). */
export interface DayTreatment {
  id: string;
  at: string;
  eventType: string;
  carbs: Num;
  insulin: Num;
  basal_units: Num;
  duration: Num;
  notes: string;
  sport_type: string | null;
  carbs_certainty: Certainty | null;
  fat_protein: boolean;
  alcohol: boolean;
  fast: boolean;
  split: { units: string; delay_minutes: number } | null;
  surcharge: SurchargeMark | null;
  finger_mgdl: string | null;
  event_id: string | null;
  episode_id: string | null;
  meal: MealKind | null;
  role: string | null;
  rapid?: boolean;
}

/** A sport session reaching a meal's window. */
export interface SportEvent {
  id: string;
  at: string;
  kind: string | null;
  effect_mgdl: string;
  previous_day: boolean;
  effect_from: string;
  effect_until: string;
}

export interface MealSport {
  status: string;
  suggested: boolean;
  suggested_effect_mgdl: string;
  effect_mgdl: string;
  events: SportEvent[];
}

/** The marks of a meal's counted carb entries. */
export interface Quality {
  carbs_certainty: Certainty | null;
  fat_protein: boolean;
  alcohol: boolean;
  fast: boolean;
}

export interface WindowReading {
  value: string;
  tone: string;
}

export interface MealWindow {
  start: string;
  end: string;
  auto_start: string;
  auto_end: string;
  manual: boolean;
  start_glucose: WindowReading | null;
  end_glucose: WindowReading | null;
}

/** A meal's review with the user's check laid over it. */
export interface MealReview {
  open: string[];
  calculated: boolean;
  excludable: boolean;
  checked?: boolean;
  checkable?: boolean;
}

/** The day's review with the user's checks laid over it. */
export interface DayReview {
  blocked: number;
  calculated: number;
  excluded: number;
  first_open: string | null;
  checked?: number;
  tasks?: number;
  total?: number;
  unchecked?: number;
  checkable?: boolean;
  done?: boolean;
}

export interface CarbEvent {
  id: string | null;
  at: string;
  carbs: string;
  isf: string;
  carbs_times_isf: string;
  kind: string;
}

export interface Blocker {
  kind: string;
  at: string;
  carbs?: string;
  units?: string;
  message: string;
}

/** A rapid dose inside a meal's window. */
export interface DoseEffect {
  id: string | null;
  at: string;
  units: string;
  role: string;
  event_type: string;
  isf: string;
  effect_mgdl: string;
}

/** A rapid dose before the window, with the share of its effect inside it. */
export interface PriorDose {
  id: string | null;
  at: string;
  units: string;
  share: string;
  isf: string;
  effect_mgdl: string;
}

export interface NightscoutProfile {
  profile_id: string;
  profile_name: string;
  start_at: string;
  timezone: string;
}

/** One meal's factor with every input it used (core calculation.rs MealCalculation). */
export interface MealCalculationDone {
  algorithm: string;
  start: string;
  end: string;
  nominal_end: string;
  window_minutes: number;
  actual_window_minutes: string;
  extended_end: string;
  end_reason: string;
  manual_window: boolean;
  auto_start: string;
  auto_end: string;
  prebolus: boolean;
  next_main_meal_at: string | null;
  carbs: string;
  carbs_total: string;
  carbs_times_isf_total: string;
  extra_carb_count: number;
  g0: string;
  g3: string;
  g0_sources: [string, string];
  g0_source: string;
  g3_sources: [string, string];
  delta_mgdl: string;
  adjusted_delta_mgdl: string;
  sport_effect_mgdl: string;
  meal_isf: string;
  rapid_units_in_window: string;
  insulin_effect_mgdl: string;
  prior_insulin_effect_mgdl: string;
  prior_doses: PriorDose[];
  denominator_mgdl: string;
  doses: DoseEffect[];
  carb_events: CarbEvent[];
  blockers: Blocker[];
  ratio_g_per_unit: string | null;
  factor_units_per_ke: string | null;
  reason: string | null;
  assumptions: string[];
  settings_version: number;
  nightscout_profile: NightscoutProfile;
  window_start?: undefined;
}

/** A meal whose factor is blocked: the window stays editable. */
export interface MealCalculationBlocked {
  reason: string;
  auto_start: string;
  auto_end: string;
  manual_window: boolean;
  window_start: string;
  window_end: string;
  factor_units_per_ke?: undefined;
}

export type MealCalculation = MealCalculationDone | MealCalculationBlocked;

/** One main meal of the day (core day.rs MealView). */
export interface DayMeal {
  id: string;
  source_id: string;
  imported: boolean;
  at: string;
  meal: MealKind;
  carbs: Num;
  notes: string;
  review: MealReview;
  calculation: MealCalculation;
  sport: MealSport;
  quality: Quality;
  fpe_surcharge: SurchargeMark | null;
  place: Named | null;
  dish: Named | null;
  excluded: boolean;
  events: DayTreatment[];
  window: MealWindow;
  vacation: boolean;
}

/** What a sport session sets and its kind's defaults. */
export interface SportSession {
  sport_effect_mgdl: string;
  sport_effect_default_mgdl: string;
  sport_effect_custom: boolean;
  sport_minutes: number;
  sport_minutes_default: number;
  sport_minutes_custom: boolean;
}

/** A sport session outside the meals. */
export interface Exercise extends SportSession {
  id: string;
  at: string;
  kind: string | null;
  label: string;
  duration_minutes: Num | null;
  notes: string;
}

/** Any other entry of the day outside the meals. */
export interface OtherEvent {
  id: string;
  at: string;
  eventType: string;
  carbs: Num | null;
  insulin: Num | null;
  basal_units: Num | null;
  notes: string;
}

/** A basal dose from the local record. */
export interface BasalRow {
  id: string;
  at: string;
  units: Num;
  notes: string;
  nightscout_synced: boolean | number;
}

/** A CGM reading for the charts. */
export interface EntryPoint {
  at: string;
  sgv: number;
  tone: string;
}

/** Where a sport session's effect lands, per meal. */
export interface SportShare {
  meal_id: string;
  meal: MealKind;
  effect_mgdl: string;
}

export type RowKind = "basal" | "exercise" | "finger" | "meal" | "snack" | "carbs" | "correction" | "other";

/** One entry of the day in time order (core day.rs TimelineRow). */
export interface TimelineItem extends Partial<SportSession> {
  id: string;
  at: string;
  kind: RowKind;
  eventType: string;
  carbs: Num | null;
  insulin: Num | null;
  basal_units: Num | null;
  duration_minutes: Num | null;
  sport_kind: string | null;
  notes: string;
  carbs_certainty: Certainty | null;
  fat_protein: boolean;
  alcohol: boolean;
  fast: boolean;
  place: Named | null;
  dish: Named | null;
  event_id: string | null;
  surcharge: SurchargeMark | null;
  fpe_level?: "none" | "normal" | "fat";
  description: string;
  glucose_mgdl: string | null;
  glucose_at: string | null;
  nightscout_synced?: boolean | number;
  meal_id: string | null;
  sport_shares?: SportShare[];
  sport_rest_mgdl?: string;
  sport_effect_until?: string | null;
}

/** The night of a day, or why there is none (core day.rs Night). */
export interface NightView {
  reason?: string;
  dinner_at?: string;
  breakfast_at?: string;
  last_injection_at?: string;
  morning_dose_at?: string | null;
  start?: string;
  end?: string;
  start_glucose?: string;
  end_glucose?: string;
  delta_mgdl?: string;
  minimum_glucose?: string;
  minimum_at?: string;
  drop_mgdl?: string;
  rise_mgdl?: string;
  carbs_g?: string;
}

/** A stretch without bolus and food. */
export interface QuietPeriod {
  start: string;
  end: string;
  hours: string;
  start_glucose: string;
  end_glucose: string;
  minimum_glucose: string;
  minimum_at: string;
  delta_mgdl: string;
  rate_mgdl_per_hour: string;
}

/** The target range as time segments. */
export interface TargetBand {
  from: string;
  to: string;
  low_mgdl: string;
  high_mgdl: string;
}

/** Limits of a manual window around the meal (core window.rs Limits). */
export interface WindowLimits {
  lead_minutes: number;
  lag_minutes: number;
  min_minutes: number;
  max_minutes: number;
}

/** The diary day the server stores and the page draws. */
export interface DayPayload {
  day: string;
  connected: boolean;
  day_start: string;
  day_end: string;
  timezone: string;
  day_type: "work" | "free" | null;
  day_type_source: string;
  vacation: boolean;
  review: DayReview;
  synced_at: string | null;
  sync_error: string | null;
  profile_sync_error: string | null;
  settings_version: number;
  meals: DayMeal[];
  exercises: Exercise[];
  other_events: OtherEvent[];
  timeline: TimelineItem[];
  basal: BasalRow[];
  basal_sync_error: string | null;
  night: NightView;
  quiet_periods: QuietPeriod[];
  entries: EntryPoint[];
  target_bands: TargetBand[];
  treatments: DayTreatment[];
  window_limits: WindowLimits;
  place_options: Named[];
  dish_options: Named[];
}

/** A dose still acting on the "Wirkt noch" card (core services.rs DoseRest). */
export interface DoseRest {
  at: string;
  units: string;
  remaining_units: string;
}

/** The open second part of a split plan (core services.rs SplitPlanView). */
export interface SplitPlanView {
  meal_at: string;
  units: string;
  due_at: string;
  state: "early" | "due" | "wait" | "planned" | string;
  latest_at: string;
}

/** The calculated against the static fat/protein surcharge (core services.rs SurchargeChoice). */
export interface SurchargeChoice {
  mode: "static" | "fpe";
  static_mgdl: string | null;
  static_fat: boolean;
  fpe: string;
  fpe_mgdl: string;
  fpe_minutes: number;
  per_fpe_mgdl: string;
  fat_g: number | string | null;
  protein_g: number | string | null;
}

export interface PlaceFactorView {
  name: string;
  count: number;
  min_meals: number;
  days: number;
  scale: string | null;
}

/** The ends of what was right after recent meals (core correction_scale.rs Scale). */
export interface CorrectionScale {
  meal_at: string;
  tempo: string | null;
  slope_mgdl_per_min: string | null;
  fast_entry_units: string;
  fast_expected_glucose_mgdl: string;
  slow_entry_units: string;
  slow_expected_glucose_mgdl: string;
}

/** One option of the entry form (core entry.rs DoseOption, with the flattened SecondPart for "split"). */
export interface DoseOption {
  variant: "split" | "fast" | "normal" | "slow" | "cautious" | "carbs";
  units: string;
  expected_mgdl: string | null;
  savable: boolean;
  suggested?: boolean;
  full_units?: string;
  later_units?: string;
  later_at?: string;
  due_at?: string;
  planned_units?: string;
  state?: string;
  latest_at?: string;
  from_forecast?: boolean;
}

/** The dose help with its options resolved for the form (core entry.rs DoseView over services.rs DoseHelp). */
export interface DoseView {
  activity_change_mgdl?: string;
  activity_units?: string | null;
  auto_factor_count: number;
  auto_factor_days: number;
  auto_factor_min_meals: number;
  auto_fat_surcharge_mgdl: string | null;
  auto_half_life_days: string;
  auto_meal: MealKind;
  auto_median_units_per_ke: string | null;
  auto_method: string;
  auto_percentile: string;
  auto_q1_units_per_ke: string | null;
  auto_units_per_ke?: string | null;
  breakfast: boolean;
  breakfast_factor_count: number | null;
  breakfast_factor_days: number | null;
  breakfast_factor_min_meals: number;
  breakfast_factor_units_per_ke: string | null;
  carb_units?: string;
  carbs_entry_units?: string;
  carbs_expected_glucose_mgdl?: string;
  carbs_g: string;
  carbs_total_units?: string;
  cautious_correction_units?: string;
  cautious_entry_units?: string;
  cautious_expected_glucose_mgdl?: string;
  cautious_forecast_mgdl?: string;
  cautious_target_mgdl?: string;
  cautious_total_units?: string;
  correction_units?: string;
  correction_scale?: CorrectionScale | null;
  day_type: string | null;
  day_type_source: string;
  entry_units?: string;
  expected_glucose_mgdl?: string | null;
  factor_source: string;
  finger_offer: boolean;
  forecast_mgdl?: string | null;
  glucose_at?: string | null;
  glucose_fresh?: boolean;
  glucose_mgdl?: string | null;
  glucose_source?: string | null;
  isf_mgdl_per_unit?: string | null;
  nightscout_units_per_ke?: string | null;
  on_board: OnBoard | null;
  options: DoseOption[];
  place_factor: PlaceFactorView | null;
  reason?: string | null;
  recent_rapid_doses?: RecentRapidDose[];
  slider: Slider | null;
  split_plan: SplitPlanView | null;
  surcharge_choice: SurchargeChoice | false | null;
  surcharge_levels: boolean;
  target_mgdl?: string;
  total_units?: string;
  trend_delta_mgdl?: string | null;
  trend_direction?: string | null;
  trend_minutes?: string | null;
  units_per_ke?: string | null;
  check?: string;
}

/** The form's dose part: the options, or a message why there are none. */
export type Dose = DoseView | { message: string };

// ---- The analysis page (core summary.rs Summary, with the sync notes app/services/summary.py adds) ----

/** How far meals ended from what the Automatik expected (mg/dL, whole sizes and direction). */
export interface MissStats {
  median_abs_deviation_mgdl: string | null;
  median_deviation_mgdl: string | null;
}

export interface MissCell extends MissStats {
  count: number;
}

/** The Automatik's factor for a meal kind with the settings it used. */
export interface Suggestion {
  auto_units_per_ke: string | null;
  count: number;
  days: number;
  min_meals: number;
  percentile: string;
  half_life_days: string;
  surcharge: boolean;
  surcharge_mgdl: string;
  surcharge_full_grams: string;
}

export interface FactorStats {
  mean_units_per_ke: string | null;
  median_units_per_ke: string | null;
  min_units_per_ke: string | null;
  max_units_per_ke: string | null;
  q1_units_per_ke: string | null;
  q3_units_per_ke: string | null;
}

/** One meal of the period with its miss against the Automatik. */
export interface MealItem {
  id: string;
  day: string;
  at: string | null;
  day_type: "work" | "free" | null;
  units_per_ke: string | null;
  carbs_total: string | null;
  rapid_units_in_window: string | null;
  delta_mgdl: string | null;
  end: string | null;
  reason: string | null;
  manual_window: boolean;
  excluded: boolean;
  sport: unknown;
  certainty: Certainty | null;
  fast: boolean;
  dish: string | null;
  expected_delta_mgdl: string | null;
  deviation_mgdl: string | null;
  expected_units_per_ke: string | null;
  strong_outlier: boolean;
}

export interface DayTypeGroup extends FactorStats {
  total: number;
  count: number;
  valid_count: number;
  excluded_count: number;
  blocked_count: number;
  suggestion: Suggestion;
}

export interface MealGroup extends FactorStats, MissStats {
  total: number;
  count: number;
  valid_count: number;
  excluded_count: number;
  blocked_count: number;
  multi_carb_count: number;
  shortened_count: number;
  strong_outlier_count: number;
  median_g_per_unit: string | null;
  recent_median_units_per_ke: string | null;
  previous_median_units_per_ke: string | null;
  trend_units_per_ke: string | null;
  expected_count: number;
  suggestion?: Suggestion;
  nightscout_units_per_ke: string[];
  by_day_type?: Partial<Record<"work" | "free", DayTypeGroup>>;
  calculations: MealItem[];
}

export interface Misses {
  certainty: Record<string, MissCell>;
  fast: Record<string, MissCell>;
}

export interface Trend {
  weeks: { start: string; end: string }[];
  kinds: Record<MealKind, { weeks: MissCell[]; drift: "up" | "down" | null }>;
}

/** A settings change the analysis offers to take over. */
export interface SettingsPatch {
  auto_percentile?: string;
  auto_half_life_days?: string;
  auto_lookback_days?: number;
  auto_method?: "percentile" | "surcharge";
  auto_surcharge_mgdl?: string;
}

/** How one variant did on the backtest's meals (core forecast.rs VariantStats). */
export interface VariantStats {
  count: number;
  glucose_count: number;
  below: number;
  in_range: number;
  above: number;
  mean_glucose: string | null;
  median_glucose: string | null;
  median_abs_deviation: string | null;
}

export interface MatrixCell {
  percentile: string;
  stats: VariantStats;
  shares: { below: string; in_range: string; above: string };
  active: boolean;
  best: "lookback" | "overall" | null;
}

export interface MatrixRow {
  lookback_days: number;
  half_life_days: string;
  cells: MatrixCell[];
}

export interface TuningOption extends VariantStats {
  value: number;
  active: boolean;
  best: boolean;
  apply: SettingsPatch;
}

export interface TuningRow {
  key: string;
  meal_count: number;
  options: TuningOption[];
  verdict: string;
  noise_meals: string;
}

/** One option combination on the trade-off line (core forecast.rs TradeoffOption, with its settings change). */
export interface TradeoffOption {
  lookback_days: number;
  half_life_days: string;
  percentile: string;
  surcharge_mgdl: string;
  below: number;
  in_range: number;
  above: number;
  median_abs_deviation: string | null;
  median_glucose: string | null;
  changes: string[];
  variants: number;
  delta_below?: number;
  delta_above?: number;
  delta_median_glucose?: string | null;
  apply: SettingsPatch;
}

export interface Tradeoffs {
  meal_count: number;
  current: TradeoffOption;
  line: TradeoffOption[];
  cloud: { below: number; above: number; variants: number }[];
}

/** The configured suggestion for a typical meal, step by step. */
export interface Explanation {
  meal: MealKind;
  day_type: "work" | "free" | null;
  count: number;
  min_meals: number;
  units_per_ke: string | null;
  carbs_g: string | null;
  isf: string | null;
  carb_units: string | null;
  surcharge_units: string | null;
  total_units: string | null;
}

export interface Derivation {
  percentile: string;
  half_life_days: string;
  lookback_days: number;
  method: "percentile" | "surcharge";
  surcharge_mgdl: string;
  fat_surcharge_mgdl: string;
  surcharge_full_grams: string;
  min_meals: number;
  meal_count: number;
  backtest_days: number;
  variants: MatrixRow[];
  glucose_low_mgdl: string;
  glucose_high_mgdl: string;
  dose_target_mgdl: string;
  tuning: TuningRow[];
  active_surcharge_mgdl: string;
  tradeoffs: Tradeoffs;
  examples: Explanation[];
  weights: { age_days: number; weight: string }[];
}

/** The work-stress surcharge at breakfast (information only). */
export interface KindRatio {
  work_count: number;
  work_median: string | null;
  free_count: number;
  free_median: string | null;
  surcharge: string | null;
  singles: { day: string; surcharge: string; before: number; after: number }[];
  single_median: string | null;
  single_min: string | null;
  single_max: string | null;
}

export interface DayTypeRatios {
  days: number;
  reference_days: number;
  neighbours: number;
  meals: Partial<Record<MealKind, KindRatio>>;
}

/** A meal a sport session reached. */
export interface InfluencedMeal {
  id: string;
  day: string | null;
  meal: MealKind | null;
  start: string;
  end: string;
  excluded: boolean;
  carbs_total: string | null;
  rapid_units_in_window: string | null;
  delta_mgdl: string | null;
  expected_delta_mgdl: string | null;
  effect_mgdl: string | null;
  factor_without_sport_units_per_ke: string | null;
  baseline_units_per_ke: string | null;
  confirmed_effect_mgdl: string | null;
  applied_mgdl: string | null;
  shared: boolean;
  session_ids: (string | number)[];
  reason: string | null;
}

export interface SportSessionView {
  id: string | number;
  kind: string | null;
  label: string;
  start: string;
  end: string | null;
  duration_minutes: number | null;
  notes: string;
  meals: InfluencedMeal[];
}

export interface SportKindView {
  kind: string | null;
  label: string;
  session_count: number;
  meal_count: number;
  suggested_drop_mgdl: string | null;
  median_applied_mgdl: string | null;
  effect_count: number;
  median_effect_mgdl: string | null;
  min_effect_mgdl: string | null;
  max_effect_mgdl: string | null;
  standard_drop_mgdl?: string | null;
  apply?: Record<string, unknown> | null;
}

export interface SportAnalysis {
  baselines: Partial<Record<MealKind, { median_units_per_ke: string | null; count: number }>>;
  kinds: SportKindView[];
  sessions: SportSessionView[];
  lookback_minutes: number;
}

/** A night as stored with its day and that day's basal. */
export interface NightRecord {
  day: string;
  start: string | null;
  end: string | null;
  dinner_at: string | null;
  breakfast_at: string | null;
  last_injection_at: string | null;
  morning_dose_at: string | null;
  delta_mgdl: string | null;
  start_glucose: string | null;
  end_glucose: string | null;
  minimum_glucose: string | null;
  minimum_at: string | null;
  drop_mgdl: string | null;
  rise_mgdl: string | null;
  carbs_g: string | null;
  reason: string | null;
  basal_units: string | null;
}

export interface NightOverview {
  count: number;
  with_carbs_count: number;
  unavailable_count: number;
  median_start_glucose: string | null;
  median_end_glucose: string | null;
  median_minimum_glucose: string | null;
  median_delta_mgdl: string | null;
  median_drop_mgdl: string | null;
  median_rise_mgdl: string | null;
  nights: NightRecord[];
}

export interface QuietOverview {
  count: number;
  hours: string;
  median_rate_mgdl_per_hour: string | null;
  periods: (QuietPeriod & { day: string })[];
}

/** The analysis of a period (GET /api/summary?days=). */
export interface Summary {
  days: number;
  groups: Record<MealKind, MealGroup>;
  misses: Misses;
  trend: Trend;
  profile_sync_error: string | null;
  suggestion_derivation: Derivation;
  day_types: boolean;
  day_type_ratio: DayTypeRatios | null;
  sport_analysis: SportAnalysis;
  night: NightOverview;
  quiet: QuietOverview;
  sync_error_days: string[];
}

export interface SettingsView {
  version: number;
  settings: Settings;
  /** Smallest and largest value per numeric setting (app/services/settings.py settings_ranges). */
  ranges: Record<string, SettingRange>;
  connected: boolean;
  login_required: boolean;
  profile_sync_at: string;
  profile_sync_error: string | null;
  vacation: Vacation;
  travel: Travel;
}

export interface SettingRange {
  minimum?: number;
  maximum?: number;
}

export interface Settings {
  timezone: string;
  window_minutes: number;
  dose_target_mgdl: number | string;
  dose_cautious_target_mgdl: number | string;
  auto_percentile: string;
  auto_lookback_days: number;
  auto_half_life_days: string;
  auto_method: string;
  auto_surcharge_mgdl: string;
  auto_fat_surcharge_mgdl: string;
  fpe_surcharge_mgdl: string;
  auto_vacation: string;
  day_types: boolean;
  glucose_unit: string;
  carb_unit: string;
  low_limit_mgdl: string;
  high_limit_mgdl: string;
  breakfast_end_minute: number;
  lunch_end_minute: number;
  sport_lookback_minutes: number;
  sport_effects_mgdl: Record<string, number | string>;
  sport_durations_minutes: Record<string, number>;
  sport_custom: Record<string, string>;
  sport_hidden: string[];
  basal_default_units: string;
  split_min_grams: number;
  split_min_units: string;
  split_first_percent: number;
  split_delay_minutes: number;
  isf_schedule?: IsfScheduleItem[];
  ic_schedule?: IcScheduleItem[];
  target_schedule?: TargetScheduleItem[];
  nightscout_profile?: NightscoutProfile;
}

export interface IsfScheduleItem {
  start_minute: number;
  mgdl_per_unit: string;
}

export interface IcScheduleItem {
  start_minute: number;
  grams_per_unit: string;
}

export interface TargetScheduleItem {
  start_minute: number;
  low_mgdl: string;
  high_mgdl: string;
}

export interface Vacation {
  active: boolean;
  since: string | null;
  periods: { start_day: string; end_day: string | null }[];
  backdate_days: number;
}

export interface Travel {
  home: string;
  current: string;
  current_offset_minutes: number;
  home_offset_minutes: number;
  switches: { at: string; zone: string; home: boolean }[];
  backdate_days: number;
}

/** The header's glucose (GET /api/glucose/current, core glucose.rs Status). */
export interface CurrentGlucose {
  fresh: boolean;
  glucose_at: string | null;
  glucose_mgdl: string | null;
  status: string;
  target_high_mgdl: string | null;
  target_low_mgdl: string | null;
  trend_delta_mgdl: string | null;
  trend_direction: string | null;
  trend_minutes: string | null;
}

export interface EntryPreview {
  assignment: Assignment | null;
  basal_units: string;
  day: string;
  day_type: DayType | null;
  dose: Dose;
  on_board: OnBoard | null;
  place: Place | null;
  split: SplitChip | null;
}

/** Which meal a carb entry joins (core entry.rs AssignmentView). */
export interface Assignment {
  meal: MealKind | null;
  at: string | null;
  own_meal: MealKind;
  snack: boolean;
  own_meal_taken: boolean;
  close: CloseView | null;
}

/** Ending the preceding meal at this entry (core entry.rs CloseView). */
export interface CloseView {
  meal: MealKind;
  at: string;
  end: string;
  active: boolean;
}

/** The split chip of the entry form (core entry.rs SplitChip). */
export interface SplitChip {
  first_percent: number;
  delay_minutes: number;
  fpe?: boolean | null;
  active: boolean;
  due_at: string;
  later_units?: string | null;
}

/** What still acts now (core services.rs OnBoardView). */
export interface OnBoard {
  carbs: Carb[];
  carbs_mgdl: string;
  carbs_remaining_g: string;
  doses: DoseRest[];
  expected_at: string | null;
  expected_high_mgdl: string | null;
  expected_low_mgdl: string | null;
  expected_mgdl: string | null;
  fresh_meal_at: string | null;
  glucose_fresh: boolean;
  glucose_mgdl: string | null;
  glucose_source: string | null;
  insulin_units: string;
  lowering_mgdl: string;
  lowering_until: string | null;
  raising_mgdl: string;
  raising_until: string | null;
  split_plan: SplitPlanView | null;
  sport_mgdl: string;
  sports: SportRest[];
  surcharge_mgdl: string;
}

export interface SportRest {
  at: string;
  end: string;
  kind: string;
  mgdl: string;
  remaining_mgdl: string;
}

export interface Carb {
  at: string;
  grams: string;
  remaining_grams: string;
}

export interface RecentRapidDose {
  at: string;
  units: string;
}

/** The dose slider (core entry.rs Slider with the flattened DoseRange). */
export interface Slider {
  min_units: string;
  max_units: string;
  recommended_units: string;
  normal_units: string;
  tempo: string | null;
  corridor_mgdl: number[];
  expected_mgdl: string | null;
  isf_mgdl_per_unit: string | null;
  first_percent: number | null;
  later_at: string | null;
  later_units: string | null;
}

/** The entry form's place row (app/services/places.py chips). */
export interface Place {
  hint: string;
  options: { id: number; name: string; quick: boolean }[];
  place_id: number | null;
  status: string;
}

/** The entry form's work/free switch (core entry.rs DayTypeView). */
export interface DayType {
  source: string | null;
  value: "work" | "free" | null;
}

/** A saved basal dose (app/services/basal.py save_basal). */
export interface BasalSaved {
  id: string;
  day: string;
  nightscout_synced: boolean;
  nightscout_error: string | null;
}

/** What saving an entry returns (app/services/entry.py save). */
export interface EntrySaved {
  day: string;
  kind: string;
  event_id: string;
  id: string | null;
  split_units: string | null;
  carbs: string;
  insulin: string;
  finger_mgdl: string | null;
  basal: (BasalSaved & { units: string }) | null;
  basal_error: string | null;
  day_view: DayPayload;
}

/** Monday to Sunday of a week for Verlauf's strip (GET /api/days/week). */
export interface WeekView {
  date: string;
  today: string;
  week: number;
  days: WeekDay[];
}

export interface WeekDay {
  day: string;
  future: boolean;
  day_type?: "work" | "free" | null;
  meals?: number;
  checked?: number;
  tasks?: number;
  done?: boolean;
}

/** Days with something unchecked (GET /api/review/pending). */
export interface PendingReview {
  since: string;
  days: string[];
}

/** A CGM reading at one minute of the window editor (core window.rs EditorReading). */
export interface EditorReading {
  t: string;
  value: string | null;
  tone: string;
  trend: string | null;
}

/** The window editor's data (core window.rs Editor). */
export interface WindowEditor {
  meal_id: string;
  limits: WindowLimits;
  readings: EditorReading[];
}

/** A candidate window counted like the factor (core window.rs WindowPreview). */
export interface WindowPreview {
  start: EditorReading;
  end: EditorReading;
  delta_mgdl: string | null;
  minutes: number;
  carbs_g: string;
  rapid_units: string;
  missing_glucose: boolean;
  problem: string | null;
}

/** How much one meal chat message may carry. */
export interface AgentLimits {
  photos: number;
  session_photos: number;
  text: number;
}

export interface AgentView {
  available: boolean;
  provider: string;
  providers: Provider[];
  web_search: boolean;
  transcribe_model: string;
  transcribe_available: boolean;
  limits: AgentLimits;
  usage_month: AgentUsage[];
}

/** Calls and tokens of one provider, model and kind this month. */
export interface AgentUsage {
  provider: string;
  model: string;
  kind: string;
  calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
}

export interface Provider {
  id: string;
  label: string;
  key: string;
  configured: boolean;
  model: string;
}

/** One food item of the meal agent's estimate (app/meal_agent.py check). */
export interface EstimateItem {
  name: string;
  amount: string;
  carbs_g: number;
  fat_g: number;
  protein_g: number;
}

/** The dish the agent matched or proposes. */
export interface EstimateDish {
  id: number | null;
  name: string;
  new: boolean;
  category: string | null;
  hint: string | null;
}

/** The meal agent's answer as the page shows it (app/meal_agent.py check plus sources and lookups). */
export interface Estimate {
  items: EstimateItem[];
  carbs_g: number;
  carbs_low_g: number;
  carbs_high_g: number;
  history_adjustment_g: number;
  fat_g: number;
  protein_g: number;
  certainty: Certainty;
  fat_protein: boolean;
  fast: boolean;
  dish: EstimateDish | null;
  description: string;
  reasoning: string;
  question: string;
  sources?: { url: string; title: string }[];
  lookups?: string[];
  portion?: number;
}

/** One row of the meal chat: the user's words with their photos, or an answer in short. */
export type ConversationRow =
  | { role: "user"; text: string; photos: number[] }
  | {
      role: "assistant";
      carbs_g: number | null;
      carbs_low_g: number | null;
      carbs_high_g: number | null;
      reasoning: string;
      question: string;
    };

/** The calculated fat/protein surcharge with the static one beside it (app/services/agent.py _surcharge_view). */
export interface FpeView {
  fpe: string;
  mgdl: string;
  minutes: number;
  fat_g: number | null;
  protein_g: number | null;
  static_mgdl: { plain: string; fat: string };
}

/** An estimate the chat continues (GET /api/agent/session). */
export interface AgentSessionView {
  session_id: string;
  photos: number;
  estimate: Estimate | null;
  turns: string[];
  conversation: ConversationRow[];
  can_continue: boolean;
  fpe: FpeView | null;
}

export interface AgentSession {
  session: AgentSessionView | null;
}

/** A finished turn of the meal agent (POST /api/agent/estimate). */
export interface EstimateResult {
  session_id: string;
  estimate: Estimate;
  provider: string;
  model: string;
  turns: string[];
  conversation: ConversationRow[];
  photos: number;
}

/** A turn running in the background (POST /api/agent/estimate with request_id, GET /api/agent/job). */
export type AgentJob =
  | { request_id: string; status: "running" | "unknown" }
  | { request_id: string; status: "done"; result: EstimateResult }
  | { request_id: string; status: "error"; error: string };

/** A place with its spots, entry count and place factor (app/services/places.py view). */
export interface PlaceView {
  id: number;
  name: string;
  quick: boolean;
  fallback: boolean;
  adjust: boolean;
  count: number;
  factor: { count: number; min_meals: number; days: number; scale: string | null } | null | undefined;
  spots: { id: number; lat: number; lon: number }[];
}

export interface PlacesView {
  places: PlaceView[];
  max_accuracy_m: number;
}

/** A main meal of a dish with the usual factor's ratio (app/services/dishes.py rows, core dishes.rs history). */
export interface DishMeal {
  day: string;
  meal: MealKind | null;
  meal_id: string;
  at: string;
  dish_id: number | null;
  carbs_g: string | null;
  rapid_units: string | null;
  factor: string | null;
  g0_mgdl: string | null;
  g_end_mgdl: string | null;
  delta_mgdl: string | null;
  excluded: boolean;
  blocked_reason: string | null;
  place: string | null;
  ratio: string | null;
}

/** How a dish turned out over its main meals (core dishes.rs Outcome). */
export interface DishOutcome {
  meals: number;
  valid: number;
  ratio: string | null;
  ratio_low: string | null;
  ratio_high: string | null;
  effective_carbs: number | null;
  effective_low: number | null;
  effective_high: number | null;
  delta_mgdl: number | null;
  end_mgdl: number | null;
}

/** A dish of the catalogue with its numbers. */
export interface Dish {
  id: number;
  name: string;
  category: string | null;
  archived: boolean;
  count: number;
  typical_carbs: number | null;
  last_at: string | null;
  hint: string;
  outcome: DishOutcome;
  history: DishMeal[];
}

/** The dish catalogue (GET /api/dishes). */
export interface DishesView {
  days: number;
  dishes: Dish[];
  categories: string[];
}

export interface NotificationsView {
  configured: boolean;
  enabled: Record<string, boolean>;
  priorities: Record<string, number>;
  pauses: Record<string, number>;
  priority_options: PriorityOption[];
  basal_after: string;
  recent: { kind: string; title: string; message: string; sent_at: string; label: string }[];
}

export interface PriorityOption {
  value: number;
  label: string;
}
