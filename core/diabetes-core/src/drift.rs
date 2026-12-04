//! Basal drift: how glucose moves at night without bolus, food and sport, and its use as a background trend
//! in the meal factor, "Wirkt noch", the dose help and the warnings.
//!
//! A night belongs to the morning it ends on. Its drift is the change of glucose per hour over the quiet
//! stretches (from QUIET_AFTER_MINUTES after any rapid dose or carb entry, after a sport session's effect,
//! at least QUIET_MIN_MINUTES with interpolable CGM and no gap over QUIET_GAP_MINUTES, the same stretches
//! as the analysis page's "Zeiten ohne Bolus und Essen") that lie between NIGHT_FROM_HOUR the evening
//! before and NIGHT_UNTIL_HOUR that morning: the summed change over the summed hours. A day's drift is the
//! median of the nights ending on it and on the NIGHTS − 1 mornings before (the nights that have a value),
//! clamped to ±MAX_RATE; None without such a night.
//!
//! With the setting `basal_drift` on, a meal's factor subtracts the day's drift over its whole window
//! (IE/KE = 10 × (ΔG + sport − drift × window hours + Σ[IE × KF]) / Σ[g × KF]), and what is computed "now"
//! adds today's drift over the next DOSE_MINUTES as one more effect that still acts. Off, everything is as
//! before; the drift is still computed and shown, and the backtest compares both.
//!
//! Analysis 2026-12-04 (author's data, 52 meals during a trip whose insulin need fell from day to day):
//! forecasting each meal from the 8 days before it, the mean miss at the endpoint fell from 74 to 61–65
//! mg/dL with the drift of the last 3 nights (2 to 5 nights within 2 mg/dL of each other, 1 night 67, 7
//! nights 63); with the night values shuffled across days it was 70.5 (p ≈ 0.007). A fixed drift for every
//! day made it worse. Stretches from 3 h or 4 h after bolus/food, endpoint or regression slope, came out
//! within 3 mg/dL of each other, so the analysis page's quiet stretches are reused.
//!
//! These are model assumptions: the night stands in for the day, a low at night slows the fall
//! (counter-regulation), and a night with hypo carbs has fewer quiet hours.

use crate::calculation::Interpolator;
use crate::context::local_zone;
use crate::model::{Instant, Reading, Settings, Treatment};
use crate::on_board;
use crate::wire::py_iso_opt;
use chrono::{Duration, NaiveDate, NaiveTime};
use rust_decimal::Decimal;
use rust_decimal_macros::dec;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// After a rapid dose or a carb entry, the stretch is no longer quiet for this long.
pub const QUIET_AFTER_MINUTES: i64 = 180;
/// A quiet stretch lasts at least this long.
pub const QUIET_MIN_MINUTES: i64 = 120;
/// No CGM gap inside a quiet stretch is longer.
pub const QUIET_GAP_MINUTES: i64 = 30;
/// A night runs from this local hour the evening before ...
pub const NIGHT_FROM_HOUR: u32 = 18;
/// ... to this local hour of its morning.
pub const NIGHT_UNTIL_HOUR: u32 = 11;
/// A day's drift is the median of this many nights (the one ending on it and the ones before).
pub const NIGHTS: i64 = 3;
/// The drift is clamped to ±this many mg/dL per hour.
pub const MAX_RATE: Decimal = dec!(15);
/// What is computed "now" counts the drift over this time ahead (the default meal window).
pub const DOSE_MINUTES: i64 = 180;
/// The analysis calls a drift within ±this many mg/dL per hour fitting.
pub const FIT_RATE: Decimal = dec!(3);

/// Stretches without rapid insulin, carbs and sport effect from `from` to the last reading.
pub fn quiet_stretches(
    treatments: &[Treatment],
    readings: &[&Reading],
    settings: &Settings,
    sport_minutes: &HashMap<String, i64>,
    from: Instant,
) -> Vec<(Instant, Instant)> {
    let mut blocks: Vec<(Instant, Instant)> = Vec::new();
    for item in treatments {
        if item.is_exercise() {
            let sport = on_board::sport_minutes(item, settings, sport_minutes);
            blocks.push((
                item.at,
                item.at
                    + Duration::minutes(item.duration.trunc().try_into().unwrap_or(0))
                    + Duration::minutes(sport.trunc().try_into().unwrap_or(0)),
            ));
        } else if item.has_rapid_dose() || item.carbs > Decimal::ZERO {
            blocks.push((item.at, item.at + Duration::minutes(QUIET_AFTER_MINUTES)));
        }
    }
    blocks.sort();
    let (Some(first), Some(last)) = (readings.first(), readings.last()) else {
        return Vec::new();
    };
    let mut stretches = Vec::new();
    let mut cursor = first.at.max(from);
    for (begin, until) in blocks {
        if begin > cursor {
            stretches.push((cursor, begin));
        }
        cursor = cursor.max(until);
    }
    if last.at > cursor {
        stretches.push((cursor, last.at));
    }
    stretches
}

