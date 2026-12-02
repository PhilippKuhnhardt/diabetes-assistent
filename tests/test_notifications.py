import email.message
import io
import json
import os
import tempfile
import unittest
import urllib.error
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import ClassVar
from unittest.mock import patch
from zoneinfo import ZoneInfo

from app import correction_check, glucose_alerts
from app.ingestion import pushover
from app.services import background, notifications
from app.store import db

SETTINGS = {"timezone": "Europe/Berlin", "breakfast_end_minute": 660, "basal_default_units": "17"}
ON = {"basal": True, "split": True}
# 2026-10-09 is CEST (UTC+2): 09:00 UTC is 11:00 local, the default breakfast end.
MEAL_AT = datetime(2026, 10, 9, 10, 30, tzinfo=UTC)
MEAL = {
    "at": MEAL_AT,
    "role": "meal",
    "carbs": "100",
    "insulin": "6",
    "eventType": "Meal Bolus",
    "split": {"units": "4.5", "delay_minutes": 120},
}


class DueReminderTests(unittest.TestCase):
    def test_basal_reminder_from_breakfast_end_while_the_day_has_no_basal(self):
        before = notifications.due_reminders(datetime(2026, 10, 9, 8, 59, tzinfo=UTC), SETTINGS, [], [], ON)
        self.assertEqual(before, [])
        due = notifications.due_reminders(datetime(2026, 10, 9, 9, tzinfo=UTC), SETTINGS, [], [], ON)
        self.assertEqual([item["key"] for item in due], ["basal:2026-10-09"])
        self.assertEqual("Üblich 17 IE", due[0]["message"])
        dose = {"at": datetime(2026, 10, 9, 6, tzinfo=UTC), "units": "17"}
        self.assertEqual(
            notifications.due_reminders(datetime(2026, 10, 9, 9, tzinfo=UTC), SETTINGS, [], [dose], ON), []
        )
        self.assertEqual(
            notifications.due_reminders(
                datetime(2026, 10, 9, 9, tzinfo=UTC), SETTINGS, [], [], {"basal": False, "split": True}
            ),
            [],
        )

    def test_split_reminder_once_the_second_part_is_due_and_not_injected(self):
        now = MEAL_AT + timedelta(minutes=119)
        self.assertEqual(notifications.due_reminders(now, SETTINGS, [MEAL], [{"units": "17"}], ON), [])
        due = notifications.due_reminders(MEAL_AT + timedelta(minutes=120), SETTINGS, [MEAL], [{"units": "17"}], ON)
        self.assertEqual([item["kind"] for item in due], ["split"])
        self.assertEqual(due[0]["key"], "split:2026-10-09T10:30:00+00:00")
        self.assertEqual("4,5 IE zur Mahlzeit um 12:30", due[0]["message"])
        second = {"at": MEAL_AT + timedelta(minutes=121), "insulin": "4", "eventType": "Correction Bolus"}
        self.assertEqual(
            notifications.due_reminders(
                MEAL_AT + timedelta(minutes=125), SETTINGS, [MEAL, second], [{"units": "17"}], ON
            ),
            [],
        )

    def test_split_reminder_follows_the_glucose_course_and_names_the_forecast_amount(self):
        def cgm(minutes, values):
            return [
                {"at": MEAL_AT + timedelta(minutes=minutes - 15 + 5 * step), "sgv": value}
                for step, value in enumerate(values)
            ]

        def due(minutes, values, units=None):
            return notifications.due_reminders(
                MEAL_AT + timedelta(minutes=minutes),
                SETTINGS,
                [MEAL],
                [{"units": "17"}],
                ON,
                cgm(minutes, values),
                units,
            )

        # 75 min after the meal: high and rising fast means the second part now.
        early = due(75, [170, 180, 190, 200], Decimal("5.5"))
        self.assertEqual([item["title"] for item in early], ["2. Split-Teil jetzt: BZ steigt schnell"])
        self.assertEqual(early[0]["message"], "5,5 IE laut Prognose (geplant 4,5) zur Mahlzeit um 12:30")
        self.assertEqual(due(75, [180, 182, 184, 186]), [])
        self.assertEqual(due(50, [170, 180, 190, 200]), [])
        # At the planned time: low or falling waits up to an hour, then it is due anyway.
        self.assertEqual(due(120, [104, 104, 105, 105]), [])
        self.assertEqual(due(130, [150, 145, 140, 135]), [])
        late = due(180, [104, 104, 105, 105], Decimal(0))
        self.assertEqual(late[0]["message"], "Laut Prognose nicht nötig (geplant 4,5) zur Mahlzeit um 12:30")
        self.assertEqual(len(due(120, [140, 141, 142, 143], Decimal(3))), 1)

    def test_glucose_warning_shows_only_the_numbers(self):
        now = datetime(2026, 10, 9, 12, tzinfo=UTC)
        found = [
            {"kind": "low", "at": now + timedelta(minutes=25), "glucose_mgdl": 95, "mgdl": 62},
            {"kind": "high", "at": now + timedelta(minutes=40), "glucose_mgdl": 210, "mgdl": 268},
        ]
        due = notifications.warning_reminders(now, SETTINGS, found, {"low": True, "high": True})
        self.assertEqual(
            [item["message"] for item in due],
            [
                "BZ 95, unter 70 um 14:25 (in 25 min), Tiefstwert 62",
                "BZ 210, über 250 um 14:40 (in 40 min), Höchstwert 268",
            ],
        )
        self.assertEqual(
            [item["key"] for item in due], ["low:2026-10-09T12:00:00+00:00", "high:2026-10-09T12:00:00+00:00"]
        )
        self.assertEqual(
            [item["kind"] for item in notifications.warning_reminders(now, SETTINGS, found, {"high": True})], ["high"]
        )


