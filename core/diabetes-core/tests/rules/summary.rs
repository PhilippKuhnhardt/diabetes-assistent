use crate::common::*;
use serde_json::{Value, json};

const TODAY: &str = "2026-09-30";

fn day(days_ago: i64) -> String {
    let today = chrono::NaiveDate::from_ymd_opt(2026, 9, 30).unwrap();
    (today - chrono::Duration::days(days_ago)).to_string()
}

fn instant(days_ago: i64, time: &str) -> String {
    format!("{}T{time}:00+00:00", day(days_ago))
}

/// A stored meal: `factor` IE/KE from 50 g at KF 40 (Σ[g × KF] = 2000), or blocked without one.
fn stored_meal(
    id: &str,
    kind: &str,
    at: String,
    factor: Option<&str>,
    calculation_extra: Value,
    extra: Value,
) -> Value {
    let end = chrono::DateTime::parse_from_rfc3339(&at).unwrap() + chrono::Duration::hours(3);
    let calculation = match factor {
        Some(value) => {
            let total = num(&json!(value)) * dec("200");
            json!({"factor_units_per_ke": value, "ratio_g_per_unit": "8", "g3": 130, "carbs_total": 50,
                   "carbs_times_isf_total": 2000, "rapid_units_in_window": 5, "delta_mgdl": 20,
                   "insulin_effect_mgdl": (total - dec("20")).to_string(), "start": at, "end": end.to_rfc3339(),
                   "end_reason": "fixed_window", "extra_carb_count": 0, "blockers": []})
        }
        None => {
            json!({"factor_units_per_ke": null, "reason": "CGM-Werte um den Messzeitpunkt fehlen",
                       "start": null, "end": end.to_rfc3339()})
        }
    };
    let mut calculation = calculation;
    merge(&mut calculation, calculation_extra);
    let mut meal = json!({"id": id, "meal": kind, "at": at, "calculation": calculation,
                          "sport": {"status": "auto", "effect_mgdl": "0"}, "quality": {}});
    merge(&mut meal, extra);
    meal
}

/// 60 days of stored payloads: breakfast, lunch and dinner each day with factors that cycle, a gym
/// session before dinner every fifth day, a measured night and a basal dose.
fn payloads() -> Value {
    let mut days = serde_json::Map::new();
    for ago in 0..60 {
        let cycle = ago % 4;
        let breakfast = stored_meal(
            &format!("b{ago}"),
            "breakfast",
            instant(ago, "06:00"),
            Some(&format!("1.{}", cycle)),
            json!({}),
            json!({"quality": {"carbs_certainty": if cycle == 0 { "unsure" } else { "weighed" },
                                                       "fast": cycle == 1}}),
        );
        let lunch_extra = if ago % 3 == 0 {
            json!({"place": {"id": 7}, "dish": {"name": "Kantinenessen"}, "quality": {"fat_protein": true}})
        } else {
            json!({"fpe_surcharge": {"mgdl": 60}})
        };
        let lunch_factor = if ago % 10 == 9 {
            None
        } else {
            Some(format!("1.{}", 2 + cycle))
        };
        let lunch = stored_meal(
            &format!("l{ago}"),
            "lunch",
            instant(ago, "11:00"),
            lunch_factor.as_deref(),
            json!({}),
            lunch_extra,
        );
        let sport = ago % 5 == 0;
        let dinner = stored_meal(
            &format!("d{ago}"),
            "dinner",
            instant(ago, "17:00"),
            Some(if sport { "0.9" } else { "1.5" }),
            json!({"end_reason": "before_next_meal", "extra_carb_count": 1}),
            json!({"sport": {"status": "auto", "effect_mgdl": if sport { "30" } else { "0" }}}),
        );
        let timeline = if sport {
            json!([{"kind": "exercise", "id": format!("g{ago}"), "at": instant(ago, "15:00"), "duration_minutes": 60,
                    "sport_kind": "gym", "notes": "Beine"}])
        } else {
            json!([])
        };
        let night = json!({"start": instant(ago, "22:00"), "end": instant(ago - 1, "05:00"), "start_glucose": 130,
                           "end_glucose": 120, "minimum_glucose": 100, "delta_mgdl": -10, "drop_mgdl": -30,
                           "rise_mgdl": 20, "carbs_g": if ago % 7 == 0 { 10 } else { 0 }});
        days.insert(
            day(ago),
            json!({"meals": [breakfast, lunch, dinner], "timeline": timeline, "night": night,
                                     "basal": [{"units": 12, "at": instant(ago, "20:00")},
                                               {"units": 2, "at": instant(ago + 1, "20:00")}]}),
        );
    }
    Value::Object(days)
}

