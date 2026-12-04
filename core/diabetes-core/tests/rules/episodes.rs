use crate::common::*;
use serde_json::{Value, json};

const EVENT_A: &str = "[DAE:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]";
const EVENT_B: &str = "[DAE:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb]";
const EVENT_C: &str = "[DAE:cccccccc-cccc-cccc-cccc-cccccccccccc]";
const EPISODE: &str = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";

#[test]
fn entries_take_date_or_date_string_and_drop_backfill_beside_live_values() {
    let raw = json!([
        {"_id": "a", "date": 1790150400000_i64, "sgv": 120, "direction": "Flat"},
        {"_id": "b", "date": 1790150405000_i64, "sgv": 121},
        {"dateString": "2026-09-23 08:05:00+00:00", "sgv": "125"},
        {"date": 0, "dateString": "broken", "sgv": 100},
        {"date": 1790150700000_i64},
    ]);
    let readings = call("episodes.normalize_entries", json!({"raw": raw}));
    let readings = readings.as_array().unwrap();
    assert_eq!(readings.len(), 2);
    assert_eq!(readings[0]["id"], "a");
    assert_eq!(readings[0]["at"], "2026-09-23T08:00:00Z");
    assert_eq!(readings[1]["id"], "");
    close(&readings[1]["sgv"], "125");
}

