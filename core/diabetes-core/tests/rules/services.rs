use crate::common::*;
use serde_json::{Value, json};

/// 2026-09-30 is a Wednesday.
fn on_day(days_ago: i64, time: &str) -> String {
    let today = chrono::NaiveDate::from_ymd_opt(2026, 9, 30).unwrap();
    format!("{}T{time}:00Z", today - chrono::Duration::days(days_ago))
}

fn day(days_ago: i64) -> String {
    on_day(days_ago, "00:00")[..10].to_string()
}

fn point(days_ago: i64, kind: Value, value: &str) -> Value {
    let time = if kind[0] == "breakfast" {
        "06:00"
    } else {
        "11:00"
    };
    json!({"day": day(days_ago), "at": on_day(days_ago, time), "key": kind, "value": value,
           "carbs_g": 50, "carbs_isf": 2000})
}

fn lunches(days: i64) -> Vec<Value> {
    (1..=days)
        .map(|ago| point(ago, json!(["lunch", null]), &format!("1.{}", ago % 5)))
        .collect()
}

/// Today 2026-09-30 at `time` UTC with fresh glucose of `sgv`.
fn snapshot(time: &str, sgv: i64, changes: Value) -> Value {
    let now = on_day(0, time);
    let start = chrono::DateTime::parse_from_rfc3339(&now).unwrap() - chrono::Duration::minutes(20);
    let entries: Vec<Value> = (0..=4)
        .map(|step| json!({"at": (start + chrono::Duration::minutes(5 * step)).to_rfc3339(), "sgv": sgv}))
        .collect();
    let mut base = json!({"now": now, "settings": settings(json!({})), "payload": {}, "entries": entries,
                          "treatments": [], "meal_points": lunches(30)});
    merge(&mut base, changes);
    base
}

fn help(snapshot: Value) -> Value {
    call("services.dose_help", snapshot)
}

fn treatment(days_ago: i64, time: &str, changes: Value) -> Value {
    let mut item = json!({"id": format!("t-{time}"), "at": on_day(days_ago, time)});
    merge(&mut item, changes);
    item
}

#[test]
fn the_automatik_factor_doses_a_lunch() {
    let result = help(snapshot("11:00", 100, json!({"payload": {"carbs": 50}})));
    assert_eq!(result["auto_meal"], "lunch");
    assert_eq!(result["auto_factor_count"], 30);
    assert_eq!(result["breakfast"], false);
    assert_eq!(result["factor_source"], "nightscout");
    assert!(result["breakfast_factor_count"].is_null());
    let factor = num(&result["auto_units_per_ke"]);
    assert!(dec("1") <= factor && factor <= dec("1.4"));
    close(&result["auto_carb_units"], &(factor * dec("5")).to_string());
    assert_eq!(result["day_type_source"], "off");
    assert!(result.get("correction_scale").is_none());
    assert_eq!(result["auto_method"], "percentile");
}

#[test]
fn without_carbs_the_correction_scale_and_situation_come_along() {
    let meal = treatment(
        0,
        "08:00",
        json!({"eventType": "Meal Bolus", "role": "meal", "carbs": 60, "insulin": 1}),
    );
    let result = help(snapshot("11:00", 250, json!({"treatments": [meal]})));
    assert!(result["correction_scale"].is_object());
    assert_eq!(result["correction_situation"]["minutes_since_insulin"], 180);
    assert!(num(&result["correction_units"]) > dec("0"));
    let on_board = &result["on_board"];
    assert_eq!(on_board["glucose_source"], "cgm");
    assert!(on_board["expected_mgdl"].is_string());
    assert_eq!(on_board["doses"].as_array().unwrap().len(), 1);
}

#[test]
fn breakfast_uses_the_day_types_median_until_the_automatik_has_enough() {
    // Work-day breakfasts on the last three weekdays only (Tue, Mon, Fri).
    let points: Vec<Value> = [1, 2, 5]
        .iter()
        .map(|ago| point(*ago, json!(["breakfast", "work"]), "2"))
        .collect();
    let result = help(snapshot(
        "06:00",
        100,
        json!({"payload": {"carbs": 30}, "meal_points": points, "day_types": {}}),
    ));
    assert_eq!(result["breakfast"], true);
    assert_eq!(result["day_type"], "work");
    assert_eq!(result["day_type_source"], "weekday");
    assert_eq!(result["factor_source"], "breakfast_day_type");
    assert_eq!(result["breakfast_factor_count"], 3);
    close(&result["breakfast_factor_units_per_ke"], "2");
    close(&result["units_per_ke"], "2");
    assert!(result["auto_units_per_ke"].is_null());
    assert!(result["auto_q1_units_per_ke"].is_null());
}

