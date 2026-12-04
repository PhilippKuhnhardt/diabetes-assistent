use crate::common::*;
use serde_json::{Value, json};

/// Glucose after a 12:00 meal rising by `per_5min` mg/dL every five minutes for an hour, then flat.
fn rise_after_meal(per_5min: i64, now: &str) -> Value {
    let values: Vec<i64> = (0..=24).map(|step| 100 + per_5min * step.min(12)).collect();
    call(
        "correction_scale.meal_rise",
        json!({"entries": readings("12:00", &values), "treatments": [meal("12:00", 60, "6")],
               "now": at(now)}),
    )
}

#[test]
fn the_meal_rise_is_the_steepest_quarter_hour_slope() {
    let steep = rise_after_meal(15, "13:30");
    assert_eq!(steep["meal_at"], utc("12:00"));
    close(&steep["slope_mgdl_per_min"], "3");
    assert_eq!(steep["tempo"], "fast");
    assert_eq!(rise_after_meal(3, "13:30")["tempo"], "slow");
    assert_eq!(rise_after_meal(8, "13:30")["tempo"], "normal");
}

#[test]
fn the_meal_rise_counts_from_one_to_seven_and_a_half_hours() {
    assert!(rise_after_meal(8, "12:59").is_null());
    assert!(!rise_after_meal(8, "19:30").is_null());
    assert!(rise_after_meal(8, "19:31").is_null());
}

#[test]
fn without_cgm_the_fast_mark_stands_in() {
    let mut fast = meal("12:00", 60, "6");
    merge(&mut fast, json!({"fast": true}));
    let rise = call(
        "correction_scale.meal_rise",
        json!({"entries": [], "treatments": [fast], "now": at("14:00")}),
    );
    assert!(rise["slope_mgdl_per_min"].is_null());
    assert_eq!(rise["tempo"], "fast");
    let plain = call(
        "correction_scale.meal_rise",
        json!({"entries": [], "treatments": [meal("12:00", 60, "6")], "now": at("14:00")}),
    );
    assert!(plain["tempo"].is_null());
    let no_meal = call(
        "correction_scale.meal_rise",
        json!({"entries": [], "treatments": [correction("12:00", "1")], "now": at("14:00")}),
    );
    assert!(no_meal.is_null());
}

fn normal(correction: &str, entry: &str) -> Value {
    json!({"forecast_mgdl": 220, "correction_units": correction, "entry_units": entry,
           "isf_mgdl_per_unit": 40})
}

#[test]
fn the_scale_runs_from_less_to_more_than_the_normal_correction() {
    let rise = json!({"meal_at": at("12:00"), "slope_mgdl_per_min": "2.5", "tempo": "fast"});
    let scale = call(
        "correction_scale.scale",
        json!({"result": normal("3", "3"), "rise": rise}),
    );
    // ×0.6 = 1.8 but at least 1 IE less: 1.8 → 2; ×1.4 = 4.2 → 4.
    close(&scale["fast_entry_units"], "2");
    close(&scale["fast_expected_glucose_mgdl"], "140");
    close(&scale["slow_entry_units"], "4");
    close(&scale["slow_expected_glucose_mgdl"], "60");
    assert_eq!(scale["tempo"], "fast");
}

#[test]
fn no_scale_without_a_meal_or_a_correction() {
    let rise = json!({"meal_at": at("12:00"), "tempo": null});
    assert!(
        call(
            "correction_scale.scale",
            json!({"result": normal("3", "3"), "rise": null})
        )
        .is_null()
    );
    assert!(
        call(
            "correction_scale.scale",
            json!({"result": normal("0", "0"), "rise": rise})
        )
        .is_null()
    );
    assert!(
        call(
            "correction_scale.scale",
            json!({"result": normal("1", "0"), "rise": rise})
        )
        .is_null()
    );
}

#[test]
fn the_meal_slider_spans_three_quarters_to_one_fifth_more() {
    let range = call(
        "correction_scale.dose_range",
        json!({"normal_units": 8, "correction": false}),
    );
    close(&range["min_units"], "6");
    close(&range["max_units"], "9.5");
    close(&range["recommended_units"], "8");
    assert!(range["tempo"].is_null());
    assert_eq!(range["corridor_mgdl"], json!([-89, -44, -8, 33, 79]));
}

#[test]
fn a_small_dose_still_gets_half_a_unit_of_span() {
    let range = call(
        "correction_scale.dose_range",
        json!({"normal_units": 1, "correction": false}),
    );
    close(&range["min_units"], "0");
    close(&range["max_units"], "1.5");
}

#[test]
fn the_correction_slider_recommends_by_the_rise() {
    let range = |tempo: Value| {
        call(
            "correction_scale.dose_range",
            json!({"normal_units": 3, "correction": true, "tempo": tempo}),
        )
    };
    close(&range(json!("fast"))["recommended_units"], "2");
    close(&range(json!("slow"))["recommended_units"], "4");
    close(&range(json!("normal"))["recommended_units"], "3");
    assert_eq!(range(json!("slow"))["tempo"], "slow");
    assert_eq!(
        range(Value::Null)["corridor_mgdl"],
        json!([-105, -75, -35, -10, 25])
    );
}

#[test]
fn the_correction_corridor_widens_after_recent_insulin_and_unsure_carbs() {
    let corridor = |situation: Value| {
        call(
            "correction_scale.dose_range",
            json!({"normal_units": 2, "correction": true, "situation": situation}),
        )["corridor_mgdl"]
            .clone()
    };
    assert_eq!(
        corridor(json!({"minutes_since_insulin": 60, "unsure": false})),
        json!([-105, -70, -30, 15, 60])
    );
    assert_eq!(
        corridor(json!({"minutes_since_insulin": 60, "unsure": true})),
        json!([-100, -75, -35, 65, 130])
    );
    assert_eq!(
        corridor(json!({"minutes_since_insulin": 120, "unsure": true})),
        json!([-105, -75, -35, -10, 25])
    );
}

#[test]
fn the_situation_reads_the_last_dose_and_the_meals_certainty() {
    let mut unsure = meal("10:00", 60, "6");
    merge(&mut unsure, json!({"carbs_certainty": "unsure"}));
    let treatments = json!([unsure, correction("11:00", "1"), correction("13:00", "1")]);
    let situation = call(
        "correction_scale.situation",
        json!({"treatments": treatments, "now": at("12:00")}),
    );
    assert_eq!(
        situation,
        json!({"minutes_since_insulin": 60, "unsure": true})
    );
    let late = call(
        "correction_scale.situation",
        json!({"treatments": treatments, "now": at("17:31")}),
    );
    assert_eq!(late["unsure"], false);
    let empty = call(
        "correction_scale.situation",
        json!({"treatments": [], "now": at("12:00")}),
    );
    assert_eq!(
        empty,
        json!({"minutes_since_insulin": null, "unsure": false})
    );
}
