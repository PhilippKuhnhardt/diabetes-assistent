use crate::common::*;
use serde_json::{Value, json};

#[test]
fn minutes_between_two_instants() {
    close(
        &call(
            "calculation.minutes_between",
            json!({"later": at("12:30"), "earlier": at("12:00")}),
        ),
        "30",
    );
    close(
        &call(
            "calculation.minutes_between",
            json!({"later": at("11:00"), "earlier": at("12:00")}),
        ),
        "-60",
    );
}

#[test]
fn the_insulin_curve_runs_from_one_to_zero() {
    close(
        &call("calculation.insulin_remaining", json!({"minutes": 0})),
        "1",
    );
    between(
        &call("calculation.insulin_remaining", json!({"minutes": 60})),
        "0.7",
        "0.8",
    );
    close(
        &call("calculation.insulin_remaining", json!({"minutes": 370})),
        "0",
    );
    assert_eq!(
        call("insulin.active", json!({})),
        json!({"key": "fiasp", "name": "Fiasp"})
    );
}

fn kf_schedule() -> Value {
    json!([{"start_minute": 720, "mgdl_per_unit": 30}, {"start_minute": 0, "mgdl_per_unit": 50}])
}

#[test]
fn the_schedule_row_in_force_at_the_local_time() {
    // 09:00 UTC is 11:00 in Berlin, 10:00 UTC is 12:00.
    let at_time = |time: &str| {
        call(
            "calculation.isf_at",
            json!({"moment": at(time), "schedule": kf_schedule(), "timezone": "Europe/Berlin"}),
        )
    };
    close(&at_time("09:00"), "50");
    close(&at_time("10:00"), "30");
    let grams = call(
        "calculation.schedule_value_at",
        json!({"moment": at("10:00"), "timezone": "UTC", "key": "grams_per_unit",
               "schedule": [{"start_minute": 0, "grams_per_unit": 12}]}),
    );
    close(&grams, "12");
}

#[test]
fn a_schedule_must_exist_and_be_positive() {
    let missing = json!({"moment": at("10:00"), "schedule": [], "timezone": "UTC"});
    assert!(fails("calculation.isf_at", missing).contains("Profil-Zeitplan fehlt"));
    let zero = json!({"moment": at("10:00"), "schedule": [{"start_minute": 0, "mgdl_per_unit": 0}],
                      "timezone": "UTC"});
    assert!(fails("calculation.isf_at", zero).contains("positiv"));
    let other_key = json!({"moment": at("10:00"), "schedule": kf_schedule(), "timezone": "UTC",
                           "key": "grams_per_unit"});
    assert!(fails("calculation.schedule_value_at", other_key).contains("positiv"));
}

fn interpolate(entries: Vec<Value>, time: &str) -> Result<Value, String> {
    diabetes_core::api::call(
        "calculation.interpolate_glucose",
        &json!({"entries": entries, "moment": at(time)}),
        &Default::default(),
    )
    .map_err(|error| error.to_string())
}

#[test]
fn glucose_is_interpolated_between_readings() {
    let entries = vec![reading("12:00", 100), reading("12:10", 120)];
    let point = interpolate(entries.clone(), "12:05").unwrap();
    close(&point["value"], "110");
    assert_eq!(point["before"], utc("12:00"));
    assert_eq!(point["after"], utc("12:10"));
    close(&interpolate(entries, "12:10").unwrap()["value"], "120");
}

#[test]
fn no_value_outside_the_readings_or_across_a_gap() {
    let entries = vec![reading("12:00", 100), reading("12:20", 120)];
    assert!(
        interpolate(entries.clone(), "11:55")
            .unwrap_err()
            .contains("fehlen")
    );
    assert!(
        interpolate(entries.clone(), "12:25")
            .unwrap_err()
            .contains("fehlen")
    );
    assert!(
        interpolate(entries.clone(), "12:10")
            .unwrap_err()
            .contains("Lücke")
    );
    let wide = call(
        "calculation.interpolate_glucose",
        json!({"entries": entries, "moment": at("12:10"), "max_gap_minutes": 30}),
    );
    close(&wide["value"], "110");
}

#[test]
fn the_nearest_finger_value_within_the_gap() {
    let treatments = json!([
        {"at": at("11:50"), "eventType": "BG Check", "finger_mgdl": 140},
        {"at": at("12:05"), "eventType": "BG Check", "finger_mgdl": 150},
        {"at": at("12:01"), "eventType": "BG Check", "finger_mgdl": 0},
    ]);
    let point = call(
        "calculation.finger_glucose",
        json!({"treatments": treatments, "moment": at("12:00")}),
    );
    close(&point["value"], "150");
    let none = call(
        "calculation.finger_glucose",
        json!({"treatments": treatments, "moment": at("13:00")}),
    );
    assert!(none.is_null());
}