fn summary_settings(changes: Value) -> Value {
    let mut base = settings(
        json!({"auto_percentile": 37.5, "auto_half_life_days": 7, "auto_lookback_days": 30,
                                   "sport_effects_mgdl": {"gym": 60}, "dose_target_mgdl": 100}),
    );
    merge(&mut base, changes);
    base
}

fn snapshot(days: i64, changes: Value) -> Value {
    let mut base = json!({"today": TODAY, "days": days, "settings": summary_settings(json!({})),
                          "payloads": payloads(), "analysis_exclusions": ["b3"],
                          "places": [{"id": 7, "adjust": true}]});
    merge(&mut base, changes);
    base
}

fn summary(days: i64, changes: Value) -> Value {
    call("summary.compute_summary", snapshot(days, changes))
}

#[test]
fn factor_groups_per_meal_kind() {
    let result = summary(30, json!({}));
    assert_eq!(result["days"], 30);
    let breakfast = &result["groups"]["breakfast"];
    assert_eq!(breakfast["total"], 30);
    assert_eq!(breakfast["valid_count"], 30);
    assert_eq!(breakfast["excluded_count"], 1);
    assert_eq!(breakfast["count"], 29);
    close(&breakfast["median_units_per_ke"], "1.1");
    close(&breakfast["q1_units_per_ke"], "1");
    close(&breakfast["median_g_per_unit"], "8");
    assert_eq!(breakfast["nightscout_units_per_ke"], json!(["1"]));
    let lunch = &result["groups"]["lunch"];
    assert_eq!(lunch["blocked_count"], 3);
    let dinner = &result["groups"]["dinner"];
    assert_eq!(dinner["shortened_count"], 30);
    assert_eq!(dinner["multi_carb_count"], 30);
    close(&dinner["trend_units_per_ke"], "0");
}

#[test]
fn each_meal_shows_what_the_automatik_expected() {
    let result = summary(30, json!({}));
    let lunch = &result["groups"]["lunch"]["calculations"][0];
    assert_eq!(lunch["id"], "l0");
    assert_eq!(lunch["dish"], "Kantinenessen");
    let deviation = num(&lunch["deviation_mgdl"]);
    assert_eq!(num(&lunch["expected_delta_mgdl"]), dec("20") - deviation);
    // (actual − expected factor) × Σ[g × KF] / 10.
    assert_eq!(
        deviation,
        (num(&lunch["units_per_ke"]) - num(&lunch["expected_units_per_ke"])) * dec("200")
    );
    let certainty = &result["misses"]["certainty"];
    assert!(certainty["unsure"]["count"].as_u64().unwrap() > 0);
    assert!(certainty["none"]["count"].as_u64().unwrap() > 0);
    assert!(result["misses"]["fast"]["fast"]["count"].as_u64().unwrap() > 0);
    let suggestion = &result["groups"]["lunch"]["suggestion"];
    assert_eq!(suggestion["days"], 30);
    assert_eq!(suggestion["surcharge"], false);
}

#[test]
fn the_automatik_derivation() {
    let derivation = &summary(30, json!({}))["suggestion_derivation"];
    assert_eq!(derivation["method"], "percentile");
    close(&derivation["percentile"], "37.5");
    assert_eq!(derivation["backtest_days"], 90);
    // 3 lookbacks × 6 half-lives, each with 25 %, 37.5 %, 50 % and the surcharge column.
    let rows = derivation["variants"].as_array().unwrap();
    assert_eq!(rows.len(), 18);
    assert_eq!(rows[0]["cells"].as_array().unwrap().len(), 4);
    assert_eq!(rows[0]["cells"][3]["percentile"], "surcharge");
    let cells: Vec<&Value> = rows
        .iter()
        .flat_map(|r| r["cells"].as_array().unwrap())
        .collect();
    assert_eq!(cells.iter().filter(|c| c["active"] == true).count(), 1);
    assert_eq!(cells.iter().filter(|c| c["best"] == "overall").count(), 1);
    assert_eq!(cells.iter().filter(|c| c["best"] == "lookback").count(), 2);
    let keys: Vec<&str> = derivation["tuning"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, ["percentile", "surcharge", "half_life", "lookback"]);
    let surcharge = &derivation["tuning"][1]["options"];
    assert_eq!(surcharge[0]["apply"], json!({"auto_method": "percentile"}));
    assert_eq!(
        surcharge[1]["apply"],
        json!({"auto_method": "surcharge", "auto_surcharge_mgdl": "20"})
    );
    assert_eq!(derivation["tuning"][3]["options"][0]["value"], 8);
    assert_eq!(
        derivation["tuning"][3]["options"][0]["apply"],
        json!({"auto_lookback_days": 8})
    );
    assert_eq!(derivation["examples"].as_array().unwrap().len(), 3);
    let ages: Vec<i64> = derivation["weights"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["age_days"].as_i64().unwrap())
        .collect();
    assert_eq!(ages, [1, 7, 14, 28, 30]);
    assert!(derivation["tradeoffs"]["current"]["apply"].is_object());
}

