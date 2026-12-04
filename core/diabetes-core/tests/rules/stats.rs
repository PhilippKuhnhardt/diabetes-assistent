use crate::common::*;
use serde_json::json;

#[test]
// The values come sorted.
fn median_of_odd_and_even_counts() {
    assert_eq!(call("stats.median", json!({"values": [1, 2, 3]})), "2");
    close(
        &call("stats.median", json!({"values": [1, 2, 3, 4]})),
        "2.5",
    );
}

#[test]
fn median_of_nothing_is_null() {
    assert!(call("stats.median", json!({"values": []})).is_null());
}

#[test]
fn quartile_interpolates_between_sorted_values() {
    let values = json!([1, 2, 3, 4, 5]);
    close(
        &call(
            "stats.quartile",
            json!({"values": values, "fraction": "0.25"}),
        ),
        "2",
    );
    close(
        &call(
            "stats.quartile",
            json!({"values": [10, 20], "fraction": "0.75"}),
        ),
        "17.5",
    );
    close(
        &call(
            "stats.quartile",
            json!({"values": [10, 20], "fraction": "1"}),
        ),
        "20",
    );
}

#[test]
fn outliers_need_three_values() {
    assert_eq!(
        call("stats.strong_outlier_flags", json!({"values": [1, 100]})),
        json!([false, false])
    );
}

#[test]
fn a_far_value_is_flagged() {
    assert_eq!(
        call(
            "stats.strong_outlier_flags",
            json!({"values": [10, 11, 12, 10, 40]})
        ),
        json!([false, false, false, false, true])
    );
}

#[test]
fn half_the_median_is_the_least_distance_that_counts() {
    // Distances all 0 except the last: 3 × median distance is 0, so half the center (5) decides.
    assert_eq!(
        call(
            "stats.strong_outlier_flags",
            json!({"values": [10, 10, 10, 14]})
        ),
        json!([false, false, false, false])
    );
}
