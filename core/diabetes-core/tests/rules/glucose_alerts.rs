use crate::common::*;
use serde_json::{Value, json};

/// Falling 5 mg/dL per 5 minutes to 80 at 12:00 UTC (14:00 in Berlin).
fn falling() -> Vec<Value> {
    readings("11:30", &[110, 105, 100, 95, 90, 85, 80])
}

/// Rising 10 mg/dL per 5 minutes to 240 at 12:00.
fn rising() -> Vec<Value> {
    readings("11:30", &[180, 190, 200, 210, 220, 230, 240])
}

fn warnings(entries: Vec<Value>, found: Value, now: &str) -> Vec<Value> {
    let answer = call(
        "glucose_alerts.warnings",
        json!({"entries": entries, "found": found, "now": at(now), "timezone_name": "Europe/Berlin"}),
    );
    answer.as_array().unwrap().clone()
}

#[test]
fn the_forecast_adds_the_recent_miss_fading_out() {
    let forecast = call(
        "glucose_alerts.forecast",
        json!({"entries": falling(), "found": {}, "now": at("12:02")}),
    );
    assert_eq!(forecast["at"], utc("12:00"));
    // −15 mg/dL in the last 15 minutes that nothing explains: −60 per hour.
    close(&forecast["miss_per_hour"], "-60");
    let points = forecast["points"].as_array().unwrap();
    assert_eq!(points.len(), 12);
    // After 45 minutes the rate has faded: 45 − 45² / 90 = 22.5 minutes' worth.
    close(&points[8]["mgdl"], "57.5");
    close(&points[11]["mgdl"], "57.5");
}

#[test]
fn the_model_explains_part_of_the_course() {
    let found = json!({"doses": [{"at": at("10:00"), "units": 3, "mgdl_per_unit": 40}]});
    let modelled = call(
        "glucose_alerts.forecast",
        json!({"entries": falling(), "found": found, "now": at("12:00")}),
    );
    assert!(num(&modelled["miss_per_hour"]) > dec("-60"));
    assert!(num(&modelled["points"][11]["mgdl"]) < dec("57.5"));
}

#[test]
fn no_forecast_without_a_fresh_reading() {
    let stale = call(
        "glucose_alerts.forecast",
        json!({"entries": falling(), "found": {}, "now": at("12:11")}),
    );
    assert!(stale.is_null());
    let alone = call(
        "glucose_alerts.forecast",
        json!({"entries": [reading("12:00", 100)], "found": {}, "now": at("12:00")}),
    );
    close(&alone["miss_per_hour"], "0");
}

#[test]
fn a_low_ahead_warns_while_falling() {
    let due = warnings(falling(), json!({}), "12:00");
    assert_eq!(due.len(), 1);
    assert_eq!(due[0]["kind"], "low");
    close(&due[0]["glucose_mgdl"], "80");
    assert!(num(&due[0]["mgdl"]) < dec("70"));
}

#[test]
fn no_low_warning_after_carbs_already_low_or_not_falling() {
    let carbs = json!({"carbs": [{"at": at("11:50"), "grams": 15, "mgdl_per_gram": 0}]});
    assert!(warnings(falling(), carbs, "12:00").is_empty());
    let low = readings("11:30", &[95, 90, 85, 80, 75, 70, 65]);
    assert!(
        warnings(low, json!({}), "12:00")
            .iter()
            .all(|w| w["kind"] != "low")
    );
    // A fall that slowed in the last ten minutes.
    let slowing = readings("11:30", &[120, 110, 100, 90, 82, 80, 79]);
    assert!(warnings(slowing, json!({}), "12:00").is_empty());
}

#[test]
fn a_high_ahead_warns_from_200() {
    let due = warnings(rising(), json!({}), "12:00");
    assert_eq!(due.len(), 1);
    assert_eq!(due[0]["kind"], "high");
    assert!(num(&due[0]["mgdl"]) > dec("250"));
    let lower = readings("11:30", &[140, 150, 160, 170, 180, 190, 199]);
    assert!(warnings(lower, json!({}), "12:00").is_empty());
}

#[test]
fn no_high_warning_right_after_insulin() {
    let dose = json!({"doses": [{"at": at("11:45"), "units": "0.1", "mgdl_per_unit": 40}]});
    assert!(warnings(rising(), dose, "12:00").is_empty());
}

#[test]
fn own_limits_and_pauses_apply() {
    let args = json!({"entries": rising(), "found": {}, "now": at("12:00"),
                      "timezone_name": "Europe/Berlin", "high_mgdl": 300});
    assert_eq!(call("glucose_alerts.warnings", args), json!([]));
    let carbs = json!({"carbs": [{"at": at("11:50"), "grams": 15, "mgdl_per_gram": 0}]});
    let args = json!({"entries": falling(), "found": carbs, "now": at("12:00"),
                      "timezone_name": "Europe/Berlin", "low_pause_minutes": 5});
    assert_eq!(call("glucose_alerts.warnings", args)[0]["kind"], "low");
}

#[test]
fn no_warnings_at_night() {
    let night: Vec<Value> = readings("21:30", &[110, 105, 100, 95, 90, 85, 80]);
    assert!(warnings(night, json!({}), "22:00").is_empty());
    assert!(warnings(vec![], json!({}), "12:00").is_empty());
}
