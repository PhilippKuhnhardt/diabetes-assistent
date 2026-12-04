use crate::common::*;
use serde_json::{Value, json};

fn two_targets() -> Value {
    // 80–160 by day, 100–180 from 22:00 Berlin time (20:00 UTC in September).
    settings(json!({"target_schedule": [
        {"start_minute": 0, "low_mgdl": 100, "high_mgdl": 180},
        {"start_minute": 360, "low_mgdl": 80, "high_mgdl": 160},
        {"start_minute": 1320, "low_mgdl": 100, "high_mgdl": 180},
    ]}))
}

#[test]
fn limits_default_to_70_and_250() {
    assert_eq!(
        call("glucose.limits", json!({"settings": settings(json!({}))})),
        json!(["70", "250"])
    );
    let own = settings(json!({"low_limit_mgdl": 65, "high_limit_mgdl": 0}));
    assert_eq!(
        call("glucose.limits", json!({"settings": own})),
        json!(["65", "250"])
    );
    assert_eq!(
        call("glucose.limits", json!({"settings": "broken"})),
        json!(["70", "250"])
    );
}

#[test]
fn values_show_in_mgdl_or_mmol() {
    let mgdl = settings(json!({}));
    assert_eq!(
        call("glucose.shown", json!({"mgdl": "123.5", "settings": mgdl})),
        "124"
    );
    assert_eq!(
        call(
            "glucose.shown",
            json!({"mgdl": 20, "settings": mgdl, "signed": true})
        ),
        "+20"
    );
    assert_eq!(
        call(
            "glucose.shown",
            json!({"mgdl": -20, "settings": mgdl, "signed": true})
        ),
        "-20"
    );
    let mmol = settings(json!({"glucose_unit": "mmol"}));
    assert_eq!(
        call("glucose.shown", json!({"mgdl": 100, "settings": mmol})),
        "5,5"
    );
    assert_eq!(
        call_en("glucose.shown", json!({"mgdl": 100, "settings": mmol})),
        "5.5"
    );
    assert_eq!(call("glucose.shown", json!({"mgdl": 100})), "100");
}

#[test]
fn the_target_follows_the_local_clock() {
    let target = call(
        "glucose.target_at",
        json!({"at": at("12:00"), "settings": two_targets()}),
    );
    close(&target["low_mgdl"], "80");
    let night = call(
        "glucose.target_at",
        json!({"at": at("20:30"), "settings": two_targets()}),
    );
    close(&night["low_mgdl"], "100");
    let none = call(
        "glucose.target_at",
        json!({"at": at("12:00"), "settings": {"timezone": "UTC"}}),
    );
    assert!(none.is_null());
}

#[test]
fn tone_colours_a_value_by_limits_and_target() {
    let tone = |value: Value, settings: Value| {
        call(
            "glucose.tone",
            json!({"value": value, "at": at("12:00"), "settings": settings}),
        )
    };
    assert_eq!(tone(Value::Null, two_targets()), "none");
    assert_eq!(tone(json!(60), two_targets()), "low");
    assert_eq!(tone(json!(260), two_targets()), "high");
    assert_eq!(tone(json!(120), two_targets()), "in-range");
    assert_eq!(tone(json!(170), two_targets()), "outside");
    assert_eq!(tone(json!(170), json!({"timezone": "UTC"})), "neutral");
}

#[test]
fn target_bands_split_at_schedule_changes_and_merge_equal_neighbours() {
    let bands = call(
        "glucose.target_bands",
        json!({"start": at("00:00"), "end": on("2026-09-24", "12:00"), "settings": two_targets()}),
    );
    let bands = bands.as_array().unwrap();
    // 00–04 UTC night, 04–20 day, 20 → next 04 night (merged across midnight), 04–12 day.
    assert_eq!(bands.len(), 4);
    assert_eq!(bands[0]["to"], utc("04:00"));
    close(&bands[1]["low_mgdl"], "80");
    assert_eq!(bands[2]["from"], utc("20:00"));
    assert_eq!(bands[2]["to"], "2026-09-24T04:00:00Z");
    assert_eq!(bands[3]["to"], "2026-09-24T12:00:00Z");
}

fn trend(values: &[i64]) -> Value {
    let points: Vec<Value> = readings("11:45", values)
        .into_iter()
        .map(|item| json!([item["at"], item["sgv"]]))
        .collect();
    call("glucose.trend", json!({"points": points}))
}

#[test]
fn trend_is_the_slope_per_quarter_hour() {
    let up = trend(&[100, 105, 110, 115]);
    close(&up["trend_delta_mgdl"], "15");
    assert_eq!(up["trend_direction"], "up");
    assert_eq!(trend(&[100, 112, 124, 136])["trend_direction"], "up_fast");
    assert_eq!(trend(&[136, 124, 112, 100])["trend_direction"], "down_fast");
    assert_eq!(trend(&[115, 110, 105, 100])["trend_direction"], "down");
    assert_eq!(trend(&[100, 102, 101, 103])["trend_direction"], "flat");
}

#[test]
fn trend_needs_five_minutes_of_course() {
    assert!(trend(&[100]).is_null());
    assert!(call("glucose.trend", json!({"points": []})).is_null());
}

fn status(entries: Vec<Value>, settings: Value) -> Value {
    call(
        "glucose.current_status",
        json!({"entries": entries, "settings": settings, "now": at("12:00")}),
    )
}

#[test]
fn current_status_by_range() {
    let base = two_targets();
    assert_eq!(
        status(readings("11:50", &[120, 121, 122]), base.clone())["status"],
        "in_range"
    );
    assert_eq!(
        status(readings("11:50", &[170, 170, 170]), base.clone())["status"],
        "outside"
    );
    assert_eq!(
        status(readings("11:50", &[60, 60, 60]), base.clone())["status"],
        "low"
    );
    assert_eq!(
        status(readings("11:50", &[260, 260, 260]), base)["status"],
        "high"
    );
    let no_target = status(readings("11:50", &[120]), json!({"timezone": "UTC"}));
    assert_eq!(no_target["status"], "no_target");
}

#[test]
fn current_status_stale_or_unavailable() {
    let stale = status(readings("11:20", &[120, 120]), two_targets());
    assert_eq!(stale["status"], "stale");
    assert_eq!(stale["fresh"], false);
    assert!(stale["trend_direction"].is_null());
    let gone = status(readings("10:00", &[120]), two_targets());
    assert_eq!(gone["status"], "unavailable");
    assert!(gone["glucose_mgdl"].is_null());
}
