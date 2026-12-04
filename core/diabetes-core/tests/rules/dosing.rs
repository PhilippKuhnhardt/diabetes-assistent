use crate::common::*;
use serde_json::{Value, json};

fn suggest(carbs: i64, entries: Vec<Value>, extra: Value) -> Value {
    let mut args = json!({"carbs": carbs, "settings": settings(json!({})), "entries": entries,
                          "treatments": [], "now": at("12:00")});
    merge(&mut args, extra);
    call("dosing.suggest", args)
}

#[test]
fn half_units_round_halves_up() {
    close(&call("dosing.half_units", json!({"units": "2.26"})), "2.5");
    close(&call("dosing.half_units", json!({"units": "2.24"})), "2");
    close(&call("dosing.half_units", json!({"units": "2.75"})), "3");
}

#[test]
fn carbs_and_correction_to_the_normal_and_cautious_target() {
    // 50 g at 10 g/IE = 5 IE; 180 mg/dL is 80 above the target of 100 at 40 mg/dL per IE = 2 IE.
    let dose = suggest(50, readings("11:50", &[180, 180, 180]), json!({}));
    close(&dose["nightscout_units_per_ke"], "1");
    close(&dose["carb_units"], "5");
    close(&dose["correction_units"], "2");
    close(&dose["total_units"], "7");
    close(&dose["entry_units"], "7");
    close(&dose["expected_glucose_mgdl"], "100");
    // Cautious: to 140 mg/dL.
    close(&dose["cautious_correction_units"], "1");
    close(&dose["cautious_entry_units"], "6");
    close(&dose["carbs_entry_units"], "5");
    close(&dose["carbs_expected_glucose_mgdl"], "180");
    assert_eq!(dose["glucose_source"], "cgm");
    assert_eq!(dose["glucose_fresh"], true);
    assert_eq!(dose["trend_direction"], "flat");
}

#[test]
fn a_dose_never_goes_below_zero() {
    let dose = suggest(0, readings("11:50", &[60, 60, 60]), json!({}));
    close(&dose["total_units"], "0");
    close(&dose["expected_glucose_mgdl"], "60");
}

#[test]
fn what_still_acts_moves_the_start() {
    let on_board = json!({"lowering_mgdl": 100, "raising_mgdl": 20});
    let dose = suggest(
        30,
        readings("11:50", &[200, 200, 200]),
        json!({"on_board": on_board}),
    );
    close(&dose["forecast_mgdl"], "120");
    // Cautious: the forecast minus its typical miss (60), but not below letting the carbs only
    // cancel insulin (200 − 80).
    close(&dose["cautious_forecast_mgdl"], "120");
    let raising = json!({"lowering_mgdl": 10, "raising_mgdl": 100});
    let dose = suggest(
        30,
        readings("11:50", &[200, 200, 200]),
        json!({"on_board": raising}),
    );
    close(&dose["forecast_mgdl"], "290");
    close(&dose["cautious_forecast_mgdl"], "230");
}

#[test]
fn an_open_split_only_corrects_downwards() {
    let dose = suggest(
        20,
        readings("11:50", &[220, 220, 220]),
        json!({"hold_rise": true}),
    );
    close(&dose["correction_units"], "0");
    close(&dose["cautious_correction_units"], "0");
    close(&dose["forecast_mgdl"], "220");
}

#[test]
fn sport_lowers_the_dose() {
    let dose = suggest(
        40,
        readings("11:50", &[100, 100, 100]),
        json!({"activity_change": -40}),
    );
    close(&dose["activity_units"], "-1");
    close(&dose["carbs_total_units"], "3");
    close(&dose["total_units"], "3");
}

#[test]
fn a_given_factor_replaces_nightscouts() {
    let dose = suggest(
        50,
        readings("11:50", &[100, 100, 100]),
        json!({"units_per_ke": "1.5"}),
    );
    close(&dose["units_per_ke"], "1.5");
    close(&dose["carb_units"], "7.5");
}

#[test]
fn the_automatik_factor_adds_its_share_of_the_surcharge() {
    let extra =
        json!({"auto_units_per_ke": 2, "auto_surcharge_mgdl": 80, "surcharge_share": "0.5"});
    let dose = suggest(50, readings("11:50", &[140, 140, 140]), extra);
    close(&dose["auto_surcharge_units"], "1");
    close(&dose["auto_carb_units"], "11");
    close(&dose["auto_total_units"], "12");
    close(&dose["auto_entry_units"], "12");
    close(&dose["auto_expected_glucose_mgdl"], "100");
    close(&dose["auto_cautious_entry_units"], "11");
    close(&dose["auto_carbs_entry_units"], "11");
}

#[test]
fn a_newer_finger_value_replaces_the_cgm() {
    let finger = json!([{"at": at("11:58"), "mgdl": 140}]);
    let dose = suggest(0, readings("11:40", &[200, 200]), json!({"finger": finger}));
    assert_eq!(dose["glucose_source"], "finger");
    close(&dose["glucose_mgdl"], "140");
    assert!(dose["trend_direction"].is_null());
    close(&dose["correction_units"], "1");
}

#[test]
fn without_a_fresh_value_only_carbs_are_offered() {
    let dose = suggest(30, readings("11:00", &[150, 150]), json!({}));
    assert_eq!(dose["glucose_fresh"], false);
    close(&dose["carbs_entry_units"], "3");
    assert!(dose.get("total_units").is_none());
    assert!(dose["reason"].as_str().unwrap().contains("15 Minuten"));
}

#[test]
fn without_a_profile_there_is_no_dose() {
    let mut args = json!({"carbs": 30, "settings": {"timezone": "Europe/Berlin"},
                          "entries": readings("11:50", &[150, 150, 150]), "treatments": [],
                          "now": at("12:00")});
    let dose = call("dosing.suggest", args.take());
    assert!(dose["reason"].as_str().unwrap().contains("Profil"));
    assert!(dose.get("carb_units").is_none());
}

#[test]
fn recent_rapid_doses_are_listed() {
    let treatments = json!([
        correction("08:30", "2"),
        correction("10:00", "1"),
        meal("11:00", 40, "4")
    ]);
    let dose = suggest(
        0,
        readings("11:50", &[120, 120, 120]),
        json!({"treatments": treatments}),
    );
    let listed: Vec<String> = dose["recent_rapid_doses"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["units"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(listed, ["1", "4"]);
}

#[test]
fn inputs_out_of_range_are_refused() {
    let base = json!({"settings": settings(json!({})), "entries": [], "treatments": [],
                      "now": at("12:00")});
    let mut args = base.clone();
    merge(&mut args, json!({"carbs": 501}));
    assert!(fails("dosing.suggest", args).contains("500 g"));
    let mut args = base.clone();
    merge(&mut args, json!({"carbs": 10, "activity_change": 600}));
    assert!(fails("dosing.suggest", args).contains("mg/dL"));
    let mut args = base.clone();
    merge(&mut args, json!({"carbs": 10, "activity_change": "nan"}));
    assert!(fails("dosing.suggest", args).contains("mg/dL"));
    let mut args = base;
    merge(&mut args, json!({"carbs": "x"}));
    assert!(fails("dosing.suggest", args).contains("carbs"));
}
