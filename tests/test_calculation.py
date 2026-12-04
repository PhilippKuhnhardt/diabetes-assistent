import unittest
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

from app.calculation import calculate_episode, insulin_remaining, interpolate_glucose, isf_at


def moment(hour, minute=0):
    return datetime(2026, 9, 23, hour, minute, tzinfo=UTC)


class CalculationTests(unittest.TestCase):
    def setUp(self):
        self.settings: dict[str, Any] = {
            "timezone": "Europe/Berlin",
            "window_minutes": 180,
            "peak_minutes": 120,
            "duration_minutes": 300,
            "isf_schedule": [
                {"start_minute": 0, "mgdl_per_unit": "50"},
                {"start_minute": 12 * 60, "mgdl_per_unit": "40"},
            ],
        }

    def test_interpolation_uses_exact_time(self):
        entries = [{"at": moment(10), "sgv": 100}, {"at": moment(10, 10), "sgv": 120}]
        result = interpolate_glucose(entries, moment(10, 5))
        self.assertEqual(result["value"], Decimal(110))

    def test_finger_check_stands_in_for_missing_cgm_at_meal_start(self):
        start = moment(7)
        entries = [{"at": moment(9, 55), "sgv": 120}, {"at": moment(10, 5), "sgv": 120}]
        treatments = [
            {"id": "meal", "at": start, "insulin": 4},
            {"id": "check", "at": moment(6, 55), "finger_mgdl": Decimal(150)},
        ]
        result = calculate_episode({"at": start, "carbs": 40, "source_id": "meal"}, treatments, entries, self.settings)
        self.assertEqual((Decimal(result["g0"]), result["g0_source"]), (Decimal(150), "finger"))
        self.assertEqual(Decimal(result["delta_mgdl"]), Decimal(-30))
        with self.assertRaises(ValueError):
            calculate_episode({"at": start, "carbs": 40, "source_id": "meal"}, treatments[:1], entries, self.settings)

    def test_split_bolus_and_late_correction_count_full_units(self):
        start = moment(10)
        end = moment(13)
        entries = [{"at": start, "sgv": 100}, {"at": end, "sgv": 120}, {"at": moment(15, 57), "sgv": 120}]
        treatments = [
            {"id": "prior", "at": moment(9), "insulin": 2, "role": "correction"},
            {"id": "first", "at": start, "insulin": 4, "role": "meal"},
            {"id": "split", "at": moment(11), "insulin": 2, "role": "meal-dose"},
            {"id": "correction", "at": moment(12, 30), "insulin": 1, "role": "correction"},
            {"id": "late", "at": moment(12, 57), "insulin": 3, "role": "correction"},
            {"id": "at_end", "at": moment(15, 57), "insulin": 9, "role": "correction"},
        ]
        result = calculate_episode({"at": start, "carbs": 60}, treatments, entries, self.settings)
        self.assertEqual(result["end"], moment(15, 57).isoformat())
        self.assertEqual(result["end_reason"], "after_last_injection")
        self.assertEqual([dose["id"] for dose in result["doses"]], ["first", "split", "correction", "late"])
        self.assertEqual(Decimal(result["rapid_units_in_window"]), Decimal(10))
        # The dose one hour before the meal counts with the share acting inside the window (60 to 417 min).
        prior = 2 * 50 * (insulin_remaining(Decimal(60)) - insulin_remaining(Decimal(417)))  # KF 50 at 11:00 in Berlin
        self.assertEqual([dose["id"] for dose in result["prior_doses"]], ["prior"])
        self.assertEqual(Decimal(result["prior_insulin_effect_mgdl"]), prior)
        self.assertEqual(Decimal(result["insulin_effect_mgdl"]), 400 + prior)
        self.assertAlmostEqual(Decimal(result["factor_units_per_ke"]), 10 * (20 + 400 + prior) / (60 * 40), places=20)
        self.assertEqual(Decimal(result["doses"][-1]["effect_mgdl"]), Decimal(120))

    def test_prior_insulin_counts_with_its_share_inside_the_window(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(13), "sgv": 100}]
        result = calculate_episode(
            {"at": start, "carbs": 30},
            [
                {"id": "old", "at": moment(9), "insulin": 2, "role": "correction"},
                {"id": "gone", "at": moment(3), "insulin": 5, "role": "correction"},
                {"id": "basal", "at": moment(9), "insulin": 20, "eventType": "Basal"},
            ],
            entries,
            self.settings,
        )
        self.assertEqual(result["doses"], [])
        self.assertEqual(Decimal(result["rapid_units_in_window"]), Decimal(0))
        # 2 IE × KF 50 at 9:00 UTC (11:00 in Berlin) × share acting 60 to 240 min after the dose; a dose
        # whose effect ended before the meal and basal insulin stay out.
        share = insulin_remaining(Decimal(60)) - insulin_remaining(Decimal(240))
        self.assertTrue(Decimal("0.6") < share < Decimal("0.75"))
        self.assertEqual([dose["id"] for dose in result["prior_doses"]], ["old"])
        self.assertAlmostEqual(Decimal(result["prior_insulin_effect_mgdl"]), 2 * share * 50, places=20)
        self.assertAlmostEqual(Decimal(result["factor_units_per_ke"]), 10 * (2 * share * 50) / (30 * 40), places=20)

    def test_without_prior_insulin_the_factor_is_unchanged(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(13), "sgv": 120}]
        result = calculate_episode(
            {"at": start, "carbs": 40, "source_id": "meal"},
            [{"id": "meal", "at": start, "insulin": 3, "role": "meal"}],
            entries,
            self.settings,
        )
        self.assertEqual(result["prior_doses"], [])
        self.assertEqual(Decimal(result["prior_insulin_effect_mgdl"]), Decimal(0))
        # 10 × (20 + 3 × 40) / (40 × 40)
        self.assertEqual(Decimal(result["factor_units_per_ke"]), Decimal("0.875"))

    def test_time_specific_isf_uses_berlin_local_clock(self):
        self.assertEqual(isf_at(moment(10), self.settings["isf_schedule"], "Europe/Berlin"), Decimal(40))
        self.assertEqual(isf_at(moment(8), self.settings["isf_schedule"], "Europe/Berlin"), Decimal(50))

    def test_nonpositive_denominator_has_no_factor(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 150}, {"at": moment(13), "sgv": 100}]
        result = calculate_episode({"at": start, "carbs": 30}, [], entries, self.settings)
        self.assertIsNone(result["ratio_g_per_unit"])

    def test_additional_carbs_join_the_meal_window(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(13), "sgv": 120}]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 60}
        treatments = [
            {"id": "meal", "at": start, "carbs": 60, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "snack", "at": moment(11), "carbs": 15, "insulin": 0, "eventType": "Carb Correction"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertIsNotNone(result["factor_units_per_ke"])
        self.assertEqual(Decimal(result["carbs_total"]), Decimal(75))
        self.assertEqual(Decimal(result["carbs_times_isf_total"]), Decimal(75 * 40))

    def test_unknown_insulin_type_suppresses_factor(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(13), "sgv": 120}]
        result = calculate_episode(
            {"at": start, "carbs": 60},
            [{"id": "basal", "at": start, "insulin": 10, "eventType": "Basal Injection"}],
            entries,
            self.settings,
        )
        self.assertIsNone(result["factor_units_per_ke"])
        self.assertIn("unbekannten Typs", result["reason"])

    def test_snack_joins_single_factor_with_time_specific_isf(self):
        start = moment(8)
        entries = [{"at": start, "sgv": 100}, {"at": moment(11), "sgv": 120}, {"at": moment(13), "sgv": 120}]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 50}
        treatments = [
            {"id": "meal", "at": start, "carbs": 50, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "snack", "at": moment(10), "carbs": 10, "insulin": 1, "eventType": "Snack Bolus"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertIsNotNone(result["factor_units_per_ke"])
        self.assertEqual(Decimal(result["carbs_total"]), Decimal(60))
        self.assertEqual(Decimal(result["carbs_times_isf_total"]), Decimal(50 * 50 + 10 * 40))
        self.assertAlmostEqual(float(Decimal(result["factor_units_per_ke"]) * Decimal(result["ratio_g_per_unit"])), 10)

    def test_second_main_meal_blocks_window_without_premeal_cgm(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(13), "sgv": 120}]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 50}
        treatments = [
            {"id": "meal", "at": start, "carbs": 50, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "next", "at": moment(12, 58), "carbs": 100, "insulin": 6, "eventType": "Meal Bolus"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertIsNone(result["factor_units_per_ke"])
        self.assertIn("Weitere Hauptmahlzeit", result["reason"])

    def test_next_main_meal_after_two_hours_uses_last_prior_cgm_point(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(12, 57), "sgv": 120}, {"at": moment(13), "sgv": 180}]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 50}
        treatments = [
            {"id": "meal", "at": start, "carbs": 50, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "next", "at": moment(12, 58), "carbs": 100, "insulin": 6, "eventType": "Meal Bolus"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertEqual(result["end"], moment(12, 57).isoformat())
        self.assertEqual(result["end_reason"], "before_next_meal")
        self.assertEqual(result["g3"], "120")
        self.assertIsNotNone(result["factor_units_per_ke"])
        self.assertEqual([dose["id"] for dose in result["doses"]], ["meal"])

    def test_next_meal_bounds_window_extended_by_correction(self):
        start = moment(10)
        prior_meal_point = moment(13, 29)
        entries = [{"at": start, "sgv": 100}, {"at": prior_meal_point, "sgv": 120}]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 50}
        treatments = [
            {"id": "meal", "at": start, "carbs": 50, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "correction", "at": moment(12, 30), "insulin": 1, "eventType": "Correction Bolus"},
            {"id": "next", "at": moment(13, 30), "carbs": 60, "insulin": 5, "eventType": "Meal Bolus"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertEqual(result["end"], prior_meal_point.isoformat())
        self.assertEqual(result["end_reason"], "before_next_meal")
        self.assertEqual([dose["id"] for dose in result["doses"]], ["meal", "correction"])
        self.assertIsNotNone(result["factor_units_per_ke"])

    def test_next_main_meal_before_two_hours_still_blocks_factor(self):
        start = moment(10)
        entries = [{"at": start, "sgv": 100}, {"at": moment(11, 58), "sgv": 120}, {"at": moment(13), "sgv": 180}]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 50}
        treatments = [
            {"id": "meal", "at": start, "carbs": 50, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "next", "at": moment(11, 59), "carbs": 100, "insulin": 6, "eventType": "Meal Bolus"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertIsNone(result["factor_units_per_ke"])
        self.assertEqual(result["end_reason"], "fixed_window")

    def test_manual_window_includes_prebolus_and_ends_before_next_meal(self):
        start = moment(10)
        entries = [
            {"at": moment(9, 45), "sgv": 110},
            {"at": start, "sgv": 100},
            {"at": moment(11, 25), "sgv": 130},
            {"at": moment(11, 35), "sgv": 130},
            {"at": moment(13, 55), "sgv": 150},
            {"at": moment(14, 5), "sgv": 150},
        ]
        meal = {"id": "meal", "source_id": "meal", "at": start, "carbs": 50}
        treatments = [
            {"id": "pre", "at": moment(9, 50), "insulin": 4, "eventType": "Correction Bolus"},
            {"id": "meal", "at": start, "carbs": 50, "insulin": 0, "eventType": "Meal Bolus"},
            {"id": "late", "at": moment(11), "insulin": 1, "eventType": "Correction Bolus"},
            {"id": "next", "at": moment(11, 30), "carbs": 80, "insulin": 6, "eventType": "Meal Bolus"},
        ]
        automatic = calculate_episode(meal, treatments, entries, self.settings)
        self.assertIsNone(automatic["factor_units_per_ke"])
        manual = {"start": moment(9, 45), "end": moment(11, 30)}
        result = calculate_episode(meal, treatments, entries, self.settings, manual_window=manual)
        self.assertTrue(result["manual_window"])
        self.assertEqual(result["end_reason"], "manual")
        self.assertEqual(result["start"], moment(9, 45).isoformat())
        # The dose 10 min before the meal is its pre-bolus, so the automatic window starts there too.
        self.assertEqual(result["auto_start"], moment(9, 50).isoformat())
        self.assertEqual(result["auto_end"], automatic["end"])
        # The next meal starts exactly at the half-open endpoint and is excluded.
        self.assertEqual([dose["id"] for dose in result["doses"]], ["pre", "late"])
        self.assertEqual(result["blockers"], [])
        self.assertEqual(Decimal(result["g0"]), Decimal(110))
        self.assertEqual(Decimal(result["carb_events"][0]["isf"]), Decimal(40))
        self.assertEqual(result["carb_events"][0]["at"], start.isoformat())
        # 10 × (ΔG 20 + 4 × 50 + 1 × 40) / (50 × 40)
        self.assertEqual(Decimal(result["delta_mgdl"]), Decimal(20))
        self.assertEqual(Decimal(result["factor_units_per_ke"]), Decimal("1.3"))

    def test_prebolus_before_meal_starts_the_window(self):
        # User report 2026-11-15: 10 IE at 06:43, breakfast entered without insulin at 07:05.
        meal_at = moment(7, 5)
        entries = [
            {"at": moment(6, 40), "sgv": 250},
            {"at": moment(6, 45), "sgv": 254},
            {"at": moment(7, 5), "sgv": 243},
            {"at": moment(10, 0), "sgv": 110},
            {"at": moment(10, 10), "sgv": 110},
        ]
        meal = {"id": "meal", "source_id": "meal", "at": meal_at, "carbs": 40}
        treatments = [
            {"id": "pre", "at": moment(6, 43), "insulin": 10, "eventType": "Correction Bolus"},
            {"id": "meal", "at": meal_at, "carbs": 40, "insulin": 0, "eventType": "Meal Bolus"},
        ]
        result = calculate_episode(meal, treatments, entries, self.settings)
        self.assertTrue(result["prebolus"])
        self.assertEqual(result["start"], moment(6, 43).isoformat())
        self.assertEqual(result["auto_start"], moment(6, 43).isoformat())
        self.assertEqual(result["end"], moment(10, 5).isoformat())
        self.assertEqual([dose["id"] for dose in result["doses"]], ["pre"])
        self.assertEqual(result["prior_doses"], [])
        # g0 at 06:43 interpolated 252.4, KF 50; 10 × (110 − 252.4 + 10 × 50) / (40 × 50)
        self.assertAlmostEqual(float(result["factor_units_per_ke"]), 10 * (110 - 252.4 + 500) / 2000)

    def test_no_prebolus_when_meal_has_its_own_bolus_or_dose_is_too_early(self):
        meal_at = moment(12)
        entries = [{"at": moment(11, 0) + timedelta(minutes=5 * i), "sgv": 120} for i in range(60)]
        meal = {"id": "meal", "source_id": "meal", "at": meal_at, "carbs": 40}
        with_bolus = [
            {"id": "pre", "at": moment(11, 45), "insulin": 2, "eventType": "Correction Bolus"},
            {"id": "meal", "at": meal_at, "carbs": 40, "insulin": 4, "eventType": "Meal Bolus"},
        ]
        result = calculate_episode(meal, with_bolus, entries, self.settings)
        self.assertFalse(result["prebolus"])
        self.assertEqual(result["start"], meal_at.isoformat())
        self.assertEqual([dose["id"] for dose in result["prior_doses"]], ["pre"])
        too_early = [
            {"id": "pre", "at": moment(11, 25), "insulin": 2, "eventType": "Correction Bolus"},
            {"id": "meal", "at": meal_at, "carbs": 40, "insulin": 0, "eventType": "Meal Bolus"},
        ]
        self.assertEqual(calculate_episode(meal, too_early, entries, self.settings)["start"], meal_at.isoformat())

    def test_no_prebolus_for_a_correction_inside_the_previous_meal_window(self):
        # 2026-11-09: 3 IE at 18:02 belong to lunch (15:52, window up to the dinner at 18:38).
        entries = [{"at": moment(15, 0) + timedelta(minutes=5 * i), "sgv": 150} for i in range(100)]
        lunch = {"id": "lunch", "at": moment(15, 52), "carbs": 80, "insulin": 8, "eventType": "Meal Bolus"}
        dinner = {"id": "dinner", "at": moment(18, 38), "carbs": 20, "insulin": 0, "eventType": "Meal Bolus"}
        treatments = [
            lunch,
            {"id": "corr", "at": moment(18, 15), "insulin": 3, "eventType": "Correction Bolus"},
            dinner,
        ]
        result = calculate_episode(
            {"id": "dinner", "source_id": "dinner", "at": dinner["at"], "carbs": 20}, treatments, entries, self.settings
        )
        self.assertFalse(result["prebolus"])
        self.assertEqual(result["start"], dinner["at"].isoformat())

    def test_manual_window_may_start_after_recorded_meal_time(self):
        meal_at = moment(10)
        entries = [
            {"at": meal_at, "sgv": 90},
            {"at": moment(10, 20), "sgv": 100},
            {"at": moment(13, 15), "sgv": 120},
            {"at": moment(13, 25), "sgv": 120},
        ]
        meal = {"id": "meal", "source_id": "meal", "at": meal_at, "carbs": 50}
        treatments = [
            {"id": "meal", "at": meal_at, "carbs": 50, "insulin": 4, "eventType": "Meal Bolus"},
            {"id": "early", "at": moment(10, 10), "insulin": 1, "eventType": "Correction Bolus"},
        ]
        manual = {"start": moment(10, 20), "end": moment(13, 20)}
        result = calculate_episode(meal, treatments, entries, self.settings, manual_window=manual)
        # The meal's own carbs and bolus count in full; a separate dose before the start only with the
        # share that acts inside the window.
        self.assertEqual([dose["id"] for dose in result["doses"]], ["meal"])
        self.assertEqual([dose["id"] for dose in result["prior_doses"]], ["early"])
        self.assertEqual(Decimal(result["carbs_total"]), Decimal(50))
        self.assertEqual(Decimal(result["g0"]), Decimal(100))
        # 10 × (ΔG 20 + 4 × 40 + 1 × 40 × share from 10 to 190 min) / (50 × 40)
        prior = 40 * (insulin_remaining(Decimal(10)) - insulin_remaining(Decimal(190)))
        self.assertAlmostEqual(Decimal(result["factor_units_per_ke"]), 10 * (180 + prior) / 2000, places=20)

    def test_manual_window_must_end_after_meal_start(self):
        start = moment(10)
        entries = [{"at": moment(8), "sgv": 100}, {"at": start, "sgv": 120}]
        with self.assertRaisesRegex(ValueError, "Mahlzeitbeginn"):
            calculate_episode(
                {"at": start, "carbs": 30}, [], entries, self.settings, manual_window={"start": moment(8), "end": start}
            )

    def test_cgm_gap_rejected(self):
        entries = [{"at": moment(10), "sgv": 100}, {"at": moment(10, 20), "sgv": 120}]
        with self.assertRaisesRegex(ValueError, "CGM-Lücke"):
            interpolate_glucose(entries, moment(10, 5))


if __name__ == "__main__":
    unittest.main()
