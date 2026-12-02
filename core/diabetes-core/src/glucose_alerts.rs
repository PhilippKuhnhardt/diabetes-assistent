//! Early warning of a low (below the low limit, default 70 mg/dL) or high (above the high limit,
//! default 250 mg/dL) soon, daytime only.
//!
//! Model: the "Wirkt noch" model (insulin, carbs and surcharge still to act) plus the model's miss
//! over the last 30 minutes, whose rate fades out linearly over 60 minutes. Over 31 days it caught
//! 12 of 12 daytime lows (median 17 min ahead) and 11 of 12 highs (median 20 min ahead), about 4
//! warnings a day, about 1 of them needless. Nights are left out: the sensor was unreliable there.
//! No low warning within 30 min after a carb entry. A rough forecast, not dosing advice.
//!
//! Review with 31 days: since the CGM sends a reading every minute (12.10.) the miss is measured
//! over 15 instead of 30 minutes and fades over 45 instead of 60, and the low pause follows only
//! carb entries of at least 20 g, so a small carb correction eaten because BG falls no longer mutes
//! the warning. Daytime lows caught 16 -> 18 of 19 (median 20 -> 23 min ahead), highs 10 -> 11 of
//! 13, warnings 2.9 -> 3.0 a day.
//!
//! Review: replayed every 2 min like the background job, about 5.3 warnings a day came, about 4.3
//! of them without a low or high after. A low warning now needs the crossing within 45 min, the
//! miss fading over 25 min and BG at least 5 mg/dL lower than 10 min before; a high warning needs
//! the crossing within 30 min and BG at least 200. Daytime 21.09.-29.10.: lows caught 23 -> 22 of
//! 24 (since 12.10. still 10 of 10, median 28 min ahead), highs 12 of 14 (median 18 -> 14 min
//! ahead), warnings 5.3 -> 3.4 a day, those without an event 4.3 -> 2.5.
//!
//! Pauses: no high warning for 30 min after rapid insulin, since a dose just given barely acts yet
//! and the forecast still extrapolates the rise (22.11. 21:00 local, 4 IE correction at BG 199,
//! warned at 21:02 with a forecast of 256); no low warning for 15 min (before: 30) after any carb
//! entry.

use crate::calculation::Interpolator;
use crate::context::local_zone;
use crate::model::{Instant, Reading};
use crate::on_board::{Found, effects_at};
use chrono::{Duration, Timelike};
use rust_decimal::Decimal;
use rust_decimal_macros::dec;
use serde::Serialize;

pub use crate::glucose::{HIGH_MGDL, LOW_MGDL};
pub const HORIZON_MINUTES: i64 = 60;
pub const STEP_MINUTES: i64 = 5;
/// How far back the model's miss is measured, and over how long its rate fades out (low warnings
/// fade faster).
pub const MISS_MINUTES: i64 = 15;
pub const FADE_MINUTES: Decimal = dec!(45);
pub const LOW_FADE_MINUTES: Decimal = dec!(25);
/// A warning only when the forecast crosses this soon.
pub const LOW_WITHIN_MINUTES: i64 = 45;
pub const HIGH_WITHIN_MINUTES: i64 = 30;
/// A low warning only while BG falls at least LOW_FALL_MGDL over the last LOW_FALL_MINUTES (a
/// model-only fall that has not started yet was mostly a false alarm); a high warning only from
/// HIGH_FROM_BELOW below the high limit (200 with the default 250).
pub const LOW_FALL_MINUTES: i64 = 10;
pub const LOW_FALL_MGDL: Decimal = dec!(5);
pub const HIGH_FROM_BELOW: Decimal = dec!(50);
/// Warnings only from DAY_FROM to DAY_TO local time (hours).
pub const DAY_FROM: u32 = 6;
pub const DAY_TO: u32 = 23;
/// The latest CGM reading must be at most this old.
pub const FRESH_MINUTES: i64 = 10;
/// No low warning this soon after a carb entry: the model lets carbs act at once, real absorption
/// starts later, so right after eating the "faster than expected" fall is mostly that lag (24 of
/// ~100 low warnings came within 45 min after carbs, 2 before a real low; a 30-min pause kept 12 of
/// 12 lows). From 2026-10-22 to 2026-11-22 only carb entries of at least 20 g paused it (a 10 g
/// correction on 18.10. 12:17 had muted a warning before a low at 12:31); since 2026-11-22 every
/// carb entry pauses it again, 15 min by default, set in the notification settings.
pub const LOW_PAUSE_MINUTES: i64 = 15;
/// No high warning this soon after rapid insulin: the dose just given is meant to bring BG down,
/// but barely acts within the warning's 30 min, so the warning would only repeat what the user just
/// acted on.
pub const HIGH_PAUSE_MINUTES: i64 = 30;

/// Minutes' worth of the miss rate still added after `minutes`, the rate fading linearly to 0.
fn faded(minutes: Decimal, fade: Decimal) -> Decimal {
    let k = minutes.min(fade);
    k - k * k / (dec!(2) * fade)
}

#[derive(Clone, Debug, Serialize)]
pub struct Point {
    pub at: Instant,
    pub mgdl: Decimal,
}

#[derive(Clone, Debug, Serialize)]
pub struct Forecast {
    pub at: Instant,
    pub glucose_mgdl: Decimal,
    pub miss_per_hour: Decimal,
    pub points: Vec<Point>,
}

