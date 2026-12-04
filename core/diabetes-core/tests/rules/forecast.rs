use crate::common::*;
use serde_json::{Value, json};

const TODAY: &str = "2026-09-30";

/// A day `days_ago` before 2026-09-30.
fn day(days_ago: i64) -> String {
    let today = chrono::NaiveDate::from_ymd_opt(2026, 9, 30).unwrap();
    (today - chrono::Duration::days(days_ago)).to_string()
}

/// A lunch factor `days_ago` before today: 50 g at KF 40 (Σ[g × KF] = 2000).
fn lunch(days_ago: i64, value: &str) -> Value {
    json!({"id": days_ago, "day": day(days_ago), "at": format!("{}T11:00:00Z", day(days_ago)),
           "key": ["lunch", null], "value": value, "carbs_g": 50, "carbs_isf": 2000,
           "end_glucose": 120})
}

fn with(mut point: Value, changes: Value) -> Value {
    merge(&mut point, changes);
    point
}

/// Lunches over the last `days` days, factors cycling 1.0, 1.1, 1.2, 1.3, 1.4.
fn lunches(days: i64) -> Vec<Value> {
    (1..=days)
        .map(|ago| lunch(ago, &format!("1.{}", ago % 5)))
        .collect()
}

#[test]
fn weighted_quantile_interpolates_by_weight() {
    let quantile = |pairs: Value, fraction: &str| {
        call(
            "forecast.weighted_quantile",
            json!({"pairs": pairs, "fraction": fraction}),
        )
    };
    close(&quantile(json!([[1, 1], [2, 1], [3, 1]]), "0.25"), "1.5");
    close(&quantile(json!([[3, 1], [1, 1], [2, 1]]), "0.5"), "2");
    close(&quantile(json!([[5, 1]]), "0.9"), "5");
    close(&quantile(json!([[1, 1], [2, 1]]), "1.5"), "2");
    close(&quantile(json!([[1, 1], [2, 1]]), "-1"), "1");
    // A heavier last value pulls the quantile up (equal weights: 1.5).
    close(&quantile(json!([[1, 1], [2, 1], [3, 3]]), "0.25"), "1.75");
}

#[test]
fn weight_halves_every_half_life() {
    close(
        &call("forecast.weight", json!({"age": 7, "half_life": 7})),
        "0.5",
    );
    close(
        &call("forecast.weight", json!({"age": 0, "half_life": 3})),
        "1",
    );
    between(
        &call("forecast.weight", json!({"age": 3, "half_life": 2})),
        "0.35355",
        "0.35356",
    );
}

#[test]
fn the_surcharge_grows_with_the_carbs_up_to_forty_grams() {
    close(
        &call("forecast.surcharge_share", json!({"grams": 20})),
        "0.5",
    );
    close(&call("forecast.surcharge_share", json!({"grams": 60})), "1");
    close(&call("forecast.surcharge_share", json!({"grams": -5})), "0");
    close(
        &call(
            "forecast.surcharge_units_per_ke",
            json!({"grams": 40, "carbs_isf": 1600, "mgdl": 40}),
        ),
        "0.25",
    );
}

#[test]
fn the_base_factor_leaves_out_the_meals_surcharge() {
    let point = with(lunch(1, "1.5"), json!({"carbs_g": 40, "carbs_isf": 1600}));
    let base = |point: Value, extra: Value| {
        let mut args = json!({"point": point, "mgdl": 40});
        merge(&mut args, extra);
        call("forecast.base_factor", args)
    };
    close(&base(point.clone(), json!({})), "1.25");
    close(
        &base(
            with(point.clone(), json!({"fat": true})),
            json!({"fat_mgdl": 120}),
        ),
        "0.5",
    );
    close(
        &base(
            with(point.clone(), json!({"surcharge_mgdl": 60})),
            json!({}),
        ),
        "1.125",
    );
    close(&base(point.clone(), json!({"mgdl": 0})), "1.5");
    assert!(base(with(point, json!({"carbs_g": 0})), json!({})).is_null());
}