#[test]
fn the_night_overview_leaves_nights_with_carbs_out_of_the_medians() {
    let night = &summary(30, json!({}))["night"];
    assert_eq!(night["count"], 25);
    assert_eq!(night["with_carbs_count"], 5);
    assert_eq!(night["unavailable_count"], 0);
    close(&night["median_drop_mgdl"], "-30");
    // Only the dose injected on the day's own calendar day counts.
    close(&night["nights"][0]["basal_units"], "12");
}

#[test]
fn sport_against_the_meals_without_it() {
    let sport = &summary(30, json!({}))["sport_analysis"];
    close(&sport["baselines"]["dinner"]["median_units_per_ke"], "1.5");
    let gym = &sport["kinds"][0];
    assert_eq!(gym["kind"], "gym");
    assert_eq!(gym["session_count"], 6);
    // Expected without sport: 1.5 × 2000 / 10 − insulin; it measured 120 mg/dL less, 4 × the 30 applied.
    close(&gym["median_effect_mgdl"], "-120");
    close(&gym["suggested_drop_mgdl"], "120");
    close(&gym["standard_drop_mgdl"], "60");
    assert_eq!(gym["apply"], json!({"sport_effects_mgdl": {"gym": "120"}}));
    assert_eq!(sport["sessions"][0]["meals"][0]["id"], "d0");
}

#[test]
fn the_weekly_trend_of_the_misses() {
    let trend = &summary(30, json!({}))["trend"];
    let weeks = trend["weeks"].as_array().unwrap();
    assert_eq!(weeks.len(), 8);
    assert_eq!(
        weeks[7],
        json!({"start": "2026-09-23", "end": "2026-09-29"})
    );
    assert!(trend["kinds"]["lunch"]["drift"].is_null());
    assert_eq!(
        trend["kinds"]["dinner"]["weeks"].as_array().unwrap().len(),
        8
    );
}

#[test]
fn the_surcharge_method_with_day_types() {
    let changes = json!({"settings": summary_settings(json!({"auto_method": "surcharge", "day_types": true,
                                                             "basal_drift": true, "auto_half_life_days": 5,
                                                             "auto_lookback_days": 20,
                                                             "sport_custom": {"gym": "Kraftraum"}})),
                         "day_types": {}});
    let result = summary(14, changes);
    assert_eq!(result["day_types"], true);
    let by_type = &result["groups"]["breakfast"]["by_day_type"];
    assert!(by_type["work"]["total"].as_u64().unwrap() > 0);
    assert!(by_type["free"]["suggestion"].is_object());
    assert!(
        result["groups"]["breakfast"].get("suggestion").is_none()
            || result["groups"]["breakfast"]["suggestion"].is_null()
    );
    assert!(result["day_type_ratio"]["meals"]["breakfast"].is_object());
    let derivation = &result["suggestion_derivation"];
    close(&derivation["active_surcharge_mgdl"], "40");
    assert_eq!(derivation["examples"].as_array().unwrap().len(), 4);
    // The configured lookback (20 days) joins the matrix rows; the half-life of 5 days is one already.
    assert_eq!(derivation["variants"].as_array().unwrap().len(), 4 * 6);
    let active: Vec<&Value> = derivation["variants"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|r| r["cells"].as_array().unwrap())
        .filter(|c| c["active"] == true)
        .collect();
    assert_eq!(active[0]["percentile"], "surcharge");
    assert_eq!(result["sport_analysis"]["kinds"][0]["label"], "Kraftraum");
}

