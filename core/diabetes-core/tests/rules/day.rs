use crate::common::*;
use serde_json::{Value, json};

const UUID_B: &str = "11111111-1111-1111-1111-111111111111";
const UUID_L: &str = "22222222-2222-2222-2222-222222222222";

/// Nightscout readings every five minutes from `from` (UTC), `count` of them, valued by `value(i)`.
pub fn ns_entries(from: &str, count: i64, value: impl Fn(i64) -> i64) -> Vec<Value> {
    let start = chrono::DateTime::parse_from_rfc3339(from).unwrap();
    (0..count)
        .map(|index| {
            let moment = start + chrono::Duration::minutes(5 * index);
            json!({"_id": format!("e{}", moment.timestamp()), "date": moment.timestamp_millis(),
                   "sgv": value(index), "direction": "Flat"})
        })
        .collect()
}

pub fn ns(id: &str, at: &str, event_type: &str, extra: Value) -> Value {
    let mut item = json!({"_id": id, "created_at": at, "eventType": event_type});
    merge(&mut item, extra);
    item
}

fn day_settings() -> Value {
    settings(
        json!({"sport_effects_mgdl": {"gym": 60}, "auto_method": "surcharge",
                    "nightscout_profile": {"name": "Default"}}),
    )
}

/// Wednesday 2026-09-23 in Berlin: breakfast, lunch with a snack and a later gym session, dinner, a late
/// correction, a finger check, a note, a basal dose and breakfast the next morning; glucose flat at 120.
fn snapshot() -> Value {
    json!({
        "day": "2026-09-23",
        "connected": true,
        "synced_at": "2026-09-24T10:00:00+00:00",
        "settings_id": 1,
        "settings": day_settings(),
        "raw_entries": ns_entries("2026-09-22T20:00:00Z", 457, |_| 120),
        "raw_treatments": [
            ns("b1", "2026-09-23T06:00:00Z", "Meal Bolus", json!({"carbs": 40, "insulin": 4,
                "notes": format!("Müsli [DAE:{UUID_B}] [DAQ:weighed]")})),
            ns("l1", "2026-09-23T10:00:00Z", "Meal Bolus", json!({"carbs": 60, "insulin": 6,
                "notes": format!("Pasta [DAE:{UUID_L}] [DAQ:fat] [DAZ:60@270]")})),
            ns("s1", "2026-09-23T11:00:00Z", "Snack Bolus", json!({"carbs": "20", "insulin": 2,
                "notes": "[DAQ:unsure]"})),
            ns("g1", "2026-09-23T13:00:00Z", "Exercise", json!({"duration": 60, "notes": "[DAS1:gym] Gym — Beine"})),
            ns("d1", "2026-09-23T16:30:00Z", "Meal Bolus", json!({"carbs": 50, "insulin": 5})),
            ns("c1", "2026-09-23T19:00:00Z", "Correction Bolus", json!({"insulin": 1})),
            ns("f1", "2026-09-23T20:00:00Z", "BG Check", json!({"glucose": 130, "units": "mg/dl"})),
            ns("n1", "2026-09-23T20:30:00Z", "Note", json!({"notes": "Sensor gewechselt"})),
            ns("x1", "2026-09-23T21:00:00Z", "Note", json!({"notes": "[DA2:basal] 12 IE"})),
            ns("b2", "2026-09-24T05:30:00Z", "Meal Bolus", json!({"carbs": 40, "insulin": 4})),
        ],
        "basal_doses": [{"id": 5, "at": "2026-09-23T20:00:00Z", "units": "12", "notes": "Tresiba",
                         "nightscout_synced": true}],
        "sport_session_effects": {},
        "places": [{"id": 1, "name": "Kantine"}],
        "entry_places": {UUID_L: 1},
        "dishes": [{"id": 3, "name": "Pasta"}],
        "meal_records": {UUID_L: {"dish_id": 3, "description": "Nudeln mit Soße"}},
        "day_types": {},
    })
}

fn compute(snapshot: Value) -> Value {
    call("day.compute_day", snapshot)
}

fn meal<'a>(day: &'a Value, id: &str) -> &'a Value {
    day["meals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|meal| meal["id"] == id)
        .unwrap()
}

fn row<'a>(day: &'a Value, id: &str) -> &'a Value {
    day["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .unwrap()
}