#[test]
fn history_takes_the_lookback_without_today_or_own_places() {
    let mut points = lunches(10);
    points.push(lunch(0, "9"));
    points.push(with(lunch(2, "9"), json!({"own_place": true})));
    points.push(with(lunch(3, "9"), json!({"key": ["dinner", null]})));
    let found = call(
        "forecast.history",
        json!({"points": points, "key": ["lunch", null], "day": TODAY, "lookback": 8}),
    );
    let found = found.as_array().unwrap();
    assert_eq!(found.len(), 8);
    assert_eq!(found[0], json!(["1.1", 1]));
    let base = call(
        "forecast.base_history",
        json!({"points": points, "key": ["lunch", null], "day": TODAY, "lookback": 8}),
    );
    // 1.1 − 10 × 40 / 2000
    assert_eq!(base[0], json!(["0.9", 1]));
}

#[test]
fn the_suggestion_needs_four_meals() {
    let predict = |points: Vec<Value>| {
        call(
            "forecast.predict",
            json!({"points": points, "key": ["lunch", null], "day": TODAY,
                                        "percentile": 50, "half_life": 1000, "lookback": 30}),
        )
    };
    let four = predict(lunches(4));
    assert_eq!(four["count"], 4);
    between(&four["units_per_ke"], "1.24", "1.26");
    let three = predict(lunches(3));
    assert_eq!(three["count"], 3);
    assert!(three["units_per_ke"].is_null());
    let negative: Vec<Value> = (1..=4).map(|ago| lunch(ago, "-1")).collect();
    assert!(predict(negative)["units_per_ke"].is_null());
}

#[test]
fn the_surcharge_method_takes_the_percentile_without_surcharge() {
    let predict = |method: &str| {
        call(
            "forecast.predict_method",
            json!({"points": lunches(10), "key": ["lunch", null], "day": TODAY,
                                               "percentile": 50, "half_life": 1000, "lookback": 30,
                                               "method": method, "mgdl": 40}),
        )
    };
    let plain = num(&predict("percentile")["units_per_ke"]);
    let base = num(&predict("surcharge")["units_per_ke"]);
    assert_eq!(plain - base, dec("0.2"));
    let full = call(
        "forecast.predict_surcharge",
        json!({"values": [["1", 1], ["1", 2], ["1", 3], ["1", 4]], "percentile": 50, "half_life": 7,
               "target": lunch(0, "1"), "mgdl": 40}),
    );
    close(&full, "1.2");
    let no_size = call(
        "forecast.predict_surcharge",
        json!({"values": [["1", 1], ["1", 2], ["1", 3], ["1", 4]], "target": with(lunch(0, "1"), json!({"carbs_g": null}))}),
    );
    assert!(no_size.is_null());
}

#[test]
fn a_place_scales_by_its_meals_against_the_suggestion() {
    let mut points = lunches(30);
    for ago in [2, 5, 9] {
        points.push(with(
            lunch(ago, "1.8"),
            json!({"place_id": 7, "own_place": true, "at": format!("{}T11:30:00Z", day(ago))}),
        ));
    }
    let scale = |method: &str, place: i64| {
        call(
            "forecast.place_scale",
            json!({"points": points, "place_id": place, "day": TODAY,
                                            "percentile": 50, "half_life": 7, "lookback": 30,
                                            "method": method}),
        )
    };
    let found = scale("percentile", 7);
    assert_eq!(found["count"], 3);
    assert_eq!(found["min_meals"], 3);
    assert_eq!(found["days"], 60);
    between(&found["scale"], "1.3", "1.5");
    assert!(!scale("surcharge", 7)["scale"].is_null());
    let none = scale("percentile", 8);
    assert_eq!(none["count"], 0);
    assert!(none["scale"].is_null());
}