#[test]
fn given_points_replace_the_payloads() {
    let result = summary(7, json!({"points": []}));
    assert_eq!(result["suggestion_derivation"]["meal_count"], 0);
    assert_eq!(result["groups"]["lunch"]["expected_count"], 0);
}

#[test]
fn an_unknown_period_or_missing_settings_fail() {
    assert!(fails("summary.compute_summary", snapshot(5, json!({}))).contains("Zeitraum"));
    assert!(
        fails(
            "summary.compute_summary",
            snapshot(7, json!({"settings": {}}))
        )
        .contains("auto_percentile")
    );
}

#[test]
fn older_payloads_are_read_leniently() {
    let mut odd = serde_json::Map::new();
    odd.insert(
        day(0),
        json!({"meals": "broken", "night": [], "basal": [{"units": "x"}], "timeline": {}}),
    );
    odd.insert(
        day(1),
        json!({"meals": [{"id": 5, "meal": "brunch", "calculation": "x"}]}),
    );
    let result = summary(3, json!({"payloads": odd}));
    assert_eq!(result["groups"]["breakfast"]["total"], 0);
    assert_eq!(result["night"]["unavailable_count"], 3);
}

#[test]
fn history_days_cover_the_matrix_and_its_lookback() {
    assert_eq!(call("summary.history_days", json!({"days": 7})), 120);
    assert_eq!(call("summary.history_days", json!({"days": 30})), 120);
}

fn point(days_ago: i64, value: &str) -> Value {
    json!({"id": format!("p{days_ago}"), "day": day(days_ago), "at": instant(days_ago, "11:00"),
           "key": ["lunch", null], "value": value, "carbs_g": 50, "carbs_isf": 2000})
}

#[test]
fn a_meals_miss_against_the_suggestion_from_before_it() {
    let points: Vec<Value> = (1..=10).map(|ago| point(ago, "1")).collect();
    let configured = summary_settings(json!({}));
    let miss = call(
        "summary.suggestion_miss",
        json!({"points": points, "point": point(0, "1.2"), "settings": configured}),
    );
    close(&miss[0], "1");
    close(&miss[1], "40");
    let surcharge = summary_settings(json!({"auto_method": "surcharge"}));
    let miss = call(
        "summary.suggestion_miss",
        json!({"points": points, "point": point(0, "1.2"), "settings": surcharge}),
    );
    close(&miss[0], "1");
    let no_size = json!({"id": "u", "day": TODAY, "at": instant(0, "11:00"), "key": ["lunch", null], "value": 1});
    assert_eq!(
        call(
            "summary.suggestion_miss",
            json!({"points": points, "point": no_size, "settings": configured})
        ),
        json!([null, null])
    );
}

#[test]
fn the_trend_names_a_drift_after_three_weeks_the_same_way() {
    // Factors rising week by week: each week's meals need more than the weeks before suggested.
    let up: Vec<Value> = (1..=56)
        .map(|ago| {
            point(
                ago,
                &format!(
                    "{}",
                    dec("2") - dec("0.02") * rust_decimal::Decimal::from(ago)
                ),
            )
        })
        .collect();
    let trend = call(
        "summary.miss_trend",
        json!({"points": up, "today": TODAY, "settings": summary_settings(json!({}))}),
    );
    assert_eq!(trend["kinds"]["lunch"]["drift"], "up");
    let down: Vec<Value> = (1..=56)
        .map(|ago| {
            point(
                ago,
                &format!(
                    "{}",
                    dec("0.5") + dec("0.02") * rust_decimal::Decimal::from(ago)
                ),
            )
        })
        .collect();
    let trend = call(
        "summary.miss_trend",
        json!({"points": down, "today": TODAY, "settings": summary_settings(json!({}))}),
    );
    assert_eq!(trend["kinds"]["lunch"]["drift"], "down");
}

#[test]
fn the_suggested_sport_drop_needs_two_meals_and_a_standard() {
    let drop = |standard: Value, ratios: Value| {
        call(
            "sport_analysis.suggested_drop",
            json!({"standard": standard, "ratios": ratios}),
        )
    };
    close(&drop(json!(60), json!([1.5, 2.5])), "120");
    assert!(drop(json!(60), json!([1.5])).is_null());
    assert!(drop(json!(0), json!([1.5, 2])).is_null());
    // The same as the standard: nothing to suggest.
    assert!(drop(json!(60), json!([1, 1])).is_null());
    close(&drop(json!(60), json!([-1, -1])), "0");
}