class CheckTests(unittest.TestCase):
    def setUp(self):
        self.old_path = db.DB_PATH
        self.temp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.temp.name) / "app.sqlite3"
        db.init()
        self.env = patch.dict(os.environ, {"PUSHOVER_APP_TOKEN": "t" * 30, "PUSHOVER_USER_KEY": "u" * 30})
        self.env.start()
        # The local copy as the dose help reads it: the split meal, readings from the test's own `cgm`.
        self.treatments, self.cgm = [MEAL], lambda now: []
        self.snapshot = patch.object(
            notifications.dose_help,
            "snapshot",
            side_effect=lambda payload, now: {
                "now": now,
                "settings": SETTINGS,
                "payload": payload,
                "entries": self.cgm(now),
                "treatments": self.treatments,
                "meal_points": [],
            },
        )
        self.snapshot.start()
        self.settings = patch.object(notifications.config, "get_settings", return_value=(1, SETTINGS))
        self.settings.start()

    def tearDown(self):
        self.settings.stop()
        self.snapshot.stop()
        self.env.stop()
        db.DB_PATH = self.old_path
        self.temp.cleanup()

    def test_each_reminder_is_sent_once_and_a_failed_send_is_retried(self):
        now = MEAL_AT + timedelta(minutes=130)
        with (
            patch.object(pushover, "send", side_effect=pushover.PushoverError("weg")),
            self.assertRaises(pushover.PushoverError),
        ):
            notifications.check(now)
        with patch.object(pushover, "send") as send:
            sent = notifications.check(now)
            self.assertEqual([item["kind"] for item in sent], ["basal", "split"])
            self.assertEqual(send.call_count, 2)
            self.assertEqual(notifications.check(now + timedelta(minutes=5)), [])
            self.assertEqual(send.call_count, 2)
        view = notifications.view()
        self.assertTrue(view["configured"])
        self.assertEqual([row["kind"] for row in view["recent"]], ["basal", "split"])

    def test_warning_pauses_are_stored_per_kind(self):
        self.assertEqual(notifications.view()["pauses"], {"low": 15, "high": 30})
        view = notifications.set_enabled({"kind": "high", "pause_minutes": 45})
        self.assertEqual(view["pauses"], {"low": 15, "high": 45})
        self.assertTrue(view["enabled"]["high"])
        for bad in (
            {"kind": "high", "pause_minutes": -5},
            {"kind": "high", "pause_minutes": 181},
            {"kind": "high", "pause_minutes": "30"},
            {"kind": "basal", "pause_minutes": 10},
        ):
            with self.assertRaises(ValueError):
                notifications.set_enabled(bad)
        with (
            patch.object(notifications.core, "call", wraps=notifications.core.call) as call,
            patch.object(pushover, "send"),
        ):
            notifications.check(MEAL_AT + timedelta(minutes=130))
        self.assertEqual(call.call_args.kwargs["pauses"], {"low": 15, "high": 45})

    def test_switched_off_kinds_and_missing_setup_send_nothing(self):
        for kind in notifications.KINDS:
            notifications.set_enabled({"kind": kind, "enabled": False})
        with patch.object(pushover, "send") as send:
            self.assertEqual(notifications.check(MEAL_AT + timedelta(minutes=130)), [])
            send.assert_not_called()
        self.assertEqual(
            notifications.view()["enabled"],
            {"basal": False, "split": False, "low": False, "high": False, "check": False},
        )
        with self.assertRaises(ValueError):
            notifications.set_enabled({"kind": "other", "enabled": True})
        with patch.dict(os.environ, {"PUSHOVER_APP_TOKEN": ""}):
            self.assertFalse(notifications.view()["configured"])
            with self.assertRaisesRegex(ValueError, "nicht eingerichtet"):
                notifications.send_test({})

    def test_priority_per_kind_is_stored_and_used(self):
        self.assertEqual(notifications.view()["priorities"], {"basal": 1, "split": 1, "low": 1, "high": 1, "check": 1})
        notifications.set_enabled({"kind": "split", "priority": 2})
        notifications.set_enabled({"kind": "basal", "priority": -1})
        view = notifications.view()
        self.assertEqual(view["priorities"], {"basal": -1, "split": 2, "low": 1, "high": 1, "check": 1})
        self.assertTrue(view["enabled"]["split"])
        self.assertEqual([option["value"] for option in view["priority_options"]], [-2, -1, 0, 1, 2])
        for wrong in (3, "1", True, None):
            with self.assertRaises(ValueError):
                notifications.set_enabled({"kind": "low", "priority": wrong})
        with patch.object(pushover, "send") as send:
            notifications.check(MEAL_AT + timedelta(minutes=130))
        self.assertEqual([call.args[2] for call in send.call_args_list], [-1, 2])

    def test_a_glucose_warning_repeats_at_most_once_per_hour(self):
        notifications.set_enabled({"kind": "basal", "enabled": False})
        notifications.set_enabled({"kind": "split", "enabled": False})
        self.treatments = []
        # Falling faster than the model expects: a low warning every round while it lasts.
        self.cgm = lambda now: [
            {"at": now - timedelta(minutes=5 * (6 - step)), "sgv": value}
            for step, value in enumerate([116, 110, 104, 98, 92, 86, 80])
        ]
        with patch.object(pushover, "send") as send:
            for minutes in (0, 5, 55, 61):
                notifications.check(MEAL_AT + timedelta(minutes=minutes))
        self.assertEqual([call.args[0] for call in send.call_args_list], ["Tief droht", "Tief droht"])