/// Forecast every 5 minutes for the next hour from the latest fresh reading, or None.
pub fn forecast(
    entries: &[Reading],
    found: &Found,
    now: Instant,
    fade: Decimal,
) -> Option<Forecast> {
    let latest = entries
        .iter()
        .filter(|e| e.sgv.is_some() && e.at <= now)
        .fold(None::<&Reading>, |best, e| {
            if best.is_none_or(|b| e.at > b.at) {
                Some(e)
            } else {
                best
            }
        })?;
    let (start, glucose) = (latest.at, latest.sgv.unwrap());
    if now - start > Duration::minutes(FRESH_MINUTES) {
        return None;
    }
    let read = Interpolator::new(entries, 15);
    let miss = Duration::minutes(MISS_MINUTES);
    let at_start = effects_at(found, start, None);
    let rate = match read.value(start - miss) {
        Some(earlier) => {
            let before = effects_at(found, start - miss, Some(start));
            let modelled = -(before.lowering_mgdl - at_start.lowering_mgdl)
                + (before.raising_mgdl - at_start.raising_mgdl);
            ((glucose - earlier) - modelled) / Decimal::from(MISS_MINUTES)
        }
        None => Decimal::ZERO,
    };
    // Ahead, entries made after the reading (up to now) count too.
    let ahead = effects_at(found, start, Some(now));
    let points = (1..=HORIZON_MINUTES / STEP_MINUTES)
        .map(|step| {
            let minutes = step * STEP_MINUTES;
            let later = effects_at(found, start + Duration::minutes(minutes), Some(now));
            Point {
                at: start + Duration::minutes(minutes),
                mgdl: glucose - (ahead.lowering_mgdl - later.lowering_mgdl)
                    + (ahead.raising_mgdl - later.raising_mgdl)
                    + rate * faded(Decimal::from(minutes), fade),
            }
        })
        .collect();
    Some(Forecast {
        at: start,
        glucose_mgdl: glucose,
        miss_per_hour: rate * dec!(60),
        points,
    })
}

fn since(times: impl Iterator<Item = Instant>, now: Instant, pause_minutes: i64) -> bool {
    times
        .into_iter()
        .any(|at| now - Duration::minutes(pause_minutes) < at && at <= now)
}

#[derive(Clone, Debug, Serialize)]
pub struct Warning {
    pub kind: &'static str,
    pub glucose_mgdl: Decimal,
    pub at: Instant,
    pub mgdl: Decimal,
}

pub struct Limits {
    pub low_pause_minutes: i64,
    pub high_pause_minutes: i64,
    pub low_mgdl: Decimal,
    pub high_mgdl: Decimal,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            low_pause_minutes: LOW_PAUSE_MINUTES,
            high_pause_minutes: HIGH_PAUSE_MINUTES,
            low_mgdl: LOW_MGDL,
            high_mgdl: HIGH_MGDL,
        }
    }
}

/// The low and high warnings due now.
pub fn warnings(
    entries: &[Reading],
    found: &Found,
    now: Instant,
    timezone: &str,
    limits: &Limits,
) -> Vec<Warning> {
    let hour = local_zone(timezone).local(&now).hour();
    if !(DAY_FROM..DAY_TO).contains(&hour) {
        return Vec::new();
    }
    let (Some(result), Some(low_result)) = (
        forecast(entries, found, now, FADE_MINUTES),
        forecast(entries, found, now, LOW_FADE_MINUTES),
    ) else {
        return Vec::new();
    };
    let mut due = Vec::new();
    let glucose = result.glucose_mgdl;
    let before =
        Interpolator::new(entries, 15).value(result.at - Duration::minutes(LOW_FALL_MINUTES));
    let falling = before.is_none_or(|b| glucose - b <= -LOW_FALL_MGDL);
    let paused = since(
        found.carbs.iter().map(|row| row.at),
        now,
        limits.low_pause_minutes,
    );
    let low_points: Vec<&Point> = low_result
        .points
        .iter()
        .filter(|p| p.at <= result.at + Duration::minutes(LOW_WITHIN_MINUTES))
        .collect();
    if let Some(low) = low_points.iter().find(|p| p.mgdl < limits.low_mgdl)
        && glucose >= limits.low_mgdl
        && falling
        && !paused
    {
        due.push(Warning {
            kind: "low",
            glucose_mgdl: glucose,
            at: low.at,
            mgdl: low_points.iter().map(|p| p.mgdl).min().unwrap(),
        });
    }
    let high_points: Vec<&Point> = result
        .points
        .iter()
        .filter(|p| p.at <= result.at + Duration::minutes(HIGH_WITHIN_MINUTES))
        .collect();
    if let Some(high) = high_points.iter().find(|p| p.mgdl > limits.high_mgdl)
        && limits.high_mgdl - HIGH_FROM_BELOW <= glucose
        && glucose <= limits.high_mgdl
        && !since(
            found.doses.iter().map(|row| row.at),
            now,
            limits.high_pause_minutes,
        )
    {
        due.push(Warning {
            kind: "high",
            glucose_mgdl: glucose,
            at: high.at,
            mgdl: high_points.iter().map(|p| p.mgdl).max().unwrap(),
        });
    }
    due
}
