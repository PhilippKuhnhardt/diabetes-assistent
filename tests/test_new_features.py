import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

from app import auth, episodes, server
from app.ingestion import nightscout
from app.store import db
from tests.rules import dosing


class DosingTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 9, 24, 10, tzinfo=UTC)
        self.settings = {
            "timezone": "Europe/Berlin",
            "ic_schedule": [{"start_minute": 0, "grams_per_unit": "7.142857142857142857142857143"}],
            "isf_schedule": [{"start_minute": 0, "mgdl_per_unit": "40"}],
            "target_schedule": [{"start_minute": 0, "low_mgdl": "100", "high_mgdl": "120"}],
        }

    def test_normal_and_cautious_targets(self):
        entries = [
            {"at": self.now - timedelta(minutes=15), "sgv": 130},
            {"at": self.now - timedelta(minutes=5), "sgv": 150},
        ]
        result = dosing.suggest("20", self.settings, entries, [], self.now)
        self.assertAlmostEqual(float(result["units_per_ke"]), 1.4)
        self.assertAlmostEqual(float(result["carb_units"]), 2.8)
        self.assertEqual(Decimal(result["target_mgdl"]), Decimal(100))
        self.assertEqual(Decimal(result["correction_units"]), Decimal("1.25"))
        self.assertAlmostEqual(float(result["total_units"]), 4.05)
        self.assertEqual(Decimal(result["entry_units"]), Decimal("4"))
        self.assertEqual(Decimal(result["cautious_entry_units"]), Decimal("3"))
        self.assertEqual(Decimal(result["expected_glucose_mgdl"]), Decimal("102"))
        self.assertEqual(Decimal(result["cautious_expected_glucose_mgdl"]), Decimal("142"))
        self.assertEqual(Decimal(result["cautious_target_mgdl"]), Decimal(140))
        self.assertEqual(Decimal(result["cautious_correction_units"]), Decimal("0.25"))
        self.assertAlmostEqual(float(result["cautious_total_units"]), 3.05)
        self.assertEqual(Decimal(result["trend_delta_mgdl"]), Decimal(30))
        self.assertEqual(result["trend_direction"], "up_fast")

    def test_carbs_during_an_open_split_leave_the_forecast_rise_to_the_second_part(self):
        # User report 2026-11-23: a dessert after a split pizza suggested its carbs plus the whole rise the
        # second part is planned for. With hold_rise only the carbs (and a correction downwards) count.
        entries = [{"at": self.now - timedelta(minutes=5), "sgv": 165}]
        rising = {"lowering_mgdl": Decimal(200), "raising_mgdl": Decimal(310)}
        full = dosing.suggest("30", self.settings, entries, [], self.now, on_board=rising)
        held = dosing.suggest("30", self.settings, entries, [], self.now, on_board=rising, hold_rise=True)
        self.assertEqual(Decimal(full["forecast_mgdl"]), Decimal(275))
        self.assertEqual(Decimal(full["entry_units"]), Decimal("8.5"))
        self.assertEqual(Decimal(held["forecast_mgdl"]), Decimal(275))
        self.assertEqual(Decimal(held["correction_units"]), 0)
        self.assertEqual(Decimal(held["entry_units"]), Decimal("4"))
        self.assertEqual(Decimal(held["cautious_entry_units"]), Decimal("4"))
        # The expected value assumes the second part brings the rise down to the target.
        self.assertEqual(Decimal(held["expected_glucose_mgdl"]), Decimal("108"))
        # A forecast below the target still lowers the carb dose.
        falling = {"lowering_mgdl": Decimal(105), "raising_mgdl": Decimal(0)}
        low = dosing.suggest("30", self.settings, entries, [], self.now, on_board=falling, hold_rise=True)
        self.assertEqual(Decimal(low["correction_units"]), Decimal("-1"))
        self.assertEqual(Decimal(low["entry_units"]), Decimal("3"))

    def test_finger_check_replaces_stale_cgm_as_start_value(self):
        entries = [{"at": self.now - timedelta(hours=2), "sgv": 300}]
        stale = dosing.suggest("20", self.settings, entries, [], self.now)
        self.assertFalse(stale["glucose_fresh"])
        self.assertNotIn("entry_units", stale)
        finger = [{"at": self.now - timedelta(minutes=3), "mgdl": Decimal(150)}]
        result = dosing.suggest("20", self.settings, entries, [], self.now, finger=finger)
        self.assertTrue(result["glucose_fresh"])
        self.assertEqual(result["glucose_source"], "finger")
        self.assertEqual(Decimal(result["glucose_mgdl"]), Decimal(150))
        self.assertIsNone(result["trend_direction"])
        self.assertEqual(Decimal(result["correction_units"]), Decimal("1.25"))
        # A newer CGM value wins over an older measurement by hand.
        entries.append({"at": self.now - timedelta(minutes=1), "sgv": 130})
        result = dosing.suggest("20", self.settings, entries, [], self.now, finger=finger)
        self.assertEqual(result["glucose_source"], "cgm")
        self.assertEqual(Decimal(result["glucose_mgdl"]), Decimal(130))

    def test_bg_check_treatment_is_read_as_finger_value(self):
        raw = [
            {
                "_id": "a",
                "eventType": "BG Check",
                "created_at": "2026-09-24T10:00:00Z",
                "glucose": 142,
                "glucoseType": "Finger",
                "units": "mg/dl",
            },
            {
                "_id": "b",
                "eventType": "BG Check",
                "created_at": "2026-09-24T10:05:00Z",
                "glucose": 7.9,
                "units": "mmol",
            },
            {"_id": "c", "eventType": "Meal Bolus", "created_at": "2026-09-24T10:06:00Z", "carbs": 20},
        ]
        rows = episodes.normalize_treatments(raw)
        self.assertEqual([row["finger_mgdl"] for row in rows], [Decimal(142), Decimal(142), None])

    def test_history_reading_beside_a_live_one_is_dropped_but_fills_a_gap(self):
        raw = [
            {"_id": "live1", "dateString": "2026-11-01T10:31:45.000Z", "sgv": 293, "direction": "Flat"},
            {"_id": "hist1", "dateString": "2026-11-01T10:31:46.000Z", "sgv": 288},
            {"_id": "live2", "dateString": "2026-11-01T10:32:46.000Z", "sgv": 292, "direction": "Flat"},
            {"_id": "hist2", "dateString": "2026-11-01T10:50:47.000Z", "sgv": 238},
        ]
        rows = episodes.normalize_entries(raw)
        self.assertEqual([row["id"] for row in rows], ["live1", "live2", "hist2"])

    def test_half_unit_tie_rounds_to_next_injectable_amount(self):
        entries = [{"at": self.now, "sgv": 190}]
        result = dosing.suggest("20", self.settings, entries, [], self.now)
        self.assertAlmostEqual(float(result["total_units"]), 5.05)
        self.assertEqual(Decimal(result["entry_units"]), Decimal("5"))
        entries[0]["sgv"] = 198
        result = dosing.suggest("20", self.settings, entries, [], self.now)
        self.assertAlmostEqual(float(result["total_units"]), 5.25)
        self.assertEqual(Decimal(result["entry_units"]), Decimal("5.5"))
        self.assertEqual(Decimal(result["expected_glucose_mgdl"]), Decimal("90"))

    def test_configured_target_and_zero_floor(self):
        settings = {**self.settings, "dose_target_mgdl": "120"}
        result = dosing.suggest("0", settings, [{"at": self.now, "sgv": 100}], [], self.now)
        self.assertEqual(Decimal(result["target_mgdl"]), Decimal(120))
        self.assertEqual(Decimal(result["correction_units"]), Decimal("-0.5"))
        self.assertEqual(Decimal(result["total_units"]), Decimal(0))
        self.assertEqual(Decimal(result["cautious_total_units"]), Decimal(0))

    def test_sport_glucose_change_shifts_dose_through_correction_factor(self):
        entries = [{"at": self.now, "sgv": 150}]
        base = dosing.suggest("20", self.settings, entries, [], self.now)
        lowered = dosing.suggest("20", self.settings, entries, [], self.now, activity_change="-40")
        self.assertEqual(Decimal(lowered["activity_change_mgdl"]), Decimal(-40))
        self.assertEqual(Decimal(lowered["activity_units"]), Decimal(-1))
        self.assertEqual(Decimal(base["total_units"]) - Decimal(lowered["total_units"]), Decimal(1))
        self.assertEqual(Decimal(lowered["entry_units"]), Decimal("3"))
        self.assertEqual(Decimal(lowered["cautious_entry_units"]), Decimal("2"))
        self.assertEqual(Decimal(lowered["expected_glucose_mgdl"]), Decimal("102"))
        raised = dosing.suggest("20", self.settings, entries, [], self.now, activity_change="40")
        self.assertEqual(Decimal(raised["entry_units"]), Decimal("5"))
        for invalid in ("NaN", "-501", "501"):
            with self.assertRaises(ValueError):
                dosing.suggest("20", self.settings, entries, [], self.now, activity_change=invalid)

    def test_configured_cautious_target_and_auto_factor_correct_separately(self):
        settings = {**self.settings, "dose_cautious_target_mgdl": "160"}
        entries = [{"at": self.now, "sgv": 150}]
        result = dosing.suggest("20", settings, entries, [], self.now, auto_units_per_ke=Decimal("1.05"))
        self.assertEqual(Decimal(result["cautious_target_mgdl"]), Decimal(160))
        self.assertEqual(Decimal(result["cautious_correction_units"]), Decimal("-0.25"))
        # 2 KE × 1.05 IE/KE + (150 − 100) / 40 = 2.1 + 1.25
        self.assertEqual(Decimal(result["auto_carb_units"]), Decimal("2.1"))
        self.assertEqual(Decimal(result["auto_total_units"]), Decimal("3.35"))
        self.assertEqual(Decimal(result["auto_entry_units"]), Decimal("3.5"))
        self.assertEqual(Decimal(result["auto_expected_glucose_mgdl"]), Decimal("94"))
        self.assertNotIn("auto_entry_units", dosing.suggest("20", settings, entries, [], self.now))

    def test_auto_factor_cautious_target_and_carbs_only_variants(self):
        entries = [{"at": self.now, "sgv": 150}]
        result = dosing.suggest("20", self.settings, entries, [], self.now, auto_units_per_ke=Decimal("1.05"))
        # 2.1 + (150 − 140) / 40 = 2.35 → 2.5 IE; 150 + (2.1 − 2.5) × 40 = 134
        self.assertEqual(Decimal(result["auto_cautious_total_units"]), Decimal("2.35"))
        self.assertEqual(Decimal(result["auto_cautious_entry_units"]), Decimal("2.5"))
        self.assertEqual(Decimal(result["auto_cautious_expected_glucose_mgdl"]), Decimal("134"))
        # Carbs only: 2.1 → 2 IE, no correction of the current 150 mg/dL.
        self.assertEqual(Decimal(result["auto_carbs_total_units"]), Decimal("2.1"))
        self.assertEqual(Decimal(result["auto_carbs_entry_units"]), Decimal("2"))
        self.assertEqual(Decimal(result["auto_carbs_expected_glucose_mgdl"]), Decimal("154"))
        self.assertEqual(Decimal(result["carbs_entry_units"]), Decimal("3"))
        # Sport still counts in the carbs-only dose: 2.1 − 40 / 40 = 1.1 → 1 IE.
        sport = dosing.suggest(
            "20", self.settings, entries, [], self.now, activity_change="-40", auto_units_per_ke=Decimal("1.05")
        )
        self.assertEqual(Decimal(sport["auto_carbs_entry_units"]), Decimal("1"))
        self.assertEqual(Decimal(sport["auto_carbs_expected_glucose_mgdl"]), Decimal("154"))
        # Without a fresh CGM value only the carbs-only dose remains.
        stale = dosing.suggest("20", self.settings, [], [], self.now, auto_units_per_ke=Decimal("1.05"))
        self.assertEqual(Decimal(stale["auto_carbs_entry_units"]), Decimal("2"))
        self.assertNotIn("auto_carbs_expected_glucose_mgdl", stale)
        self.assertNotIn("auto_cautious_entry_units", stale)

    def test_stale_glucose_has_no_correction(self):
        entries = [{"at": self.now - timedelta(minutes=16), "sgv": 150}]
        result = dosing.suggest("20", self.settings, entries, [], self.now)
        self.assertIn("carb_units", result)
        self.assertNotIn("total_units", result)
        self.assertNotIn("cautious_total_units", result)
        self.assertFalse(result["glucose_fresh"])
        self.assertNotIn("expected_glucose_mgdl", result)

    def test_missing_nightscout_target_does_not_block_local_target(self):
        settings = {**self.settings, "target_schedule": []}
        result = dosing.suggest("10", settings, [{"at": self.now, "sgv": 135}], [], self.now)
        self.assertEqual(result["glucose_mgdl"], "135")
        self.assertIn("total_units", result)


