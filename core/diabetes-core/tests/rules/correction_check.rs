use crate::common::*;
use serde_json::{Value, json};

fn due(entries: Vec<Value>, treatments: Value, found: Value, now: &str) -> Value {
    call(
        "correction_check.due",
        json!({"entries": entries, "found": found, "treatments": treatments, "now": at(now)}),
    )
}

fn lunch() -> Value {
    json!([meal("10:00", 60, "6")])
}

#[test]
fn high_glucose_two_hours_after_a_meal_is_due() {
    let check = due(flat("11:00", "12:00", 200), lunch(), json!({}), "12:00");
    assert_eq!(check["meal_at"], utc("10:00"));
    close(&check["glucose_mgdl"], "200");
    close(&check["rise_mgdl"], "0");
    close(&check["end_mgdl"], "200");
}

#[test]
fn what_still_acts_can_bring_it_down() {
    let found = json!({"doses": [{"at": at("10:00"), "units": 6, "mgdl_per_unit": 40}]});
    assert!(due(flat("11:00", "12:00", 200), lunch(), found, "12:00").is_null());
}

#[test]
fn below_two_hours_it_needs_a_steep_or_very_high_value() {
    let rising = readings("11:00", &[165, 168, 171, 174, 177, 180, 183, 186, 189, 192]);
    assert!(!due(rising, lunch(), json!({}), "11:45").is_null());
    assert!(due(flat("11:00", "11:45", 190), lunch(), json!({}), "11:45").is_null());
    assert!(!due(flat("11:00", "11:45", 205), lunch(), json!({}), "11:45").is_null());
    assert!(due(flat("11:00", "11:45", 170), lunch(), json!({}), "11:45").is_null());
}

#[test]
fn from_two_hours_160_is_enough() {
    assert!(!due(flat("11:00", "12:00", 160), lunch(), json!({}), "12:00").is_null());
    assert!(due(flat("11:00", "12:00", 159), lunch(), json!({}), "12:00").is_null());
}

#[test]
fn only_from_ninety_minutes_to_seven_and_a_half_hours() {
    assert!(due(flat("11:00", "11:20", 250), lunch(), json!({}), "11:20").is_null());
    assert!(due(flat("17:00", "17:31", 250), lunch(), json!({}), "17:31").is_null());
    assert!(due(flat("11:00", "12:00", 250), json!([]), json!({}), "12:00").is_null());
}

#[test]
fn not_after_recent_insulin_or_with_an_open_split() {
    let corrected = json!([meal("10:00", 60, "6"), correction("11:00", "1")]);
    assert!(due(flat("11:00", "12:00", 250), corrected, json!({}), "12:00").is_null());
    let mut split = meal("10:00", 100, "6");
    merge(
        &mut split,
        json!({"split": {"units": 3, "delay_minutes": 120}}),
    );
    assert!(
        due(
            flat("11:00", "12:00", 250),
            json!([split]),
            json!({}),
            "12:00"
        )
        .is_null()
    );
}

#[test]
fn not_without_a_fresh_reading_or_its_course() {
    assert!(due(flat("11:00", "11:45", 250), lunch(), json!({}), "12:00").is_null());
    assert!(due(vec![], lunch(), json!({}), "12:00").is_null());
    assert!(due(vec![reading("12:00", 250)], lunch(), json!({}), "12:00").is_null());
}