#[test]
fn sport_without_an_entry_and_meals_without_a_baseline() {
    let meals = json!([
        {"id": "a", "day": TODAY, "meal": "lunch", "at": instant(0, "11:00"),
         "calculation": {"start": instant(0, "11:00"), "end": instant(0, "14:00"), "carbs_times_isf_total": 2000,
                         "delta_mgdl": 20, "insulin_effect_mgdl": 200, "carbs_total": 50},
         "sport": {"status": "affected", "effect_mgdl": 40}},
        {"id": "b", "day": TODAY, "meal": "dinner", "at": instant(0, "17:00"),
         "calculation": {"reason": "", "blockers": [{}]}, "sport": {}},
        {"id": "c", "day": TODAY, "meal": "dinner", "at": instant(0, "18:00"), "excluded": true,
         "calculation": {"start": instant(0, "18:00"), "carbs_times_isf_total": 2000, "delta_mgdl": 0,
                         "insulin_effect_mgdl": 200}, "sport": {}},
        {"id": "d", "meal": "dinner", "calculation": {}},
    ]);
    let exercises = json!([
        {"id": "s1", "at": instant(0, "16:00"), "duration_minutes": 30, "kind": "racing", "notes": ""},
        {"id": "s2", "at": instant(0, "16:30"), "duration_minutes": 30, "kind": "unknown", "notes": "?"},
        {"id": "s3", "at": "broken"},
    ]);
    let result = call(
        "sport_analysis.analyze",
        json!({"meals": meals, "exercises": exercises, "lookback_minutes": 360,
                                                       "window_minutes": 180, "labels": {"racing": "Rennsport"},
                                                       "standards": {"racing": -50}, "own_sessions": ["s1"]}),
    );
    let labels: Vec<&str> = result["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["label"].as_str().unwrap())
        .collect();
    assert_eq!(
        labels,
        ["Sportart unbekannt", "Rennsport", "Sport ohne Eintrag"]
    );
    let lunch = &result["sessions"][2]["meals"][0];
    assert_eq!(lunch["confirmed_effect_mgdl"], "40");
    assert!(
        lunch["reason"]
            .as_str()
            .unwrap()
            .contains("Vergleichsmahlzeiten")
    );
    let blocked = &result["sessions"][1]["meals"][0];
    assert!(
        blocked["reason"]
            .as_str()
            .unwrap()
            .contains("nicht berechenbar")
    );
    assert_eq!(blocked["shared"], true);
}

#[test]
fn meal_points_from_stored_days() {
    let points = call(
        "factors.meal_points",
        json!({"today": TODAY, "days_back": 3, "mode": "separate",
                                                    "payloads": payloads(), "analysis_exclusions": ["l0"],
                                                    "places": [{"id": 7, "adjust": true}], "day_types": {},
                                                    "vacation_periods": [{"start_day": day(1), "end_day": day(1)}]}),
    );
    let points = points.as_array().unwrap();
    // Four counted days, the vacation day skipped: 12 meals less the excluded lunch.
    assert_eq!(points.len(), 11);
    let breakfast = &points[0];
    assert_eq!(breakfast["key"], json!(["breakfast", "work"]));
    let shifted = points.iter().find(|p| p["id"] == "b2").unwrap();
    assert_eq!(shifted["real_day"], day(2));
    assert_eq!(shifted["day"], day(1));
    let canteen = points.iter().find(|p| p["id"] == "l3").unwrap();
    assert_eq!(canteen["own_place"], true);
    assert_eq!(canteen["fat"], true);
}

#[test]
fn a_meal_without_history_has_no_expected_value() {
    let mut first = serde_json::Map::new();
    first.insert(day(0), json!({"meals": [stored_meal("l", "lunch", instant(0, "11:00"), Some("1.2"), json!({}), json!({}))]}));
    let result = summary(1, json!({"payloads": first}));
    let lunch = &result["groups"]["lunch"];
    assert_eq!(lunch["count"], 1);
    assert_eq!(lunch["expected_count"], 0);
    assert!(lunch["calculations"][0]["expected_units_per_ke"].is_null());
}