#[test]
fn a_manual_day_type_and_vacation_decide_the_breakfast_key() {
    let points: Vec<Value> = (1..=6)
        .map(|ago| point(ago, json!(["breakfast", "free"]), "1.5"))
        .collect();
    let free_today = json!({"payload": {"carbs": 30}, "meal_points": points.clone(),
                            "day_types": {day(0): "free", day(1): "free", day(2): "free", day(3): "free",
                                          day(4): "free", day(5): "free", day(6): "free"}});
    let result = help(snapshot("06:00", 100, free_today));
    assert_eq!(result["day_type"], "free");
    assert_eq!(result["day_type_source"], "manual");
    assert_eq!(result["auto_factor_count"], 6);
    close(&result["auto_q1_units_per_ke"], "1.5");
    let vacation = json!({"payload": {"carbs": 30}, "meal_points": points, "day_types": {},
                          "vacation_periods": [{"start_day": day(0)}], "auto_vacation": "mixed"});
    let result = help(snapshot("06:00", 100, vacation));
    assert_eq!(result["day_type_source"], "vacation");
}

#[test]
fn the_surcharge_method_adds_the_share_these_carbs_add() {
    let method = json!({"auto_method": "surcharge", "auto_surcharge_mgdl": 40, "auto_fat_surcharge_mgdl": 120});
    let result = help(snapshot(
        "11:00",
        100,
        json!({"settings": settings(method.clone()),
                                                    "payload": {"carbs": 20, "fat_protein": true}}),
    ));
    assert_eq!(result["auto_method"], "surcharge");
    assert_eq!(result["surcharge_levels"], true);
    close(&result["auto_fat_surcharge_mgdl"], "120");
    // (40 + 120) × 20/40 / KF 40 = 2 IE.
    close(&result["auto_surcharge_units"], "2");
    assert!(result["surcharge_choice"].is_null());
}

#[test]
fn the_calculated_surcharge_is_offered_next_to_the_static_one() {
    let method = settings(json!({"auto_method": "surcharge"}));
    let grams = help(snapshot(
        "11:00",
        100,
        json!({"settings": method.clone(),
        "payload": {"carbs": 40, "fat_g": 20, "protein_g": 30, "surcharge_mode": "fpe"}}),
    ));
    let choice = &grams["surcharge_choice"];
    assert_eq!(choice["mode"], "fpe");
    close(&choice["fpe"], "3");
    close(&choice["fpe_mgdl"], "60");
    assert_eq!(choice["fat_g"], 20);
    close(&choice["static_mgdl"], "40");
    // 60 mg/dL × 40/40 / 40.
    close(&grams["auto_surcharge_units"], "1.5");
    let level = help(snapshot(
        "11:00",
        100,
        json!({"settings": method,
        "payload": {"carbs": 40, "fpe_level": "fat"}}),
    ));
    assert_eq!(level["surcharge_choice"], false);
}

#[test]
fn a_place_scales_the_automatik_factor() {
    let mut points = lunches(30);
    for ago in [2, 5, 9] {
        let mut canteen = point(ago, json!(["lunch", null]), "1.8");
        merge(
            &mut canteen,
            json!({"place_id": 7, "own_place": true, "at": on_day(ago, "11:30")}),
        );
        points.push(canteen);
    }
    let changes = json!({"payload": {"carbs": 50, "place_id": 7}, "meal_points": points,
                         "places": [{"id": 7, "name": "Kantine", "adjust": true}, {"id": 8, "name": "Café"}]});
    let result = help(snapshot("11:00", 100, changes.clone()));
    assert_eq!(result["place_factor"]["name"], "Kantine");
    assert_eq!(result["place_factor"]["count"], 3);
    let plain = help(snapshot("11:00", 100, json!({"payload": {"carbs": 50}})));
    assert!(num(&result["auto_units_per_ke"]) > num(&plain["auto_units_per_ke"]));
    let scales = call("factors.place_scales", snapshot("11:00", 100, changes));
    assert_eq!(scales["7"]["count"], 3);
    assert!(scales.get("8").is_none());
}

#[test]
fn a_place_recorded_for_an_entry_scales_what_still_acts() {
    let mut points = lunches(30);
    for ago in [2, 5, 9] {
        let mut canteen = point(ago, json!(["lunch", null]), "9");
        merge(&mut canteen, json!({"place_id": 7, "own_place": true}));
        points.push(canteen);
    }
    let meal = treatment(
        0,
        "10:30",
        json!({"eventType": "Meal Bolus", "role": "meal", "carbs": 60,
                                            "insulin": 6, "event_id": "e1"}),
    );
    let base = json!({"meal_points": points, "treatments": [meal],
                      "places": [{"id": 7, "name": "Kantine", "adjust": true}]});
    let mut scaled = base.clone();
    merge(&mut scaled, json!({"entry_places": {"e1": 7}}));
    let plain = help(snapshot("11:00", 100, base));
    let at_place = help(snapshot("11:00", 100, scaled));
    assert!(num(&at_place["on_board"]["carbs_mgdl"]) > num(&plain["on_board"]["carbs_mgdl"]));
}

