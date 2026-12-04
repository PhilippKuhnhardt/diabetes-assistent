//! Helpers shared by the rule tests: calls through the JSON interface the server and a native app
//! use, compact builders for readings, treatments and settings, and number comparison.

use diabetes_core::api;
use diabetes_core::context::Context;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::str::FromStr;

/// Call a core function in German with the default insulin profile and no travel switches.
pub fn call(name: &str, args: Value) -> Value {
    call_in(name, args, &Context::default())
}

pub fn call_in(name: &str, args: Value, context: &Context) -> Value {
    api::call(name, &args, context).unwrap_or_else(|error| panic!("{name}: {error}"))
}

/// The same call in English.
pub fn call_en(name: &str, args: Value) -> Value {
    call_in(name, args, &english())
}

pub fn english() -> Context {
    Context::from_value(&json!({"language": "en"})).unwrap()
}

/// The message of a call that must fail.
pub fn fails(name: &str, args: Value) -> String {
    match api::call(name, &args, &Context::default()) {
        Ok(value) => panic!("{name} should fail, gave {value}"),
        Err(error) => error.to_string(),
    }
}

/// 2026-09-23 (a Wednesday) at hh:mm UTC, the day most tests run on.
pub fn at(time: &str) -> String {
    on("2026-09-23", time)
}

pub fn on(day: &str, time: &str) -> String {
    format!("{day}T{time}:00+00:00")
}

pub fn reading(time: &str, sgv: i64) -> Value {
    json!({"at": at(time), "sgv": sgv})
}

/// Readings every five minutes from `from`, one per value.
pub fn readings(from: &str, values: &[i64]) -> Vec<Value> {
    let start = chrono::DateTime::parse_from_rfc3339(&at(from)).unwrap();
    values
        .iter()
        .enumerate()
        .map(|(index, sgv)| {
            let moment = start + chrono::Duration::minutes(5 * index as i64);
            json!({"at": moment.to_rfc3339(), "sgv": sgv})
        })
        .collect()
}

/// Readings every five minutes from `from` until `to`, all at `sgv`.
pub fn flat(from: &str, to: &str, sgv: i64) -> Vec<Value> {
    let start = chrono::DateTime::parse_from_rfc3339(&at(from)).unwrap();
    let end = chrono::DateTime::parse_from_rfc3339(&at(to)).unwrap();
    let count = (end - start).num_minutes() / 5 + 1;
    readings(from, &vec![sgv; count as usize])
}

/// A main meal with its dose, as the server normalizes it.
pub fn meal(time: &str, carbs: i64, insulin: &str) -> Value {
    json!({"id": format!("meal-{time}"), "at": at(time), "eventType": "Meal Bolus", "role": "meal",
           "carbs": carbs, "insulin": insulin})
}

pub fn snack(time: &str, carbs: i64, insulin: &str) -> Value {
    json!({"id": format!("snack-{time}"), "at": at(time), "eventType": "Snack Bolus", "role": "snack",
           "carbs": carbs, "insulin": insulin})
}

pub fn correction(time: &str, insulin: &str) -> Value {
    json!({"id": format!("corr-{time}"), "at": at(time), "eventType": "Correction Bolus",
           "role": "correction", "insulin": insulin})
}

pub fn carbs_only(time: &str, carbs: i64) -> Value {
    json!({"id": format!("carbs-{time}"), "at": at(time), "eventType": "Carb Correction",
           "role": "carbs", "carbs": carbs})
}

pub fn sport(time: &str, minutes: i64, kind: &str) -> Value {
    json!({"id": format!("sport-{time}"), "at": at(time), "eventType": "Exercise",
           "duration": minutes, "sport_type": kind})
}

/// Settings with a flat KF of 40 mg/dL per IE and an I:C of 10 g per IE (1 IE/KE) in Berlin time,
/// merged with `changes`.
pub fn settings(changes: Value) -> Value {
    let mut base = json!({
        "timezone": "Europe/Berlin",
        "isf_schedule": [{"start_minute": 0, "mgdl_per_unit": 40}],
        "ic_schedule": [{"start_minute": 0, "grams_per_unit": 10}],
        "target_schedule": [{"start_minute": 0, "low_mgdl": 80, "high_mgdl": 160}],
    });
    merge(&mut base, changes);
    base
}

pub fn merge(base: &mut Value, changes: Value) {
    if let (Some(target), Value::Object(changes)) = (base.as_object_mut(), changes) {
        for (key, value) in changes {
            target.insert(key, value);
        }
    }
}

pub fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// A number from a JSON result (number or numeric string).
pub fn num(value: &Value) -> Decimal {
    diabetes_core::model::decimal_of(value).unwrap_or_else(|| panic!("not a number: {value}"))
}

/// Assert a JSON number equals `expected` within 1e-6 (the core keeps up to 28 digits).
#[track_caller]
pub fn close(value: &Value, expected: &str) {
    let (got, want) = (num(value), dec(expected));
    assert!(
        (got - want).abs() <= dec("0.000001"),
        "expected {want}, got {got}"
    );
}

/// Assert a JSON number lies within [low, high].
#[track_caller]
pub fn between(value: &Value, low: &str, high: &str) {
    let got = num(value);
    assert!(
        dec(low) <= got && got <= dec(high),
        "expected {low}..={high}, got {got}"
    );
}

/// An instant as the core writes it back (RFC 3339 in UTC).
pub fn utc(time: &str) -> String {
    format!("2026-09-23T{time}:00Z")
}