class GlucoseAlertTests(unittest.TestCase):
    NOW = datetime(2026, 10, 9, 12, 0, tzinfo=UTC)  # 14:00 in Berlin

    def entries(self, values):
        """Readings every 5 minutes ending at NOW, oldest first."""
        return [
            {"at": self.NOW - timedelta(minutes=5 * (len(values) - 1 - index)), "sgv": value}
            for index, value in enumerate(values)
        ]

    def found(self, doses=(), carbs=()):
        return {
            "doses": [{"at": at, "units": Decimal(units), "mgdl_per_unit": Decimal(35)} for at, units in doses],
            "carbs": [
                {"at": at, "grams": Decimal(grams), "fat": False, "mgdl_per_gram": Decimal("3.5")}
                for at, grams in carbs
            ],
            "surcharges": [],
            "fresh_meals": [],
        }

    def kinds(self, entries, found, now=None):
        return [item["kind"] for item in glucose_alerts.warnings(entries, found, now or self.NOW, "Europe/Berlin")]

    def test_active_insulin_warns_of_a_low_once_bg_falls(self):
        found = self.found(doses=[(self.NOW - timedelta(minutes=20), "4")])
        falling = self.entries([114, 114, 114, 114, 112, 109, 106])
        self.assertEqual(self.kinds(falling, found), ["low"])
        warning = glucose_alerts.warnings(falling, found, self.NOW, "Europe/Berlin")[0]
        self.assertGreater(warning["at"], self.NOW)
        self.assertLessEqual(warning["at"], self.NOW + timedelta(minutes=glucose_alerts.LOW_WITHIN_MINUTES))
        self.assertLess(warning["mgdl"], 70)
        self.assertEqual(self.kinds(falling, self.found()), [])
        # The model alone expects a fall, BG is still flat: no warning yet.
        self.assertEqual(self.kinds(self.entries([106] * 7), found), [])

    def test_falling_faster_than_the_model_warns_of_a_low(self):
        self.assertEqual(self.kinds(self.entries([116, 110, 104, 98, 92, 86, 80]), self.found()), ["low"])
        # Enough carbs still to come hold it back (30 g 40 min ago; 20 g digest too fast in the stomach model).
        self.assertEqual(
            self.kinds(
                self.entries([116, 110, 104, 98, 92, 86, 80]),
                self.found(carbs=[(self.NOW - timedelta(minutes=40), "30")]),
            ),
            [],
        )

    def test_the_low_limit_moves_the_low_warning(self):
        falling = self.entries([116, 110, 104, 98, 92, 86, 80])
        self.assertEqual(self.kinds(falling, self.found()), ["low"])
        # With a low limit of 54 the same fall does not cross it within the warning horizon.
        self.assertEqual(
            [
                item["kind"]
                for item in glucose_alerts.warnings(
                    falling, self.found(), self.NOW, "Europe/Berlin", low_mgdl=Decimal(54)
                )
            ],
            [],
        )

    def test_no_low_warning_right_after_carbs(self):
        falling = self.entries([124, 116, 108, 100, 92, 84, 76])
        just_eaten = self.found(carbs=[(self.NOW - timedelta(minutes=10), "20")])
        self.assertEqual(self.kinds(falling, just_eaten), [])
        # Any carb entry pauses it, also a small one.
        self.assertEqual(self.kinds(falling, self.found(carbs=[(self.NOW - timedelta(minutes=10), "5")])), [])

    def test_low_pause_after_carbs_is_set_in_minutes(self):
        falling = self.entries([124, 116, 108, 100, 92, 84, 76])
        eaten = self.found(carbs=[(self.NOW - timedelta(minutes=20), "20")])
        # Default 15 min: 20 min after eating the warning is back.
        self.assertEqual(self.kinds(falling, eaten), ["low"])
        warned = glucose_alerts.warnings(falling, eaten, self.NOW, "Europe/Berlin", low_pause_minutes=30)
        self.assertEqual(warned, [])

    def test_no_high_warning_right_after_an_injection(self):
        # 22.11. 21:00: BG 199 and rising, 4 IE just given; the forecast still crosses 250 within 30 min.
        rising = self.entries([165, 175, 185, 195, 205, 215, 225])
        carbs = ()
        self.assertEqual(self.kinds(rising, self.found(carbs=carbs)), ["high"])
        injected = self.found(doses=[(self.NOW - timedelta(minutes=5), "1")], carbs=carbs)
        self.assertEqual(self.kinds(rising, injected), [])
        self.assertEqual(
            [
                item["kind"]
                for item in glucose_alerts.warnings(rising, injected, self.NOW, "Europe/Berlin", high_pause_minutes=0)
            ],
            ["high"],
        )
        later = self.found(doses=[(self.NOW - timedelta(minutes=31), "1")], carbs=carbs)
        self.assertEqual(self.kinds(rising, later), ["high"])

    def test_carbs_still_to_come_warn_of_a_high(self):
        found = self.found(carbs=[(self.NOW - timedelta(minutes=10), "60")])
        self.assertEqual(self.kinds(self.entries([240] * 7), found), ["high"])
        self.assertEqual(self.kinds(self.entries([260] * 7), found), [])
        # Below 200 or crossing 250 only after 30 min: no warning yet.
        self.assertEqual(self.kinds(self.entries([195] * 7), found), [])
        self.assertEqual(
            self.kinds(self.entries([205] * 7), self.found(carbs=[(self.NOW - timedelta(minutes=10), "20")])), []
        )

    def test_no_warning_at_night_or_without_a_fresh_reading(self):
        found = self.found(doses=[(self.NOW - timedelta(minutes=20), "4")])
        for hours, expected in (
            (8, ["low"]),
            (9, []),
            (10, []),
            (15, []),
            (16, ["low"]),
        ):  # 22:00, 23:00, 0:00, 5:00, 6:00 local
            moment = self.NOW + timedelta(hours=hours)
            shifted = [
                {**row, "at": row["at"] + timedelta(hours=hours)}
                for row in self.entries([114, 114, 114, 114, 112, 109, 106])
            ]
            self.assertEqual(
                self.kinds(shifted, self.found(doses=[(moment - timedelta(minutes=20), "4")]), moment), expected, hours
            )
        self.assertEqual(
            self.kinds(self.entries([114, 114, 114, 114, 112, 109, 106]), found, self.NOW + timedelta(minutes=11)), []
        )