#[test]
fn an_open_split_holds_the_rise_and_shows_its_timing() {
    let meal = treatment(
        0,
        "10:00",
        json!({"eventType": "Meal Bolus", "role": "meal", "carbs": 100,
                                            "insulin": 5, "split": {"units": 4, "delay_minutes": 120}}),
    );
    let result = help(snapshot(
        "12:15",
        140,
        json!({"treatments": [meal], "payload": {"carbs": 10}}),
    ));
    let plan = &result["split_plan"];
    assert_eq!(plan["due_at"], on_day(0, "12:00"));
    assert_eq!(plan["state"], "due");
    assert_eq!(result["on_board"]["split_plan"]["state"], "due");
    close(&result["correction_units"], "0");
}

#[test]
fn a_typed_finger_value_counts_before_it_is_saved() {
    let mut snap = snapshot(
        "11:00",
        100,
        json!({"payload": {"finger_mgdl": 180, "finger_at": on_day(0, "11:30")}}),
    );
    snap["entries"] = json!([]);
    let result = help(snap);
    assert_eq!(result["glucose_source"], "finger");
    close(&result["glucose_mgdl"], "180");
    let saved = treatment(
        0,
        "10:55",
        json!({"eventType": "BG Check", "finger_mgdl": 150}),
    );
    let mut snap = snapshot("11:00", 100, json!({"treatments": [saved]}));
    snap["entries"] = json!([]);
    close(&help(snap)["glucose_mgdl"], "150");
}

#[test]
fn sport_overrides_and_the_basal_drift_reach_what_still_acts() {
    let gym = treatment(
        0,
        "10:00",
        json!({"eventType": "Exercise", "duration": 30, "sport_type": "gym"}),
    );
    let changes = json!({"treatments": [gym], "sport_overrides": {"t-10:00": 60},
                         "sport_minutes_overrides": {"t-10:00": 120},
                         "settings": settings(json!({"basal_drift": true})), "basal_drift_rate": 6});
    let result = help(snapshot("11:00", 150, changes));
    let on_board = &result["on_board"];
    assert_eq!(on_board["sports"][0]["kind"], "gym");
    close(&on_board["sports"][0]["mgdl"], "60");
    close(&on_board["drift_rate_mgdl_per_hour"], "6");
    assert!(on_board["drift_until"].is_string());
    let drift = &result["basal_drift"];
    close(&drift["rate_mgdl_per_hour"], "6");
    close(
        &drift["units"],
        &(num(&drift["mgdl"]) / dec("40")).to_string(),
    );
    // Off by setting, the rate is ignored.
    let off = help(snapshot("11:00", 150, json!({"basal_drift_rate": 6})));
    assert!(off["basal_drift"].is_null());
}

#[test]
fn without_a_profile_what_still_acts_is_left_out() {
    let changes = json!({"settings": {"timezone": "Europe/Berlin"},
                         "treatments": [treatment(0, "10:00", json!({"eventType": "Correction Bolus", "insulin": 1}))]});
    let result = help(snapshot("11:00", 150, changes));
    assert!(result["on_board"].is_null());
    assert!(result["reason"].is_string());
}

#[test]
fn counted_days_skip_vacations() {
    let counted = |today: &str, mode: &str| {
        call(
            "factors.counted_days",
            json!({"today": today, "days_back": 3, "mode": mode,
                                            "periods": [{"start_day": "2026-09-28", "end_day": "2026-09-29"}]}),
        )
    };
    assert_eq!(
        counted("2026-09-30", "separate"),
        json!([
            ["2026-09-30", "2026-09-30"],
            ["2026-09-27", "2026-09-29"],
            ["2026-09-26", "2026-09-28"],
            ["2026-09-25", "2026-09-27"]
        ])
    );
    assert_eq!(
        counted("2026-09-29", "vacation_only"),
        json!([["2026-09-29", "2026-09-29"], ["2026-09-28", "2026-09-28"]])
    );
    assert_eq!(
        counted("2026-09-29", "separate").as_array().unwrap().len(),
        4
    );
    assert_eq!(
        counted("2026-09-30", "mixed")[1],
        json!(["2026-09-29", "2026-09-29"])
    );
}

#[test]
fn the_meal_surcharge_with_and_without_fat() {
    let method = settings(
        json!({"auto_method": "surcharge", "auto_surcharge_mgdl": 40, "auto_fat_surcharge_mgdl": 100}),
    );
    close(
        &call(
            "factors.meal_surcharge_mgdl",
            json!({"settings": method, "fat": true}),
        ),
        "140",
    );
    close(
        &call(
            "factors.meal_surcharge_mgdl",
            json!({"settings": method, "fat": null}),
        ),
        "40",
    );
    assert!(
        call(
            "factors.meal_surcharge_mgdl",
            json!({"settings": settings(json!({})), "fat": true})
        )
        .is_null()
    );
}

#[test]
fn carbs_out_of_range_are_refused() {
    let error = fails(
        "services.dose_help",
        snapshot("11:00", 100, json!({"payload": {"carbs": 600}})),
    );
    assert!(error.contains("500 g"));
}