/// Whether CGM covers start..end without a gap longer than QUIET_GAP_MINUTES.
pub fn covered(readings: &[&Reading], start: Instant, end: Instant) -> bool {
    let mut times = vec![start];
    times.extend(
        readings
            .iter()
            .filter(|item| start < item.at && item.at < end)
            .map(|item| item.at),
    );
    times.push(end);
    !times
        .windows(2)
        .any(|pair| pair[1] - pair[0] > Duration::minutes(QUIET_GAP_MINUTES))
}

/// Hours between two instants.
pub fn hours(start: Instant, end: Instant) -> Decimal {
    Decimal::from((end - start).num_microseconds().unwrap_or(0)) / dec!(1000000) / dec!(3600)
}

/// One night's drift (None without a quiet stretch of at least QUIET_MIN_MINUTES in it).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NightDrift {
    /// The morning the night ends on.
    pub morning: NaiveDate,
    /// Change of glucose per hour (negative = falling).
    pub rate_mgdl_per_hour: Option<Decimal>,
    /// Quiet hours it was measured over.
    pub hours: Decimal,
    /// First and last instant measured.
    #[serde(default, serialize_with = "py_iso_opt")]
    pub start: Option<Instant>,
    #[serde(default, serialize_with = "py_iso_opt")]
    pub end: Option<Instant>,
    pub delta_mgdl: Decimal,
}

/// The drift of the night ending on `morning`.
pub fn night(
    morning: NaiveDate,
    treatments: &[Treatment],
    entries: &[Reading],
    settings: &Settings,
    sport_minutes: &HashMap<String, i64>,
) -> NightDrift {
    let zone = local_zone(&settings.timezone);
    let at = |date: NaiveDate, hour: u32| {
        zone.from_local(date.and_time(NaiveTime::from_hms_opt(hour, 0, 0).unwrap()))
    };
    let (from, until) = (
        at(morning - Duration::days(1), NIGHT_FROM_HOUR),
        at(morning, NIGHT_UNTIL_HOUR),
    );
    let mut readings: Vec<&Reading> = entries.iter().filter(|item| item.sgv.is_some()).collect();
    readings.sort_by_key(|item| item.at);
    let reading_at = Interpolator::new(entries, 15);
    let mut result = NightDrift {
        morning,
        rate_mgdl_per_hour: None,
        hours: Decimal::ZERO,
        start: None,
        end: None,
        delta_mgdl: Decimal::ZERO,
    };
    let earliest = from - Duration::minutes(QUIET_AFTER_MINUTES);
    for (begin, end) in quiet_stretches(treatments, &readings, settings, sport_minutes, earliest) {
        let (start, end) = (begin.max(from), end.min(until));
        if end - start < Duration::minutes(QUIET_MIN_MINUTES) || !covered(&readings, start, end) {
            continue;
        }
        let (Some(first), Some(last)) = (reading_at.value(start), reading_at.value(end)) else {
            continue;
        };
        result.hours += hours(start, end);
        result.delta_mgdl += last - first;
        result.start = Some(result.start.map_or(start, |s| s.min(start)));
        result.end = Some(result.end.map_or(end, |e| e.max(end)));
    }
    if !result.hours.is_zero() {
        result.rate_mgdl_per_hour = Some(result.delta_mgdl / result.hours);
    }
    result
}

/// A day's drift: the median of its nights' rates, clamped; None without a night.
pub fn rate_of(nights: &[NightDrift]) -> Option<Decimal> {
    let mut rates: Vec<Decimal> = nights
        .iter()
        .filter_map(|night| night.rate_mgdl_per_hour)
        .collect();
    if rates.is_empty() {
        return None;
    }
    rates.sort();
    let middle = rates.len() / 2;
    let median = if rates.len() % 2 == 1 {
        rates[middle]
    } else {
        (rates[middle - 1] + rates[middle]) / dec!(2)
    };
    Some(median.clamp(-MAX_RATE, MAX_RATE))
}