fn episode(time: &str, carbs: i64) -> Value {
    json!({"at": at(time), "source_id": format!("meal-{time}"), "carbs": carbs})
}

fn meal_without_dose(time: &str, carbs: i64) -> Value {
    meal(time, carbs, "0")
}

fn prebolus(treatments: Value) -> Value {
    call(
        "calculation.prebolus_start",
        json!({"episode": episode("12:00", 60), "all_treatments": treatments,
               "entries": flat("08:00", "16:00", 120), "settings": settings(json!({}))}),
    )
}

#[test]
fn a_dose_up_to_half_an_hour_before_a_meal_without_one_is_its_prebolus() {
    let found = prebolus(json!([
        correction("11:40", "5"),
        meal_without_dose("12:00", 60)
    ]));
    assert_eq!(found, utc("11:40"));
    assert!(
        prebolus(json!([
            correction("11:20", "5"),
            meal_without_dose("12:00", 60)
        ]))
        .is_null()
    );
}

#[test]
fn no_prebolus_when_the_meal_has_its_own_dose_or_carbs_came_between() {
    assert!(prebolus(json!([correction("11:40", "5"), meal("12:00", 60, "2")])).is_null());
    assert!(
        prebolus(json!([
            correction("11:40", "5"),
            carbs_only("11:50", 10),
            meal_without_dose("12:00", 60)
        ]))
        .is_null()
    );
}

#[test]
fn no_prebolus_while_the_previous_meals_window_still_runs() {
    let treatments = json!([
        meal("09:30", 40, "4"),
        correction("11:40", "5"),
        meal_without_dose("12:00", 60)
    ]);
    assert!(prebolus(treatments).is_null());
    let earlier = json!([
        meal("07:00", 40, "4"),
        correction("11:40", "5"),
        meal_without_dose("12:00", 60)
    ]);
    assert_eq!(prebolus(earlier), utc("11:40"));
}

fn window(treatments: Value, entries: Vec<Value>) -> Value {
    call(
        "calculation.automatic_window",
        json!({"episode": episode("12:00", 60), "all_treatments": treatments, "entries": entries,
               "settings": settings(json!({}))}),
    )
}

#[test]
fn the_window_runs_three_hours_from_the_meal() {
    let found = window(json!([meal("12:00", 60, "6")]), vec![]);
    assert_eq!(found["start"], utc("12:00"));
    assert_eq!(found["end"], utc("15:00"));
    assert!(found["next_main_meal_at"].is_null());
}

#[test]
fn each_dose_in_the_window_starts_a_new_one() {
    let found = window(
        json!([
            meal("12:00", 60, "6"),
            correction("14:00", "1"),
            correction("16:30", "1")
        ]),
        vec![],
    );
    assert_eq!(found["nominal_end"], utc("15:00"));
    assert_eq!(found["end"], utc("19:30"));
    assert_eq!(found["extended_end"], utc("19:30"));
}

#[test]
fn the_next_main_meal_ends_the_window_at_its_last_reading() {
    let treatments = json!([
        meal("12:00", 60, "6"),
        correction("14:00", "1"),
        meal("16:00", 50, "5")
    ]);
    let found = window(treatments.clone(), flat("11:00", "17:00", 120));
    assert_eq!(found["next_main_meal_at"], utc("16:00"));
    assert_eq!(found["end"], utc("15:55"));
    assert_eq!(found["extended_end"], utc("17:00"));
    // Without readings close to it the extended end stays.
    assert_eq!(window(treatments, vec![])["end"], utc("17:00"));
}

#[test]
fn the_window_starts_at_a_prebolus() {
    let found = window(
        json!([correction("11:45", "6"), meal_without_dose("12:00", 60)]),
        vec![],
    );
    assert_eq!(found["start"], utc("11:45"));
    let plain = call(
        "calculation.automatic_window",
        json!({"episode": episode("12:00", 60), "prebolus": false, "entries": [],
               "all_treatments": [correction("11:45", "6"), meal_without_dose("12:00", 60)],
               "settings": settings(json!({}))}),
    );
    assert_eq!(plain["start"], utc("12:00"));
}