class CorrectionCheckTests(unittest.TestCase):
    """'BZ prüfen' after a meal."""

    MEAL = datetime(2026, 11, 14, 11, 0, tzinfo=UTC)
    MEAL_ROW: ClassVar[dict] = {"at": MEAL, "role": "meal", "carbs": "80", "insulin": "6", "eventType": "Meal Bolus"}

    def entries(self, now, values):
        return [
            {"at": now - timedelta(minutes=5 * (len(values) - 1 - index)), "sgv": value}
            for index, value in enumerate(values)
        ]

    def found(self, doses=()):
        return {
            "doses": [{"at": at, "units": Decimal(units), "mgdl_per_unit": Decimal(35)} for at, units in doses],
            "carbs": [],
            "surcharges": [],
            "fresh_meals": [],
        }

    def due(self, minutes, values, treatments=None, found=None):
        now = self.MEAL + timedelta(minutes=minutes)
        rows = treatments if treatments is not None else [self.MEAL_ROW]
        return correction_check.due(self.entries(now, values), found or self.found(), rows, now)

    def test_high_and_not_falling_two_hours_after_a_meal(self):
        hit = self.due(150, [190, 192, 195, 198, 200, 203, 205])
        self.assertEqual(
            (hit["glucose_mgdl"], hit["rise_mgdl"], hit["end_mgdl"]), (Decimal(205), Decimal(15), Decimal(205))
        )
        self.assertEqual(hit["meal_at"], self.MEAL)
        self.assertIsNotNone(self.due(150, [200] * 7))  # flat counts
        self.assertIsNotNone(self.due(150, [215, 212, 210, 208, 206, 204, 200]))  # falling counts from 2 h on
        self.assertIsNone(self.due(150, [150] * 7))  # below 160
        self.assertIsNone(self.due(80, [250] * 7))  # too early
        self.assertIsNone(self.due(460, [250] * 7))  # too late

    def test_before_two_hours_only_from_180_and_rising_or_from_200(self):
        self.assertIsNone(self.due(100, [195] * 7))
        self.assertIsNotNone(self.due(100, [200] * 7))
        self.assertIsNotNone(self.due(100, [266, 259, 249, 240, 238, 236, 234]))  # 15.11.: high, falling slowly
        self.assertIsNone(self.due(100, [168, 169, 170, 171, 172, 173, 174]))  # below 180
        self.assertIsNotNone(self.due(100, [180, 183, 186, 189, 192, 195, 198]))

    def test_insulin_still_acting_or_given_recently_or_an_open_split_plan_holds_it(self):
        dose_at = self.MEAL + timedelta(minutes=100)
        dosed = [self.MEAL_ROW, {"at": dose_at, "insulin": "3", "eventType": "Correction Bolus"}]
        self.assertIsNone(self.due(150, [205] * 7, dosed))
        # Older dose: allowed, but the insulin still acting lowers the forecast end below 160.
        old = [
            self.MEAL_ROW,
            {"at": self.MEAL + timedelta(minutes=50), "insulin": "3", "eventType": "Correction Bolus"},
        ]
        self.assertIsNone(self.due(150, [205] * 7, old, self.found([(self.MEAL + timedelta(minutes=50), "3")])))
        split = [{**self.MEAL_ROW, "split": {"units": "3", "delay_minutes": 120}}]
        self.assertIsNone(self.due(150, [205] * 7, split))

    def test_message_names_the_dose_helps_correction(self):
        now = self.MEAL + timedelta(minutes=150)
        hit = {
            "meal_at": self.MEAL,
            "glucose_mgdl": Decimal(205),
            "rise_mgdl": Decimal(15),
            "end_mgdl": Decimal("231.4"),
        }
        due = notifications.correction_reminder(
            now, SETTINGS, hit, {"normal": Decimal("2.5"), "cautious": Decimal("1.5")}
        )
        self.assertEqual(due["title"], "BZ prüfen")
        self.assertEqual(due["key"], "check:2026-11-14T13:30:00+00:00")
        self.assertEqual(
            due["message"],
            "BZ 205 (+15 in 30 min), Prognose Ende 231, Mahlzeit um 12:00. Korrektur 2,5 IE (vorsichtig 1,5 IE)",
        )
        scaled = notifications.correction_reminder(
            now,
            SETTINGS,
            hit,
            {
                "normal": Decimal("3"),
                "cautious": Decimal("2"),
                "fast": Decimal("2"),
                "slow": Decimal("4"),
                "tempo": "fast",
            },
        )
        self.assertTrue(scaled["message"].endswith("Korrektur 3 IE (wenig 2 · viel 4 IE, eher wenig)"))
        none = notifications.correction_reminder(now, SETTINGS, hit, {"normal": Decimal(0), "cautious": Decimal(0)})
        self.assertTrue(none["message"].endswith("Laut Dosishilfe keine Korrektur nötig"))
        bare = notifications.correction_reminder(now, SETTINGS, hit, None)
        self.assertTrue(bare["message"].endswith("Mahlzeit um 12:00"))