/// The drift of a day as its payload carries it.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DayDrift {
    /// Median of the nights (mg/dL per hour, negative = falling), None without one.
    pub rate_mgdl_per_hour: Option<Decimal>,
    /// Whether the setting `basal_drift` applies it.
    pub applied: bool,
    /// The night ending on this day first, then the ones before.
    pub nights: Vec<NightDrift>,
}

/// The drift of `day` from the nights ending on it and the NIGHTS − 1 mornings before.
pub fn day(
    day: NaiveDate,
    treatments: &[Treatment],
    entries: &[Reading],
    settings: &Settings,
    sport_minutes: &HashMap<String, i64>,
) -> DayDrift {
    let nights: Vec<NightDrift> = (0..NIGHTS)
        .map(|back| {
            night(
                day - Duration::days(back),
                treatments,
                entries,
                settings,
                sport_minutes,
            )
        })
        .collect();
    DayDrift {
        rate_mgdl_per_hour: rate_of(&nights),
        applied: settings.basal_drift,
        nights,
    }
}

/// The glucose change the drift causes over a span (mg/dL, signed).
pub fn effect(rate: Decimal, start: Instant, end: Instant) -> Decimal {
    rate * hours(start, end)
}

/// One night in the analysis: its own drift, the day's drift it gave and the basal that acted through it.
#[derive(Clone, Debug, Serialize)]
pub struct NightRow {
    #[serde(flatten)]
    pub night: NightDrift,
    /// The drift of the day this night ends on (median of its nights).
    pub day_rate_mgdl_per_hour: Option<Decimal>,
    /// The basal of the day before (it acts through the night).
    pub basal_units: Option<Decimal>,
    /// The first night with a changed basal dose.
    pub basal_changed: bool,
}

/// A change of the daily basal dose and what the nights did after it.
#[derive(Clone, Debug, Serialize)]
pub struct Adjustment {
    /// The first day with the new dose.
    pub day: NaiveDate,
    pub from_units: Decimal,
    pub to_units: Decimal,
    /// Median drift of the nights with the old dose (up to NIGHTS ending on `day` and before).
    pub before_rate_mgdl_per_hour: Option<Decimal>,
    pub before_count: usize,
    /// Median drift of the nights from the second night with the new dose on (up to NIGHTS).
    pub after_rate_mgdl_per_hour: Option<Decimal>,
    pub after_count: usize,
    pub needed: usize,
    /// "early" (fewer than NIGHTS nights after it), "fits" (within ±FIT_RATE), "too_little" (the drift goes
    /// on in the direction the change was meant to stop) or "too_much" (it turned the other way).
    pub verdict: &'static str,
}

/// The basal drift card of the analysis page.
#[derive(Clone, Debug, Serialize)]
pub struct Overview {
    pub applied: bool,
    /// Today's drift (median of the last NIGHTS nights).
    pub rate_mgdl_per_hour: Option<Decimal>,
    /// What it changes over drift::DOSE_MINUTES (the span the dose help counts it over).
    pub dose_minutes: i64,
    pub dose_mgdl: Option<Decimal>,
    pub fit_rate_mgdl_per_hour: Decimal,
    pub nights_per_day: i64,
    /// Newest first.
    pub nights: Vec<NightRow>,
    /// Newest first.
    pub adjustments: Vec<Adjustment>,
}

fn median(mut values: Vec<Decimal>) -> Option<Decimal> {
    if values.is_empty() {
        return None;
    }
    values.sort();
    let middle = values.len() / 2;
    Some(if values.len() % 2 == 1 {
        values[middle]
    } else {
        (values[middle - 1] + values[middle]) / dec!(2)
    })
}