#[test]
fn a_place_scale_is_clamped() {
    let mut points = lunches(30);
    for ago in [2, 5, 9] {
        points.push(with(
            lunch(ago, "9"),
            json!({"place_id": 7, "own_place": true}),
        ));
    }
    let found = call(
        "forecast.place_scale",
        json!({"points": points, "place_id": 7, "day": TODAY,
                                                    "percentile": 50, "half_life": 7, "lookback": 30}),
    );
    close(&found["scale"], "1.5");
}

#[test]
fn median_of_sorted_values() {
    close(
        &call("forecast.median", json!({"values": [1, 2, 3, 4]})),
        "2.5",
    );
    assert!(call("forecast.median", json!({"values": []})).is_null());
}

fn breakfast(days_ago: i64, day_type: &str, value: &str) -> Value {
    json!({"day": day(days_ago), "at": format!("{}T06:00:00Z", day(days_ago)),
           "key": ["breakfast", day_type], "day_type": day_type, "value": value})
}

#[test]
fn work_days_against_free_days_at_breakfast() {
    let points = json!([
        breakfast(10, "work", "1.2"),
        breakfast(9, "work", "1.4"),
        breakfast(8, "free", "1.0"),
        breakfast(7, "work", "1.2"),
        breakfast(6, "work", "1.2"),
        breakfast(3, "free", "1.0"),
        breakfast(40, "free", "1.0"),
    ]);
    let ratios = call(
        "forecast.day_type_ratios",
        json!({"points": points, "today": TODAY}),
    );
    let breakfast = &ratios["meals"]["breakfast"];
    assert_eq!(breakfast["work_count"], 4);
    assert_eq!(breakfast["free_count"], 2);
    close(&breakfast["surcharge"], "0.2");
    let singles = breakfast["singles"].as_array().unwrap();
    // Day 8 has two work days before and after; day 3 only two before (6, 7), still enough.
    assert_eq!(singles.len(), 2);
    assert_eq!(singles[0]["before"], 2);
    assert_eq!(singles[0]["after"], 2);
    close(&singles[0]["surcharge"], "0.2");
    assert_eq!(ratios["days"], 30);
}

fn backtest(points: Vec<Value>, variants: Value, extra: Value) -> Value {
    let mut args =
        json!({"points": points, "since": day(20), "variants": variants, "target_glucose": 120});
    merge(&mut args, extra);
    call("forecast.backtest", args)
}

#[test]
fn the_backtest_replays_each_meal_with_what_came_before() {
    let result = backtest(
        lunches(30),
        json!([[8, 7, 50], [30, 7, 50, null]]),
        json!({}),
    );
    let rows = result["rows"].as_array().unwrap();
    // Every meal from 20 days ago on has at least four before it in 8 days.
    assert_eq!(rows.len(), 20);
    let row = &rows[0];
    assert_eq!(row["predictions"].as_array().unwrap().len(), 2);
    // Endpoint: target + (actual − predicted) × Σ[g × KF] / 10.
    let expected =
        dec("120") + (num(&row["units_per_ke"]) - num(&row["predictions"][0])) * dec("200");
    assert_eq!(num(&row["glucose"][0]), expected);
    let stats = &result["stats"][0];
    assert_eq!(stats["count"], 20);
    assert_eq!(stats["glucose_count"], 20);
    let parts = stats["below"].as_u64().unwrap()
        + stats["in_range"].as_u64().unwrap()
        + stats["above"].as_u64().unwrap();
    assert_eq!(parts, 20);
    assert!(!stats["median_abs_deviation"].is_null());
}

#[test]
fn the_backtest_with_a_surcharge_variant() {
    let points: Vec<Value> = lunches(30)
        .into_iter()
        .map(|p| with(p, json!({"fat": true})))
        .collect();
    let result = backtest(
        points,
        json!([[30, 7, "surcharge"], [30, 7, 50, 0]]),
        json!({"surcharge_percentile": 50, "surcharge_mgdl": 40, "fat_mgdl": 120}),
    );
    let row = &result["rows"][0];
    // A surcharge of 0 is the plain percentile.
    assert!(num(&row["predictions"][0]) > dec("0"));
    assert_eq!(result["stats"].as_array().unwrap().len(), 2);
}