class ProfileTargetTests(unittest.TestCase):
    def test_nightscout_targets_are_normalized_to_mgdl(self):
        profile = {
            "_id": "p1",
            "startDate": "2026-09-01T00:00:00Z",
            "defaultProfile": "Default",
            "store": {
                "Default": {
                    "timezone": "Europe/Berlin",
                    "units": "mmol/L",
                    "sens": [{"time": "00:00", "value": 2.5}],
                    "carbratio": [{"time": "00:00", "value": 10}],
                    "target_low": [{"time": "00:00", "value": 5}],
                    "target_high": [{"time": "00:00", "value": 6}],
                }
            },
        }
        with patch.object(nightscout, "fetch_current_profile", return_value=profile):
            target = nightscout.fetch_profiles()[0]["target_schedule"][0]
        self.assertEqual(Decimal(target["low_mgdl"]), Decimal("90.0910"))
        self.assertEqual(Decimal(target["high_mgdl"]), Decimal("108.1092"))


class MealClassificationTests(unittest.TestCase):
    def test_configurable_cutoffs_classify_unlinked_nightscout_meals(self):
        at = datetime(2026, 9, 24, 9, 30, tzinfo=UTC)  # 11:30 in Berlin
        treatments = [{"id": "meal-1", "at": at, "eventType": "Meal Bolus", "carbs": 30, "insulin": 0, "notes": ""}]
        settings = {"breakfast_end_minute": 720, "lunch_end_minute": 1080}
        meals = episodes.meals_for_day(treatments, "2026-09-24", "Europe/Berlin", settings)
        self.assertEqual(meals[0]["meal"], "breakfast")
        settings["breakfast_end_minute"] = 660
        meals = episodes.meals_for_day(treatments, "2026-09-24", "Europe/Berlin", settings)
        self.assertEqual(meals[0]["meal"], "lunch")

    def test_each_meal_kind_counts_once_a_day(self):
        # 13.10.: breakfast 07:20 with a snack, then 10:53 (still breakfast by clock, but 3.5 h later
        # and after the window) and the 12:20 snack saved for it. Times are Berlin summer time.
        def at(hour, minute):
            return datetime(2026, 10, 13, hour - 2, minute, tzinfo=UTC)

        def diary(item_id, moment, event_type, carbs, insulin, extra=""):
            return {
                "id": item_id,
                "at": moment,
                "eventType": event_type,
                "carbs": carbs,
                "insulin": insulin,
                "notes": f"{extra} [DAE:{item_id:0>36}]".strip(),
            }

        treatments = [
            diary("1", at(7, 20), "Meal Bolus", 80, 7),
            diary("2", at(8, 55), "Carb Correction", 10, 0, "[DA2:snack]"),
            diary("3", at(10, 53), "Meal Bolus", 10, 1.5),
            diary("4", at(12, 20), "Snack Bolus", 100, 7, "[DA2:snack]"),
            diary("5", at(15, 45), "Meal Bolus", 7, 0),
            diary("6", at(16, 0), "Meal Bolus", 20, 2, "[DA2:meal]"),
        ]
        settings = {"timezone": "Europe/Berlin"}
        episodes.group_diary_followups(treatments, settings)
        meals = episodes.meals_for_day(treatments, "2026-10-13", "Europe/Berlin", settings)
        # The 12:20 entry was stored as snack of 10:53; with 10:53 no main meal it is lunch.
        self.assertEqual([(meal["source_id"], meal["meal"]) for meal in meals], [("1", "breakfast"), ("4", "lunch")])
        free = treatments[2]
        self.assertEqual((free["eventType"], "[DA2:snack]" in free["notes"]), ("Snack Bolus", True))
        taken = episodes.taken_meal(at(10, 53), treatments, settings)
        assert taken is not None
        self.assertEqual(taken["id"], "1")
        self.assertEqual(treatments[1]["notes"].count("[DA2:snack]"), 1)  # breakfast snack stays its snack
        self.assertEqual(treatments[1]["eventType"], "Carb Correction")
        self.assertEqual(treatments[4]["eventType"], "Carb Correction")  # lunch is taken at 15:45
        self.assertEqual(treatments[5]["eventType"], "Snack Bolus")  # own main meal, but lunch is taken