/// The analysis card from each day of the period (newest first): its drift and its basal dose.
pub fn overview(
    days: &[(NaiveDate, Option<DayDrift>, Option<Decimal>)],
    applied: bool,
) -> Overview {
    let by_day: HashMap<NaiveDate, (&Option<DayDrift>, Option<Decimal>)> = days
        .iter()
        .map(|(day, drift, basal)| (*day, (drift, *basal)))
        .collect();
    let night_rate = |morning: NaiveDate| {
        by_day
            .get(&morning)
            .and_then(|(drift, _)| drift.as_ref())
            .and_then(|drift| drift.nights.first())
            .and_then(|night| night.rate_mgdl_per_hour)
    };
    let basal = |day: NaiveDate| by_day.get(&day).and_then(|(_, units)| *units);
    let mut ordered: Vec<NaiveDate> = days.iter().map(|(day, _, _)| *day).collect();
    ordered.sort();
    ordered.reverse();
    let nights = ordered
        .iter()
        .filter_map(|day| {
            let drift = by_day.get(day)?.0.as_ref()?;
            let units = basal(*day - Duration::days(1));
            let before = basal(*day - Duration::days(2));
            Some(NightRow {
                night: drift.nights.first()?.clone(),
                day_rate_mgdl_per_hour: drift.rate_mgdl_per_hour,
                basal_units: units,
                basal_changed: units.is_some() && before.is_some() && units != before,
            })
        })
        .collect();
    let mut adjustments = Vec::new();
    for day in &ordered {
        let (Some(to), Some(from)) = (basal(*day), basal(*day - Duration::days(1))) else {
            continue;
        };
        if to == from {
            continue;
        }
        let before: Vec<Decimal> = (0..NIGHTS)
            .filter_map(|back| night_rate(*day - Duration::days(back)))
            .collect();
        // The first night with the new dose ends the morning after `day`; it is skipped.
        let after: Vec<Decimal> = (2..2 + NIGHTS)
            .filter_map(|ahead| night_rate(*day + Duration::days(ahead)))
            .collect();
        let needed = NIGHTS as usize;
        let after_rate = median(after.clone());
        let lowered = to < from;
        let verdict = match after_rate {
            _ if after.len() < needed => "early",
            Some(rate) if rate.abs() <= FIT_RATE => "fits",
            // Lowering is meant to stop a fall, raising to stop a rise.
            Some(rate) if (rate < Decimal::ZERO) == lowered => "too_little",
            _ => "too_much",
        };
        adjustments.push(Adjustment {
            day: *day,
            from_units: from,
            to_units: to,
            before_rate_mgdl_per_hour: median(before.clone()),
            before_count: before.len(),
            after_rate_mgdl_per_hour: after_rate,
            after_count: after.len(),
            needed,
            verdict,
        });
    }
    let rate = ordered
        .first()
        .and_then(|day| by_day.get(day))
        .and_then(|(drift, _)| drift.as_ref())
        .and_then(|drift| drift.rate_mgdl_per_hour);
    Overview {
        applied,
        rate_mgdl_per_hour: rate,
        dose_minutes: DOSE_MINUTES,
        dose_mgdl: rate.map(|rate| rate * Decimal::from(DOSE_MINUTES) / dec!(60)),
        fit_rate_mgdl_per_hour: FIT_RATE,
        nights_per_day: NIGHTS,
        nights,
        adjustments,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use serde_json::json;

    fn settings() -> Settings {
        serde_json::from_value(json!({"timezone": "UTC"})).unwrap()
    }

    fn reading(at: Instant, sgv: i64) -> Reading {
        serde_json::from_value(json!({"at": at, "sgv": sgv})).unwrap()
    }

    fn treatment(at: Instant, carbs: i64, insulin: i64) -> Treatment {
        serde_json::from_value(json!({
            "id": format!("t{}", at.timestamp()),
            "at": at,
            "eventType": if carbs > 0 { "Meal Bolus" } else { "Correction Bolus" },
            "carbs": carbs,
            "insulin": insulin,
        }))
        .unwrap()
    }

    /// Glucose falling `per_hour` from 150 at 18:00 the evening before, every 5 minutes until noon.
    fn falling(morning: NaiveDate, per_hour: i64) -> Vec<Reading> {
        let start = chrono::Utc
            .from_utc_datetime(&(morning - Duration::days(1)).and_hms_opt(18, 0, 0).unwrap());
        (0..=18 * 12)
            .map(|step| {
                reading(
                    start + Duration::minutes(5 * step),
                    150 + per_hour * step / 12,
                )
            })
            .collect()
    }

    #[test]
    fn night_rate_is_change_per_quiet_hour() {
        let morning = NaiveDate::from_ymd_opt(2026, 12, 4).unwrap();
        let entries = falling(morning, -6);
        // Dinner with insulin at 19:00: quiet from 22:00 to 07:00 breakfast.
        let dinner = chrono::Utc.with_ymd_and_hms(2026, 12, 3, 19, 0, 0).unwrap();
        let breakfast = chrono::Utc.with_ymd_and_hms(2026, 12, 4, 7, 0, 0).unwrap();
        let treatments = vec![treatment(dinner, 60, 5), treatment(breakfast, 50, 4)];
        let result = night(morning, &treatments, &entries, &settings(), &HashMap::new());
        assert_eq!(result.hours, dec!(9));
        assert_eq!(result.rate_mgdl_per_hour, Some(dec!(-6)));
        assert_eq!(
            result.start,
            Some(chrono::Utc.with_ymd_and_hms(2026, 12, 3, 22, 0, 0).unwrap())
        );
    }

    #[test]
    fn short_or_missing_nights_have_no_rate() {
        let morning = NaiveDate::from_ymd_opt(2026, 12, 4).unwrap();
        let entries = falling(morning, -6);
        // A snack every 2.5 h leaves no quiet stretch of 2 h.
        let treatments: Vec<Treatment> = (0..8)
            .map(|step| {
                treatment(
                    chrono::Utc.with_ymd_and_hms(2026, 12, 3, 17, 0, 0).unwrap()
                        + Duration::minutes(150 * step),
                    10,
                    0,
                )
            })
            .collect();
        let result = night(morning, &treatments, &entries, &settings(), &HashMap::new());
        assert_eq!(result.rate_mgdl_per_hour, None);
        assert_eq!(
            night(morning, &[], &[], &settings(), &HashMap::new()).rate_mgdl_per_hour,
            None
        );
    }

    #[test]
    fn day_rate_is_clamped_median_of_its_nights() {
        let night_with = |rate: Option<Decimal>| NightDrift {
            morning: NaiveDate::from_ymd_opt(2026, 12, 4).unwrap(),
            rate_mgdl_per_hour: rate,
            hours: dec!(5),
            start: None,
            end: None,
            delta_mgdl: Decimal::ZERO,
        };
        assert_eq!(
            rate_of(&[
                night_with(Some(dec!(-6))),
                night_with(Some(dec!(2))),
                night_with(Some(dec!(-1)))
            ]),
            Some(dec!(-1))
        );
        assert_eq!(
            rate_of(&[
                night_with(Some(dec!(-6))),
                night_with(None),
                night_with(Some(dec!(2)))
            ]),
            Some(dec!(-2))
        );
        assert_eq!(rate_of(&[night_with(Some(dec!(-40)))]), Some(dec!(-15)));
        assert_eq!(rate_of(&[night_with(None)]), None);
    }

    fn drifted(rate: i64) -> Option<DayDrift> {
        let night = NightDrift {
            morning: NaiveDate::from_ymd_opt(2026, 12, 1).unwrap(),
            rate_mgdl_per_hour: Some(Decimal::from(rate)),
            hours: dec!(6),
            start: None,
            end: None,
            delta_mgdl: Decimal::from(rate * 6),
        };
        Some(DayDrift {
            rate_mgdl_per_hour: Some(Decimal::from(rate)),
            applied: true,
            nights: vec![night],
        })
    }

    #[test]
    fn adjustment_waits_for_three_nights_and_judges_the_direction() {
        let first = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        // 17 IE with falling nights, 15 IE from the 4th; nights after it: skipped, then +1, −5, −4.
        let rates = [-6, -6, -6, -5, -9, 1, -5, -4];
        let days: Vec<(NaiveDate, Option<DayDrift>, Option<Decimal>)> = rates
            .iter()
            .enumerate()
            .map(|(index, rate)| {
                (
                    first + Duration::days(index as i64),
                    drifted(*rate),
                    Some(if index < 3 { dec!(17) } else { dec!(15) }),
                )
            })
            .collect();
        let card = overview(&days[..7], true);
        assert_eq!(card.adjustments.len(), 1);
        assert_eq!(card.adjustments[0].verdict, "early");
        assert_eq!(
            card.adjustments[0].before_rate_mgdl_per_hour,
            Some(dec!(-6))
        );
        let card = overview(&days, true);
        let change = &card.adjustments[0];
        assert_eq!(change.day, first + Duration::days(3));
        assert_eq!(change.after_count, 3);
        assert_eq!(change.after_rate_mgdl_per_hour, Some(dec!(-4)));
        assert_eq!(change.verdict, "too_little");
        assert_eq!(card.rate_mgdl_per_hour, Some(dec!(-4)));
        assert_eq!(card.dose_mgdl, Some(dec!(-12)));
        assert_eq!(card.nights[0].basal_units, Some(dec!(15)));
        // The night ending on the 5th is the first with 15 IE.
        let changed: Vec<NaiveDate> = card
            .nights
            .iter()
            .filter(|night| night.basal_changed)
            .map(|night| night.night.morning)
            .collect();
        assert_eq!(changed.len(), 1);
    }
}