#[test]
fn meals_without_a_size_have_no_endpoint() {
    let points: Vec<Value> = lunches(30)
        .into_iter()
        .map(|p| with(p, json!({"carbs_isf": null})))
        .collect();
    let result = backtest(points, json!([[30, 7, 50]]), json!({}));
    assert!(result["rows"][0]["glucose"].is_null());
    assert_eq!(result["stats"][0]["glucose_count"], 0);
    assert!(result["stats"][0]["mean_glucose"].is_null());
    let empty = backtest(vec![], json!([[30, 7, 50]]), json!({}));
    assert_eq!(empty["rows"], json!([]));
}

#[test]
fn tuning_varies_one_setting_at_a_time() {
    let rows = call(
        "forecast.tuning",
        json!({"points": lunches(40), "since": day(30), "lookback": 30, "half_life": 7, "percentile": 37,
               "surcharge_mgdl": 40}),
    );
    let rows = rows.as_array().unwrap();
    let keys: Vec<&str> = rows
        .iter()
        .map(|row| row["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, ["percentile", "surcharge", "half_life", "lookback"]);
    // The configured percentile 37 joins the six options.
    let percentiles = rows[0]["options"].as_array().unwrap();
    assert_eq!(percentiles.len(), 7);
    assert_eq!(
        percentiles.iter().filter(|o| o["active"] == true).count(),
        1
    );
    assert_eq!(percentiles.iter().filter(|o| o["best"] == true).count(), 1);
    assert!(["better", "shift", "none"].contains(&rows[0]["verdict"].as_str().unwrap()));
    assert!(rows[0]["meal_count"].as_u64().unwrap() > 0);
}

#[test]
fn tuning_compares_the_basal_drift_when_meals_have_one() {
    let points: Vec<Value> = lunches(40)
        .into_iter()
        .map(|p| {
            with(
                p,
                json!({"drift_rate": 5, "drift_mgdl": 15, "drift_applied": true}),
            )
        })
        .collect();
    let rows = call(
        "forecast.tuning",
        json!({"points": points, "since": day(30), "lookback": 30, "half_life": 7, "percentile": 50,
               "basal_drift": true}),
    );
    let drift = rows.as_array().unwrap().last().unwrap();
    assert_eq!(drift["key"], "basal_drift");
    let options = drift["options"].as_array().unwrap();
    assert_eq!(options[1]["active"], true);
    close(&options[1]["value"], "1");
}

fn option(value: i64, active: bool, below: i64, in_range: i64, above: i64) -> Value {
    json!({"value": value, "active": active, "glucose_count": 40, "below": below,
           "in_range": in_range, "above": above})
}

#[test]
fn judging_a_tuning_row() {
    let judge = |options: Value| call("forecast.judge", json!({"options": options}));
    let better = judge(json!([
        option(1, true, 5, 25, 10),
        option(2, false, 4, 30, 6)
    ]));
    assert_eq!(better["verdict"]["verdict"], "better");
    close(&better["verdict"]["noise_meals"], "2");
    assert_eq!(better["options"][1]["best"], true);
    let shift = judge(json!([
        option(1, true, 2, 30, 8),
        option(2, false, 8, 30, 2)
    ]));
    assert_eq!(shift["verdict"]["verdict"], "shift");
    let none = judge(json!([
        option(1, true, 5, 30, 5),
        option(2, false, 6, 31, 3)
    ]));
    assert_eq!(none["verdict"]["verdict"], "none");
    let inactive = judge(json!([option(1, false, 5, 30, 5)]));
    assert_eq!(inactive["verdict"]["verdict"], "none");
    let empty = judge(json!([{"value": 1, "active": true}]));
    assert_eq!(empty["verdict"]["verdict"], "none");
}

#[test]
fn explain_a_typical_meal_step_by_step() {
    let explain = |surcharge: i64| {
        call(
            "forecast.explain",
            json!({"points": lunches(10), "key": ["lunch", null], "day": TODAY,
                                        "lookback": 30, "half_life": 1000, "percentile": 50,
                                        "surcharge_mgdl": surcharge}),
        )
    };
    let plain = explain(0);
    assert_eq!(plain["meal"], "lunch");
    assert_eq!(plain["count"], 10);
    close(&plain["carbs_g"], "50");
    close(&plain["isf"], "40");
    close(&plain["surcharge_units"], "0");
    let factor = num(&plain["units_per_ke"]);
    close(&plain["carb_units"], &(factor * dec("5")).to_string());
    let with_surcharge = explain(40);
    close(&with_surcharge["surcharge_units"], "1");
    let none = call(
        "forecast.explain",
        json!({"points": [], "key": ["breakfast", "work"], "day": TODAY}),
    );
    assert_eq!(none["day_type"], "work");
    assert!(none["total_units"].is_null());
}

#[test]
fn tradeoffs_keep_the_options_nothing_beats_on_both_sides() {
    let result = call(
        "forecast.tradeoffs",
        json!({"points": lunches(40), "since": day(30), "lookback": 30, "half_life": 7, "percentile": 50,
               "surcharge_mgdl": 40}),
    );
    assert!(result["meal_count"].as_u64().unwrap() > 0);
    assert_eq!(result["current"]["percentile"], "50");
    let line = result["line"].as_array().unwrap();
    assert!(!line.is_empty());
    for (index, a) in line.iter().enumerate() {
        for b in &line[index + 1..] {
            let worse = a["below"].as_u64() >= b["below"].as_u64()
                && a["above"].as_u64() >= b["above"].as_u64();
            let better = a["below"].as_u64() <= b["below"].as_u64()
                && a["above"].as_u64() <= b["above"].as_u64();
            assert!(
                !worse || better || a == b,
                "a point on the line is dominated"
            );
        }
    }
    let variants: u64 = result["cloud"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["variants"].as_u64().unwrap())
        .sum();
    // 3 lookbacks × 6 half-lives × 6 percentiles × 5 surcharges.
    assert_eq!(variants, 540);
}

#[test]
fn when_every_option_ends_alike_the_configured_one_is_the_line() {
    let steady: Vec<Value> = (1..=40).map(|ago| lunch(ago, "1")).collect();
    let result = call(
        "forecast.tradeoffs",
        json!({"points": steady, "since": day(30), "lookback": 30, "half_life": 7, "percentile": 50,
               "surcharge_mgdl": 40}),
    );
    let line = result["line"].as_array().unwrap();
    assert_eq!(line.len(), 1);
    assert_eq!(line[0]["changes"], json!([]));
    assert_eq!(line[0]["variants"], 540);
    assert_eq!(result["current"]["delta_below"], 0);
    close(&result["current"]["delta_median_glucose"], "0");
}

#[test]
fn the_backtest_skips_meals_a_variant_cannot_predict() {
    let result = backtest(
        lunches(30),
        json!([[30, 7, 50], [8, 7, 50]]),
        json!({"since": day(29)}),
    );
    // The meal 26 days ago is the oldest with four before it within 8 days.
    assert_eq!(result["rows"].as_array().unwrap().len(), 26);
}

#[test]
fn no_work_stress_surcharge_without_both_day_types() {
    let points = json!([breakfast(3, "work", "1.2"), breakfast(4, "work", "1.4")]);
    let ratios = call(
        "forecast.day_type_ratios",
        json!({"points": points, "today": TODAY}),
    );
    assert!(ratios["meals"]["breakfast"]["surcharge"].is_null());
    assert!(ratios["meals"]["breakfast"]["single_median"].is_null());
}