#[test]
fn treatments_read_their_markers() {
    let notes = format!(
        "Pasta [DA1:{EPISODE}:lunch:meal] {EVENT_A} [DAQ:unsure] [DAQ:fat] [DAQ:alcohol] [DAQ:fast] [DASP:2.5@120] [DAZ:60@270]"
    );
    let raw = json!([
        {"_id": "m", "created_at": "2026-09-23T12:00:00Z", "eventType": "Meal Bolus", "carbs": 60,
         "insulin": "4", "notes": notes},
        {"identifier": "s", "date": 1790150400000_i64, "eventType": "Exercise", "duration": 45,
         "notes": "[DAS1:gym]"},
        {"created_at": "2026-09-23T07:00:00Z", "eventType": "Exercise", "notes": "Joggen — Park"},
        {"created_at": "2026-09-23T07:30:00Z", "eventType": "BG Check", "glucose": 7, "units": "mmol"},
        {"created_at": "2026-09-23T07:40:00Z", "eventType": "BG Check", "glucose": 140, "units": "mg/dl"},
        {"created_at": "2026-09-23T07:50:00Z", "eventType": "BG Check", "glucose": 0},
        {"eventType": "Note"},
    ]);
    let items = call("episodes.normalize_treatments", json!({"raw": raw}));
    let items = items.as_array().unwrap();
    assert_eq!(items.len(), 6);
    assert_eq!(items[0]["sport_type"], "jogging");
    close(&items[1]["finger_mgdl"], "126");
    close(&items[2]["finger_mgdl"], "140");
    assert!(items[3]["finger_mgdl"].is_null());
    assert_eq!(items[4]["sport_type"], "gym");
    assert_eq!(items[4]["id"], "s");
    let meal = &items[5];
    assert_eq!(meal["episode_id"], EPISODE);
    assert_eq!(meal["meal"], "lunch");
    assert_eq!(meal["role"], "meal");
    assert_eq!(meal["event_id"], "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    assert_eq!(meal["carbs_certainty"], "unsure");
    assert_eq!(meal["fat_protein"], true);
    assert_eq!(meal["alcohol"], true);
    assert_eq!(meal["fast"], true);
    assert_eq!(meal["split"], json!({"units": "2.5", "delay_minutes": 120}));
    assert_eq!(meal["surcharge"], json!({"mgdl": "60", "minutes": 270}));
}

#[test]
fn marker_helpers() {
    assert_eq!(
        call(
            "episodes.carbs_certainty",
            json!({"notes": "x [DAQ:weighed]"})
        ),
        "weighed"
    );
    assert!(call("episodes.carbs_certainty", json!({"notes": "x"})).is_null());
    assert_eq!(
        call("episodes.split_plan", json!({"notes": "[DASP:3@90]"})),
        json!({"units": "3", "delay_minutes": 90})
    );
    assert_eq!(
        call("episodes.surcharge_plan", json!({"notes": "[DAZ:80@300]"})),
        json!({"mgdl": "80", "minutes": 300})
    );
    assert_eq!(
        call(
            "episodes.least_certain",
            json!({"levels": ["weighed", "bogus", "known"]})
        ),
        "known"
    );
    assert!(call("episodes.least_certain", json!({"levels": []})).is_null());
}

#[test]
fn the_meal_kind_follows_the_local_clock() {
    let kind = |time: &str| {
        call(
            "episodes.meal_kind_at",
            json!({"at": at(time), "settings": settings(json!({}))}),
        )
    };
    // Berlin is UTC+2 in September: breakfast until 11:00, lunch until 17:00.
    assert_eq!(kind("08:59"), json!(["2026-09-23", "breakfast"]));
    assert_eq!(kind("09:00"), json!(["2026-09-23", "lunch"]));
    assert_eq!(kind("15:00"), json!(["2026-09-23", "dinner"]));
    assert_eq!(kind("22:30"), json!(["2026-09-24", "breakfast"]));
}

fn diary(time: &str, carbs: i64, insulin: &str, notes: &str) -> Value {
    json!({"id": format!("d-{time}"), "at": at(time), "eventType": "Meal Bolus", "carbs": carbs,
           "insulin": insulin, "notes": notes})
}

fn preceding(time: &str, treatments: Value) -> Value {
    call(
        "episodes.preceding_meal",
        json!({"at": at(time), "treatments": treatments, "settings": settings(json!({}))}),
    )
}

#[test]
fn a_meal_within_two_hours_or_its_window_precedes() {
    let lunch = json!([diary("10:00", 60, "6", EVENT_A)]);
    let root = preceding("11:30", lunch.clone());
    assert_eq!(root["id"], "d-10:00");
    assert_eq!(root["end"], utc("13:00"));
    assert_eq!(root["same_kind"], true);
    assert_eq!(root["meal"], "lunch");
    assert!(preceding("12:30", lunch.clone()).is_object());
    assert!(preceding("13:00", lunch.clone()).is_null());
    assert!(preceding("10:00", lunch).is_null());
}

#[test]
fn a_dose_after_the_meal_extends_its_window() {
    let treatments = json!([diary("10:00", 60, "6", EVENT_A), correction("12:30", "1")]);
    let root = preceding("14:00", treatments);
    assert_eq!(root["end"], utc("15:30"));
}

#[test]
fn a_meal_of_another_kind_precedes_only_within_two_hours() {
    let breakfast = json!([diary("08:00", 40, "4", EVENT_A)]);
    let root = preceding("09:30", breakfast.clone());
    assert_eq!(root["same_kind"], false);
    assert!(preceding("10:30", breakfast).is_null());
    assert!(preceding("10:30", json!([])).is_null());
}

#[test]
fn the_first_meal_of_the_same_kind_is_taken() {
    let treatments = json!([
        diary("09:30", 60, "6", EVENT_A),
        diary("10:30", 30, "3", EVENT_B)
    ]);
    let taken = call(
        "episodes.taken_meal",
        json!({"at": at("14:00"), "treatments": treatments, "settings": settings(json!({}))}),
    );
    assert_eq!(taken["id"], "d-09:30");
    assert_eq!(taken["meal"], "lunch");
    let none = call(
        "episodes.taken_meal",
        json!({"at": at("16:00"), "treatments": treatments, "settings": settings(json!({}))}),
    );
    assert!(none.is_null());
}

fn group(treatments: Value) -> Vec<Value> {
    call(
        "episodes.group_diary_followups",
        json!({"treatments": treatments, "settings": settings(json!({}))}),
    )
    .as_array()
    .unwrap()
    .clone()
}

#[test]
fn a_diary_meal_soon_after_another_becomes_its_snack() {
    let grouped = group(
        json!([diary("10:00", 60, "6", EVENT_A), diary("11:00", 20, "2", EVENT_B),
                               diary("11:30", 10, "0", EVENT_C), correction("10:30", "1"),
                               {"id": "old", "at": at("10:45"), "eventType": "Snack Bolus", "carbs": 10,
                                "insulin": 1, "notes": "[DA2:snack]"}]),
    );
    assert_eq!(grouped[0]["eventType"], "Meal Bolus");
    assert_eq!(grouped[1]["eventType"], "Snack Bolus");
    assert!(
        grouped[1]["notes"]
            .as_str()
            .unwrap()
            .ends_with("[DA2:snack]")
    );
    assert_eq!(grouped[2]["eventType"], "Carb Correction");
    assert_eq!(grouped[3]["eventType"], "Correction Bolus");
    assert_eq!(grouped[4]["notes"], "[DA2:snack]");
}

#[test]
fn tagged_and_imported_meals_stay_a_marked_one_joins_only_a_taken_kind() {
    let marked = format!("{EVENT_B} [DA2:meal]");
    let mut tagged = diary(
        "11:30",
        20,
        "2",
        &format!("{EVENT_C} [DA1:{EPISODE}:lunch:meal]"),
    );
    merge(&mut tagged, json!({"episode_id": EPISODE}));
    let grouped = group(json!([
        diary("10:00", 60, "6", EVENT_A),
        diary("11:00", 20, "2", &marked),
        tagged,
        diary("11:45", 20, "2", "imported")
    ]));
    let kinds: Vec<&Value> = grouped.iter().map(|item| &item["eventType"]).collect();
    // [DA2:meal] skips the meal close before it, but lunch was already taken.
    assert_eq!(
        kinds,
        [
            &json!("Meal Bolus"),
            &json!("Snack Bolus"),
            &json!("Meal Bolus"),
            &json!("Meal Bolus")
        ]
    );
    // After breakfast, a marked lunch stays a main meal.
    let grouped = group(json!([
        diary("08:00", 40, "4", EVENT_A),
        diary("09:15", 50, "5", &marked)
    ]));
    assert_eq!(grouped[1]["eventType"], "Meal Bolus");
}

#[test]
fn a_late_one_of_the_same_kind_is_a_free_snack_and_its_followers_join_it() {
    let grouped = group(json!([
        diary("09:30", 60, "6", EVENT_A),
        diary("13:00", 20, "2", EVENT_B),
        diary("13:30", 15, "1", &format!("{EVENT_C} [DA2:snack]"))
    ]));
    assert_eq!(grouped[1]["eventType"], "Snack Bolus");
    assert_eq!(grouped[2]["eventType"], "Snack Bolus");
    assert!(
        grouped[2]["notes"]
            .as_str()
            .unwrap()
            .contains("[DA2:snack]")
    );
}

#[test]
fn meals_of_a_day_tagged_or_imported() {
    let tagged = json!({"id": "t", "at": at("10:00"), "eventType": "Meal Bolus", "carbs": 60,
                        "role": "meal", "meal": "dinner", "episode_id": EPISODE,
                        "notes": format!("Pasta [DA1:{EPISODE}:dinner:meal] {EVENT_A} [DAQ:known]")});
    let treatments = json!([
        tagged,
        meal("06:00", 40, "4"),
        snack("11:00", 20, "2"),
        meal("23:00", 30, "3")
    ]);
    let roots = call(
        "episodes.meals_for_day",
        json!({"treatments": treatments, "day": "2026-09-23", "timezone_name": "Europe/Berlin",
               "settings": settings(json!({}))}),
    );
    let roots = roots.as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert_eq!(roots[0]["id"], EPISODE);
    assert_eq!(roots[0]["meal"], "dinner");
    assert_eq!(roots[0]["notes"], "Pasta");
    assert_eq!(roots[0]["imported"], false);
    assert_eq!(roots[1]["imported"], true);
    assert_eq!(roots[1]["meal"], "breakfast");
}