class PushoverTests(unittest.TestCase):
    def test_send_posts_the_message_and_reports_rejections_without_secrets(self):
        env = {
            "PUSHOVER_APP_TOKEN": "token-secret",
            "PUSHOVER_USER_KEY": "user-secret",
            "APP_PUBLIC_URL": "https://aps.example.org",
        }
        with patch.dict(os.environ, env), patch("urllib.request.urlopen") as urlopen:
            urlopen.return_value.__enter__.return_value.read.return_value = b'{"status":1}'
            pushover.send("Titel", "Text")
            body = urlopen.call_args.args[0].data.decode()
            self.assertIn("priority=1", body)
            self.assertIn("url=https%3A%2F%2Faps.example.org", body)
            self.assertNotIn("retry=", body)
            pushover.send("Titel", "Text", 2)
            body = urlopen.call_args.args[0].data.decode()
            self.assertIn("priority=2", body)
            self.assertIn("retry=60", body)
            self.assertIn("expire=1800", body)
            error = urllib.error.HTTPError(
                pushover.API_URL,
                400,
                "Bad",
                email.message.Message(),
                io.BytesIO(json.dumps({"errors": ["user key is invalid"]}).encode()),
            )
            urlopen.side_effect = error
            with self.assertRaises(pushover.PushoverError) as raised:
                pushover.send("Titel", "Text")
            self.assertIn("user key is invalid", str(raised.exception))
            self.assertNotIn("secret", str(raised.exception))


class BackgroundTests(unittest.TestCase):
    def test_reminders_wait_for_a_successful_sync_of_today(self):
        today = datetime.now(ZoneInfo("Europe/Berlin")).date()
        status = {"sync_error": None, "basal_sync_error": None}
        with (
            patch.object(background.nightscout, "is_configured", return_value=True),
            patch.object(background.config, "get_settings", return_value=(1, SETTINGS)),
            patch.object(background, "_precompute", return_value=False),
            patch.object(background.pushover, "heartbeat") as heartbeat,
            patch.object(background.notifications, "check", return_value=[]) as check,
        ):
            with patch.object(
                background.sync,
                "sync_day",
                side_effect=lambda day: {**status, "sync_error": "kaputt"} if day == today.isoformat() else status,
            ):
                background.run_once()
            check.assert_not_called()
            heartbeat.assert_not_called()
            with patch.object(background.sync, "sync_day", return_value=status):
                background.run_once()
            check.assert_called_once()
            heartbeat.assert_called_once()


if __name__ == "__main__":
    unittest.main()