#[test]
fn the_day_frame() {
    let day = compute(snapshot());
    assert_eq!(day["day"], "2026-09-23");
    assert_eq!(day["day_start"], "2026-09-22T22:00:00+00:00");
    assert_eq!(day["day_end"], "2026-09-23T22:00:00+00:00");
    assert_eq!(day["timezone"], "Europe/Berlin");
    assert_eq!(day["day_type"], "work");
    assert_eq!(day["day_type_source"], "weekday");
    assert_eq!(day["connected"], true);
    assert_eq!(day["entries"].as_array().unwrap().len(), 457);
    assert_eq!(day["entries"][0]["tone"], "in-range");
    assert_eq!(day["treatments"].as_array().unwrap().len(), 10);
    assert_eq!(day["window_limits"]["max_minutes"], 600);
    assert_eq!(
        day["review"],
        json!({"blocked": 0, "calculated": 3, "excluded": 0, "first_open": null})
    );
}

#[test]
fn each_main_meal_gets_its_factor_and_window() {
    let day = compute(snapshot());
    let meals: Vec<&str> = day["meals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["meal"].as_str().unwrap())
        .collect();
    assert_eq!(meals, ["breakfast", "lunch", "dinner"]);
    // Flat glucose: 10 × 4 IE / 40 g.
    let breakfast = meal(&day, "b1");
    close(&breakfast["calculation"]["factor_units_per_ke"], "1");
    assert_eq!(breakfast["calculation"]["settings_version"], 1);
    assert_eq!(
        breakfast["calculation"]["nightscout_profile"],
        json!({"name": "Default"})
    );
    assert_eq!(breakfast["window"]["end"], "2026-09-23T09:00:00+00:00");
    assert_eq!(
        breakfast["window"]["end_glucose"],
        json!({"value": "120", "tone": "in-range"})
    );
    assert_eq!(breakfast["quality"]["carbs_certainty"], "weighed");
    assert_eq!(
        breakfast["review"],
        json!({"open": [], "calculated": true, "excludable": true})
    );
    assert_eq!(breakfast["imported"], true);
}

#[test]
fn a_meal_lists_its_snacks_marks_place_and_dish() {
    let day = compute(snapshot());
    let lunch = meal(&day, "l1");
    let events: Vec<&str> = lunch["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    assert_eq!(events, ["l1", "s1"]);
    // Nightscout's amount as it came.
    assert_eq!(lunch["events"][1]["carbs"], "20");
    assert_eq!(lunch["quality"]["carbs_certainty"], "unsure");
    assert_eq!(lunch["quality"]["fat_protein"], true);
    assert_eq!(lunch["place"]["name"], "Kantine");
    assert_eq!(lunch["dish"]["name"], "Pasta");
    assert_eq!(
        lunch["fpe_surcharge"],
        json!({"mgdl": "60", "minutes": 270})
    );
    assert_eq!(lunch["notes"], "Pasta");
    assert_eq!(lunch["calculation"]["end_reason"], "after_last_injection");
}

#[test]
fn sport_counts_in_the_meal_whose_window_it_acts_in() {
    let day = compute(snapshot());
    let dinner = meal(&day, "d1");
    // Gym 13:00–14:00 acts over 5 h from its end; dinner's window 16:30–22:00 holds 30 of its 60 mg/dL.
    close(&dinner["sport"]["effect_mgdl"], "30");
    assert_eq!(dinner["sport"]["suggested"], true);
    assert_eq!(
        dinner["sport"]["events"][0]["effect_until"],
        "2026-09-23T19:00:00+00:00"
    );
    close(&meal(&day, "l1")["sport"]["effect_mgdl"], "0");
    let gym = row(&day, "g1");
    assert_eq!(gym["kind"], "exercise");
    assert_eq!(gym["notes"], "Beine");
    assert_eq!(gym["sport_shares"][0]["meal_id"], "d1");
    assert_eq!(gym["sport_rest_mgdl"], "30");
    assert_eq!(day["exercises"][0]["label"], "Gym");
    assert_eq!(day["exercises"][0]["sport_effect_mgdl"], "60");
}

#[test]
fn the_timeline_holds_every_entry_of_the_day() {
    let day = compute(snapshot());
    let kinds: Vec<(&str, &str)> = day["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["id"].as_str().unwrap(), r["kind"].as_str().unwrap()))
        .collect();
    assert_eq!(
        kinds,
        [
            ("b1", "meal"),
            ("l1", "meal"),
            ("s1", "snack"),
            ("g1", "exercise"),
            ("d1", "meal"),
            ("c1", "correction"),
            ("f1", "finger"),
            ("5", "basal"),
            ("n1", "other")
        ]
        .map(|(id, kind)| (if id == "5" { "" } else { id }, kind))
    );
    let lunch = row(&day, "l1");
    assert_eq!(lunch["fpe_level"], "fat");
    assert_eq!(lunch["description"], "Nudeln mit Soße");
    assert_eq!(lunch["surcharge"], json!({"mgdl": "60", "minutes": 270}));
    close(&row(&day, "f1")["glucose_mgdl"], "130");
    assert_eq!(row(&day, "s1")["meal_id"], "l1");
    let basal = row(&day, "");
    assert_eq!(basal["basal_units"], "12");
    assert_eq!(basal["nightscout_synced"], true);
    assert_eq!(day["basal"][0]["at"], "2026-09-23T20:00:00+00:00");
}

#[test]
fn entries_outside_the_meals_are_listed_apart() {
    let day = compute(snapshot());
    let others: Vec<&str> = day["other_events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    // The correction belongs to dinner; the basal note is hidden.
    assert_eq!(others, ["f1", "n1"]);
    assert_eq!(day["other_events"][1]["notes"], "Sensor gewechselt");
}

#[test]
fn the_night_runs_from_three_hours_after_the_last_dose_to_breakfast() {
    let night = &compute(snapshot())["night"];
    assert_eq!(night["last_injection_at"], "2026-09-23T19:00:00+00:00");
    assert_eq!(night["start"], "2026-09-23T22:00:00+00:00");
    assert_eq!(night["end"], "2026-09-24T05:30:00+00:00");
    close(&night["delta_mgdl"], "0");
}

#[test]
fn a_manual_window_an_exclusion_and_an_older_settings_version() {
    let mut changed = snapshot();
    merge(
        &mut changed,
        json!({
            "analysis_windows": {"d1": {"start": "2026-09-23T16:30:00Z", "end": "2026-09-23T19:30:00Z"}},
            "analysis_exclusions": ["b1"],
            "settings_versions": [{"id": 2, "effective_at": "2026-09-23T09:00:00Z",
                                   "settings": settings(json!({"isf_schedule": [{"start_minute": 0, "mgdl_per_unit": 50}]}))}],
            "sport_session_effects": {"g1": 100},
            "sport_session_minutes": {"g1": 600},
        }),
    );
    let day = compute(changed);
    let dinner = meal(&day, "d1");
    assert_eq!(dinner["window"]["manual"], true);
    assert_eq!(dinner["calculation"]["end_reason"], "manual");
    assert_eq!(dinner["calculation"]["settings_version"], 2);
    assert_eq!(meal(&day, "b1")["calculation"]["settings_version"], 1);
    assert_eq!(meal(&day, "b1")["excluded"], true);
    assert_eq!(day["review"]["excluded"], 1);
    let gym = &day["exercises"][0];
    assert_eq!(gym["sport_effect_custom"], true);
    assert_eq!(gym["sport_minutes"], 600);
}

#[test]
fn without_a_correction_factor_a_meal_is_blocked_with_its_window() {
    let mut changed = snapshot();
    merge(
        &mut changed,
        json!({"settings": {"timezone": "Europe/Berlin"}}),
    );
    let day = compute(changed);
    let breakfast = meal(&day, "b1");
    assert!(
        breakfast["calculation"]["reason"]
            .as_str()
            .unwrap()
            .contains("Korrekturfaktor")
    );
    assert_eq!(
        breakfast["calculation"]["window_end"],
        "2026-09-23T09:00:00+00:00"
    );
    assert_eq!(breakfast["review"]["open"], json!(["blocked"]));
    assert_eq!(day["review"]["blocked"], 3);
    assert_eq!(day["review"]["first_open"], "b1");
}

#[test]
fn a_meal_without_glucose_is_blocked() {
    let mut changed = snapshot();
    changed["raw_entries"] = json!([]);
    let day = compute(changed);
    assert!(
        meal(&day, "l1")["calculation"]["reason"]
            .as_str()
            .unwrap()
            .contains("CGM")
    );
    assert!(meal(&day, "l1")["window"]["start_glucose"].is_null());
    assert!(day["night"]["reason"].is_string());
    // Without readings the timeline falls back to a finger value close by.
    assert!(row(&day, "b1")["glucose_mgdl"].is_null());
    close(&row(&day, "")["glucose_mgdl"], "130");
}

#[test]
fn invalid_settings_fail() {
    let mut changed = snapshot();
    changed["settings"] = json!({"window_minutes": "x"});
    assert!(fails("day.compute_day", changed).contains("settings"));
}

#[test]
fn own_sport_kinds_and_labels() {
    let mut changed = snapshot();
    let mut items = changed["raw_treatments"].as_array().unwrap().clone();
    items.push(ns(
        "k1",
        "2026-09-23T07:00:00Z",
        "Exercise",
        json!({"duration": 30, "notes": "Klettern | Halle"}),
    ));
    items.push(ns(
        "k2",
        "2026-09-23T08:00:00Z",
        "Exercise",
        json!({"duration": 30, "notes": "[DAS1:bouldern] Bouldern"}),
    ));
    items.push(ns(
        "k3",
        "2026-09-23T09:00:00Z",
        "Exercise",
        json!({"duration": 30}),
    ));
    changed["raw_treatments"] = json!(items);
    let mut own = day_settings();
    merge(
        &mut own,
        json!({"sport_custom": {"bouldern": "Bouldern", "gym": "Kraftraum"}}),
    );
    changed["settings"] = own;
    let day = compute(changed);
    let labels: Vec<(&str, &str)> = day["exercises"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| (e["label"].as_str().unwrap(), e["notes"].as_str().unwrap()))
        .collect();
    assert_eq!(
        labels,
        [
            ("Sportart unbekannt", "Klettern | Halle"),
            ("Bouldern", ""),
            ("Sportart unbekannt", ""),
            ("Kraftraum", "Beine")
        ]
    );
}

fn night(treatments: Value, entries: Vec<Value>, meals: Value) -> Value {
    call(
        "night.night_analysis",
        json!({"day": "2026-09-23", "treatments": treatments, "entries": entries,
                                         "meals": meals, "settings": settings(json!({}))}),
    )
}

fn dinner_and_breakfast() -> Vec<Value> {
    vec![
        meal_at("2026-09-23T17:00:00Z", 50, "5"),
        meal_at("2026-09-24T05:30:00Z", 40, "4"),
    ]
}

fn meal_at(at: &str, carbs: i64, insulin: &str) -> Value {
    json!({"id": format!("m{at}"), "at": at, "eventType": "Meal Bolus", "carbs": carbs, "insulin": insulin})
}

fn dinner() -> Value {
    json!([{"meal": "dinner", "at": "2026-09-23T17:00:00+00:00"}])
}

fn night_entries() -> Vec<Value> {
    // 140 at 20:00 falling to 100 by 01:00, back to 110 at 05:30.
    let start = chrono::DateTime::parse_from_rfc3339("2026-09-23T19:00:00Z").unwrap();
    (0..=126)
        .map(|step| {
            let value = if step < 72 {
                150 - step * 50 / 72
            } else {
                100 + (step - 72) * 10 / 54
            };
            json!({"at": (start + chrono::Duration::minutes(5 * step)).to_rfc3339(), "sgv": value})
        })
        .collect()
}

#[test]
fn the_night_measures_drop_and_rise() {
    let mut treatments = dinner_and_breakfast();
    treatments.push(carbs_only("23:00", 10));
    let result = night(json!(treatments), night_entries(), dinner());
    assert_eq!(result["last_injection_at"], "2026-09-23T17:00:00+00:00");
    assert_eq!(result["start"], "2026-09-23T20:00:00+00:00");
    close(&result["minimum_glucose"], "100");
    assert!(num(&result["drop_mgdl"]) < dec("0"));
    assert!(num(&result["rise_mgdl"]) > dec("0"));
    close(&result["carbs_g"], "10");
}

#[test]
fn a_morning_dose_ends_the_night_early() {
    let mut treatments = dinner_and_breakfast();
    treatments.push(json!({"id": "early", "at": "2026-09-24T04:00:00Z", "eventType": "Correction Bolus", "insulin": 1}));
    let result = night(json!(treatments), night_entries(), dinner());
    assert_eq!(result["morning_dose_at"], "2026-09-24T04:00:00+00:00");
    assert_eq!(result["end"], "2026-09-24T04:00:00+00:00");
}

#[test]
fn reasons_why_there_is_no_night() {
    assert!(
        night(json!(dinner_and_breakfast()), night_entries(), json!([]))["reason"]
            .as_str()
            .unwrap()
            .contains("Abendessen")
    );
    let no_breakfast = json!([meal_at("2026-09-23T17:00:00Z", 50, "5")]);
    assert!(
        night(no_breakfast, night_entries(), dinner())["reason"]
            .as_str()
            .unwrap()
            .contains("Frühstück")
    );
    let no_dose = json!([
        meal_at("2026-09-23T17:00:00Z", 50, "0"),
        meal_at("2026-09-24T05:30:00Z", 40, "4")
    ]);
    let result = night(no_dose, night_entries(), dinner());
    assert!(result["reason"].as_str().unwrap().contains("Injektion"));
    assert_eq!(result["dinner_at"], "2026-09-23T17:00:00+00:00");
    let late = json!([meal_at("2026-09-23T17:00:00Z", 50, "5"),
                      {"id": "late", "at": "2026-09-24T03:00:00Z", "eventType": "Correction Bolus", "insulin": 1},
                      meal_at("2026-09-24T05:30:00Z", 40, "4")]);
    let result = night(late, night_entries(), dinner());
    assert!(result["reason"].as_str().unwrap().contains("drei Stunden"));
    assert_eq!(result["start"], "2026-09-24T06:00:00+00:00");
    let result = night(json!(dinner_and_breakfast()), vec![], dinner());
    assert!(result["reason"].as_str().unwrap().contains("CGM"));
    assert_eq!(result["end"], "2026-09-24T05:30:00+00:00");
}

#[test]
fn a_stored_meal_is_open_until_it_has_a_factor() {
    assert_eq!(
        call(
            "day.meal_review",
            json!({"meal": {"calculation": {"factor_units_per_ke": "1.2"}}})
        ),
        json!({"open": [], "calculated": true, "excludable": true})
    );
    assert_eq!(
        call(
            "day.meal_review",
            json!({"meal": {"calculation": {"factor_units_per_ke": null}}})
        )["open"],
        json!(["blocked"])
    );
}

#[test]
fn the_day_review_counts_blocked_calculated_and_excluded_meals() {
    let review = call(
        "day.day_review",
        json!({"meals": [
            {"id": "a", "review": {"open": [], "calculated": true}},
            {"id": "b", "review": {"open": ["blocked"]}},
            {"id": "c", "review": {"open": [], "calculated": true}, "excluded": true},
        ]}),
    );
    assert_eq!(
        review,
        json!({"blocked": 1, "calculated": 1, "excluded": 1, "first_open": "b"})
    );
}

#[test]
fn a_check_holds_for_the_window_it_was_given_for() {
    let window = json!({"start": "2026-09-23T10:00:00+00:00", "end": "2026-09-23T13:00:00+00:00"});
    let meals = json!([
        {"id": "a", "window": window, "review": {"open": []}},
        {"id": "b", "window": window, "review": {"open": ["blocked"]}},
        {"id": "c", "window": window, "review": {"open": true}, "excluded": true},
        {"id": "d", "window": {"start": "2026-09-23T14:00:00+00:00", "end": "2026-09-23T17:00:00+00:00"}},
    ]);
    let checks = json!({"a": ["2026-09-23T10:00:00Z", "2026-09-23T13:00:00Z"],
                        "b": ["2026-09-23T10:00:00Z", "2026-09-23T12:00:00Z"]});
    let result = call(
        "day.with_checks",
        json!({"meals": meals, "checks": checks, "now": at("15:00")}),
    );
    assert_eq!(result["meals"][0]["checked"], true);
    assert_eq!(result["meals"][1]["checked"], false);
    assert_eq!(result["meals"][3]["checkable"], false);
    assert_eq!(
        result["review"],
        json!({"checked": 1, "tasks": 1, "total": 4, "unchecked": 2,
                                         "checkable": false, "done": false})
    );
    let done = call(
        "day.with_checks",
        json!({"meals": [{"id": "a", "window": window}],
                                               "checks": {"a": ["2026-09-23T10:00:00Z", "2026-09-23T13:00:00Z"]},
                                               "now": at("15:00")}),
    );
    assert_eq!(done["review"]["done"], true);
    let empty = call(
        "day.with_checks",
        json!({"meals": [], "checks": {}, "now": at("15:00")}),
    );
    assert_eq!(empty["review"]["done"], false);
}

#[test]
fn a_row_in_a_cgm_gap_takes_the_reading_just_before() {
    let mut changed = snapshot();
    let mut items = changed["raw_treatments"].as_array().unwrap().clone();
    items.push(ns(
        "cc",
        "2026-09-23T14:30:00Z",
        "Carb Correction",
        json!({"carbs": 15}),
    ));
    changed["raw_treatments"] = json!(items);
    let gap_from = chrono::DateTime::parse_from_rfc3339("2026-09-23T14:25:00Z")
        .unwrap()
        .timestamp_millis();
    let gap_to = chrono::DateTime::parse_from_rfc3339("2026-09-23T14:55:00Z")
        .unwrap()
        .timestamp_millis();
    let entries: Vec<Value> = changed["raw_entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| !(gap_from..=gap_to).contains(&e["date"].as_i64().unwrap()))
        .cloned()
        .collect();
    changed["raw_entries"] = json!(entries);
    let day = compute(changed);
    let carbs = row(&day, "cc");
    assert_eq!(carbs["kind"], "carbs");
    assert_eq!(carbs["fpe_level"], "normal");
    assert_eq!(carbs["glucose_at"], "2026-09-23T14:20:00+00:00");
}