class AuthTests(unittest.TestCase):
    def test_server_refuses_to_start_without_password(self):
        with patch.dict(os.environ, {"APP_PASSWORD": ""}), patch.object(server.db, "init") as init:
            with self.assertRaisesRegex(SystemExit, "APP_PASSWORD"):
                server.main()
            init.assert_not_called()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.old_path = db.DB_PATH
        db.DB_PATH = Path(self.temp.name) / "app.sqlite3"
        db.init()
        auth.reset_failures()

    def tearDown(self):
        db.DB_PATH = self.old_path
        auth.reset_failures()
        self.temp.cleanup()

    def test_browser_session_survives_calls_and_ends_with_password_change(self):
        with patch.dict(os.environ, {"APP_PASSWORD": "private-pass"}):
            cookie = auth.cookie_header(auth.new_session())
            self.assertTrue(auth.authorized(cookie))
            self.assertTrue(auth.authorized(cookie))
            self.assertIn("HttpOnly", cookie)
            self.assertIn("Max-Age=", cookie)
            self.assertFalse(auth.authorized(""))
            self.assertFalse(auth.authorized(auth.cookie_header("guessed-value")))
            with patch.dict(os.environ, {"APP_PASSWORD": "new-pass"}):
                self.assertFalse(auth.authorized(cookie))

    def test_logout_ends_only_that_session_on_the_server(self):
        with patch.dict(os.environ, {"APP_PASSWORD": "private-pass"}):
            phone = auth.cookie_header(auth.new_session())
            laptop = auth.cookie_header(auth.new_session())
            self.assertNotEqual(phone, laptop)
            auth.end_session(phone)
            self.assertFalse(auth.authorized(phone))
            self.assertTrue(auth.authorized(laptop))

    def test_wrong_passwords_are_braked_per_address_and_in_total(self):
        with patch.dict(os.environ, {"APP_PASSWORD": "private-pass"}):
            for _ in range(auth.CLIENT_FAILURES):
                self.assertEqual(auth.check_password("guess", "203.0.113.1"), "wrong")
            # Even the right password waits now, so guessing on cannot find it.
            self.assertEqual(auth.check_password("private-pass", "203.0.113.1"), "wait")
            self.assertGreater(auth.wait_seconds("203.0.113.1"), 0)
            self.assertEqual(auth.check_password("private-pass", "198.51.100.7"), "ok")
            for number in range(auth.TOTAL_FAILURES - auth.CLIENT_FAILURES):
                auth.check_password("guess", f"192.0.2.{number}")
            self.assertEqual(auth.check_password("private-pass", "198.51.100.7"), "wait")

    def test_client_address_is_the_one_the_proxy_added(self):
        self.assertEqual(auth.client_address({"X-Forwarded-For": "1.2.3.4, 203.0.113.9"}, "10.0.0.2"), "203.0.113.9")
        self.assertEqual(auth.client_address({}, "10.0.0.2"), "10.0.0.2")


if __name__ == "__main__":
    unittest.main()


class DayReviewTests(unittest.TestCase):
    """ "Tag durchgehen" lists what is still open on a day: blocked meals (sport counts automatically)."""

    @staticmethod
    def meal(meal_id, factor=None, status="auto", suggested=False, excluded=False):
        from app.services import day_view

        output = {
            "id": meal_id,
            "calculation": {"factor_units_per_ke": factor},
            "sport": {"status": status, "suggested": suggested},
            "excluded": excluded,
        }
        output["review"] = day_view.meal_review(output)
        return output

    def test_open_items_and_counts(self):
        from app.services import day_view

        meals = [
            self.meal("a", factor="1.2", suggested=True),
            self.meal("b", factor="1.0", status="unaffected", suggested=True, excluded=True),
            self.meal("c"),
        ]
        self.assertEqual(meals[0]["review"], {"open": [], "calculated": True, "excludable": True})
        self.assertEqual(meals[1]["review"]["open"], [])
        self.assertEqual(meals[2]["review"], {"open": ["blocked"], "calculated": False, "excludable": False})
        self.assertEqual(day_view.day_review(meals), {"blocked": 1, "calculated": 1, "excluded": 1, "first_open": "c"})
