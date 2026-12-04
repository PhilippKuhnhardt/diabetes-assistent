use crate::common::*;
use serde_json::{Value, json};

fn surcharge_settings() -> Value {
    settings(json!({"auto_method": "surcharge"}))
}

#[test]
fn units_count_nine_kcal_per_gram_fat_and_four_per_gram_protein() {
    close(
        &call("fpe.units", json!({"fat_g": 20, "protein_g": 30})),
        "3",
    );
}

#[test]
fn units_need_a_plausible_estimate() {
    assert!(call("fpe.units", json!({"fat_g": -1, "protein_g": 10})).is_null());
    assert!(call("fpe.units", json!({"fat_g": 600, "protein_g": 500})).is_null());
    assert!(call("fpe.units", json!({"fat_g": null, "protein_g": 10})).is_null());
}

#[test]
fn minutes_grow_by_half_an_hour_per_unit_up_to_eight_hours() {
    assert_eq!(call("fpe.minutes", json!({"fpe": 0})), 180);
    assert_eq!(call("fpe.minutes", json!({"fpe": 4})), 300);
    assert_eq!(call("fpe.minutes", json!({"fpe": "2.5"})), 255);
    assert_eq!(call("fpe.minutes", json!({"fpe": 20})), 480);
}

#[test]
fn estimate_from_grams() {
    let found = call(
        "fpe.estimate",
        json!({"values": {"fat_g": 20, "protein_g": 30}, "settings": surcharge_settings()}),
    );
    close(&found["fpe"], "3");
    close(&found["mgdl"], "60");
    assert_eq!(found["minutes"], 270);
    assert!(found["level"].is_null());
}

#[test]
fn estimate_is_capped_and_rounded() {
    let found = call(
        "fpe.estimate",
        json!({"values": {"fat_g": 100, "protein_g": 100}, "settings": surcharge_settings()}),
    );
    close(&found["mgdl"], "200");
    let found = call(
        "fpe.estimate",
        json!({"values": {"fat_g": 1, "protein_g": 1},
               "settings": settings(json!({"auto_method": "surcharge", "fpe_surcharge_mgdl": 25}))}),
    );
    // 0.13 FPE × 25 = 3.25 → 3.
    close(&found["mgdl"], "3");
}

#[test]
fn estimate_from_a_level_without_grams() {
    let found = call(
        "fpe.estimate",
        json!({"values": {"fpe_level": "fat"}, "settings": surcharge_settings()}),
    );
    assert_eq!(found["level"], "fat");
    close(&found["mgdl"], "200");
    assert_eq!(found["minutes"], 480);
    let none = call(
        "fpe.estimate",
        json!({"values": {"fpe_level": "none"}, "settings": surcharge_settings()}),
    );
    close(&none["mgdl"], "0");
}

#[test]
fn no_estimate_without_values_or_surcharge_method() {
    assert!(
        call(
            "fpe.estimate",
            json!({"values": {}, "settings": surcharge_settings()})
        )
        .is_null()
    );
    assert!(
        call(
            "fpe.estimate",
            json!({"values": {"fat_g": 20, "protein_g": 30}, "settings": settings(json!({}))})
        )
        .is_null()
    );
}

#[test]
fn a_level_is_always_chosen_grams_only_when_picked() {
    let level = json!({"fpe": 4, "mgdl": 80, "minutes": 300, "level": "normal"});
    let grams = json!({"fpe": 3, "mgdl": 60, "minutes": 270, "level": null});
    assert_eq!(
        call("fpe.chosen", json!({"found": level, "payload": {}})),
        true
    );
    assert_eq!(
        call("fpe.chosen", json!({"found": grams, "payload": {}})),
        false
    );
    assert_eq!(
        call(
            "fpe.chosen",
            json!({"found": grams, "payload": {"surcharge_mode": "fpe"}})
        ),
        true
    );
    assert_eq!(
        call("fpe.chosen", json!({"found": null, "payload": {}})),
        false
    );
}

#[test]
fn saved_level_follows_the_stored_duration_then_the_fat_mark() {
    assert_eq!(
        call(
            "fpe.level_of",
            json!({"surcharge": {"minutes": 480}, "fat_mark": false})
        ),
        "fat"
    );
    assert_eq!(
        call(
            "fpe.level_of",
            json!({"surcharge": {"minutes": 180}, "fat_mark": true})
        ),
        "none"
    );
    assert_eq!(
        call(
            "fpe.level_of",
            json!({"surcharge": {"minutes": 250}, "fat_mark": true})
        ),
        "fat"
    );
    assert_eq!(
        call(
            "fpe.level_of",
            json!({"surcharge": null, "fat_mark": false})
        ),
        "normal"
    );
}

#[test]
fn per_fpe_mgdl_comes_from_the_settings() {
    close(
        &call(
            "fpe.per_fpe_mgdl",
            json!({"settings": settings(json!({"fpe_surcharge_mgdl": 15}))}),
        ),
        "15",
    );
}
