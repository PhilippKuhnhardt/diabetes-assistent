//! The JSON interface itself: the call's context, errors, number forms and the line protocol.

use crate::common::*;
use diabetes_core::context::Context;
use serde_json::json;
use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn a_travel_switch_moves_the_local_clock() {
    let travel = Context::from_value(&json!({"switches": [[at("10:00"), "America/New_York"], [at("20:00"), ""], ["broken", "x"]]}))
        .unwrap();
    let kind = |time: &str| {
        call_in(
            "episodes.meal_kind_at",
            json!({"at": at(time), "settings": settings(json!({}))}),
            &travel,
        )[1]
        .clone()
    };
    // Home (Berlin) before the switch, New York (UTC−4) after it, home again from 20:00.
    assert_eq!(kind("08:00"), "breakfast");
    assert_eq!(kind("12:00"), "breakfast");
    assert_eq!(kind("21:00"), "dinner");
    assert_eq!(
        call(
            "episodes.meal_kind_at",
            json!({"at": at("12:00"), "settings": settings(json!({}))})
        )[1],
        "lunch"
    );
}

#[test]
fn an_unknown_insulin_profile_is_refused() {
    let error = Context::from_value(&json!({"insulin": "humalog"}))
        .unwrap_err()
        .to_string();
    assert!(error.contains("fiasp"));
}

#[test]
fn texts_follow_the_language() {
    let args = json!({"moment": at("10:00"), "schedule": [], "timezone": "UTC"});
    assert!(fails("calculation.isf_at", args.clone()).contains("Profil-Zeitplan fehlt"));
    let english = diabetes_core::api::call("calculation.isf_at", &args, &english())
        .unwrap_err()
        .to_string();
    assert!(!english.contains("fehlt"));
}

#[test]
fn errors_name_the_function_or_argument() {
    assert!(fails("nothing.here", json!({})).contains("unknown function nothing.here"));
    assert!(
        fails(
            "split.open_plan",
            json!({"treatments": "x", "now": at("12:00")})
        )
        .contains("argument treatments")
    );
    assert!(fails("services.dose_help", json!({})).contains("snapshot"));
    assert!(fails("day.compute_day", json!({})).contains("snapshot"));
}

#[test]
fn numbers_come_back_in_their_natural_form() {
    assert_eq!(call("dosing.half_units", json!({"units": "2.50"})), "2.5");
    assert_eq!(call("dosing.half_units", json!({"units": "-0.1"})), "0");
    let schedule = json!({"moment": at("10:00"), "timezone": "UTC",
                          "schedule": [{"start_minute": 0, "mgdl_per_unit": "40.00"}]});
    assert_eq!(call("calculation.schedule_value_at", schedule), "40");
}

#[test]
fn the_defaults_the_server_falls_back_on() {
    let defaults = call("settings.defaults", json!({}));
    assert_eq!(defaults["low_limit_mgdl"], "70");
    assert_eq!(
        defaults["warning_pause_minutes"],
        json!({"low": 15, "high": 30})
    );
    assert_eq!(defaults["settings"]["window_minutes"], 180);
    assert_eq!(call("drift.earlier_days", json!({})), 2);
}

#[test]
fn the_line_protocol_answers_each_line() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_core-call"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let lines = [
        r#"{"fn": "dosing.half_units", "args": {"units": "2.26"}}"#,
        "",
        "not json",
        r#"{"fn": "calculation.isf_at", "args": {"schedule": [], "timezone": "UTC", "moment": "2026-09-23T10:00:00Z"}, "context": {"language": "en"}}"#,
        r#"{"fn": "nothing"}"#,
        r#"{"fn": "dosing.half_units", "args": {}, "context": {"insulin": "humalog"}}"#,
    ];
    child
        .stdin
        .take()
        .unwrap()
        .write_all(lines.join("\n").as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    let answers: Vec<serde_json::Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(answers[0], json!({"ok": "2.5"}));
    assert_eq!(answers[1]["kind"], "request");
    assert_eq!(answers[2]["kind"], "value");
    assert!(!answers[2]["error"].as_str().unwrap().contains("fehlt"));
    assert_eq!(answers[3]["error"], "unknown function nothing");
    assert_eq!(answers[4]["kind"], "context");
}