#[test]
fn window_totals_count_entries_inside_and_the_meal_always() {
    let treatments = json!([meal("12:00", 60, "6"), snack("13:00", 20, "2"), correction("15:00", "1"),
                            {"at": at("13:30"), "eventType": "Temp Basal", "insulin": 1},
                            sport("13:00", 30, "gym")]);
    let totals = call(
        "calculation.window_totals",
        json!({"episode": episode("12:00", 60), "all_treatments": treatments,
               "start": at("12:00"), "end": at("15:00")}),
    );
    assert_eq!(totals, json!(["80", "8"]));
}

fn calculate(treatments: Value, entries: Vec<Value>, extra: Value) -> Value {
    let mut args = json!({"episode": episode("12:00", 60), "all_treatments": treatments,
                          "entries": entries, "settings": settings(json!({}))});
    merge(&mut args, extra);
    call("calculation.calculate_episode", args)
}

/// Glucose 100 at the meal, 140 three hours later.
fn course() -> Vec<Value> {
    let mut entries = flat("11:00", "12:00", 100);
    entries.extend(readings(
        "12:05",
        &(1..=36)
            .map(|step| 100 + step * 40 / 36)
            .collect::<Vec<_>>(),
    ));
    let last = entries.len() - 1;
    entries[last] = reading("15:00", 140);
    entries
}

#[test]
fn the_factor_balances_glucose_change_insulin_and_carbs() {
    let result = calculate(json!([meal("12:00", 60, "6")]), course(), json!({}));
    close(&result["g0"], "100");
    close(&result["g3"], "140");
    close(&result["insulin_effect_mgdl"], "240");
    close(&result["denominator_mgdl"], "280");
    // 10 × 280 / (60 × 40)
    between(&result["factor_units_per_ke"], "1.1666", "1.1667");
    between(&result["ratio_g_per_unit"], "8.571", "8.572");
    assert_eq!(result["end_reason"], "fixed_window");
    assert_eq!(result["algorithm"], "endpoint-full-dose-v2");
    assert_eq!(result["assumptions"].as_array().unwrap().len(), 6);
    assert!(result["reason"].is_null());
}

#[test]
fn sport_and_the_basal_drift_adjust_the_change() {
    let result = calculate(
        json!([meal("12:00", 60, "6")]),
        course(),
        json!({"sport_effect_mgdl": 40, "basal_drift_rate": 10, "basal_drift_applied": true}),
    );
    close(&result["sport_effect_mgdl"], "40");
    close(&result["basal_drift_mgdl"], "30");
    close(&result["adjusted_delta_mgdl"], "50");
    assert_eq!(result["basal_drift_applied"], true);
    let shown = calculate(
        json!([meal("12:00", 60, "6")]),
        course(),
        json!({"basal_drift_rate": 10}),
    );
    close(&shown["adjusted_delta_mgdl"], "40");
    assert_eq!(shown["basal_drift_applied"], false);
}

#[test]
fn snacks_doses_and_earlier_insulin_in_the_window_count() {
    let treatments = json!([correction("04:00", "2"), correction("10:00", "2"), meal("12:00", 60, "6"),
                            snack("13:00", 20, "2"), carbs_only("13:30", 10),
                            {"id": "pen", "at": at("13:15"), "eventType": "Correction Bolus", "insulin": 1}]);
    let mut entries = course();
    entries.extend(flat("15:05", "17:00", 140));
    let result = calculate(treatments, entries, json!({}));
    assert_eq!(result["extra_carb_count"], 2);
    close(&result["carbs_total"], "90");
    close(&result["rapid_units_in_window"], "9");
    assert_eq!(result["prior_doses"].as_array().unwrap().len(), 1);
    assert!(num(&result["prior_insulin_effect_mgdl"]) > dec("0"));
    let kinds: Vec<&str> = result["carb_events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["meal", "snack", "other"]);
    assert_eq!(result["doses"][0]["role"], "meal");
    // Without a role the Nightscout event type names the dose.
    assert_eq!(result["doses"][2]["role"], "Correction Bolus");
}

#[test]
fn a_second_main_meal_or_unknown_insulin_blocks_the_factor() {
    let manual = json!({"manual_window": {"start": at("12:00"), "end": at("15:00")}});
    let treatments = json!([meal("12:00", 60, "6"), meal("13:00", 30, "3"),
                            {"id": "x", "at": at("13:30"), "eventType": "Note", "insulin": 1}]);
    let result = calculate(treatments, course(), manual);
    assert!(result["factor_units_per_ke"].is_null());
    let blockers = result["blockers"].as_array().unwrap();
    assert_eq!(blockers[0]["kind"], "meal");
    assert_eq!(blockers[1]["kind"], "unknown_insulin");
    // 13:00 UTC is 15:00 in Berlin.
    assert!(
        result["reason"]
            .as_str()
            .unwrap()
            .contains("Weitere Hauptmahlzeit um 15:00 (30 g KH)")
    );
    assert!(
        result["reason"]
            .as_str()
            .unwrap()
            .contains("unbekannten Typs um 15:30 (1 IE)")
    );
    assert_eq!(result["end_reason"], "manual");
    let english = call_en(
        "calculation.calculate_episode",
        json!({"episode": episode("12:00", 60), "settings": settings(json!({})), "entries": course(),
               "all_treatments": [meal("12:00", 60, "6"), meal("13:00", 30, "3")],
               "manual_window": {"start": at("12:00"), "end": at("15:00")}}),
    );
    assert!(!english["reason"].as_str().unwrap().contains("Weitere"));
}

#[test]
fn no_factor_when_glucose_fell_more_than_insulin_explains() {
    let mut entries = flat("11:00", "12:00", 300);
    entries.extend(flat("12:05", "15:00", 40));
    let result = calculate(json!([meal("12:00", 60, "1")]), entries, json!({}));
    assert!(result["factor_units_per_ke"].is_null());
    assert!(result["reason"].as_str().unwrap().contains("positiver"));
}

#[test]
fn end_reasons_follow_the_window() {
    let extended = calculate(
        json!([meal("12:00", 60, "6"), correction("13:00", "1")]),
        flat("11:00", "16:00", 120),
        json!({}),
    );
    assert_eq!(extended["end_reason"], "after_last_injection");
    let bounded = calculate(
        json!([
            meal("12:00", 60, "6"),
            correction("14:30", "1"),
            meal("15:00", 30, "3")
        ]),
        flat("11:00", "18:00", 120),
        json!({}),
    );
    assert_eq!(bounded["end_reason"], "before_next_meal");
    let early = calculate(
        json!([correction("11:45", "6"), meal_without_dose("12:00", 60)]),
        flat("11:00", "16:00", 120),
        json!({}),
    );
    assert_eq!(early["prebolus"], true);
    assert!(
        early["assumptions"]
            .to_string()
            .contains("Spritz-Ess-Abstand")
    );
}

#[test]
fn a_finger_value_stands_in_for_missing_cgm_at_the_start() {
    let mut treatments = json!([meal("12:00", 60, "6")]);
    treatments
        .as_array_mut()
        .unwrap()
        .push(json!({"at": at("12:05"), "eventType": "BG Check", "finger_mgdl": 100}));
    let result = calculate(treatments, flat("12:30", "15:00", 140), json!({}));
    assert_eq!(result["g0_source"], "finger");
    close(&result["g0"], "100");
    assert!(
        fails(
            "calculation.calculate_episode",
            json!({"episode": episode("12:00", 60), "all_treatments": [meal("12:00", 60, "6")],
        "entries": flat("12:30", "15:00", 140), "settings": settings(json!({}))})
        )
        .contains("CGM")
    );
}

#[test]
fn invalid_inputs_are_refused() {
    let base = json!({"episode": episode("12:00", 60), "all_treatments": [meal("12:00", 60, "6")],
                      "entries": flat("11:00", "16:00", 120), "settings": settings(json!({}))});
    let mut manual = base.clone();
    merge(
        &mut manual,
        json!({"manual_window": {"start": at("10:00"), "end": at("11:00")}}),
    );
    assert!(fails("calculation.calculate_episode", manual).contains("Manueller Zeitraum"));
    let mut sport = base.clone();
    merge(&mut sport, json!({"sport_effect_mgdl": 600}));
    assert!(fails("calculation.calculate_episode", sport).contains("Sporteffekt"));
    let mut no_carbs = base;
    merge(
        &mut no_carbs,
        json!({"episode": {"at": at("12:00"), "source_id": "meal-12:00", "carbs": 0}}),
    );
    assert!(fails("calculation.calculate_episode", no_carbs).contains("positiv"));
}

#[test]
fn a_rapid_dose_by_role_or_event_type() {
    let rapid = |item: Value| call("calculation.is_rapid_insulin", json!({"treatment": item}));
    assert_eq!(
        rapid(json!({"at": at("12:00"), "eventType": "Bolus"})),
        true
    );
    assert_eq!(
        rapid(json!({"at": at("12:00"), "eventType": "Note", "role": "correction"})),
        true
    );
    assert_eq!(
        rapid(json!({"at": at("12:00"), "eventType": "Temp Basal"})),
        false
    );
}
