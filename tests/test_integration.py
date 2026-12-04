import contextlib
import gzip
import json
import os
import re
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar
from unittest.mock import patch
from zoneinfo import ZoneInfo

from app import auth, episodes, forecast, fpe
from app.analysis.night import night_analysis
from app.common import local_day_range, parse_instant, unit_text
from app.ingestion import nightscout
from app.server import Handler
from app.services import day_view
from app.store import config, db, marks, mirror
from tests.rules import dosing, on_board

# The page as the server serves it (built by `pnpm build`).
DIST = Path(__file__).resolve().parent.parent / "dist"
MEAL_AT = "2026-09-23T10:00:00Z"


def automatik(units_per_ke: Decimal, count: int, surcharge_mgdl: Decimal = Decimal(40)):
    """Meal factors from which the Automatik suggests units_per_ke for every meal kind and day type: `count`
    equal meals of 40 g (the full surcharge size) at Σ[g × KF] = 4000 on the days before today, so with the
    surcharge method their factor without the surcharge is units_per_ke as well. The dose help runs in the
    Rust core, so a test sets its inputs rather than patching a Python function."""

    def points(day, lookback, *args, **kwargs):
        rows = []
        for kind, day_type in (
            ("breakfast", None),
            ("breakfast", "work"),
            ("breakfast", "free"),
            ("lunch", None),
            ("dinner", None),
        ):
            for age in range(1, count + 1):
                at = datetime.combine(day - timedelta(days=age), datetime.min.time(), tzinfo=UTC)
                rows.append(
                    {
                        "id": f"{kind}-{day_type}-{age}",
                        "day": day - timedelta(days=age),
                        "real_day": day - timedelta(days=age),
                        "at": at + timedelta(hours=12),
                        "key": (kind, day_type),
                        "day_type": day_type,
                        "value": units_per_ke + 10 * surcharge_mgdl / Decimal(4000),
                        "end_glucose": None,
                        "carbs_isf": Decimal(4000),
                        "carbs_g": Decimal(40),
                        "fat": False,
                        "surcharge_mgdl": None,
                        "place_id": None,
                        "own_place": False,
                    }
                )
        return rows

    return patch("app.services.factors.meal_points", side_effect=points)


@contextlib.contextmanager
def fake_days(**day_payload):
    """Patch the stored diary days with fakes. Stored analysis pages are keyed by day
    fingerprints, so the fakes get their own fingerprint (still following local marks)."""
    token = uuid.uuid4().hex
    real = day_view.day_fingerprint
    if isinstance(day_payload.get("return_value"), dict):
        # Like the real mirror, a day holds only the readings and treatments inside its own range
        # (local midnight − 10 h until 13:00 the next day), so "now" must join days to look back.
        payload = day_payload.pop("return_value")
        day_payload["side_effect"] = lambda day, *args, **kwargs: _within_day(payload, day)
    with (
        patch("app.services.day_view.day_payload", **day_payload) as mock,
        patch("app.services.day_view.day_fingerprint", side_effect=lambda day: token + real(day)),
    ):
        yield mock


def _within_day(payload: dict, day: str) -> dict:
    start, end = local_day_range(day, "Europe/Berlin")

    def inside(rows):
        return [row for row in rows if start <= parse_instant(row["at"]) < end]

    return {**payload, **{key: inside(payload[key]) for key in ("entries", "treatments") if key in payload}}


def then_empty(payloads):
    """day_payload stand-in: the given days first, then empty days."""
    remaining = iter(payloads)
    return lambda *args, **kwargs: next(remaining, {"meals": []})


class FakeNightscout(BaseHTTPRequestHandler):
    treatments: ClassVar[list] = []
    profile: ClassVar[dict] = {
        "_id": "current-profile",
        "startDate": "2026-01-01T00:00:00.000Z",
        "defaultProfile": "Default",
        "store": {
            "Default": {
                "timezone": "Europe/Berlin",
                "units": "mg/dl",
                "sens": [
                    {"time": "00:00", "timeAsSeconds": 0, "value": 50},
                    {"time": "12:00", "timeAsSeconds": 43200, "value": 45},
                ],
                "carbratio": [
                    {"time": "00:00", "timeAsSeconds": 0, "value": 10},
                    {"time": "12:00", "timeAsSeconds": 43200, "value": 20},
                ],
            }
        },
    }
    entries: ClassVar[list] = [
        {"_id": "glucose-start", "date": 1790157600000, "type": "sgv", "sgv": 100},
        {"_id": "glucose-end", "date": 1790168400000, "type": "sgv", "sgv": 120},
    ]

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        assert urllib.parse.parse_qs(parsed.query)["token"] == ["test-raw-token"]
        if parsed.path.endswith("/entries/sgv.json"):
            value = self.entries
        elif parsed.path.endswith("/treatments.json"):
            value = self.treatments
        elif parsed.path.endswith("/profile/current"):
            value = self.profile
        else:
            self.send_error(404)
            return
        raw = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        assert urllib.parse.parse_qs(parsed.query)["token"] == ["test-raw-token"]
        value = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        for item in value:
            item["_id"] = "ns-" + str(len(self.treatments) + 1)
            self.treatments.append(item)
        raw = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        assert urllib.parse.parse_qs(parsed.query)["token"] == ["test-raw-token"]
        value = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if parsed.path.rstrip("/") == "/api/v1/treatments":
            record_id = value.get("_id")
            for index, existing in enumerate(self.treatments):
                if existing.get("_id") == record_id:
                    self.treatments[index] = value
                    break
            else:
                self.send_error(404)
                return
            raw = json.dumps(value).encode()
        elif parsed.path.rstrip("/") == "/api/v1/profile":
            self.__class__.profile = value
            raw = json.dumps(self.profile).encode()
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        assert urllib.parse.parse_qs(parsed.query)["token"] == ["test-raw-token"]
        record_id = parsed.path.rsplit("/", 1)[-1]
        before = len(self.treatments)
        self.treatments[:] = [item for item in self.treatments if item.get("_id") != record_id]
        if len(self.treatments) == before:
            self.send_error(404)
            return
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()


INITIAL_PROFILE = json.loads(json.dumps(FakeNightscout.profile))


class ServerTestCase(unittest.TestCase):
    """Starts the app against the fake Nightscout for each test; `request` calls its API."""

    def setUp(self):
        self.old_env = dict(os.environ)
        self.old_db = db.DB_PATH
        self.temp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.temp.name) / "app.sqlite3"
        db.init()
        FakeNightscout.treatments = []
        FakeNightscout.profile = json.loads(json.dumps(INITIAL_PROFILE))
        FakeNightscout.entries = [
            {"_id": "glucose-start", "date": 1790157600000, "type": "sgv", "sgv": 100},
            {"_id": "glucose-end", "date": 1790168400000, "type": "sgv", "sgv": 120},
            {
                "_id": "glucose-extended",
                "date": int(datetime(2026, 9, 23, 15, 30, tzinfo=UTC).timestamp() * 1000),
                "type": "sgv",
                "sgv": 120,
            },
            {
                "_id": "glucose-snack-end",
                "date": int(datetime(2026, 9, 23, 14, tzinfo=UTC).timestamp() * 1000),
                "type": "sgv",
                "sgv": 120,
            },
        ]
        self.fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeNightscout)
        threading.Thread(target=self.fake.serve_forever, daemon=True).start()
        os.environ.update(
            {
                "NIGHTSCOUT_URL": f"http://127.0.0.1:{self.fake.server_port}",
                "NIGHTSCOUT_AUTH_MODE": "token",
                "NIGHTSCOUT_CREDENTIAL": "test-raw-token",
                "APP_PASSWORD": "",
            }
        )
        self.app = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.app.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.app.server_port}"
        self.request(
            "/api/settings",
            method="POST",
            body={
                "isf_schedule": [{"start_minute": 0, "mgdl_per_unit": 50}],
                "peak_minutes": 60,
                "duration_minutes": 180,
                "window_minutes": 180,
                "day_types": True,
            },
        )

    def tearDown(self):
        self.app.shutdown()
        self.fake.shutdown()
        self.app.server_close()
        self.fake.server_close()
        db.DB_PATH = self.old_db
        os.environ.clear()
        os.environ.update(self.old_env)
        self.temp.cleanup()

    def request(self, path, method="GET", body=None):
        raw = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if raw is not None else {}
        req = urllib.request.Request(self.base + path, data=raw, headers=headers, method=method)
        with urllib.request.urlopen(req) as response:
            return json.loads(response.read())


class IntegrationTests(ServerTestCase):
    def test_home_screen_icon_and_manifest_are_public(self):
        os.environ["APP_PASSWORD"] = "secret-test-password"
        for path, kind in (
            ("/apple-touch-icon.png", "image/png"),
            ("/icon-192.png", "image/png"),
            ("/icon-512.png", "image/png"),
            ("/icon-maskable-512.png", "image/png"),
            ("/manifest.webmanifest", "application/manifest+json"),
        ):
            with urllib.request.urlopen(self.base + path) as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(response.headers["Content-Type"], kind)
                data = response.read()
            if kind == "image/png":
                self.assertTrue(data.startswith(b"\x89PNG"))
        manifest = json.loads((DIST / "manifest.webmanifest").read_text())
        for entry in manifest["icons"]:
            with urllib.request.urlopen(self.base + entry["src"]) as response:
                self.assertEqual(response.status, 200)
        # The page's code (Vite's hashed bundle) needs the login.
        bundle = re.search(r'src="(/assets/[^"]+\.js)"', (DIST / "index.html").read_text())
        assert bundle is not None
        with urllib.request.urlopen(self.base + bundle.group(1)) as response:
            self.assertTrue(response.url.endswith("/login"))

    def test_static_files_revalidate_and_compress(self):
        # Code is cached by the browser and revalidated (ETag, 304); data is never cached.
        req = urllib.request.Request(self.base + "/base.css", headers={"Accept-Encoding": "gzip"})
        with urllib.request.urlopen(req) as response:
            self.assertEqual(response.headers["Cache-Control"], "no-cache")
            self.assertEqual(response.headers["Content-Encoding"], "gzip")
            etag = response.headers["ETag"]
            body = gzip.decompress(response.read())
        self.assertEqual(body, (DIST / "base.css").read_bytes())
        req = urllib.request.Request(
            self.base + "/base.css", headers={"Accept-Encoding": "gzip", "If-None-Match": etag}
        )
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(req)
        self.assertEqual(caught.exception.code, 304)
        with urllib.request.urlopen(self.base + "/base.css") as response:
            self.assertIsNone(response.headers["Content-Encoding"])
            self.assertNotEqual(response.headers["ETag"], etag)
        with urllib.request.urlopen(
            urllib.request.Request(self.base + "/api/settings", headers={"Accept-Encoding": "gzip"})
        ) as response:
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            self.assertEqual(response.headers["Content-Encoding"], "gzip")
            self.assertIsInstance(json.loads(gzip.decompress(response.read())), dict)

    def test_login_session_ends_on_logout(self):
        os.environ["APP_PASSWORD"] = "secret-test-password"
        auth.reset_failures()
        no_redirect = urllib.request.build_opener(
            type("NoRedirect", (urllib.request.HTTPRedirectHandler,), {"redirect_request": lambda *args: None})
        )

        def call(path, method="GET", data=None, cookie=""):
            req = urllib.request.Request(
                self.base + path,
                method=method,
                headers={"Cookie": cookie},
                data=urllib.parse.urlencode(data).encode() if data is not None else None,
            )
            try:
                with no_redirect.open(req) as response:
                    return response.status, response.headers
            except urllib.error.HTTPError as error:
                with error:
                    return error.code, error.headers

        status, headers = call("/login", "POST", {"password": "wrong"})
        self.assertEqual(headers["Location"], "/login?error=1")
        status, headers = call("/login", "POST", {"password": "secret-test-password"})
        self.assertEqual(status, 303)
        cookie = headers["Set-Cookie"].split(";")[0]
        self.assertEqual(call("/api/places", cookie=cookie)[0], 200)
        self.assertEqual(call("/logout", "POST", {}, cookie=cookie)[0], 303)
        # The old cookie no longer works, even if a copy of it is kept.
        self.assertEqual(call("/api/places", cookie=cookie)[0], 401)
        for _ in range(auth.CLIENT_FAILURES):
            call("/login", "POST", {"password": "wrong"})
        self.assertEqual(
            call("/login", "POST", {"password": "secret-test-password"})[1]["Location"], "/login?error=wait"
        )
        auth.reset_failures()

    def test_current_glucose_endpoint_uses_live_nightscout_values(self):
        now = datetime.now(UTC)
        FakeNightscout.profile["store"]["Default"]["target_low"] = [{"time": "00:00", "value": 100}]
        FakeNightscout.profile["store"]["Default"]["target_high"] = [{"time": "00:00", "value": 160}]
        self.request("/api/profile/sync", method="POST", body={})
        FakeNightscout.entries = [
            {"_id": "prior", "date": int((now - timedelta(minutes=12)).timestamp() * 1000), "type": "sgv", "sgv": 120},
            {"_id": "latest", "date": int((now - timedelta(minutes=2)).timestamp() * 1000), "type": "sgv", "sgv": 130},
        ]
        result = self.request("/api/glucose/current")
        self.assertEqual(result["status"], "in_range")
        self.assertEqual(Decimal(result["glucose_mgdl"]), Decimal(130))
        self.assertEqual(Decimal(result["trend_delta_mgdl"]), Decimal(15))
        self.assertEqual(result["trend_direction"], "up")
        self.assertTrue(result["fresh"])

    def test_local_dose_target_is_saved_without_changing_nightscout_profile(self):
        initial = self.request("/api/settings")
        self.assertEqual(Decimal(str(initial["settings"]["dose_target_mgdl"])), Decimal(100))
        profile_before = json.loads(json.dumps(FakeNightscout.profile))
        updated = self.request("/api/settings", method="POST", body={"dose_target_mgdl": "115"})
        self.assertEqual(Decimal(updated["settings"]["dose_target_mgdl"]), Decimal(115))
        self.assertEqual(FakeNightscout.profile, profile_before)
        self.assertEqual(Decimal(self.request("/api/settings")["settings"]["dose_target_mgdl"]), Decimal(115))
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/settings", method="POST", body={"dose_target_mgdl": "NaN"})
        self.assertEqual(error.exception.code, 400)
        error.exception.close()
        with self.assertRaises(urllib.error.HTTPError) as high:
            self.request("/api/settings", method="POST", body={"dose_target_mgdl": "141"})
        self.assertEqual(high.exception.code, 400)
        high.exception.close()
        # The lower target was removed (2026-11-26): the field is ignored and not stored.
        ignored = self.request("/api/settings", method="POST", body={"dose_low_target_mgdl": "95"})
        self.assertNotIn("dose_low_target_mgdl", ignored["settings"])

    def test_dose_help_suggestion_can_be_written_once_to_nightscout(self):
        self.request("/api/settings")  # Sync the current Nightscout I:C and KF schedules.
        now = datetime.now(UTC)
        current_day = {
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 150}],
            "treatments": [],
        }
        with fake_days(return_value=current_day):
            suggestion = self.request("/api/dose-help", method="POST", body={"carbs": "20"})
        self.assertEqual(Decimal(suggestion["target_mgdl"]), Decimal(100))
        self.assertEqual(Decimal(suggestion["cautious_target_mgdl"]), Decimal(140))
        self.assertGreater(Decimal(suggestion["entry_units"]), Decimal(suggestion["cautious_entry_units"]))
        event = {
            "kind": "meal",
            "at": now.isoformat(),
            "carbs": suggestion["carbs_g"],
            "insulin": suggestion["entry_units"],
            "event_id": "c19ff4d0-6aa7-4f2e-a17b-73966761c29e",
        }
        self.request("/api/treatment", method="POST", body=event)
        self.request("/api/treatment", method="POST", body=event)
        self.assertEqual(len(FakeNightscout.treatments), 1)
        self.assertEqual(Decimal(str(FakeNightscout.treatments[0]["insulin"])), Decimal(suggestion["entry_units"]))
        self.assertEqual(Decimal(str(FakeNightscout.treatments[0]["carbs"])), Decimal(20))

    def test_diary_additions_join_one_meal_and_keep_full_carbs_and_doses(self):
        FakeNightscout.entries = [
            {
                "_id": "meal-start",
                "date": int(datetime(2026, 9, 23, 9, 17, tzinfo=UTC).timestamp() * 1000),
                "type": "sgv",
                "sgv": 100,
            },
            {
                "_id": "meal-end",
                "date": int(datetime(2026, 9, 23, 13, 38, tzinfo=UTC).timestamp() * 1000),
                "type": "sgv",
                "sgv": 120,
            },
        ]
        records = [
            ("2026-09-23T09:17:00Z", "10", "0"),
            ("2026-09-23T10:38:00Z", "95", "6"),
            ("2026-09-23T12:03:00Z", "5", "0"),
            ("2026-09-23T12:36:00Z", "17", "0"),
        ]
        for at, carbs, insulin in records:
            self.request(
                "/api/treatment",
                method="POST",
                body={
                    "kind": "meal",
                    "at": at,
                    "carbs": carbs,
                    "insulin": insulin,
                },
            )
        self.assertEqual(
            [item["eventType"] for item in FakeNightscout.treatments],
            ["Meal Bolus", "Snack Bolus", "Carb Correction", "Carb Correction"],
        )
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual(len(day["meals"]), 1)
        self.assertEqual([item["kind"] for item in day["timeline"]], ["meal", "snack", "snack", "snack"])
        self.assertEqual([item["id"] for item in day["meals"][0]["events"]], ["ns-1", "ns-2", "ns-3", "ns-4"])
        self.assertEqual(Decimal(day["meals"][0]["calculation"]["carbs_total"]), Decimal(127))
        self.assertEqual(Decimal(day["meals"][0]["calculation"]["rapid_units_in_window"]), Decimal(6))

    def test_existing_diary_meal_boluses_are_grouped_without_rewriting_nightscout(self):
        FakeNightscout.treatments = [
            {
                "_id": "root",
                "created_at": MEAL_AT,
                "eventType": "Meal Bolus",
                "carbs": 50,
                "insulin": 4,
                "notes": "[DAE:00000000-0000-0000-0000-000000000001]",
            },
            {
                "_id": "more",
                "created_at": "2026-09-23T11:00:00Z",
                "eventType": "Meal Bolus",
                "carbs": 10,
                "insulin": 1,
                "notes": "[DAE:00000000-0000-0000-0000-000000000002]",
            },
        ]
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual(len(day["meals"]), 1)
        self.assertEqual([item["kind"] for item in day["timeline"]], ["meal", "snack"])
        self.assertEqual(Decimal(day["meals"][0]["calculation"]["carbs_total"]), Decimal(60))
        self.assertEqual(FakeNightscout.treatments[1]["eventType"], "Meal Bolus")

    def test_diary_entry_within_two_hours_is_snack_across_meal_kinds(self):
        # 09:33 breakfast, 11:07 after breakfast end (11:00), 12:05 > 2 h later.
        FakeNightscout.treatments = [
            {
                "_id": "root",
                "created_at": "2026-09-23T07:33:00Z",
                "eventType": "Meal Bolus",
                "carbs": 77,
                "insulin": 8.5,
                "notes": "[DAE:00000000-0000-0000-0000-000000000001]",
            },
            {
                "_id": "late",
                "created_at": "2026-09-23T09:07:00Z",
                "eventType": "Meal Bolus",
                "carbs": 10,
                "insulin": 0,
                "notes": "[DAE:00000000-0000-0000-0000-000000000002]",
            },
            {
                "_id": "lunch",
                "created_at": "2026-09-23T10:05:00Z",
                "eventType": "Meal Bolus",
                "carbs": 40,
                "insulin": 3,
                "notes": "[DAE:00000000-0000-0000-0000-000000000003]",
            },
        ]
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual([item["kind"] for item in day["timeline"]], ["meal", "snack", "meal"])
        self.assertEqual([item["meal"] for item in day["meals"]], ["breakfast", "lunch"])
        self.assertEqual(day["timeline"][1]["notes"], "")

    def test_new_entry_can_be_kept_as_main_meal(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T07:33:00Z",
                "carbs": "50",
                "insulin": "4",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T09:07:00Z",
                "carbs": "30",
                "insulin": "2",
                "main_meal": True,
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T09:20:00Z",
                "carbs": "10",
                "insulin": "0",
            },
        )
        self.assertEqual(
            [item["eventType"] for item in FakeNightscout.treatments], ["Meal Bolus", "Meal Bolus", "Carb Correction"]
        )
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual([item["kind"] for item in day["timeline"]], ["meal", "meal", "snack"])
        self.assertEqual(len(day["meals"]), 2)

    def test_meal_without_insulin_and_insulin_without_carbs_are_separate_entries(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "30",
                "insulin": 0,
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "correction",
                "at": "2026-09-23T10:30:00Z",
                "carbs": 0,
                "insulin": "1.5",
            },
        )
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual([item["kind"] for item in day["timeline"]], ["meal", "correction"])
        self.assertEqual(Decimal(str(day["timeline"][0]["insulin"])), Decimal(0))
        self.assertEqual(Decimal(str(day["timeline"][1]["carbs"])), Decimal(0))
        self.assertEqual(len(day["meals"]), 1)
        self.assertEqual(Decimal(str(day["meals"][0]["carbs"])), Decimal(30))

    def test_standalone_carb_and_correction_entries_can_be_edited(self):
        at = "2026-09-23T10:30:00Z"
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "carbs",
                "at": at,
                "carbs": "16",
                "notes": "Saft",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "correction",
                "at": "2026-09-23T11:00:00Z",
                "insulin": "1.5",
            },
        )
        day = self.request("/api/day?date=2026-09-23")
        carb = next(item for item in day["timeline"] if item["kind"] == "carbs")
        self.assertEqual(Decimal(str(carb["carbs"])), Decimal(16))
        self.assertTrue(any(item["kind"] == "correction" for item in day["timeline"]))
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": carb["id"],
                "original_day": "2026-09-23",
                "kind": "snack",
                "at": at,
                "carbs": "20",
                "insulin": "1",
                "notes": "Apfel",
            },
        )
        updated = self.request("/api/day?date=2026-09-23")
        snack = next(item for item in updated["timeline"] if item["id"] == carb["id"])
        self.assertEqual(snack["kind"], "snack")
        self.assertEqual(Decimal(str(snack["carbs"])), Decimal(20))
        self.assertEqual(Decimal(str(snack["insulin"])), Decimal(1))
        self.assertEqual(snack["notes"], "Apfel")

    def test_existing_carbs_change_from_13_to_130_is_visible(self):
        at = "2026-09-23T09:53:00Z"
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": at,
                "carbs": "13",
                "insulin": "1",
            },
        )
        before = self.request("/api/day?date=2026-09-23")
        entry = next(item for item in before["timeline"] if Decimal(str(item["carbs"])) == 13)
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": entry["id"],
                "original_day": "2026-09-23",
                "kind": "meal",
                "at": at,
                "carbs": "130",
                "insulin": "1",
            },
        )
        after = self.request("/api/day?date=2026-09-23")
        saved = next(item for item in after["timeline"] if item["id"] == entry["id"])
        self.assertEqual(Decimal(str(saved["carbs"])), Decimal(130))
        self.assertEqual(len(FakeNightscout.treatments), 1)

    def test_tagged_meal_can_be_updated_without_losing_its_episode(self):
        at = "2026-09-23T09:53:00Z"
        episode_id = "cb529c35-e44b-4fe5-a69b-d2aec69ae7fe"
        # Written by the former episode endpoint ([DA1:…]), which the app still reads.
        FakeNightscout.treatments.append(
            {
                "_id": "ns-1",
                "eventType": "Meal Bolus",
                "created_at": at,
                "carbs": 13,
                "insulin": 1,
                "notes": episodes.tag(episode_id, "lunch", "meal"),
                "enteredBy": "Diabetes Analysis PoC",
            }
        )
        before = self.request("/api/day?date=2026-09-23")
        entry = next(item for item in before["timeline"] if Decimal(str(item["carbs"])) == 13)
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": entry["id"],
                "original_day": "2026-09-23",
                "kind": "meal",
                "at": at,
                "carbs": "130",
                "insulin": "1",
            },
        )
        after = self.request("/api/day?date=2026-09-23")
        saved = next(item for item in after["timeline"] if item["id"] == entry["id"])
        self.assertEqual(Decimal(str(saved["carbs"])), Decimal(130))
        self.assertEqual(after["meals"][0]["id"], episode_id)
        self.assertEqual(len(FakeNightscout.treatments), 1)

    def test_sport_counts_automatically_with_its_share_in_the_meal_window(self):
        meal_at = "2026-09-23T10:00:00Z"
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": meal_at,
                "carbs": "40",
                "insulin": "4",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "exercise",
                "at": "2026-09-23T08:00:00Z",
                "sport_kind": "gym",
                "duration_minutes": 60,
            },
        )
        # Gym ends 09:00 and acts linearly over 5 h; the window 10:00–13:00 holds 3 of those 5 h.
        before = self.request("/api/day?date=2026-09-23")
        meal = before["meals"][0]
        self.assertTrue(meal["sport"]["suggested"])
        self.assertEqual(Decimal(meal["sport"]["suggested_effect_mgdl"]), Decimal(24))
        self.assertEqual(Decimal(meal["calculation"]["sport_effect_mgdl"]), Decimal(24))
        self.assertEqual(meal["review"]["open"], [])
        session = next(item for item in before["timeline"] if item["kind"] == "exercise")
        self.assertEqual((Decimal(session["sport_effect_mgdl"]), session["sport_effect_custom"]), (Decimal(40), False))
        # The user sets the session's own effect in "Tag durchgehen"; the meal follows.
        self.request(
            "/api/analysis/sport-session",
            method="POST",
            body={"id": session["id"], "day": "2026-09-23", "effect_mgdl": "100"},
        )
        after = self.request("/api/day?date=2026-09-23")
        self.assertEqual(Decimal(after["meals"][0]["calculation"]["sport_effect_mgdl"]), Decimal(60))
        session = next(item for item in after["timeline"] if item["kind"] == "exercise")
        self.assertEqual((Decimal(session["sport_effect_mgdl"]), session["sport_effect_custom"]), (Decimal(100), True))
        self.request(
            "/api/analysis/sport-session", method="POST", body={"id": session["id"], "day": "2026-09-23", "reset": True}
        )
        self.assertEqual(
            Decimal(self.request("/api/day?date=2026-09-23")["meals"][0]["calculation"]["sport_effect_mgdl"]),
            Decimal(24),
        )
        # Its own effect duration: over 10 h the window holds 3 of 10 h, so 12 mg/dL.
        self.request(
            "/api/analysis/sport-session",
            method="POST",
            body={"id": session["id"], "day": "2026-09-23", "minutes": 600},
        )
        after = self.request("/api/day?date=2026-09-23")
        self.assertEqual(Decimal(after["meals"][0]["calculation"]["sport_effect_mgdl"]), Decimal(12))
        session = next(item for item in after["timeline"] if item["kind"] == "exercise")
        self.assertEqual(
            (
                session["sport_minutes"],
                session["sport_minutes_default"],
                session["sport_minutes_custom"],
                Decimal(session["sport_effect_mgdl"]),
            ),
            (600, 300, True, Decimal(40)),
        )
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/analysis/sport-session",
                method="POST",
                body={"id": session["id"], "day": "2026-09-23", "minutes": 10},
            )
        self.request(
            "/api/analysis/sport-session",
            method="POST",
            body={"id": session["id"], "day": "2026-09-23", "minutes": None},
        )
        self.assertEqual(
            Decimal(self.request("/api/day?date=2026-09-23")["meals"][0]["calculation"]["sport_effect_mgdl"]),
            Decimal(24),
        )
        # The session shows where its effect lands: 24 in the meal, the rest outside.
        after = self.request("/api/day?date=2026-09-23")
        session = next(item for item in after["timeline"] if item["kind"] == "exercise")
        self.assertEqual(
            [(share["meal_id"], Decimal(share["effect_mgdl"])) for share in session["sport_shares"]],
            [(meal["id"], Decimal(24))],
        )
        self.assertEqual(Decimal(session["sport_rest_mgdl"]), Decimal(16))
        # The effect is set on the session only; the former per-meal value is gone.
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/analysis/sport",
                method="POST",
                body={"meal_id": meal["id"], "day": "2026-09-23", "status": "affected", "effect_mgdl": "35"},
            )
        self.assertEqual(marks.analysis_exclusions(), set())
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/analysis/sport-session",
                method="POST",
                body={"id": "unknown", "day": "2026-09-23", "effect_mgdl": "10"},
            )

    def test_sport_entry_takes_its_own_effect(self):
        self.request("/api/settings")
        body = {"day": "2026-09-23", "mode": "exercise", "sport_kind": "gym", "duration_minutes": 60}
        self.request(
            "/api/entry", method="POST", body={**body, "at": "2026-09-23T08:00:00Z", "sport_effect_mgdl": "-90"}
        )
        self.request(
            "/api/entry", method="POST", body={**body, "at": "2026-09-23T14:00:00Z", "sport_effect_mgdl": "-40"}
        )
        sessions = [item for item in self.request("/api/day?date=2026-09-23")["timeline"] if item["kind"] == "exercise"]
        self.assertEqual(
            [(Decimal(item["sport_effect_mgdl"]), item["sport_effect_custom"]) for item in sessions],
            [(Decimal(90), True), (Decimal(40), False)],
        )
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/entry", method="POST", body={**body, "at": "2026-09-23T16:00:00Z", "sport_effect_mgdl": "x"}
            )

    def test_sport_inside_meal_window_counts_for_that_meal_and_the_next(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T07:00:00Z",
                "carbs": "40",
                "insulin": "4",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "exercise",
                "at": "2026-09-23T08:20:00Z",
                "sport_kind": "gym",
                "duration_minutes": 60,
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T11:00:00Z",
                "carbs": "40",
                "insulin": "4",
            },
        )
        meals = self.request("/api/day?date=2026-09-23")["meals"]
        self.assertEqual([meal["meal"] for meal in meals], ["breakfast", "lunch"])
        # Gym ends 09:20: breakfast (to 10:00) holds 40 of its 300 minutes, lunch (11:00–14:00) 180.
        self.assertEqual(
            [round(Decimal(meal["sport"]["suggested_effect_mgdl"]), 2) for meal in meals],
            [Decimal("5.33"), Decimal(24)],
        )

    def test_sport_after_the_meal_window_is_not_suggested(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T07:00:00Z",
                "carbs": "40",
                "insulin": "4",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "exercise",
                "at": "2026-09-23T10:10:00Z",
                "sport_kind": "gym",
                "duration_minutes": 30,
            },
        )
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertFalse(meal["sport"]["suggested"])

    def test_racing_raises_glucose_and_is_subtracted_from_delta(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": "2026-09-23T10:00:00Z",
                "carbs": "40",
                "insulin": "4",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "exercise",
                "at": "2026-09-23T08:00:00Z",
                "sport_kind": "racing",
                "duration_minutes": 90,
            },
        )
        self.assertIn("[DAS1:racing]", FakeNightscout.treatments[-1]["notes"])
        day = self.request("/api/day?date=2026-09-23")
        racing = next(item for item in day["timeline"] if item["kind"] == "exercise")
        self.assertEqual(racing["sport_kind"], "racing")
        meal = day["meals"][0]
        self.assertEqual(Decimal(meal["sport"]["suggested_effect_mgdl"]), Decimal(-24))
        self.assertEqual(Decimal(meal["calculation"]["sport_effect_mgdl"]), Decimal(-24))
        self.assertEqual(
            Decimal(meal["calculation"]["adjusted_delta_mgdl"]),
            Decimal(meal["calculation"]["delta_mgdl"]) - 24,
        )

    def test_settings_without_racing_get_its_default_and_stay_editable(self):
        _, current = config.get_settings()
        legacy = {**current, "sport_effects_mgdl": {"jogging": 40, "gym": 40, "light_cardio": 20}}
        config.save_settings(legacy)
        effects = self.request("/api/settings")["settings"]["sport_effects_mgdl"]
        self.assertEqual(Decimal(effects["racing"]), Decimal(-40))
        self.request(
            "/api/settings",
            method="POST",
            body={
                "sport_effects_mgdl": {**effects, "racing": "-60"},
            },
        )
        effects = self.request("/api/settings")["settings"]["sport_effects_mgdl"]
        self.assertEqual(Decimal(effects["racing"]), Decimal(-60))
        settings = self.request("/api/settings")["settings"]
        self.assertEqual(settings["sport_durations_minutes"]["gym"], 300)
        self.request(
            "/api/settings",
            method="POST",
            body={"sport_durations_minutes": {**settings["sport_durations_minutes"], "gym": 240}},
        )
        self.assertEqual(self.request("/api/settings")["settings"]["sport_durations_minutes"]["gym"], 240)
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/settings",
                method="POST",
                body={"sport_durations_minutes": {**settings["sport_durations_minutes"], "gym": 10}},
            )

    def test_own_sport_kind_is_recorded_named_and_can_be_hidden(self):
        settings = self.request("/api/settings")["settings"]
        effects = {**settings["sport_effects_mgdl"], "own_1": "60"}
        durations = {**settings["sport_durations_minutes"], "own_1": 240}
        self.request(
            "/api/settings",
            method="POST",
            body={
                "sport_custom": {"own_1": "  Klettern "},
                "sport_effects_mgdl": effects,
                "sport_durations_minutes": durations,
                "sport_hidden": ["racing"],
                "effective_at": "2026-09-01T00:00:00Z",
            },
        )
        settings = self.request("/api/settings")["settings"]
        self.assertEqual((settings["sport_custom"], settings["sport_hidden"]), ({"own_1": "Klettern"}, ["racing"]))
        self.request(
            "/api/treatment",
            method="POST",
            body={"kind": "meal", "at": "2026-09-23T10:00:00Z", "carbs": "40", "insulin": "4"},
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "exercise",
                "at": "2026-09-23T08:00:00Z",
                "sport_kind": "own_1",
                "duration_minutes": 60,
                "notes": "Halle",
            },
        )
        day = self.request("/api/day?date=2026-09-23")
        session = next(item for item in day["timeline"] if item["kind"] == "exercise")
        self.assertEqual((session["sport_kind"], session["notes"]), ("own_1", "Halle"))
        # Ends 09:00 and acts linearly over its own 4 h; the window from 10:00 holds 3 of them: 60 × 3/4.
        self.assertEqual(Decimal(day["meals"][0]["calculation"]["sport_effect_mgdl"]), Decimal(45))
        # A hidden kind is still a valid kind for recorded and new sessions.
        self.request(
            "/api/treatment",
            method="POST",
            body={"kind": "exercise", "at": "2026-09-23T15:00:00Z", "sport_kind": "racing", "duration_minutes": 30},
        )
        for change in (
            {"sport_custom": {"own_1": "Joggen"}},
            {"sport_custom": {"gym": "Kraft"}},
            {"sport_custom": {}},
            {"sport_hidden": ["swimming"]},
        ):
            with self.subTest(change=change), self.assertRaises(urllib.error.HTTPError):
                self.request("/api/settings", method="POST", body=change)

    def test_invalid_settings_name_the_field_in_german(self):
        from app.services import settings as settings_service

        _, current = config.get_settings()
        for change, message in (
            ({"dose_target_mgdl": 150}, "Zielwert der Spritzhilfe muss zwischen 60 und 140 mg/dL liegen"),
            ({"dose_target_mgdl": "viel"}, "Zielwert der Spritzhilfe muss zwischen 60 und 140 mg/dL liegen"),
            ({"timezone": "Mars/Olympus"}, "Unbekannte Zeitzone"),
            ({"low_limit_mgdl": 40}, "Grenze für tief muss zwischen 54 und 90 mg/dL liegen"),
            ({"glucose_unit": "mg"}, "Unbekannte Blutzucker-Einheit"),
            ({"carb_unit": "kg"}, "Unbekannte Einheit für den Insulinfaktor"),
            ({"window_minutes": 90.5}, "Ungültige Zeitparameter"),
            ({"auto_lookback_days": 14}, "Zeitraum der Automatik muss 8, 15 oder 30 Tage sein"),
            ({"basal_default_units": "10.3"}, "Basal-Standard muss zwischen 0 und 100 IE in 0,5er-Schritten liegen"),
            (
                {"dose_cautious_target_mgdl": 80},
                "Vorsichtiger Zielwert muss zwischen dem Zielwert und 250 mg/dL liegen",
            ),
            ({"sport_effects_mgdl": {"gym": 10}}, "Ungültige Sportarten"),
            ({"auto_method": "raten"}, "Unbekannte Methode der Automatik"),
        ):
            with (
                self.subTest(change=change),
                self.assertRaisesRegex(ValueError, "^" + message.replace("(", r"\(").replace(")", r"\)") + "$"),
            ):
                settings_service.validate_settings(change)
        self.assertEqual(config.get_settings()[1], current)

    def test_former_lookbacks_map_to_the_offered_ones(self):
        _, current = config.get_settings()
        for old, new in ((14, 15), (21, 30), (28, 30)):
            config.save_settings({**current, "auto_lookback_days": old})
            self.assertEqual(self.request("/api/settings")["settings"]["auto_lookback_days"], new)
        self.request("/api/settings", method="POST", body={"auto_lookback_days": 8})
        self.assertEqual(self.request("/api/settings")["settings"]["auto_lookback_days"], 8)

    def test_display_units_are_saved_and_change_no_stored_value(self):
        before = self.request("/api/settings")["settings"]
        self.assertEqual((before["glucose_unit"], before["carb_unit"]), ("mgdl", "ke"))
        self.request("/api/settings", method="POST", body={"glucose_unit": "mmol", "carb_unit": "g"})
        after = self.request("/api/settings")["settings"]
        self.assertEqual((after["glucose_unit"], after["carb_unit"]), ("mmol", "g"))
        self.assertEqual(after["dose_target_mgdl"], before["dose_target_mgdl"])

    def test_manual_meal_window_is_persisted_validated_and_resettable(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
            },
        )
        before = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertFalse(before["calculation"]["manual_window"])
        self.assertEqual(before["calculation"]["end"], "2026-09-23T13:00:00+00:00")
        for start, end in (
            ("2026-09-23T12:05:00Z", "2026-09-23T14:00:00Z"),
            ("2026-09-23T10:40:00Z", "2026-09-23T11:00:00Z"),
            ("2026-09-23T07:00:00Z", "2026-09-23T14:00:00Z"),
            ("2026-09-23T10:00:00Z", "2026-09-23T10:10:00Z"),
        ):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request(
                    "/api/analysis/window",
                    method="POST",
                    body={
                        "meal_id": before["id"],
                        "day": "2026-09-23",
                        "start": start,
                        "end": end,
                    },
                )
            self.assertEqual(error.exception.code, 400)
        self.request(
            "/api/analysis/window",
            method="POST",
            body={
                "meal_id": before["id"],
                "day": "2026-09-23",
                "start": MEAL_AT,
                "end": "2026-09-23T14:00:00Z",
            },
        )
        manual = self.request("/api/day?date=2026-09-23")["meals"][0]["calculation"]
        self.assertTrue(manual["manual_window"])
        self.assertEqual(manual["end"], "2026-09-23T14:00:00+00:00")
        self.assertEqual(manual["auto_end"], "2026-09-23T13:00:00+00:00")
        self.assertEqual(manual["end_reason"], "manual")

        # The analysis page counts back from today; pin it so the fixed meal day stays inside 30 days.
        class Today(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime(2026, 9, 30, 12, tzinfo=UTC).astimezone(tz)

        with patch("app.services.summary.datetime", Today):
            summary = self.request("/api/summary?days=30")
        self.assertTrue(
            any(item["manual_window"] for group in summary["groups"].values() for item in group["calculations"])
        )
        self.request(
            "/api/analysis/window",
            method="POST",
            body={
                "meal_id": before["id"],
                "day": "2026-09-23",
                "reset": True,
            },
        )
        reset = self.request("/api/day?date=2026-09-23")["meals"][0]["calculation"]
        self.assertFalse(reset["manual_window"])
        self.assertEqual(reset["end"], "2026-09-23T13:00:00+00:00")
        self.assertEqual(marks.analysis_windows(), {})

    def test_window_check_holds_for_the_checked_window_only(self):
        """ "Passt" in Verlauf: a finished meal's window is checked without
        recalculating the day; a new window takes the check back, saving one in the editor checks it."""
        from app.services import day_view

        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4"}
        )
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertEqual((meal["review"]["checked"], meal["review"]["checkable"]), (False, True))
        with patch("app.services.day_view.compute_day", wraps=day_view.compute_day) as compute:
            result = self.request(
                "/api/analysis/window-check",
                method="POST",
                body={"meal_id": meal["id"], "day": "2026-09-23", "checked": True},
            )
            self.assertEqual(compute.call_count, 0)
        self.assertTrue(result["meals"][0]["review"]["checked"])
        self.assertTrue(result["review"]["done"])
        week = self.request("/api/days/week?date=2026-09-23")
        self.assertEqual(len(week["days"]), 7)
        self.assertTrue(next(row for row in week["days"] if row["day"] == "2026-09-23")["done"])
        # Another window (a later end) is not the checked one.
        marks.set_analysis_window(
            meal["id"],
            parse_instant(meal["window"]["start"]),
            parse_instant(meal["window"]["end"]) + timedelta(minutes=30),
        )
        self.assertFalse(self.request("/api/day?date=2026-09-23")["meals"][0]["review"]["checked"])
        # Saving a window in the editor checks it.
        self.request(
            "/api/analysis/window", method="POST", body={"meal_id": meal["id"], "day": "2026-09-23", "reset": True}
        )
        self.assertTrue(self.request("/api/day?date=2026-09-23")["meals"][0]["review"]["checked"])
        self.request(
            "/api/analysis/window-check",
            method="POST",
            body={"meal_id": meal["id"], "day": "2026-09-23", "checked": False},
        )
        self.assertFalse(self.request("/api/day?date=2026-09-23")["meals"][0]["review"]["checked"])

    def test_day_check_covers_the_meals_and_feeds_the_red_dot(self):
        """Verlauf's day check: "Tag prüfen" checks every meal, and the red dot lists
        finished days since REVIEW_SINCE that are not. Only main meals need a check (reviewing
        is about the factor), so an entry outside the meals never holds a day open."""
        from app.services import day_view

        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4"}
        )
        self.request(
            "/api/treatment", method="POST", body={"kind": "correction", "at": "2026-09-23T20:00:00Z", "insulin": "1"}
        )
        day = self.request("/api/day?date=2026-09-23")
        self.assertFalse(any("checked" in item for item in day["timeline"]))
        self.assertEqual((day["review"]["total"], day["review"]["unchecked"], day["review"]["done"]), (1, 1, False))
        with patch.object(day_view, "REVIEW_SINCE", "2026-09-22"):

            class Today(datetime):
                @classmethod
                def now(cls, tz=None):
                    return datetime(2026, 9, 24, 12, tzinfo=UTC).astimezone(tz)

            with patch("app.services.day_view.datetime", Today):
                self.assertEqual(self.request("/api/review/pending")["days"], ["2026-09-23"])
                result = self.request("/api/review/day", method="POST", body={"day": "2026-09-23", "checked": True})
                self.assertTrue(result["review"]["done"])
                self.assertEqual(self.request("/api/review/pending")["days"], [])
                week = self.request("/api/days/week?date=2026-09-23")
                self.assertTrue(next(row for row in week["days"] if row["day"] == "2026-09-23")["done"])
                # A later correction outside the meal leaves the day checked.
                self.request(
                    "/api/treatment",
                    method="POST",
                    body={"kind": "correction", "at": "2026-09-23T21:00:00Z", "insulin": "1"},
                )
                self.request("/api/day?date=2026-09-23")
                self.assertEqual(self.request("/api/review/pending")["days"], [])
        self.request("/api/review/day", method="POST", body={"day": "2026-09-23", "checked": False})
        self.assertEqual(self.request("/api/day?date=2026-09-23")["review"]["checked"], 0)

    def test_calculated_day_is_stored_and_recalculated_when_an_input_changes(self):
        from app.services import day_view

        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
            },
        )
        first = self.request("/api/day?date=2026-09-23")
        with patch("app.services.day_view.compute_day", wraps=day_view.compute_day) as compute:
            self.assertEqual(
                day_view.with_checks(day_view.day_payload("2026-09-23", refresh=False))["meals"], first["meals"]
            )
            self.assertEqual(compute.call_count, 0)
            meal_id = first["meals"][0]["id"]
            changes = [
                (
                    "/api/analysis/window",
                    {"meal_id": meal_id, "day": "2026-09-23", "start": MEAL_AT, "end": "2026-09-23T14:00:00Z"},
                ),
                ("/api/analysis/day-type", {"day": "2026-09-23", "day_type": "free"}),
                ("/api/settings", {"window_minutes": 170}),
                ("/api/basal", {"at": "2026-09-23T06:00:00Z", "units": "17"}),
            ]
            for path, body in changes:
                with self.subTest(path):
                    calls = compute.call_count
                    self.request(path, method="POST", body=body)
                    day_view.day_payload("2026-09-23", refresh=False)
                    self.assertEqual(compute.call_count, calls + 1)
                    day_view.day_payload("2026-09-23", refresh=False)
                    self.assertEqual(compute.call_count, calls + 1)
            # A fresh Nightscout read without new data keeps the stored day; a new reading does not.
            self.request("/api/day?date=2026-09-23")  # brings the basal note just sent to Nightscout
            calls = compute.call_count
            self.request("/api/day?date=2026-09-23")
            self.assertEqual(compute.call_count, calls)
            FakeNightscout.entries.append(
                {
                    "_id": "glucose-new",
                    "date": int(datetime(2026, 9, 23, 16, tzinfo=UTC).timestamp() * 1000),
                    "type": "sgv",
                    "sgv": 130,
                }
            )
            # A change made elsewhere waits for the background round or "Aktualisieren".
            self.request("/api/day?date=2026-09-23")
            self.assertEqual(compute.call_count, calls)
            self.request("/api/day?date=2026-09-23&refresh=1")
            self.assertEqual(compute.call_count, calls + 1)
            with patch("app.services.day_view.CODE_VERSION", "other code"):
                day_view.day_payload("2026-09-23", refresh=False)
            self.assertEqual(compute.call_count, calls + 2)
        stored = day_view.day_payload("2026-09-23", refresh=False)
        self.assertTrue(stored["meals"][0]["calculation"]["manual_window"])
        self.assertEqual(stored["day_type"], "free")
        self.assertEqual(len(stored["basal"]), 1)

    def test_analysis_page_is_stored_until_a_day_or_an_exclusion_changes(self):
        from app.services import summary

        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
            },
        )
        meal_id = self.request("/api/day?date=2026-09-23")["meals"][0]["id"]

        # The analysis page counts back from today; pin it so the fixed meal day stays inside 30 days.
        class Today(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime(2026, 9, 30, 12, tzinfo=UTC).astimezone(tz)

        with (
            patch("app.services.summary.compute_summary", wraps=summary.compute_summary) as compute,
            patch("app.services.summary.datetime", Today),
        ):
            first = self.request("/api/summary?days=30")
            self.assertEqual(self.request("/api/summary?days=30"), first)
            self.assertEqual(compute.call_count, 1)
            self.request("/api/summary?days=14")
            self.assertEqual(compute.call_count, 2)
            self.request(
                "/api/analysis/exclusion",
                method="POST",
                body={"meal_id": meal_id, "day": "2026-09-23", "excluded": True},
            )
            excluded = self.request("/api/summary?days=30")
            self.assertEqual(compute.call_count, 3)
            self.request("/api/day?date=2026-09-23")  # fresh Nightscout read, nothing new
            self.request("/api/summary?days=30")
            self.assertEqual(compute.call_count, 3)
            FakeNightscout.entries.append(
                {
                    "_id": "glucose-new",
                    "date": int(datetime(2026, 9, 23, 16, tzinfo=UTC).timestamp() * 1000),
                    "type": "sgv",
                    "sgv": 130,
                }
            )
            self.request("/api/day?date=2026-09-23&refresh=1")
            self.request("/api/summary?days=30")
            self.assertEqual(compute.call_count, 4)
        self.assertNotEqual(excluded, first)

    def test_background_round_mirrors_today_and_stores_days_and_analysis_pages(self):
        from app.services import background, summary

        today = datetime.now(ZoneInfo("Europe/Berlin")).date()
        self.assertIsNone(mirror.synced_at(today.isoformat()))
        background._last_inputs = None
        self.assertEqual(background.run_once(), {"errors": {}, "computed": True})
        for day in (today, today - timedelta(days=1)):
            self.assertIsNotNone(mirror.synced_at(day.isoformat()))
        with db.connect() as connection:
            days = connection.execute("SELECT COUNT(*) FROM day_results").fetchone()[0]
            pages = {row[0] for row in connection.execute("SELECT key FROM summary_results")}
        self.assertEqual(days, summary.history_days(30) + 1)
        self.assertEqual(pages, {"1", "3", "7", "14", "30"})
        # Stored results answer the next request without calculating again.
        with (
            patch("app.services.summary.compute_summary") as compute,
            patch("app.services.day_view.compute_day") as compute_day,
        ):
            self.request("/api/summary?days=14")
            compute.assert_not_called()
            compute_day.assert_not_called()
        # The diary page reads what the round mirrored and stored: no Nightscout read, no recalculation.
        with (
            patch("app.ingestion.nightscout.fetch_range") as fetch,
            patch("app.services.day_view.compute_day") as compute_day,
        ):
            self.request("/api/day?date=" + today.isoformat())
            self.request(
                "/api/entry/preview",
                method="POST",
                body={
                    "day": today.isoformat(),
                    "mode": "meal",
                    "carbs": "",
                    "at": datetime.now(UTC).isoformat(),
                },
            )
            fetch.assert_not_called()
            compute_day.assert_not_called()
        # "Aktualisieren" and a write to Nightscout ask Nightscout again.
        with patch("app.ingestion.nightscout.fetch_range", return_value=([], [])) as fetch:
            self.request("/api/day?date=" + today.isoformat() + "&refresh=1")
            self.assertEqual(fetch.call_count, 1)
            with patch.object(nightscout, "_writes", nightscout.write_count() + 1):
                self.request("/api/day?date=" + today.isoformat())
            self.assertEqual(fetch.call_count, 2)
        background.run_once()
        # Without new data a round only syncs and checks reminders; a new reading precomputes again.
        with patch("app.services.background.summary.summary") as page:
            self.assertEqual(background.run_once(), {"errors": {}, "computed": False})
            page.assert_not_called()
            FakeNightscout.entries.append(
                {
                    "_id": "glucose-today",
                    "type": "sgv",
                    "sgv": 110,
                    "date": int(datetime.now(UTC).timestamp() * 1000) - 60000,
                }
            )
            self.assertEqual(background.run_once(), {"errors": {}, "computed": True})
            self.assertEqual(page.call_count, 5)
        with patch.dict(os.environ, {"APP_SYNC_MINUTES": "0"}):
            self.assertIsNone(background.start())
        with patch.dict(os.environ, {"APP_SYNC_MINUTES": "soon"}), self.assertRaises(SystemExit):
            background.interval_minutes()

    def test_blocked_calculation_still_exposes_editable_window(self):
        FakeNightscout.entries = [
            *FakeNightscout.entries[:1],
            {
                "_id": "glucose-1405",
                "date": int(datetime(2026, 9, 23, 14, 5, tzinfo=UTC).timestamp() * 1000),
                "type": "sgv",
                "sgv": 130,
            },
            {
                "_id": "glucose-1355",
                "date": int(datetime(2026, 9, 23, 13, 55, tzinfo=UTC).timestamp() * 1000),
                "type": "sgv",
                "sgv": 130,
            },
        ]
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
            },
        )
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertIn("CGM", meal["calculation"]["reason"])
        self.assertEqual(meal["calculation"]["window_end"], "2026-09-23T13:00:00+00:00")
        self.assertFalse(meal["calculation"]["manual_window"])
        self.request(
            "/api/analysis/window",
            method="POST",
            body={
                "meal_id": meal["id"],
                "day": "2026-09-23",
                "start": MEAL_AT,
                "end": "2026-09-23T14:00:00Z",
            },
        )
        fixed = self.request("/api/day?date=2026-09-23")["meals"][0]["calculation"]
        self.assertIsNotNone(fixed["factor_units_per_ke"])
        self.assertEqual(Decimal(fixed["g3"]), Decimal(130))

    def test_surcharge_method_is_a_setting(self):
        self.assertEqual(self.request("/api/settings")["settings"]["auto_method"], "percentile")
        saved = self.request("/api/settings", method="POST", body={"auto_method": "surcharge"})
        self.assertEqual(saved["settings"]["auto_method"], "surcharge")
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/settings", method="POST", body={"auto_method": "band"})
        self.assertEqual(error.exception.code, 400)
        error.exception.close()
        summary = self.request("/api/summary?days=1")
        self.assertEqual(summary["suggestion_derivation"]["method"], "surcharge")
        self.assertTrue(summary["groups"]["dinner"]["suggestion"]["surcharge"])

    def test_surcharge_amount_is_a_setting(self):
        self.assertEqual(self.request("/api/settings")["settings"]["auto_surcharge_mgdl"], "40")
        saved = self.request(
            "/api/settings", method="POST", body={"auto_method": "surcharge", "auto_surcharge_mgdl": 60}
        )
        self.assertEqual(saved["settings"]["auto_surcharge_mgdl"], "60")
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/settings", method="POST", body={"auto_surcharge_mgdl": 0})
        self.assertEqual(error.exception.code, 400)
        error.exception.close()
        derivation = self.request("/api/summary?days=1")["suggestion_derivation"]
        self.assertEqual((derivation["surcharge_mgdl"], derivation["active_surcharge_mgdl"]), ("60", "60"))
        self.assertEqual(
            [row["key"] for row in derivation["tuning"]], ["percentile", "surcharge", "half_life", "lookback"]
        )
        surcharge = next(row for row in derivation["tuning"] if row["key"] == "surcharge")
        self.assertEqual(surcharge["options"][0]["apply"], {"auto_method": "percentile"})
        self.assertEqual(surcharge["options"][1]["apply"], {"auto_method": "surcharge", "auto_surcharge_mgdl": "20"})

    def test_surcharge_follows_the_stomach_not_the_entry_kind(self):
        self.request("/api/settings")  # Sync the current Nightscout I:C and KF schedules.
        self.request("/api/settings", method="POST", body={"auto_method": "surcharge"})
        now = datetime.now(UTC)
        glucose = [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 150}]

        def earlier(minutes, grams):
            return [
                {
                    "at": (now - timedelta(minutes=minutes)).isoformat(),
                    "eventType": "Meal Bolus",
                    "carbs": grams,
                    "insulin": 2,
                    "notes": "",
                    "id": "m",
                }
            ]

        def ask(treatments, body):
            day = {"entries": glucose, "treatments": treatments}
            with fake_days(return_value=day), automatik(Decimal(1), 5):
                return self.request("/api/dose-help", method="POST", body=body)

        meal = ask([], {"carbs": "20"})
        # 20 g is half of the full-surcharge size (default 40 mg/dL): 20 mg/dL at the current KF.
        isf = Decimal(meal["isf_mgdl_per_unit"])
        expected = Decimal(20) / isf
        self.assertEqual(Decimal(meal["auto_surcharge_units"]), expected)
        # Saved as snack or not, an entry into an empty stomach carries its full share.
        self.assertEqual(Decimal(ask([], {"carbs": "20", "snack": True})["auto_surcharge_units"]), expected)
        # 30 min after 20, 30 or 40 g, another 20 g get the share they add to what is still in the stomach.
        for grams in (20, 30, 40):
            rows = [{"at": now - timedelta(minutes=30), "carbs": grams}]
            before = on_board.stomach_grams(rows, now)
            share = forecast.surcharge_share(before + 20) - forecast.surcharge_share(before)
            self.assertTrue(0 < before < grams)
            result = ask(earlier(30, grams), {"carbs": "20", "snack": True})
            self.assertAlmostEqual(
                float(result.get("auto_surcharge_units") or 0), float(Decimal(40) * share / isf), places=2
            )
        # Once a large meal has left the stomach, the next entry starts afresh.
        later = ask(earlier(360, 80), {"carbs": "20", "snack": True})
        self.assertAlmostEqual(float(later["auto_surcharge_units"]), float(expected), places=2)

    def test_quality_marks_are_stored_in_nightscout_and_shown_per_meal(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
                "notes": "Pizza",
                "carbs_certainty": "known",
                "fat_protein": True,
                "alcohol": True,
                "fast": True,
            },
        )
        notes = FakeNightscout.treatments[0]["notes"]
        self.assertIn("[DAQ:known]", notes)
        self.assertIn("[DAQ:fat]", notes)
        self.assertIn("[DAQ:alcohol]", notes)
        self.assertIn("[DAQ:fast]", notes)
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual(
            day["meals"][0]["quality"], {"carbs_certainty": "known", "fat_protein": True, "alcohol": True, "fast": True}
        )
        entry = next(item for item in day["timeline"] if item["kind"] == "meal")
        self.assertEqual(entry["notes"], "Pizza")
        self.assertEqual(entry["carbs_certainty"], "known")
        self.assertTrue(entry["alcohol"])
        self.assertTrue(entry["fast"])
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": entry["id"],
                "original_day": "2026-09-23",
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
                "notes": "Pizza",
                "carbs_certainty": None,
                "fat_protein": True,
            },
        )
        self.assertNotIn("[DAQ:known]", FakeNightscout.treatments[0]["notes"])
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertEqual(
            meal["quality"], {"carbs_certainty": None, "fat_protein": True, "alcohol": False, "fast": False}
        )
        row = self.request("/api/v1/meals?from=2026-09-23&to=2026-09-23")["rows"][0]
        self.assertEqual(
            (row["carbs_certainty"], row["fat_protein"], row["alcohol"], row["fast"]), (None, True, False, False)
        )

    def test_meal_takes_least_certain_carb_level_and_old_unsure_marks_still_count(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
                "carbs_certainty": "weighed",
            },
        )
        # An older client still sends carbs_unsure; existing [DAQ:unsure] notes keep meaning "unsure".
        later = (datetime.fromisoformat(MEAL_AT) + timedelta(minutes=30)).isoformat()
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "carbs",
                "at": later,
                "carbs": "10",
                "insulin": "0",
                "carbs_unsure": True,
            },
        )
        self.assertIn("[DAQ:unsure]", FakeNightscout.treatments[-1]["notes"])
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertEqual(meal["quality"]["carbs_certainty"], "unsure")
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/treatment",
                method="POST",
                body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4", "carbs_certainty": "maybe"},
            )

    def test_read_api_needs_the_key_and_returns_table_rows_as_json(self):
        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4"}
        )
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        key = "k" * 40
        os.environ["APP_PASSWORD"] = "secret"

        def get(path, token=None, method="GET"):
            headers = {"Authorization": f"Bearer {token}"} if token else {}
            data = b"{}" if method == "POST" else None
            if data:
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(self.base + path, headers=headers, method=method, data=data)
            with urllib.request.urlopen(req) as response:
                return json.loads(response.read())

        def status(path, token=None, method="GET"):
            with self.assertRaises(urllib.error.HTTPError) as error:
                get(path, token, method)
            error.exception.close()
            return error.exception.code

        # Without API_READ_KEY no key opens the API.
        self.assertEqual(status("/api/v1/meals", key), 401)
        os.environ["API_READ_KEY"] = "short"
        self.assertEqual(status("/api/v1/meals", "short"), 401)
        os.environ["API_READ_KEY"] = key
        self.assertEqual(status("/api/v1/meals"), 401)
        self.assertEqual(status("/api/v1/meals", "k" * 39), 401)
        # The key only opens the read API, never the app or writes.
        self.assertEqual(status("/api/settings", key), 401)
        self.assertEqual(status("/api/day?date=2026-09-23", key), 401)
        self.assertEqual(status("/api/settings", key, method="POST"), 401)
        index = get("/api/v1", key)
        self.assertIn("/api/v1/meals", index["endpoints"])
        self.assertEqual(index["first_day"], "2026-09-23")
        meals = get("/api/v1/meals?from=2026-09-22&to=2026-09-24", key)
        self.assertEqual((meals["from"], meals["to"]), ("2026-09-22", "2026-09-24"))
        self.assertEqual(
            [(row["meal_id"], row["day"], row["excluded"]) for row in meals["rows"]],
            [(meal["id"], "2026-09-23", False)],
        )
        self.assertEqual(meals["rows"][0]["factor_ie_per_ke"], meal["calculation"]["factor_units_per_ke"])
        data = get("/api/v1/data?from=2026-09-23&to=2026-09-23", key)
        self.assertEqual(
            sorted(data["tables"]), ["basal", "entries", "meal_records", "meals", "treatments", "window_events"]
        )
        self.assertIn(100, [row["sgv"] for row in data["tables"]["entries"]])
        self.assertEqual([row["eventType"] for row in data["tables"]["treatments"]], ["Meal Bolus"])
        # Neighbouring day payloads overlap; a multi-day range still lists every row once.
        wide = get("/api/v1/data?from=2026-09-22&to=2026-09-24", key)["tables"]
        self.assertEqual([row["eventType"] for row in wide["treatments"]], ["Meal Bolus"])
        stamps = [row["at"] for row in wide["entries"]]
        self.assertEqual(len(stamps), len(set(stamps)))
        self.assertEqual(
            len(stamps),
            len(data["tables"]["entries"])
            + sum(
                len(get(f"/api/v1/entries?from={day}&to={day}", key)["rows"]) for day in ("2026-09-22", "2026-09-24")
            ),
        )
        self.assertTrue(get("/api/v1/profile", key)["settings"]["isf_schedule"])
        self.assertEqual(status("/api/v1/unknown", key), 404)
        self.assertEqual(status("/api/v1/meals?days=0", key), 400)
        self.assertEqual(status("/api/v1/meals?from=gestern", key), 400)
        os.environ["API_READ_KEY"] = "n" * 40
        self.assertEqual(status("/api/v1/meals", key), 401)

    def test_basal_is_stored_locally_mirrored_as_note_and_ignored_by_meal_factor(self):
        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4"}
        )
        before = self.request("/api/day?date=2026-09-23")["meals"][0]["calculation"]
        dose_id = "6f1c2f55-3c55-4a3f-9d0e-5d3b0c1d2e3f"
        saved = self.request(
            "/api/basal", method="POST", body={"at": "2026-09-23T10:05:00Z", "units": "17", "event_id": dose_id}
        )
        self.assertEqual((saved["id"], saved["day"], saved["nightscout_synced"]), (dose_id, "2026-09-23", True))
        # Retrying the same entry does not duplicate it in Nightscout.
        self.request(
            "/api/basal", method="POST", body={"at": "2026-09-23T10:05:00Z", "units": "17", "event_id": dose_id}
        )
        note = [item for item in FakeNightscout.treatments if item["eventType"] == "Note"]
        self.assertEqual(len(note), 1)
        self.assertNotIn("insulin", note[0])
        self.assertEqual(note[0]["basal_units"], 17)
        self.assertIn("[DA2:basal]", note[0]["notes"])
        day = self.request("/api/day?date=2026-09-23")
        after = day["meals"][0]["calculation"]
        self.assertEqual(after["factor_units_per_ke"], before["factor_units_per_ke"])
        self.assertEqual(after["rapid_units_in_window"], before["rapid_units_in_window"])
        self.assertEqual(
            [(item["id"], item["units"], item["nightscout_synced"]) for item in day["basal"]], [(dose_id, "17", True)]
        )
        basal_rows = [item for item in day["timeline"] if item["kind"] == "basal"]
        self.assertEqual([(item["id"], item["basal_units"]) for item in basal_rows], [(dose_id, "17")])
        self.assertEqual(len([item for item in day["timeline"] if item["eventType"] == "Note"]), 0)
        self.assertEqual(day["other_events"], [])
        rows = self.request("/api/v1/basal?from=2026-09-23&to=2026-09-23")["rows"]
        self.assertEqual([(row["id"], row["units"], row["nightscout_synced"]) for row in rows], [(dose_id, "17", True)])
        self.request("/api/basal/delete", method="POST", body={"id": dose_id})
        self.assertEqual([item["eventType"] for item in FakeNightscout.treatments], ["Meal Bolus"])
        self.assertEqual(self.request("/api/day?date=2026-09-23")["basal"], [])
        for units in ("0", "101", "17.3", "NaN"):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request("/api/basal", method="POST", body={"at": "2026-09-23T10:05:00Z", "units": units})
            self.assertEqual(error.exception.code, 400)
            error.exception.close()

    def test_basal_without_nightscout_is_kept_locally_and_sent_later(self):
        url = os.environ["NIGHTSCOUT_URL"]
        os.environ["NIGHTSCOUT_URL"] = "http://127.0.0.1:1"
        saved = self.request("/api/basal", method="POST", body={"at": "2026-09-23T07:00:00Z", "units": "17.5"})
        self.assertFalse(saved["nightscout_synced"])
        self.assertTrue(saved["nightscout_error"])
        offline = self.request("/api/day?date=2026-09-23")
        self.assertEqual([item["nightscout_synced"] for item in offline["basal"]], [False])
        self.assertEqual(FakeNightscout.treatments, [])
        os.environ["NIGHTSCOUT_URL"] = url
        self.request("/api/day?date=2026-09-23")
        self.assertEqual([item["basal_units"] for item in FakeNightscout.treatments], [17.5])
        online = self.request("/api/day?date=2026-09-23")
        self.assertEqual([item["nightscout_synced"] for item in online["basal"]], [True])
        self.assertEqual(len(FakeNightscout.treatments), 1)
        # Deleted in Nightscout: a synced dose disappears locally too.
        FakeNightscout.treatments = []
        self.assertEqual(self.request("/api/day?date=2026-09-23&refresh=1")["basal"], [])

    def test_basal_note_known_only_to_nightscout_is_adopted(self):
        dose_id = "0b9a7e7c-1d2e-4f3a-8b5c-6d7e8f9a0b1c"
        FakeNightscout.treatments = [
            {
                "_id": "ns-basal",
                "created_at": "2026-09-23T06:30:00Z",
                "eventType": "Note",
                "basal_units": 16,
                "notes": f"Basal 16 IE [DA2:basal] [DAE:{dose_id}]",
            }
        ]
        day = self.request("/api/day?date=2026-09-23")
        self.assertEqual(
            [(item["id"], item["units"], item["nightscout_synced"]) for item in day["basal"]], [(dose_id, "16", True)]
        )

    def test_basal_default_is_configurable(self):
        self.assertEqual(self.request("/api/settings")["settings"]["basal_default_units"], "0")
        self.request("/api/settings", method="POST", body={"basal_default_units": "18.5"})
        self.assertEqual(self.request("/api/settings")["settings"]["basal_default_units"], "18.5")
        self.request("/api/settings", method="POST", body={"basal_default_units": "20"})
        self.assertEqual(self.request("/api/settings")["settings"]["basal_default_units"], "20")
        self.request("/api/settings", method="POST", body={"basal_default_units": "0"})
        self.assertEqual(self.request("/api/settings")["settings"]["basal_default_units"], "0")
        for invalid in ("-1", "100.5", "17.2"):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request("/api/settings", method="POST", body={"basal_default_units": invalid})
            self.assertEqual(error.exception.code, 400)
            error.exception.close()

    def test_current_nightscout_profile_is_the_only_isf_source(self):
        data = self.request("/api/settings")
        self.assertEqual(
            data["settings"]["isf_schedule"],
            [
                {"start_minute": 0, "mgdl_per_unit": "50"},
                {"start_minute": 720, "mgdl_per_unit": "45"},
            ],
        )
        self.assertEqual(data["settings"]["nightscout_profile"]["profile_name"], "Default")
        self.assertIsNotNone(data["profile_sync_at"])

        self.request(
            "/api/settings",
            method="POST",
            body={
                "window_minutes": 180,
                "isf_schedule": [{"start_minute": 0, "mgdl_per_unit": 999}],
            },
        )
        _, settings = config.get_settings()
        self.assertEqual(settings["isf_schedule"][0]["mgdl_per_unit"], "50")

        refreshed = self.request("/api/profile/sync", method="POST", body={})
        self.assertEqual(refreshed["profile"]["profile_name"], "Default")

        original = FakeNightscout.profile
        FakeNightscout.profile = json.loads(json.dumps(original))
        FakeNightscout.profile["store"]["Default"]["units"] = "mmol/L"
        FakeNightscout.profile["store"]["Default"]["sens"][0]["value"] = 2.8
        try:
            self.request("/api/profile/sync", method="POST", body={})
            _, settings = config.get_settings()
            self.assertEqual(settings["isf_schedule"][0]["mgdl_per_unit"], "50.45096")
        finally:
            FakeNightscout.profile = original

    def test_ic_and_sensitivity_changes_are_saved_to_nightscout(self):
        original = json.loads(json.dumps(FakeNightscout.profile))
        profile_id = original["_id"]
        try:
            ic = self.request(
                "/api/profile/ic",
                method="POST",
                body={
                    "profile_id": profile_id,
                    "ic_schedule": [
                        {"start_minute": 0, "grams_per_unit": "12"},
                        {"start_minute": 720, "grams_per_unit": "18"},
                    ],
                },
            )
            self.assertEqual(Decimal(ic["settings"]["ic_schedule"][0]["grams_per_unit"]), Decimal("12"))
            self.assertEqual(FakeNightscout.profile["store"]["Default"]["carbratio"][1]["value"], 18)
            self.assertEqual(FakeNightscout.profile["store"]["Default"]["sens"], original["store"]["Default"]["sens"])

            isf = self.request(
                "/api/profile/isf",
                method="POST",
                body={
                    "profile_id": profile_id,
                    "isf_schedule": [
                        {"start_minute": 0, "mgdl_per_unit": "48"},
                        {"start_minute": 720, "mgdl_per_unit": "42"},
                    ],
                },
            )
            self.assertEqual(Decimal(isf["settings"]["isf_schedule"][1]["mgdl_per_unit"]), Decimal("42"))
            self.assertEqual(FakeNightscout.profile["store"]["Default"]["carbratio"][0]["value"], 12)
            self.assertEqual(FakeNightscout.profile["store"]["Default"]["timezone"], "Europe/Berlin")
        finally:
            FakeNightscout.profile = original

    def test_ie_per_ke_input_is_converted_to_nightscout_grams_per_unit(self):
        result = self.request(
            "/api/profile/ic",
            method="POST",
            body={
                "profile_id": FakeNightscout.profile["_id"],
                "ic_schedule": [
                    {"start_minute": 0, "units_per_ke": "0.8"},
                    {"start_minute": 720, "units_per_ke": "1.25"},
                ],
            },
        )
        values = FakeNightscout.profile["store"]["Default"]["carbratio"]
        self.assertEqual([row["value"] for row in values], [12.5, 8.0])
        self.assertEqual(result["settings"]["ic_schedule"][0]["grams_per_unit"], "12.5")

    def test_analysis_accepts_one_day(self):
        with fake_days(return_value={"meals": []}):
            summary = self.request("/api/summary?days=1")
        self.assertEqual(summary["days"], 1)
        self.assertEqual(summary["sport_analysis"]["sessions"], [])

    def test_expected_change_needs_an_automatik_suggestion(self):
        meal = {
            "id": "lunch-with-snack",
            "meal": "lunch",
            "at": "2026-09-23T10:00:00+02:00",
            "calculation": {
                "factor_units_per_ke": "1",
                "ratio_g_per_unit": "10",
                "delta_mgdl": "40",
                "insulin_effect_mgdl": "45",
                "carb_events": [
                    {"at": "2026-09-23T10:00:00+02:00", "carbs": "10", "isf": "50"},
                    {"at": "2026-09-23T13:00:00+02:00", "carbs": "10", "isf": "45"},
                ],
            },
        }
        with fake_days(side_effect=then_empty([{"meals": [meal]}])):
            row = self.request("/api/summary?days=7")["groups"]["lunch"]["calculations"][0]
        # Expected comes from the Automatik suggestion (user decision 2026-11-27), which needs at least
        # four meals of the kind before this one; without them there is nothing to compare.
        self.assertIsNone(row["expected_delta_mgdl"])
        self.assertIsNone(row["deviation_mgdl"])

    def test_summary_hides_the_deviation_of_blocked_meals(self):
        FakeNightscout.profile["store"]["Default"]["sens"] = [{"time": "00:00", "timeAsSeconds": 0, "value": 30}]
        FakeNightscout.profile["store"]["Default"]["carbratio"] = [{"time": "00:00", "timeAsSeconds": 0, "value": 12.5}]
        self.request("/api/profile/sync", method="POST", body={})
        at = "2026-09-23T19:12:00+02:00"
        calculated = {
            "id": "dinner",
            "meal": "dinner",
            "at": at,
            "calculation": {
                "factor_units_per_ke": "0.8",
                "ratio_g_per_unit": "12.5",
                "delta_mgdl": "36.8",
                "insulin_effect_mgdl": "135",
                "carb_events": [{"at": at, "carbs": "55", "isf": "30"}],
            },
        }
        blocked = {
            "id": "blocked",
            "meal": "dinner",
            "at": at,
            "calculation": {**calculated["calculation"], "factor_units_per_ke": None, "reason": "CGM-Lücke"},
        }
        with fake_days(side_effect=then_empty([{"meals": [calculated, blocked]}])):
            rows = self.request("/api/summary?days=7")["groups"]["dinner"]["calculations"]
        self.assertEqual(rows[0]["units_per_ke"], "0.8")
        self.assertIsNone(rows[1]["units_per_ke"])
        self.assertIsNone(rows[1]["deviation_mgdl"])

    def test_sensitivity_write_converts_to_nightscout_mmol_units(self):
        original = FakeNightscout.profile
        FakeNightscout.profile = json.loads(json.dumps(original))
        FakeNightscout.profile["store"]["Default"]["units"] = "mmol/L"
        try:
            result = self.request(
                "/api/profile/isf",
                method="POST",
                body={
                    "profile_id": original["_id"],
                    "isf_schedule": [
                        {"start_minute": 0, "mgdl_per_unit": "54.0546"},
                        {"start_minute": 720, "mgdl_per_unit": "36.0364"},
                    ],
                },
            )
            self.assertEqual(FakeNightscout.profile["store"]["Default"]["sens"][0]["value"], 3)
            self.assertEqual(Decimal(result["settings"]["isf_schedule"][1]["mgdl_per_unit"]), Decimal("36.0364"))
        finally:
            FakeNightscout.profile = original

    def test_nightscout_write_read_mirror_and_calculation(self):
        event_id = "d2fc91b4-dde4-41c2-bf57-75638224e389"
        meal = {"kind": "meal", "at": MEAL_AT, "carbs": "60", "insulin": "4", "event_id": event_id}
        created = self.request("/api/treatment", method="POST", body=meal)
        self.assertEqual(created["event_id"], event_id)
        self.request("/api/treatment", method="POST", body=meal)
        self.assertEqual(len(FakeNightscout.treatments), 1)

        before = self.request("/api/day?date=2026-09-23")
        self.assertEqual(len(before["meals"]), 1)
        self.assertIsNotNone(before["meals"][0]["calculation"]["ratio_g_per_unit"])

        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "correction",
                "at": "2026-09-23T12:30:00Z",
                "insulin": "1",
                "event_id": "079a06b1-7b2c-4d99-9171-79014c175b47",
            },
        )
        after = self.request("/api/day?date=2026-09-23")
        result = after["meals"][0]["calculation"]
        self.assertEqual(len(result["doses"]), 2)
        self.assertAlmostEqual(float(result["factor_units_per_ke"]) * float(result["ratio_g_per_unit"]), 10.0)
        self.assertLess(float(result["ratio_g_per_unit"]), float(before["meals"][0]["calculation"]["ratio_g_per_unit"]))
        self.assertIsNotNone(mirror.synced_at("2026-09-23"))
        with db.connect() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM treatments").fetchone()[0], 2)

    def test_snack_is_shown_with_meal_when_counted_in_factor(self):
        FakeNightscout.treatments = [
            {"_id": "meal", "created_at": MEAL_AT, "eventType": "Meal Bolus", "carbs": 60, "insulin": 4},
            {
                "_id": "snack",
                "created_at": "2026-09-23T11:00:00Z",
                "eventType": "Snack Bolus",
                "carbs": 15,
                "insulin": 1,
                "notes": "[DA1:cb529c35-e44b-4fe5-a69b-d2aec69ae7fe:lunch:correction]",
            },
            {
                "_id": "later",
                "created_at": "2026-09-23T14:00:00Z",
                "eventType": "Snack Bolus",
                "carbs": 8,
                "insulin": 0,
            },
        ]
        day = self.request("/api/day?date=2026-09-23")
        meal = day["meals"][0]
        self.assertEqual(float(meal["calculation"]["carbs_total"]), 75)
        self.assertEqual(float(meal["calculation"]["rapid_units_in_window"]), 5)
        self.assertEqual([event["id"] for event in meal["events"]], ["meal", "snack"])
        self.assertEqual(meal["events"][1]["role"], "correction")
        self.assertEqual(meal["events"][1]["eventType"], "Snack Bolus")
        self.assertEqual(meal["calculation"]["doses"][1]["event_type"], "Snack Bolus")
        self.assertEqual([event["at"] for event in day["other_events"]], ["2026-09-23T14:00:00+00:00"])

    def test_snack_bolus_write_includes_carbs_and_insulin_in_meal(self):
        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "60", "insulin": "4"}
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={"kind": "snack", "at": "2026-09-23T11:00:00Z", "carbs": "15", "insulin": "1"},
        )
        snack = FakeNightscout.treatments[1]
        self.assertEqual(snack["eventType"], "Snack Bolus")
        self.assertEqual(snack["carbs"], 15)
        self.assertEqual(snack["insulin"], 1)
        day = self.request("/api/day?date=2026-09-23")
        meal = day["meals"][0]
        self.assertEqual(len(day["meals"]), 1)
        self.assertEqual(len(meal["events"]), 2)
        self.assertEqual(float(meal["calculation"]["carbs_total"]), 75)
        self.assertEqual(float(meal["calculation"]["rapid_units_in_window"]), 5)

        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request(
                "/api/treatment",
                method="POST",
                body={"kind": "snack", "at": "2026-09-23T11:30:00Z", "carbs": "0", "insulin": "1"},
            )
        self.assertEqual(error.exception.code, 400)
        self.assertEqual(len(FakeNightscout.treatments), 2)

    def test_delete_individual_dose_from_nightscout_and_cache(self):
        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "60", "insulin": "4"}
        )
        self.request(
            "/api/treatment", method="POST", body={"kind": "correction", "at": "2026-09-23T12:30:00Z", "insulin": "1"}
        )
        before = self.request("/api/day?date=2026-09-23")
        dose_id = before["meals"][0]["events"][1]["id"]
        self.request("/api/treatment/delete", method="POST", body={"id": dose_id, "day": "2026-09-23"})
        self.assertEqual(len(FakeNightscout.treatments), 1)
        with db.connect() as connection:
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM treatments WHERE id=?", (dose_id,)).fetchone()[0], 0
            )
        after = self.request("/api/day?date=2026-09-23")
        self.assertEqual(len(after["meals"]), 1)
        self.assertEqual([event["id"] for event in after["meals"][0]["events"]], ["ns-1"])
        self.assertEqual(len(after["meals"][0]["calculation"]["doses"]), 1)
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/treatment/delete", method="POST", body={"id": dose_id, "day": "2026-09-23"})
        self.assertEqual(error.exception.code, 400)

    def test_night_starts_three_hours_after_last_rapid_injection(self):
        dinner = datetime(2026, 9, 22, 18, tzinfo=UTC)
        correction = datetime(2026, 9, 22, 22, tzinfo=UTC)
        breakfast = datetime(2026, 9, 23, 6, tzinfo=UTC)
        treatments = [
            {"at": dinner, "insulin": 4, "role": "meal"},
            {"at": correction, "insulin": 1, "role": "correction"},
            {"at": dinner + timedelta(hours=1), "insulin": 8, "eventType": "Basal Injection"},
            {
                "id": "breakfast",
                "at": breakfast,
                "insulin": 3,
                "role": "meal",
                "carbs": 50,
                "eventType": "Meal Bolus",
                "notes": "",
            },
        ]
        entries = [
            {"at": correction + timedelta(hours=3), "sgv": 150},
            {"at": breakfast, "sgv": 110},
            {"at": correction + timedelta(hours=4), "sgv": 95},
        ]
        meals = [{"meal": "dinner", "at": dinner}]
        settings = {"timezone": "Europe/Berlin", "window_minutes": 180}
        night = night_analysis("2026-09-22", treatments, entries, meals, settings)
        self.assertEqual(night["last_injection_at"], correction)
        self.assertEqual(night["start"], correction + timedelta(hours=3))
        self.assertEqual(night["delta_mgdl"], -40)
        self.assertEqual(night["minimum_glucose"], 95)

    def test_night_ends_at_a_morning_dose_and_reports_fall_rise_and_carbs(self):
        # A correction on waking (within 2 h before breakfast) ends the night instead of voiding it.
        dinner = datetime(2026, 9, 22, 18, tzinfo=UTC)
        waking = datetime(2026, 9, 23, 5, tzinfo=UTC)
        breakfast = datetime(2026, 9, 23, 6, tzinfo=UTC)
        treatments = [
            {"at": dinner, "insulin": 4, "role": "meal"},
            {"at": datetime(2026, 9, 23, 1, tzinfo=UTC), "carbs": 12},
            {"at": waking, "insulin": 1, "role": "correction"},
            {
                "id": "breakfast",
                "at": breakfast,
                "insulin": 3,
                "role": "meal",
                "carbs": 50,
                "eventType": "Meal Bolus",
                "notes": "",
            },
        ]
        entries = [
            {"at": dinner + timedelta(hours=3), "sgv": 140},
            {"at": datetime(2026, 9, 23, 2, tzinfo=UTC), "sgv": 90},
            {"at": waking, "sgv": 150},
        ]
        meals = [{"meal": "dinner", "at": dinner}]
        settings = {"timezone": "Europe/Berlin", "window_minutes": 180}
        night = night_analysis("2026-09-22", treatments, entries, meals, settings)
        self.assertEqual(night["morning_dose_at"], waking)
        self.assertEqual(night["end"], waking)
        self.assertEqual(night["drop_mgdl"], -50)
        self.assertEqual(night["rise_mgdl"], 60)
        self.assertEqual(night["carbs_g"], 12)

    def test_day_types_are_off_by_default_and_breakfast_is_one_meal_then(self):
        # Work/free days became optional (2026-11-26): a new installation has them off.
        self.assertFalse(config.default_settings()["day_types"])
        self.assertTrue(config._with_nightscout_profile({})["day_types"])  # older stored settings keep them on
        self.request("/api/settings", method="POST", body={"day_types": False})
        self.assertIsNone(marks.analysis_day_types())
        today = datetime.now(ZoneInfo("Europe/Berlin")).date()
        monday = (today - timedelta(days=today.weekday())).isoformat()
        saturday = (today - timedelta(days=(today.weekday() - 5) % 7)).isoformat()

        def meal(name, day, factor):
            return {
                "id": name,
                "meal": "breakfast",
                "at": day + "T08:00:00+02:00",
                "calculation": {
                    "factor_units_per_ke": factor,
                    "ratio_g_per_unit": "10",
                    "carbs_times_isf_total": "500",
                    "insulin_effect_mgdl": "0",
                    "delta_mgdl": "50",
                    "carb_events": [{"at": day + "T08:00:00+02:00", "carbs": "10", "isf": "50"}],
                },
            }

        meals_by_day = {
            monday: [meal("work-breakfast", monday, "1")],
            saturday: [meal("free-breakfast", saturday, "2")],
        }
        with fake_days(side_effect=lambda day, refresh=False: {"meals": meals_by_day.get(day, [])}):
            summary = self.request("/api/summary?days=7")
        breakfast = summary["groups"]["breakfast"]
        self.assertFalse(summary["day_types"])
        self.assertIsNone(summary["day_type_ratio"])
        self.assertEqual(breakfast["by_day_type"], {})
        self.assertIn("suggestion", breakfast)
        self.assertEqual({item["day_type"] for item in breakfast["calculations"]}, {None})
        self.assertEqual(
            [item["day_type"] for item in summary["suggestion_derivation"]["examples"]], [None, None, None]
        )
        self.assertEqual(marks.day_type_for(monday, None, []), (None, "off"))

    def test_breakfast_work_free_defaults_and_day_override(self):
        today = datetime.now(ZoneInfo("Europe/Berlin")).date()
        monday = (today - timedelta(days=today.weekday())).isoformat()
        saturday = (today - timedelta(days=(today.weekday() - 5) % 7)).isoformat()
        meals_by_day = {
            monday: [
                {
                    "id": "work-breakfast",
                    "meal": "breakfast",
                    "at": monday + "T08:00:00+02:00",
                    "calculation": {
                        "factor_units_per_ke": "1",
                        "ratio_g_per_unit": "10",
                        "carbs_times_isf_total": "500",
                        "insulin_effect_mgdl": "0",
                        "delta_mgdl": "50",
                        "carb_events": [{"at": monday + "T08:00:00+02:00", "carbs": "10", "isf": "50"}],
                    },
                }
            ],
            saturday: [
                {
                    "id": "free-breakfast",
                    "meal": "breakfast",
                    "at": saturday + "T08:00:00+02:00",
                    "calculation": {
                        "factor_units_per_ke": "2",
                        "ratio_g_per_unit": "5",
                        "carbs_times_isf_total": "500",
                        "insulin_effect_mgdl": "0",
                        "delta_mgdl": "100",
                        "carb_events": [{"at": saturday + "T08:00:00+02:00", "carbs": "10", "isf": "50"}],
                    },
                }
            ],
        }

        def payload(day, refresh=False):
            return {"meals": meals_by_day.get(day, [])}

        with fake_days(side_effect=payload):
            initial = self.request("/api/summary?days=7")["groups"]["breakfast"]
            self.assertEqual(initial["by_day_type"]["work"]["mean_units_per_ke"], "1")
            self.assertEqual(initial["by_day_type"]["free"]["mean_units_per_ke"], "2")
            self.assertEqual(initial["count"], 2)
            self.request("/api/analysis/day-type", method="POST", body={"day": monday, "day_type": "free"})
            changed = self.request("/api/summary?days=7")["groups"]["breakfast"]
            self.assertEqual(changed["by_day_type"]["work"]["count"], 0)
            self.assertEqual(changed["by_day_type"]["free"]["mean_units_per_ke"], "1.5")
            self.assertEqual(changed["count"], 2)
            # Two breakfasts are too few for an Automatik suggestion, so there is no expectation.
            self.assertEqual([item["expected_delta_mgdl"] for item in changed["calculations"]], [None, None])
            self.assertEqual((marks.analysis_day_types() or {})[monday], "free")
            self.request(
                "/api/analysis/exclusion",
                method="POST",
                body={
                    "meal_id": "work-breakfast",
                    "day": monday,
                    "excluded": True,
                },
            )
            filtered = self.request("/api/summary?days=7")["groups"]["breakfast"]
            self.assertEqual(filtered["by_day_type"]["free"]["count"], 1)
            self.assertEqual(filtered["by_day_type"]["free"]["excluded_count"], 1)
            self.assertEqual(filtered["by_day_type"]["free"]["mean_units_per_ke"], "2")
            self.assertEqual([item["expected_delta_mgdl"] for item in filtered["calculations"]], [None, None])

    def test_vacation_marks_every_day_free_until_switched_off(self):
        today = datetime.now(ZoneInfo("Europe/Berlin")).date()
        monday = (today - timedelta(days=today.weekday())).isoformat()
        self.assertFalse(self.request("/api/settings")["vacation"]["active"])
        state = self.request("/api/vacation", method="POST", body={"active": True})
        self.assertEqual((state["active"], state["since"]), (True, today.isoformat()))
        self.assertEqual(marks.day_type_for(today.isoformat(), {}, marks.vacation_periods()), ("free", "vacation"))
        self.assertEqual(marks.day_type_for("2020-01-06", {}, marks.vacation_periods()), ("work", "weekday"))
        self.assertEqual(
            marks.day_type_for(today.isoformat(), {today.isoformat(): "work"}, marks.vacation_periods()),
            ("work", "manual"),
        )
        day = self.request("/api/day?date=" + today.isoformat())
        self.assertEqual((day["day_type"], day["day_type_source"]), ("free", "vacation"))
        # Switching off on the day it was switched on leaves no vacation behind.
        self.request("/api/vacation", method="POST", body={"active": False})
        self.assertEqual(marks.vacation_periods(), [])
        self.assertEqual(marks.day_type_for(monday, {}, []), ("work", "weekday"))
        # An older vacation ends the day before it is switched off.
        marks.set_vacation(True, "2026-08-01")
        marks.set_vacation(False, "2026-08-10")
        periods = marks.vacation_periods()
        self.assertEqual(periods, [{"start_day": "2026-08-01", "end_day": "2026-08-09"}])
        self.assertEqual(marks.day_type_for("2026-08-03", {}, periods)[0], "free")
        self.assertEqual(marks.day_type_for("2026-08-10", {}, periods)[0], "work")
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/vacation", method="POST", body={"active": "yes"})
        self.assertEqual(error.exception.code, 400)
        error.exception.close()

    def test_vacation_switch_can_name_an_earlier_day_and_marks_meals(self):
        today = datetime.now(ZoneInfo("Europe/Berlin")).date()
        start = (today - timedelta(days=3)).isoformat()
        state = self.request("/api/vacation", method="POST", body={"active": True, "day": start})
        self.assertEqual((state["active"], state["since"]), (True, start))
        day = self.request("/api/day?date=" + start)
        self.assertTrue(day["vacation"])
        self.assertTrue(all(meal["vacation"] for meal in day["meals"]))
        self.assertFalse(self.request("/api/day?date=" + (today - timedelta(days=4)).isoformat())["vacation"])
        # Off "from yesterday" (the first day back) ends the vacation two days ago.
        back = (today - timedelta(days=1)).isoformat()
        state = self.request("/api/vacation", method="POST", body={"active": False, "day": back})
        self.assertFalse(state["active"])
        self.assertEqual(state["periods"][-1], {"start_day": start, "end_day": (today - timedelta(days=2)).isoformat()})
        for body in (
            {"active": True, "day": (today - timedelta(days=15)).isoformat()},
            {"active": True, "day": (today + timedelta(days=1)).isoformat()},
            {"active": True, "day": "gestern"},
        ):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request("/api/vacation", method="POST", body=body)
            self.assertEqual(error.exception.code, 400)
            error.exception.close()

    def test_breakfast_dose_help_uses_median_factor_of_selected_day_type(self):
        self.request("/api/settings")
        zone = ZoneInfo("Europe/Berlin")
        now = datetime.now(UTC)
        local_today = now.astimezone(zone).date()
        # Make every time of day count as breakfast for this test.
        _, settings = config.get_settings()
        config.save_settings({**settings, "breakfast_end_minute": 1439, "lunch_end_minute": 1439})
        current_day = {
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 100}],
            "treatments": [],
        }
        past = [(local_today - timedelta(days=offset)).isoformat() for offset in range(1, 29)]
        free_days = [day for day in past if marks.day_type_for(day, {}, [])[0] == "free"][:3]
        factors = dict(zip(free_days, ["2", "3", "4"], strict=False))

        def payload(day, refresh=True):
            if day == local_today.isoformat():
                return {**current_day, "meals": []}
            factor = factors.get(day)
            return {
                "meals": [{"id": "b-" + day, "meal": "breakfast", "calculation": {"factor_units_per_ke": factor}}]
                if factor
                else []
            }

        with fake_days(side_effect=payload):
            self.request(
                "/api/analysis/day-type", method="POST", body={"day": local_today.isoformat(), "day_type": "work"}
            )
            work = self.request("/api/dose-help", method="POST", body={"carbs": "30"})
            self.assertEqual(work["day_type"], "work")
            self.assertEqual(work["factor_source"], "nightscout")
            self.assertEqual(work["breakfast_factor_count"], 0)
            self.request(
                "/api/analysis/day-type", method="POST", body={"day": local_today.isoformat(), "day_type": "free"}
            )
            free = self.request("/api/dose-help", method="POST", body={"carbs": "30"})
        self.assertEqual(free["day_type_source"], "manual")
        self.assertEqual(free["factor_source"], "breakfast_day_type")
        self.assertEqual(free["breakfast_factor_count"], 3)
        self.assertEqual(Decimal(free["units_per_ke"]), Decimal(3))
        self.assertEqual(Decimal(free["carb_units"]), Decimal(9))
        self.assertEqual(Decimal(free["nightscout_units_per_ke"]), Decimal(work["units_per_ke"]))

    def test_dose_help_auto_value_uses_cautious_percentile_of_current_meal(self):
        self.request("/api/settings")
        updated = self.request(
            "/api/settings", method="POST", body={"dose_cautious_target_mgdl": "150", "auto_percentile": "37.5"}
        )
        self.assertEqual(Decimal(updated["settings"]["dose_cautious_target_mgdl"]), Decimal(150))
        for invalid in (
            {"dose_cautious_target_mgdl": "90"},
            {"dose_cautious_target_mgdl": "251"},
            {"auto_percentile": "24"},
            {"auto_percentile": "51"},
            {"auto_percentile": "NaN"},
            {"auto_lookback_days": 21},
            {"auto_half_life_days": "0.5"},
        ):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request("/api/settings", method="POST", body=invalid)
            self.assertEqual(error.exception.code, 400)
            error.exception.close()
        zone = ZoneInfo("Europe/Berlin")
        now = datetime.now(UTC)
        local_today = now.astimezone(zone).date()
        # Make every time of day count as dinner for this test.
        _, settings = config.get_settings()
        config.save_settings({**settings, "breakfast_end_minute": 1, "lunch_end_minute": 2})
        current_day = {
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 100}],
            "treatments": [],
        }
        past = [(local_today - timedelta(days=offset)).isoformat() for offset in range(1, 6)]
        factors = dict(zip(past, ["1.5", "0.8", "1.2", "1.0", "1.1"], strict=False))

        def payload(day, refresh=True):
            if day == local_today.isoformat():
                return {**current_day, "meals": []}
            factor = factors.get(day)
            return {
                "meals": [
                    {"id": "d-" + day, "meal": "dinner", "calculation": {"factor_units_per_ke": factor}},
                    {"id": "l-" + day, "meal": "lunch", "calculation": {"factor_units_per_ke": "9"}},
                ]
                if factor
                else []
            }

        with fake_days(side_effect=payload):
            result = self.request("/api/dose-help", method="POST", body={"carbs": "20"})
            marks.set_analysis_exclusion("d-" + past[0], True)
            marks.set_analysis_exclusion("d-" + past[1], True)
            too_few = self.request("/api/dose-help", method="POST", body={"carbs": "20"})
        self.assertEqual(result["auto_meal"], "dinner")
        self.assertEqual(result["auto_factor_count"], 5)
        # 37.5 % percentile of the five dinners, each weighted by 0.5 ** (age / 7 days).
        expected = forecast.weighted_quantile(
            [
                (Decimal(value), forecast.weight(age, Decimal(7)))
                for age, value in enumerate(["1.5", "0.8", "1.2", "1.0", "1.1"], start=1)
            ],
            Decimal("0.375"),
        )
        self.assertAlmostEqual(Decimal(result["auto_units_per_ke"]), expected, places=20)
        self.assertTrue(Decimal("1.0") < expected < Decimal("1.1"))
        self.assertEqual(Decimal(result["auto_median_units_per_ke"]), Decimal("1.1"))
        self.assertEqual(Decimal(result["auto_q1_units_per_ke"]), Decimal("1.0"))
        self.assertEqual(Decimal(result["cautious_target_mgdl"]), Decimal(150))
        self.assertAlmostEqual(Decimal(result["auto_total_units"]), 2 * expected, places=20)
        self.assertEqual(Decimal(result["auto_entry_units"]), Decimal("2"))
        self.assertEqual(result["factor_source"], "nightscout")
        self.assertEqual(too_few["auto_factor_count"], 3)
        self.assertNotIn("auto_entry_units", too_few)

    def test_summary_shows_factor_used_for_dose_suggestion(self):
        FakeNightscout.profile["store"]["Default"]["carbratio"] = [{"time": "00:00", "timeAsSeconds": 0, "value": 12.5}]
        self.request("/api/profile/sync", method="POST", body={})
        self.request("/api/settings", method="POST", body={"auto_half_life_days": "28"})
        local_today = datetime.now(UTC).astimezone(ZoneInfo("Europe/Berlin")).date()
        past = [(local_today - timedelta(days=offset)).isoformat() for offset in range(1, 6)]
        factors = dict(zip(past, ["1.5", "0.8", "1.2", "1.0", "1.1"], strict=False))

        def payload(day, refresh=True):
            factor = "9" if day == local_today.isoformat() else factors.get(day)
            return {
                "meals": [
                    {
                        "id": "d-" + day,
                        "meal": "dinner",
                        "at": day + "T18:00:00+02:00",
                        "calculation": {"factor_units_per_ke": factor, "ratio_g_per_unit": "10"},
                    }
                ]
                if factor
                else []
            }

        with fake_days(side_effect=payload):
            summary = self.request("/api/summary?days=3")
        dinner = summary["groups"]["dinner"]
        expected = forecast.weighted_quantile(
            [
                (Decimal(value), forecast.weight(age, Decimal(28)))
                for age, value in enumerate(["1.5", "0.8", "1.2", "1.0", "1.1"], start=1)
            ],
            Decimal("0.375"),
        )
        self.assertEqual(Decimal(dinner["suggestion"]["auto_units_per_ke"]), expected)
        self.assertEqual(dinner["suggestion"]["count"], 5)
        self.assertEqual(dinner["suggestion"]["days"], 30)
        self.assertEqual([Decimal(value) for value in dinner["nightscout_units_per_ke"]], [Decimal("0.8")])
        self.assertIsNone(summary["groups"]["lunch"]["suggestion"]["auto_units_per_ke"])
        for kind in ("work", "free"):
            self.assertIn("suggestion", summary["groups"]["breakfast"]["by_day_type"][kind])
        ratio = summary["day_type_ratio"]
        self.assertEqual((ratio["days"], ratio["reference_days"], ratio["neighbours"]), (30, 7, 2))
        self.assertEqual(list(ratio["meals"]), ["breakfast"])
        derivation = summary["suggestion_derivation"]
        self.assertEqual((derivation["lookback_days"], Decimal(derivation["half_life_days"])), (30, Decimal(28)))
        self.assertEqual(derivation["backtest_days"], 90)
        variants = derivation["variants"]
        self.assertEqual(
            [(item["lookback_days"], Decimal(item["half_life_days"])) for item in variants],
            [(days, Decimal(half)) for days in (8, 15, 30) for half in (1, 2, 3, 5, 7, 14, 28)],
        )
        self.assertEqual([str(cell["percentile"]) for cell in variants[0]["cells"]], ["25", "37.5", "50", "surcharge"])
        self.assertEqual((derivation["glucose_low_mgdl"], derivation["glucose_high_mgdl"]), ("80", "160"))

    def test_summary_shows_median_middle_half_and_full_range(self):
        factors = ["1", "1.1", "1.2", "1.3", "5"]
        meals = [
            {
                "id": f"meal-{index}",
                "meal": "lunch",
                "at": f"2026-09-{10 + index}T12:00:00+00:00",
                "calculation": {
                    "factor_units_per_ke": factor,
                    "ratio_g_per_unit": str(10 / float(factor)),
                },
            }
            for index, factor in enumerate(factors)
        ]
        with fake_days(side_effect=then_empty([{"meals": meals}])):
            group = self.request("/api/summary?days=14")["groups"]["lunch"]
        self.assertEqual(group["count"], 5)
        self.assertEqual(group["median_units_per_ke"], "1.2")
        self.assertEqual(float(group["mean_units_per_ke"]), 1.92)
        self.assertEqual(float(group["q1_units_per_ke"]), 1.1)
        self.assertEqual(float(group["q3_units_per_ke"]), 1.3)
        self.assertEqual(group["min_units_per_ke"], "1")
        self.assertEqual(group["max_units_per_ke"], "5")
        self.assertEqual([item["units_per_ke"] for item in group["calculations"]], factors)
        self.assertEqual(group["strong_outlier_count"], 1)
        self.assertEqual([item["strong_outlier"] for item in group["calculations"]], [False, False, False, False, True])

        with fake_days(return_value={"meals": meals}):
            response = self.request(
                "/api/analysis/exclusion",
                method="POST",
                body={
                    "meal_id": "meal-4",
                    "day": "2026-09-23",
                    "excluded": True,
                },
            )
        self.assertTrue(response["excluded"])
        self.assertIn("meal-4", marks.analysis_exclusions())
        with fake_days(side_effect=then_empty([{"meals": meals}])):
            filtered = self.request("/api/summary?days=14")["groups"]["lunch"]
        self.assertEqual(filtered["count"], 4)
        self.assertEqual(filtered["excluded_count"], 1)
        self.assertEqual(filtered["valid_count"], 5)
        self.assertEqual(float(filtered["mean_units_per_ke"]), 1.15)
        self.assertEqual(filtered["max_units_per_ke"], "1.3")
        self.assertTrue(filtered["calculations"][-1]["excluded"])
        self.assertTrue(filtered["calculations"][-1]["strong_outlier"])

        with fake_days(return_value={"meals": meals}):
            self.request(
                "/api/analysis/exclusion",
                method="POST",
                body={
                    "meal_id": "meal-4",
                    "day": "2026-09-23",
                    "excluded": False,
                },
            )
        self.assertNotIn("meal-4", marks.analysis_exclusions())

        with fake_days(side_effect=then_empty([{"meals": meals[:4]}])):
            small_group = self.request("/api/summary?days=14")["groups"]["lunch"]
        self.assertIsNone(small_group["q1_units_per_ke"])
        self.assertIsNone(small_group["q3_units_per_ke"])
        self.assertEqual(float(small_group["median_units_per_ke"]), 1.15)

        with fake_days(side_effect=then_empty([{"meals": meals[:2]}])):
            sparse_group = self.request("/api/summary?days=14")["groups"]["lunch"]
        self.assertEqual(sparse_group["strong_outlier_count"], 0)

    def test_small_carb_entry_defaults_to_snack_of_no_meal(self):
        self.request("/api/day?date=2026-09-23")
        small = {"day": "2026-09-23", "at": "2026-09-23T15:30:00Z", "mode": "meal", "carbs": "10"}
        preview = self.request("/api/entry/preview", method="POST", body=small)
        self.assertEqual(
            {key: preview["assignment"][key] for key in ("meal", "snack", "own_meal", "own_meal_taken")},
            {"meal": None, "snack": True, "own_meal": "dinner", "own_meal_taken": False},
        )
        flipped = self.request("/api/entry/preview", method="POST", body={**small, "as": "meal"})
        self.assertFalse(flipped["assignment"]["snack"])
        large = self.request("/api/entry/preview", method="POST", body={**small, "carbs": "20"})
        self.assertIsNone(large["assignment"])

        saved = self.request("/api/entry", method="POST", body=small)
        self.assertEqual(saved["kind"], "snack")
        self.assertEqual(saved["day_view"]["meals"], [])
        # The real dinner later is still the day's dinner.
        dinner = {**small, "at": "2026-09-23T17:45:00Z", "carbs": "66", "insulin": "5"}
        self.assertIsNone(self.request("/api/entry/preview", method="POST", body=dinner)["assignment"])
        saved = self.request("/api/entry", method="POST", body=dinner)
        self.assertEqual((saved["kind"], [meal["meal"] for meal in saved["day_view"]["meals"]]), ("meal", ["dinner"]))
        self.assertEqual(len(self.request("/api/day?date=2026-09-23")["meals"]), 1)

    def test_snack_can_end_the_preceding_meal_like_a_manual_window(self):
        self.request("/api/day?date=2026-09-23")
        lunch = {"day": "2026-09-23", "at": "2026-09-23T10:20:00Z", "mode": "meal", "carbs": "92", "insulin": "7"}
        self.request("/api/entry", method="POST", body=lunch)
        snack = {**lunch, "at": "2026-09-23T13:10:00Z", "carbs": "10", "insulin": ""}
        preview = self.request("/api/entry/preview", method="POST", body=snack)
        assignment = preview["assignment"]
        self.assertEqual((assignment["meal"], assignment["snack"], assignment["own_meal_taken"]), ("lunch", True, True))
        self.assertEqual(
            {key: assignment["close"][key] for key in ("meal", "end", "active")},
            {"meal": "lunch", "end": "2026-09-23T13:10:00+00:00", "active": False},
        )
        closing = self.request("/api/entry/preview", method="POST", body={**snack, "close_meal": True})
        self.assertEqual((closing["assignment"]["meal"], closing["assignment"]["snack"]), (None, True))
        self.assertTrue(closing["assignment"]["close"]["active"])
        # Too soon after the meal (window under 30 min) there is nothing to offer.
        early = self.request("/api/entry/preview", method="POST", body={**snack, "at": "2026-09-23T10:40:00Z"})
        self.assertIsNone(early["assignment"]["close"])

        saved = self.request("/api/entry", method="POST", body={**snack, "close_meal": True})
        self.assertEqual(saved["kind"], "snack")
        meal = saved["day_view"]["meals"][0]
        self.assertTrue(meal["window"]["manual"])
        self.assertEqual(
            datetime.fromisoformat(meal["window"]["end"]), datetime.fromisoformat("2026-09-23T13:10:00+00:00")
        )
        row = next(item for item in saved["day_view"]["timeline"] if item["id"] == saved["id"])
        self.assertIsNone(row["meal_id"])
        # Later carbs no longer join the closed meal either.
        later = self.request("/api/entry/preview", method="POST", body={**snack, "at": "2026-09-23T13:30:00Z"})
        self.assertEqual((later["assignment"]["meal"], later["assignment"]["close"]), (None, None))

    def test_entry_preview_offers_basal_and_day_type_and_save_stores_all_in_one_call(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "exercise",
                "at": "2026-09-23T06:00:00Z",
                "sport_kind": "gym",
                "duration_minutes": 30,
            },
        )
        self.request("/api/settings", method="POST", body={"basal_default_units": "17"})  # Default 0 is off.
        self.request("/api/day?date=2026-09-23")  # The form previews the loaded day.
        entry = {"day": "2026-09-23", "at": "2026-09-23T07:00:00Z", "mode": "meal", "carbs": "40"}
        preview = self.request("/api/entry/preview", method="POST", body=entry)
        self.assertIsNone(preview["assignment"])
        self.assertNotIn("sport", preview)
        self.assertEqual(Decimal(preview["basal_units"]), Decimal(17))
        self.assertEqual(preview["day_type"], {"value": "work", "source": "weekday"})
        self.assertEqual(preview["dose"]["message"], "Eine aktuelle Empfehlung gibt es nur für den heutigen Tag.")
        later = self.request("/api/entry/preview", method="POST", body={**entry, "at": "2026-09-23T13:00:00Z"})
        self.assertEqual((later["basal_units"], later["day_type"]), ("0", None))

        saved = self.request(
            "/api/entry", method="POST", body={**entry, "insulin": "3", "with_basal": True, "carbs_certainty": "known"}
        )
        self.assertEqual((saved["kind"], saved["basal_error"]), ("meal", None))
        self.assertTrue(saved["basal"]["nightscout_synced"])
        notes = [item["notes"] for item in FakeNightscout.treatments]
        self.assertTrue(any("[DA2:basal]" in note for note in notes))
        meal = saved["day_view"]["meals"][0]
        self.assertEqual(meal["source_id"], saved["id"])
        # The gym before it counts by itself, no confirmation needed.
        self.assertEqual((meal["sport"]["status"], meal["sport"]["suggested"]), ("auto", True))
        self.assertEqual(len(saved["day_view"]["basal"]), 1)

        snack = {**entry, "at": "2026-09-23T07:30:00Z", "carbs": "10"}
        preview = self.request("/api/entry/preview", method="POST", body=snack)
        self.assertEqual((preview["assignment"]["meal"], preview["assignment"]["snack"]), ("breakfast", True))
        self.assertEqual(preview["basal_units"], "0")
        # The day type was asked with the first meal; later entries take it over.
        self.assertIsNone(preview["day_type"])
        # Breakfast is taken, so the entry cannot be flipped to its own breakfast.
        own = self.request("/api/entry/preview", method="POST", body={**snack, "as": "meal"})
        self.assertEqual((own["assignment"]["snack"], own["assignment"]["own_meal_taken"]), (True, True))
        saved = self.request("/api/entry", method="POST", body=snack)
        self.assertEqual(saved["kind"], "snack")
        self.assertEqual(FakeNightscout.treatments[-1]["eventType"], "Carb Correction")
        self.assertIn("[DA2:snack]", FakeNightscout.treatments[-1]["notes"])

        # Lunch at 12:00 is taken: at 16:00, after its window, an entry is a snack of no meal.
        self.request("/api/entry", method="POST", body={**entry, "at": "2026-09-23T10:00:00Z", "insulin": "3"})
        late = {**entry, "at": "2026-09-23T14:00:00Z", "carbs": "10"}
        preview = self.request("/api/entry/preview", method="POST", body={**late, "as": "meal"})
        self.assertEqual(
            {key: preview["assignment"][key] for key in ("meal", "at", "snack", "own_meal_taken")},
            {"meal": None, "at": None, "snack": True, "own_meal_taken": True},
        )
        saved = self.request("/api/entry", method="POST", body={**late, "insulin": "1"})
        self.assertEqual(saved["kind"], "snack")
        self.assertEqual([meal["meal"] for meal in saved["day_view"]["meals"]], ["breakfast", "lunch"])
        row = next(item for item in saved["day_view"]["timeline"] if item["id"] == saved["id"])
        self.assertEqual((row["kind"], row["meal_id"]), ("snack", None))

    def test_dish_and_description_label_an_entry_and_can_be_added_afterwards(self):
        # User request 2026-11-16: what a meal was is kept locally so recurring dishes can be traced.
        self.request("/api/settings")
        now = datetime.now(UTC).replace(microsecond=0)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "50", "insulin": "5", "as": "meal"}
        saved = self.request(
            "/api/entry",
            method="POST",
            body={**entry, "dish_name": " Porridge ", "description": "50 g Haferflocken, Banane"},
        )
        row = next(item for item in saved["day_view"]["timeline"] if item["id"] == saved["id"])
        self.assertEqual((row["dish"]["name"], row["description"]), ("Porridge", "50 g Haferflocken, Banane"))
        self.assertEqual(saved["day_view"]["meals"][0]["dish"]["name"], "Porridge")
        self.assertEqual(saved["day_view"]["dish_options"], [{"id": row["dish"]["id"], "name": "Porridge"}])
        # Nightscout never sees the dish or the description.
        self.assertNotIn("Porridge", json.dumps(FakeNightscout.treatments))
        self.assertNotIn("Haferflocken", json.dumps(FakeNightscout.treatments))
        # An entry without them has none; the edit dialog adds them afterwards, reusing the dish by name.
        plain = self.request(
            "/api/entry", method="POST", body={**entry, "at": (now - timedelta(minutes=1)).isoformat(), "carbs": "30"}
        )
        self.assertIsNone(next(item for item in plain["day_view"]["timeline"] if item["id"] == plain["id"])["dish"])
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": plain["id"],
                "original_day": today,
                "kind": plain["kind"],
                "at": (now - timedelta(minutes=1)).isoformat(),
                "carbs": "30",
                "insulin": "5",
                "dish_id": None,
                "dish_name": "porridge",
                "description": "",
            },
        )
        day = self.request("/api/day?date=" + today)
        self.assertEqual(next(item for item in day["timeline"] if item["id"] == plain["id"])["dish"], row["dish"])
        view = self.request("/api/dishes")
        self.assertEqual(
            [(dish["name"], dish["count"], dish["typical_carbs"]) for dish in view["dishes"]], [("Porridge", 2, 40)]
        )
        records = self.request("/api/v1/meal-records?days=1")["rows"]
        self.assertEqual(
            sorted((record["dish"], record["carbs_g"]) for record in records), [("Porridge", 30.0), ("Porridge", 50.0)]
        )
        self.assertEqual(self.request("/api/v1/dishes")["dishes"][0]["name"], "Porridge")
        # An edit that names neither keeps both; emptying the dish removes it; a deleted entry loses its record.
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": saved["id"],
                "original_day": today,
                "kind": "meal",
                "at": now.isoformat(),
                "carbs": "60",
                "insulin": "5",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": plain["id"],
                "original_day": today,
                "kind": plain["kind"],
                "at": (now - timedelta(minutes=1)).isoformat(),
                "carbs": "30",
                "insulin": "5",
                "dish_id": None,
                "dish_name": "",
                "description": "",
            },
        )
        view = self.request("/api/dishes")
        self.assertEqual(
            [(dish["name"], dish["count"], dish["typical_carbs"]) for dish in view["dishes"]], [("Porridge", 1, 60)]
        )
        self.request("/api/treatment/delete", method="POST", body={"id": saved["id"], "day": today})
        self.assertEqual(self.request("/api/dishes")["dishes"][0]["count"], 0)
        # Catalogue actions: rename, category, merge, delete.
        dish_id = view["dishes"][0]["id"]
        self.request("/api/dishes", method="POST", body={"action": "rename", "id": dish_id, "name": "Haferbrei"})
        view = self.request(
            "/api/dishes", method="POST", body={"action": "create", "name": "Müsli", "category": "Frühstück"}
        )
        other = next(dish["id"] for dish in view["dishes"] if dish["name"] == "Müsli")
        with self.assertRaises(urllib.error.HTTPError):
            self.request("/api/dishes", method="POST", body={"action": "rename", "id": other, "name": "haferbrei"})
        view = self.request("/api/dishes", method="POST", body={"action": "merge", "id": other, "into_id": dish_id})
        self.assertEqual([dish["name"] for dish in view["dishes"]], ["Haferbrei"])
        self.assertEqual(
            self.request("/api/dishes", method="POST", body={"action": "delete", "id": dish_id})["dishes"], []
        )

    def test_place_is_suggested_from_defined_spots_else_the_fallback_and_no_position_is_stored(self):
        self.request("/api/settings")
        canteen = self.request("/api/places", method="POST", body={"action": "create", "name": "Kantine"})
        canteen_id = canteen["places"][0]["id"]
        self.request(
            "/api/places",
            method="POST",
            body={"action": "add_spot", "place_id": canteen_id, "coordinates": "49.0, 8.4"},
        )
        view = self.request("/api/places", method="POST", body={"action": "create", "name": "Restaurant"})
        restaurant_id = next(place["id"] for place in view["places"] if place["name"] == "Restaurant")
        now = datetime.now(UTC).replace(microsecond=0)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        here = {"lat": 49.0005, "lon": 8.4, "accuracy_m": 20, "captured_at": now.isoformat()}
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "50", "position": here}
        place = self.request("/api/entry/preview", method="POST", body=entry)["place"]
        self.assertEqual((place["status"], place["place_id"]), ("matched", canteen_id))
        self.assertEqual([option["name"] for option in place["options"]], ["Kantine", "Restaurant"])
        self.request("/api/places", method="POST", body={"action": "quick", "id": restaurant_id, "quick": False})
        options = self.request("/api/entry/preview", method="POST", body=entry)["place"]["options"]
        self.assertEqual(
            [(option["name"], option["quick"]) for option in options], [("Kantine", True), ("Restaurant", False)]
        )
        backdated = self.request(
            "/api/entry/preview", method="POST", body={**entry, "at": (now - timedelta(hours=3)).isoformat()}
        )["place"]
        self.assertEqual((backdated["status"], backdated["place_id"]), ("offset", None))

        # Away from every spot nothing is preselected until a place is the fallback; then that one is.
        away = {**entry, "position": {**here, "lat": 49.1}}
        place = self.request("/api/entry/preview", method="POST", body=away)["place"]
        self.assertEqual((place["status"], place["place_id"]), ("unknown", None))
        view = self.request(
            "/api/places", method="POST", body={"action": "fallback", "id": restaurant_id, "fallback": True}
        )
        self.assertEqual(
            {item["name"]: item["fallback"] for item in view["places"]}, {"Kantine": False, "Restaurant": True}
        )
        place = self.request("/api/entry/preview", method="POST", body=away)["place"]
        self.assertEqual((place["status"], place["place_id"]), ("away", restaurant_id))
        view = self.request(
            "/api/places", method="POST", body={"action": "fallback", "id": canteen_id, "fallback": True}
        )
        self.assertEqual(
            {item["name"]: item["fallback"] for item in view["places"]}, {"Kantine": True, "Restaurant": False}
        )
        self.request("/api/places", method="POST", body={"action": "fallback", "id": restaurant_id, "fallback": True})

        saved = self.request("/api/entry", method="POST", body={**entry, "insulin": "5", "place_id": canteen_id})
        row = next(item for item in saved["day_view"]["timeline"] if item["id"] == saved["id"])
        self.assertEqual(row["place"], {"id": canteen_id, "name": "Kantine"})
        self.assertEqual(saved["day_view"]["meals"][0]["place"]["name"], "Kantine")
        # Nightscout never sees a place or a position, and the app keeps no position either.
        self.assertNotIn("Kantine", json.dumps(FakeNightscout.treatments))
        self.assertNotIn("49.0005", json.dumps(FakeNightscout.treatments))
        # A chip picked for a position in no spot learns no spot.
        self.request("/api/entry", method="POST", body={**away, "carbs": "20", "place_id": canteen_id})
        with db.connect() as connection:
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM entry_locations WHERE lat IS NOT NULL").fetchone()[0], 0
            )
        view = self.request("/api/places")
        self.assertNotIn("unknown", view)
        self.assertEqual(
            {item["name"]: (len(item["spots"]), item["count"]) for item in view["places"]},
            {"Kantine": (1, 2), "Restaurant": (0, 0)},
        )
        # Without a chosen place an entry has none.
        snack = self.request("/api/entry", method="POST", body={**away, "carbs": "10"})
        day = self.request("/api/day?date=" + today)
        self.assertIsNone(next(item for item in day["timeline"] if item["id"] == snack["id"])["place"])

        # The edit dialog changes the place afterwards.
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "id": saved["id"],
                "original_day": today,
                "kind": "meal",
                "at": now.isoformat(),
                "carbs": "50",
                "insulin": "5",
                "place_id": restaurant_id,
            },
        )
        self.request("/api/day?date=" + today)  # The edit is mirrored on the next day load.
        meal = self.request("/api/v1/meals?days=1")["rows"][0]
        self.assertEqual(meal["place"], "Restaurant")
        # Deleting a place takes it off its entries.
        view = self.request("/api/places", method="POST", body={"action": "delete", "id": restaurant_id})
        self.assertEqual([(item["name"], item["count"]) for item in view["places"]], [("Kantine", 1)])
        self.assertIsNone(self.request("/api/v1/meals?days=1")["rows"][0]["place"])
        with self.assertRaises(urllib.error.HTTPError):
            self.request("/api/places", method="POST", body={"action": "create", "name": "kantine"})
        with self.assertRaises(urllib.error.HTTPError):
            self.request(
                "/api/places",
                method="POST",
                body={"action": "add_spot", "place_id": canteen_id, "coordinates": "nördlich"},
            )

    def test_finger_value_alone_is_saved_as_bg_check(self):
        self.request("/api/day?date=2026-09-23")
        body = {"day": "2026-09-23", "at": "2026-09-23T07:00:00Z", "mode": "meal", "carbs": "", "finger_mgdl": "143"}
        saved = self.request("/api/entry", method="POST", body=body)
        self.assertEqual((saved["kind"], saved["finger_mgdl"]), ("finger", "143"))
        check = FakeNightscout.treatments[-1]
        self.assertEqual((check["eventType"], check["glucose"], check["glucoseType"]), ("BG Check", 143.0, "Finger"))
        again = self.request("/api/entry", method="POST", body={**body, "event_id": saved["event_id"]})
        self.assertEqual(sum(item["eventType"] == "BG Check" for item in FakeNightscout.treatments), 1)
        row = next(item for item in again["day_view"]["timeline"] if item["kind"] == "finger")
        self.assertEqual(Decimal(row["glucose_mgdl"]), Decimal(143))
        with self.assertRaises(urllib.error.HTTPError):
            self.request("/api/entry", method="POST", body={**body, "finger_mgdl": "5"})

    def test_tapped_suggestion_is_saved_only_while_it_is_still_current(self):
        self.request("/api/settings")
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 150}],
            "treatments": [],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "20"}
        with fake_days(return_value=current_day):
            dose = self.request("/api/entry/preview", method="POST", body=entry)["dose"]
            self.assertEqual([item["variant"] for item in dose["options"]], ["normal", "carbs"])
            self.assertEqual(dose["options"][0]["units"], dose["entry_units"])
            current_day["entries"][0]["sgv"] = 190
            with self.assertRaises(urllib.error.HTTPError) as changed:
                self.request(
                    "/api/entry",
                    method="POST",
                    body={**entry, "insulin": dose["entry_units"], "dose_check": dose["check"]},
                )
            self.assertEqual(changed.exception.code, 409)
            error = json.loads(changed.exception.read())
            self.assertEqual(error["code"], "dose_changed")
            self.assertIn("Empfehlung neu berechnet", error["error"])
            changed.exception.close()
            self.assertEqual(FakeNightscout.treatments, [])
            fresh = self.request("/api/entry/preview", method="POST", body=entry)["dose"]
            self.request(
                "/api/entry",
                method="POST",
                body={**entry, "insulin": fresh["entry_units"], "dose_check": fresh["check"]},
            )
        self.assertEqual(Decimal(str(FakeNightscout.treatments[0]["insulin"])), Decimal(fresh["entry_units"]))

    def test_tapped_suggestion_saves_when_newer_data_leaves_its_dose_unchanged(self):
        self.request("/api/settings")
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 150}],
            "treatments": [],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "20"}
        with fake_days(return_value=current_day):
            dose = self.request("/api/entry/preview", method="POST", body=entry)["dose"]
            normal = dose["options"][0]
            # A new CGM reading with the same value changes the check but not the dose.
            current_day["entries"].append({"at": (now - timedelta(minutes=1)).isoformat(), "sgv": 150})
            tapped = {**entry, "insulin": normal["units"], "dose_check": dose["check"], "dose_variant": "normal"}
            # Without the shown dose the old check still refuses.
            with self.assertRaises(urllib.error.HTTPError) as changed:
                self.request("/api/entry", method="POST", body=tapped)
            self.assertEqual(changed.exception.code, 409)
            changed.exception.close()
            # A different dose than shown is refused as well.
            with self.assertRaises(urllib.error.HTTPError) as other:
                self.request(
                    "/api/entry",
                    method="POST",
                    body={**tapped, "dose_shown": {"units": str(Decimal(normal["units"]) + 1), "later_units": None}},
                )
            other.exception.close()
            self.assertEqual(FakeNightscout.treatments, [])
            self.request(
                "/api/entry",
                method="POST",
                body={**tapped, "dose_shown": {"units": normal["units"], "later_units": normal.get("later_units")}},
            )
        self.assertEqual(Decimal(str(FakeNightscout.treatments[0]["insulin"])), Decimal(normal["units"]))

    def test_api_answers_carry_the_web_version(self):
        with urllib.request.urlopen(self.base + "/health") as response:
            version = response.headers["X-App-Version"]
        self.assertRegex(version, r"^[0-9a-f]{16}$")

    def test_slider_replaces_cautious_and_marks_the_recommendation(self):
        # User request 2026-11-15: one slider per dose, from little to much need; lower and cautious are gone.
        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"dose_target_mgdl": "120"})
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 190}],
            "treatments": [],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "", "as": "meal"}

        def variants(dose):
            return [item["variant"] for item in dose["options"]]

        with fake_days(return_value=current_day):
            correction = self.request("/api/entry/preview", method="POST", body=entry)["dose"]
            self.assertEqual(variants(correction), ["normal"])
            slider, normal = correction["slider"], Decimal(correction["options"][0]["units"])
            self.assertEqual(Decimal(slider["normal_units"]), normal)
            self.assertEqual(Decimal(slider["recommended_units"]), normal)  # no recent meal: no tendency
            self.assertLessEqual(Decimal(slider["min_units"]), normal - 1)
            self.assertEqual(Decimal(slider["max_units"]), dosing.half_units(normal * Decimal("1.4")))
            # No rapid dose today: the corridor of "last insulin 2 h or longer ago".
            self.assertEqual([int(v) for v in slider["corridor_mgdl"]], [-105, -75, -35, -10, 25])
            self.assertIsNotNone(slider["expected_mgdl"])
            meal = self.request("/api/entry/preview", method="POST", body={**entry, "carbs": "60"})["dose"]
            self.assertEqual(variants(meal), ["normal", "carbs"])
            normal = Decimal(meal["options"][0]["units"])
            self.assertEqual(
                Decimal(meal["slider"]["max_units"]),
                max(dosing.half_units(normal * Decimal("1.2")), normal + Decimal("0.5")),
            )
            self.assertIsNone(meal["slider"]["tempo"])
            # A dose chosen on the slider saves as own IE.
            self.request("/api/entry", method="POST", body={**entry, "insulin": str(normal - 1)})
        self.assertEqual(Decimal(str(FakeNightscout.treatments[0]["insulin"])), normal - 1)

    def test_correction_after_a_meal_shows_the_ends_and_marks_the_rise(self):
        # User request 2026-11-15: little / normal / much need instead of the cautious correction; the rise
        # after the meal only marks a tendency.
        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"dose_target_mgdl": "120"})
        now = datetime.now(UTC).replace(second=0, microsecond=0)
        meal_at = now - timedelta(minutes=180)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        rows = [
            {"at": (meal_at + timedelta(minutes=m)).isoformat(), "sgv": 120 + 3 * min(m, 60) - max(0, m - 60) // 3}
            for m in range(0, 181, 5)
        ]
        current_day = {
            "day": today,
            "entries": rows,
            "treatments": [
                {
                    "id": "meal",
                    "at": meal_at.isoformat(),
                    "eventType": "Meal Bolus",
                    "role": "meal",
                    "insulin": 4,
                    "carbs": 40,
                    "notes": "",
                }
            ],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "", "as": "meal"}
        with fake_days(return_value=current_day):
            dose = self.request("/api/entry/preview", method="POST", body=entry)["dose"]
            options = {item["variant"]: item for item in dose["options"]}
            self.assertEqual([item["variant"] for item in dose["options"]], ["fast", "normal", "slow"])
            self.assertEqual(dose["correction_scale"]["tempo"], "fast")
            self.assertEqual([item["variant"] for item in dose["options"] if item.get("suggested")], ["fast"])
            self.assertLess(Decimal(options["fast"]["units"]), Decimal(options["normal"]["units"]))
            self.assertGreater(Decimal(options["slow"]["units"]), Decimal(options["normal"]["units"]))
            self.request(
                "/api/entry",
                method="POST",
                body={
                    **entry,
                    "insulin": options["fast"]["units"],
                    "dose_check": dose["check"],
                    "dose_variant": "fast",
                },
            )
        self.assertEqual(Decimal(str(FakeNightscout.treatments[-1]["insulin"])), Decimal(options["fast"]["units"]))

    def test_tapped_suggestion_saves_while_earlier_insulin_still_acts(self):
        # What still acts decays every second; the shown doses stay the same, so saving must not fail.
        self.request("/api/settings")
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 150}],
            "treatments": [
                {
                    "id": "earlier",
                    "at": (now - timedelta(minutes=40)).isoformat(),
                    "eventType": "Correction Bolus",
                    "insulin": 3,
                    "carbs": 0,
                    "notes": "",
                }
            ],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "144", "as": "meal", "fat_protein": True}
        with fake_days(return_value=current_day):
            preview = self.request("/api/entry/preview", method="POST", body=entry)
            self.assertIsNotNone(preview["on_board"])
            normal = preview["dose"]["options"][0]
            time.sleep(1.1)
            self.request(
                "/api/entry",
                method="POST",
                body={
                    **entry,
                    "insulin": normal["units"],
                    "dose_check": preview["dose"]["check"],
                    "dose_variant": "normal",
                },
            )
        self.assertEqual(Decimal(str(FakeNightscout.treatments[-1]["insulin"])), Decimal(normal["units"]))

    def test_now_reads_last_evening_and_a_long_sport_effect_just_after_midnight(self):
        # 00:30 in Berlin: today's stored day starts at 14:00 yesterday, so the dose help, "Wirkt noch" and the
        # reminders join the days they reach back to instead of reading only today's calendar day.
        self.request("/api/settings")
        now = datetime(2026, 11, 27, 0, 30, tzinfo=ZoneInfo("Europe/Berlin")).astimezone(UTC)

        def at(hours):
            return (now - timedelta(hours=hours)).isoformat()

        payload = {
            "meals": [],
            "entries": [{"at": at(0.05), "sgv": 120}, {"at": at(13), "sgv": 140}],
            "treatments": [
                {"id": "too-old", "at": at(40), "eventType": "Correction Bolus", "carbs": 0, "insulin": "1"},
                {
                    "id": "sport",
                    "at": at(14),
                    "eventType": "Exercise",
                    "carbs": 0,
                    "insulin": 0,
                    "duration": 60,
                    "sport_type": "gym",
                    "notes": "",
                },
                {
                    "id": "dinner",
                    "at": at(1.8),
                    "eventType": "Meal Bolus",
                    "role": "meal",
                    "carbs": "100",
                    "insulin": "4",
                    "split": {"units": "3", "minutes": 120},
                },
            ],
        }
        with fake_days(return_value=payload) as days:
            recent = day_view.recent(now)
        self.assertEqual({call.args[0] for call in days.call_args_list}, {"2026-11-25", "2026-11-26", "2026-11-27"})
        self.assertEqual([row["id"] for row in recent["treatments"]], ["sport", "dinner"])
        self.assertEqual([row["sgv"] for row in recent["entries"]], [140, 120])
        # Today's day alone holds neither the sport session nor the reading of 13 h ago.
        self.assertEqual([row["id"] for row in _within_day(payload, "2026-11-27")["treatments"]], ["dinner"])

    def test_now_takes_each_treatment_from_its_own_day(self):
        # A treatment inside two stored days keeps the grouping of its own local day.
        self.request("/api/settings")
        now = datetime(2026, 11, 27, 0, 30, tzinfo=ZoneInfo("Europe/Berlin")).astimezone(UTC)
        snack = {
            "id": "snack",
            "at": (now - timedelta(hours=3)).isoformat(),
            "eventType": "Snack Bolus",
            "carbs": "20",
            "insulin": "1",
        }
        days = {
            "2026-11-26": {"entries": [], "treatments": [{**snack, "role": "snack"}]},
            "2026-11-27": {"entries": [], "treatments": [{**snack, "role": "meal"}]},
        }
        with fake_days(side_effect=lambda day, **kwargs: days.get(day, {"entries": [], "treatments": []})):
            recent = day_view.recent(now)
        self.assertEqual([row["role"] for row in recent["treatments"]], ["snack"])

    def test_large_meal_is_split_and_the_second_part_is_offered_later(self):
        self.request("/api/settings")
        # 100 g need 10 IE before noon but 5 IE after it (test profile I:C 10 / 20 g): keep the split
        # limit below both, so the test does not depend on the time of day it runs.
        self.request("/api/settings", method="POST", body={"split_min_units": 5})
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 120}],
            "treatments": [],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "100", "as": "meal"}
        with fake_days(return_value=current_day):
            preview = self.request("/api/entry/preview", method="POST", body=entry)
            self.assertEqual((preview["split"]["active"], preview["split"]["first_percent"]), (True, 60))
            normal = preview["dose"]["options"][0]
            full, first, later = (Decimal(normal[key]) for key in ("full_units", "units", "later_units"))
            self.assertEqual(first + later, full)
            self.assertEqual(first, dosing.half_units(full * Decimal("0.6")))
            off = self.request("/api/entry/preview", method="POST", body={**entry, "split": False})
            self.assertFalse(off["split"]["active"])
            self.assertNotIn("later_units", off["dose"]["options"][0])
            self.assertIsNone(self.request("/api/entry/preview", method="POST", body={**entry, "carbs": "40"})["split"])
            # A full dose below split_min_units is given at once (user choice 2026-11-06).
            self.request("/api/settings", method="POST", body={"split_min_units": 30})
            small = self.request("/api/entry/preview", method="POST", body=entry)
            self.assertIsNone(small["split"])
            self.assertNotIn("later_units", small["dose"]["options"][0])
            self.request("/api/settings", method="POST", body={"split_min_units": 5})
            slider = self.request("/api/entry/preview", method="POST", body=entry)["dose"]["slider"]
            self.assertEqual((Decimal(slider["normal_units"]), slider["first_percent"]), (full, 60))
            # A total chosen on the slider: the second part is the rest of it.
            saved = self.request(
                "/api/entry", method="POST", body={**entry, "insulin": str(first), "dose_total_units": str(full + 1)}
            )
            self.assertEqual(Decimal(saved["split_units"]), later + 1)
            FakeNightscout.treatments.clear()
            saved = self.request(
                "/api/entry", method="POST", body={**entry, "insulin": str(first), "dose_variant": "normal"}
            )
        self.assertEqual(Decimal(saved["split_units"]), later)
        note = FakeNightscout.treatments[-1]["notes"]
        self.assertIn(episodes.split_tag(unit_text(later), 120), note)

        # A first part below the meal's need at any clock time: the test profile's I:C changes at noon and
        # midnight, so the first part dosed "now" could exceed a meal of last evening just after midnight.
        meal_at = now - timedelta(minutes=110)
        meal_first = Decimal(2)
        current_day["treatments"] = [
            {
                "at": meal_at.isoformat(),
                "role": "meal",
                "eventType": "Meal Bolus",
                "carbs": "100",
                "insulin": str(meal_first),
                "split": episodes.split_plan(note),
            }
        ]
        with fake_days(return_value=current_day):
            dose = self.request("/api/entry/preview", method="POST", body={**entry, "carbs": "0"})["dose"]
        self.assertEqual(dose["options"][0]["variant"], "split")
        # The second part's amount is the current forecast's correction; the plan stays as orientation.
        normal = next(option for option in dose["options"] if option["variant"] == "normal")
        self.assertEqual(Decimal(dose["options"][0]["units"]), Decimal(normal["units"]))
        self.assertEqual(Decimal(dose["options"][0]["planned_units"]), later)
        self.assertEqual(dose["split_plan"]["state"], "later")
        self.assertEqual(dose["split_plan"]["due_at"], (meal_at + timedelta(minutes=120)).isoformat())
        # A dessert while the second part is open: its dose covers its carbs only,
        # never the forecast's rise the second part is planned for.
        with fake_days(return_value=current_day):
            dessert = self.request("/api/entry/preview", method="POST", body={**entry, "carbs": "30"})["dose"]
        self.assertGreater(Decimal(dessert["forecast_mgdl"]), Decimal(dessert["target_mgdl"]))
        dessert_normal = next(option for option in dessert["options"] if option["variant"] == "normal")
        dessert_carbs = next(option for option in dessert["options"] if option["variant"] == "carbs")
        self.assertEqual(Decimal(dessert_normal["units"]), Decimal(dessert_carbs["units"]))
        self.assertNotIn("split", [option["variant"] for option in dessert["options"]])
        self.assertEqual(dessert["split_plan"]["state"], "later")

    def test_calculated_fat_protein_surcharge_can_be_chosen_and_splits_carbs_now_surcharge_later(self):
        # Transition phase: static surcharge or one calculated from the agent's estimate.
        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"auto_method": "surcharge", "split_min_units": 1})
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 120}],
            "treatments": [],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {
            "day": today,
            "at": now.isoformat(),
            "mode": "meal",
            "carbs": "60",
            "as": "meal",
            "fat_g": "37",
            "protein_g": "48",
        }
        auto = {"units_per_ke": Decimal("0.5"), "count": 6}
        with fake_days(return_value=current_day), automatik(auto["units_per_ke"], auto["count"]):
            static = self.request("/api/entry/preview", method="POST", body=entry)
            choice = static["dose"]["surcharge_choice"]
            self.assertEqual(
                (choice["mode"], choice["static_mgdl"], choice["fpe"], choice["fpe_mgdl"], choice["fpe_minutes"]),
                ("static", "40", "5.2", "105", 337),
            )
            self.assertIsNone(static["split"])  # 60 g, no fat mark: no split with the static surcharge
            chosen = self.request("/api/entry/preview", method="POST", body={**entry, "surcharge_mode": "fpe"})
            dose = chosen["dose"]
            self.assertEqual(dose["surcharge_choice"]["mode"], "fpe")
            self.assertGreater(Decimal(dose["auto_surcharge_units"]), Decimal(static["dose"]["auto_surcharge_units"]))
            # Carbs now, the surcharge later.
            later = dosing.half_units(Decimal(dose["auto_surcharge_units"]))
            normal = dose["options"][0]
            self.assertEqual(Decimal(normal["later_units"]), later)
            self.assertEqual(Decimal(normal["units"]) + later, Decimal(normal["full_units"]))
            self.assertEqual(Decimal(dose["slider"]["later_units"]), later)
            self.request(
                "/api/entry",
                method="POST",
                body={**entry, "surcharge_mode": "fpe", "insulin": normal["units"], "dose_variant": "normal"},
            )
        note = FakeNightscout.treatments[-1]["notes"]
        self.assertIn(episodes.surcharge_tag("105", 337), note)
        self.assertEqual(episodes.surcharge_plan(note), {"mgdl": "105", "minutes": 337})

    def test_manual_entry_sets_fat_protein_level_as_fpe(self):
        # 2026-11-26: the manual carb entry offers Nichts / Normal / Fett instead of the fat mark, as FPE.
        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"auto_method": "surcharge", "split_min_units": 1})
        now = datetime.now(UTC)
        today = now.astimezone(ZoneInfo("Europe/Berlin")).date().isoformat()
        current_day = {
            "day": today,
            "entries": [{"at": (now - timedelta(minutes=2)).isoformat(), "sgv": 120}],
            "treatments": [],
            "basal": [],
            "day_type": "work",
            "day_type_source": "weekday",
            "meals": [],
        }
        entry = {"day": today, "at": now.isoformat(), "mode": "meal", "carbs": "60", "as": "meal"}
        auto = {"units_per_ke": Decimal("0.5"), "count": 6}
        units = {}
        with fake_days(return_value=current_day), automatik(auto["units_per_ke"], auto["count"]):
            for level in ("none", "normal", "fat"):
                dose = self.request("/api/entry/preview", method="POST", body={**entry, "fpe_level": level})["dose"]
                self.assertTrue(dose["surcharge_levels"])
                self.assertFalse(dose["surcharge_choice"])
                units[level] = Decimal(dose["auto_surcharge_units"])
            self.assertEqual(units["none"], 0)
            self.assertLess(units["normal"], units["fat"])
            # Normal is the former static surcharge of 80 mg/dL (4 FPE × 20).
            self.assertAlmostEqual(
                units["normal"] * Decimal(dose["isf_mgdl_per_unit"]),
                80 * forecast.surcharge_share(Decimal(60)),
                places=6,
            )
            fat = self.request("/api/entry/preview", method="POST", body={**entry, "fpe_level": "fat"})["dose"]
            normal = fat["options"][0]
            self.request(
                "/api/entry",
                method="POST",
                body={**entry, "fpe_level": "fat", "insulin": normal["units"], "dose_variant": "normal"},
            )
        note = FakeNightscout.treatments[-1]["notes"]
        self.assertEqual(episodes.surcharge_plan(note), {"mgdl": "200", "minutes": 480})
        self.assertNotIn("[DAQ:fat]", note)
        self.assertEqual(fpe.level_of({"mgdl": "200", "minutes": 480}, False), "fat")
        self.assertEqual(fpe.level_of(None, True), "fat")
        self.assertEqual(fpe.level_of(None, False), "normal")

    def test_meal_card_changes_the_fat_protein_level_of_a_manual_entry(self):
        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"auto_method": "surcharge"})
        self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4"}
        )
        day = self.request("/api/day?date=2026-09-23")
        meal = next(item for item in day["timeline"] if item["kind"] == "meal")
        self.assertEqual(meal["fpe_level"], "normal")  # no stored surcharge, no fat mark
        edit = {
            "id": meal["id"],
            "original_day": "2026-09-23",
            "original_kind": "meal",
            "at": MEAL_AT,
            "carbs": 40,
            "insulin": 4,
        }
        result = self.request("/api/entry/edit", method="POST", body={**edit, "fpe_level": "none"})
        saved = next(item for item in result["day_view"]["timeline"] if item["id"] == meal["id"])
        self.assertEqual((saved["fpe_level"], saved["surcharge"]), ("none", {"mgdl": "0", "minutes": 180}))
        # An edit without a level keeps it.
        kept = self.request("/api/entry/edit", method="POST", body=edit)
        self.assertEqual(
            next(item for item in kept["day_view"]["timeline"] if item["id"] == meal["id"])["fpe_level"], "none"
        )

    def test_a_fired_meal_estimate_is_saved_without_insulin(self):
        # Fire and forget (user request 2026-12-03): the server estimates and saves the meal on its own.
        from app.services import agent

        result = {
            "session_id": str(uuid.uuid4()),
            "estimate": {
                "carbs_g": 62,
                "certainty": "known",
                "fast": False,
                "fat_g": 20,
                "protein_g": 25,
                "dish": {"name": "Pizza"},
                "description": "Pizza Margherita",
            },
        }
        payload = {"at": MEAL_AT, "save_entry": {"surcharge_mode": "static", "place_id": None}}
        saved = agent.fired_entry("fire-int-0001", payload, result)
        self.assertEqual(saved["event_id"], agent.fired_event_id("fire-int-0001"))
        treatment = FakeNightscout.treatments[-1]
        self.assertEqual((treatment["carbs"], treatment.get("insulin") or 0), (62, 0))
        self.assertIn("[DAQ:known]", treatment["notes"])
        row = next(
            item
            for item in self.request("/api/day?date=2026-09-23")["timeline"]
            if item.get("event_id") == saved["event_id"]
        )
        self.assertEqual((row["dish"]["name"], row["description"]), ("Pizza", "Pizza Margherita"))
        # The same request never saves a second meal.
        agent.fired_entry("fire-int-0001", payload, result)
        self.assertEqual(sum(1 for item in FakeNightscout.treatments if item.get("carbs") == 62), 1)

    def test_meal_card_switches_a_saved_meal_between_static_and_calculated_surcharge(self):
        # Choose the surcharge on the meal itself; the estimate comes from the linked agent session.
        from app.store import agent as agent_store

        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"auto_method": "surcharge"})
        saved = self.request(
            "/api/treatment", method="POST", body={"kind": "meal", "at": MEAL_AT, "carbs": "90", "insulin": "5"}
        )
        event_id = saved["event_id"]
        session_id = str(uuid.uuid4())
        agent_store.save_session(
            session_id,
            datetime(2026, 9, 23, 10, tzinfo=UTC),
            "test",
            "model",
            [],
            {"carbs_g": 90, "fat_g": 37, "protein_g": 48},
            0,
            {},
        )
        agent_store.link_session(session_id, event_id)
        view = self.request("/api/agent/session?event_id=" + event_id)["session"]["fpe"]
        self.assertEqual((view["fpe"], view["mgdl"], view["minutes"]), ("5.2", "105", 337))
        # The static surcharge beside it, as the card shows it with and without "Fettreich".
        self.assertEqual(view["static_mgdl"], {"plain": "40", "fat": "160"})
        row = next(
            item for item in self.request("/api/day?date=2026-09-23")["timeline"] if item.get("event_id") == event_id
        )
        self.assertIsNone(row["surcharge"])
        edit = {
            "id": row["id"],
            "original_day": "2026-09-23",
            "kind": "meal",
            "at": MEAL_AT,
            "carbs": 90,
            "insulin": 5,
            "event_id": event_id,
        }
        self.request("/api/treatment", method="POST", body={**edit, "surcharge_mode": "fpe"})
        self.assertIn(episodes.surcharge_tag("105", 337), FakeNightscout.treatments[-1]["notes"])
        row = next(
            item for item in self.request("/api/day?date=2026-09-23")["timeline"] if item.get("event_id") == event_id
        )
        self.assertEqual(row["surcharge"], {"mgdl": "105", "minutes": 337})
        # An edit without a choice keeps it, "static" removes it.
        self.request("/api/treatment", method="POST", body=edit)
        self.assertIn("[DAZ:105@337]", FakeNightscout.treatments[-1]["notes"])
        self.request("/api/treatment", method="POST", body={**edit, "surcharge_mode": "static"})
        self.assertNotIn("[DAZ:", FakeNightscout.treatments[-1]["notes"])

    def test_read_api_meal_record_carries_the_users_own_words(self):
        # foodbench (2026-12-02) needs what the user told the agent, not the agent's saved description.
        from app.services import agent
        from app.store import agent as agent_store

        saved = self.request(
            "/api/treatment", method="POST", body={"kind": "snack", "at": MEAL_AT, "carbs": "20", "insulin": "1"}
        )
        session_id = str(uuid.uuid4())
        messages = [
            {"role": "user", "text": "(nur Fotos)", "photos": 2},
            {"role": "assistant", "text": "Etwa 20 g"},
            {"role": "user", "text": "Zwei Riegel à 18,5 g", "photos": 0},
        ]
        agent_store.save_session(
            session_id, datetime(2026, 9, 23, 10, tzinfo=UTC), "test", "model", messages, {"carbs_g": 20}, 2, {}
        )
        agent_store.link_session(session_id, saved["event_id"])
        self.assertEqual(
            agent.records([saved["event_id"]])[saved["event_id"]]["agent_user_turns"],
            [{"text": "", "photos": 2}, {"text": "Zwei Riegel à 18,5 g", "photos": 0}],
        )

    def test_portion_scales_fat_and_protein_of_the_calculated_surcharge(self):
        # User request 2026-11-21: the chat scales the whole portion (0.5× here), fat and protein with the carbs.
        from app.services import agent
        from app.store import agent as agent_store

        self.request("/api/settings")
        self.request("/api/settings", method="POST", body={"auto_method": "surcharge"})
        saved = self.request(
            "/api/treatment", method="POST", body={"kind": "snack", "at": MEAL_AT, "carbs": "45", "insulin": "3"}
        )
        event_id = saved["event_id"]
        session_id = str(uuid.uuid4())
        agent_store.save_session(
            session_id,
            datetime(2026, 9, 23, 10, tzinfo=UTC),
            "test",
            "model",
            [],
            {"carbs_g": 90, "fat_g": 37, "protein_g": 48},
            0,
            {},
        )
        # Before saving, the chat asks for the surcharge of the picked portion.
        view = self.request(f"/api/agent/session?session_id={session_id}&portion=0.5")["session"]["fpe"]
        self.assertEqual((view["fpe"], view["mgdl"], view["minutes"]), ("2.6", "52", 258))
        row = next(
            item for item in self.request("/api/day?date=2026-09-23")["timeline"] if item.get("event_id") == event_id
        )
        edit = {
            "id": row["id"],
            "original_day": "2026-09-23",
            "kind": "snack",
            "at": MEAL_AT,
            "carbs": 45,
            "insulin": 3,
            "event_id": event_id,
            "agent_session": session_id,
            "portion": 0.5,
            "surcharge_mode": "fpe",
        }
        self.request("/api/treatment", method="POST", body=edit)
        # A snack carries the calculated surcharge like a meal, for half the portion, and keeps the portion.
        self.assertIn(episodes.surcharge_tag("52", 258), FakeNightscout.treatments[-1]["notes"])
        session = agent_store.session(session_id)
        assert session is not None
        stored = session["estimate"]
        self.assertEqual(stored["portion"], 0.5)
        self.assertEqual(agent.records([event_id])[event_id]["agent_portion"], 0.5)
        later = self.request("/api/agent/session?event_id=" + event_id)["session"]
        self.assertEqual((later["estimate"]["portion"], later["fpe"]["mgdl"]), (0.5, "52"))
        self.assertIsNone(agent.portion_value(5))

    def test_meal_card_edit_derives_the_kind_and_checks_on_the_server(self):
        # The card sends what it shows (diary.edit_entry); kind and checks are the server's.
        def row(day, match):
            return next(item for item in day["timeline"] if match(item))

        self.request(
            "/api/treatment",
            method="POST",
            body={"kind": "meal", "at": MEAL_AT, "carbs": "40", "insulin": "4", "alcohol": True},
        )
        self.request(
            "/api/treatment", method="POST", body={"kind": "carbs", "at": "2026-09-23T15:00:00Z", "carbs": "15"}
        )
        day = self.request("/api/day?date=2026-09-23")
        meal = row(day, lambda item: item["kind"] == "meal")
        edit = {"id": meal["id"], "original_day": "2026-09-23", "original_kind": "meal", "at": MEAL_AT}
        result = self.request(
            "/api/entry/edit",
            method="POST",
            body={
                **edit,
                "carbs": 50,
                "insulin": 5,
                "carbs_certainty": "weighed",
                "fat_protein": True,
                "fast": False,
                "dish_name": " Porridge ",
                "description": "mit Banane",
                "place_id": None,
                "notes": "x",
            },
        )
        self.assertEqual(result["day"], "2026-09-23")
        saved = row(result["day_view"], lambda item: item["id"] == meal["id"])
        self.assertEqual(
            (
                Decimal(str(saved["carbs"])),
                Decimal(str(saved["insulin"])),
                saved["carbs_certainty"],
                saved["fat_protein"],
                saved["dish"]["name"],
            ),
            (Decimal(50), Decimal(5), "weighed", True, "Porridge"),
        )
        # The old Alkohol mark has no chip any more and stays.
        self.assertIn("[DAQ:alcohol]", FakeNightscout.treatments[0]["notes"])
        # No carbs: a correction; nothing at all is refused.
        self.request("/api/entry/edit", method="POST", body={**edit, "carbs": 0, "insulin": 2})
        self.assertEqual(FakeNightscout.treatments[0]["eventType"], "Correction Bolus")
        with self.assertRaises(urllib.error.HTTPError) as empty:
            self.request("/api/entry/edit", method="POST", body={**edit, "carbs": 0, "insulin": 0})
        self.assertEqual(empty.exception.code, 400)
        empty.exception.close()
        # Carbs without insulin keep a carbs entry; with insulin it becomes a meal.
        carbs = row(self.request("/api/day?date=2026-09-23"), lambda item: item["kind"] == "carbs")
        edit = {"id": carbs["id"], "original_day": "2026-09-23", "original_kind": "carbs", "at": "2026-09-23T15:00:00Z"}
        self.request("/api/entry/edit", method="POST", body={**edit, "carbs": 20, "insulin": 0})
        self.assertEqual(FakeNightscout.treatments[1]["eventType"], "Carb Correction")
        self.request("/api/entry/edit", method="POST", body={**edit, "carbs": 20, "insulin": 1})
        self.assertEqual(FakeNightscout.treatments[1]["eventType"], "Meal Bolus")
        with self.assertRaises(urllib.error.HTTPError) as unknown:
            self.request("/api/entry/edit", method="POST", body={**edit, "original_kind": "finger", "carbs": 20})
        unknown.exception.close()

    def test_meal_card_edit_sets_a_sport_sessions_effect_and_replaces_basal(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={"kind": "exercise", "at": "2026-09-23T08:00:00Z", "sport_kind": "gym", "duration_minutes": 60},
        )
        session = next(
            item for item in self.request("/api/day?date=2026-09-23")["timeline"] if item["kind"] == "exercise"
        )
        edit = {
            "id": session["id"],
            "original_day": "2026-09-23",
            "original_kind": "exercise",
            "at": "2026-09-23T08:00:00Z",
            "sport_kind": "gym",
            "duration_minutes": 45,
        }
        # The card shows the signed change: −100 lowers by 100 mg/dL.
        result = self.request(
            "/api/entry/edit", method="POST", body={**edit, "sport_effect_change_mgdl": -100, "sport_minutes": 600}
        )
        saved = next(item for item in result["day_view"]["timeline"] if item["kind"] == "exercise")
        self.assertEqual(
            (
                Decimal(saved["sport_effect_mgdl"]),
                saved["sport_effect_custom"],
                saved["sport_minutes"],
                saved["duration_minutes"],
            ),
            (Decimal(100), True, 600, 45),
        )
        result = self.request(
            "/api/entry/edit", method="POST", body={**edit, "sport_effect_change_mgdl": None, "sport_minutes": None}
        )
        saved = next(item for item in result["day_view"]["timeline"] if item["kind"] == "exercise")
        self.assertEqual((saved["sport_effect_custom"], saved["sport_minutes_custom"]), (False, False))
        for wrong in (
            {"sport_effect_change_mgdl": 600},
            {"sport_effect_change_mgdl": ""},
            {"sport_minutes": 10},
            {"duration_minutes": 0},
        ):
            with self.assertRaises(urllib.error.HTTPError) as refused:
                self.request("/api/entry/edit", method="POST", body={**edit, **wrong})
            refused.exception.close()

        old = self.request("/api/basal", method="POST", body={"at": "2026-09-23T06:00:00Z", "units": "17"})
        result = self.request(
            "/api/entry/edit",
            method="POST",
            body={
                "id": old["id"],
                "original_day": "2026-09-23",
                "original_kind": "basal",
                "at": "2026-09-23T06:30:00Z",
                "units": 16,
                "notes": "neu",
            },
        )
        self.assertEqual(result["day"], "2026-09-23")
        basal = self.request("/api/day?date=2026-09-23")["basal"]
        self.assertEqual([item["units"] for item in basal], ["16"])
        self.assertNotEqual(basal[0]["id"], old["id"])
        with self.assertRaises(urllib.error.HTTPError) as refused:
            self.request(
                "/api/entry/edit",
                method="POST",
                body={
                    "id": basal[0]["id"],
                    "original_day": "2026-09-23",
                    "original_kind": "basal",
                    "at": "2026-09-23T06:30:00Z",
                    "units": 0.3,
                },
            )
        refused.exception.close()
        self.assertEqual([item["units"] for item in self.request("/api/day?date=2026-09-23")["basal"]], ["16"])

    def test_window_editor_reads_cgm_per_minute_and_counts_a_candidate_window(self):
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "meal",
                "at": MEAL_AT,
                "carbs": "40",
                "insulin": "4",
            },
        )
        self.request(
            "/api/treatment",
            method="POST",
            body={
                "kind": "correction",
                "at": "2026-09-23T12:30:00Z",
                "insulin": "1",
            },
        )
        meal = self.request("/api/day?date=2026-09-23")["meals"][0]
        self.assertEqual(meal["window"]["start_glucose"], {"value": "100", "tone": "neutral"})
        query = urllib.parse.urlencode({"day": "2026-09-23", "meal_id": meal["id"]})
        editor = self.request("/api/analysis/window-editor?" + query)
        self.assertEqual(
            editor["limits"], {"lead_minutes": 120, "lag_minutes": 120, "min_minutes": 30, "max_minutes": 600}
        )
        readings = {row["t"]: row for row in editor["readings"]}
        self.assertEqual(Decimal(readings["2026-09-23T10:00:00+00:00"]["value"]), Decimal(100))
        self.assertIsNone(readings["2026-09-23T11:00:00+00:00"]["value"])
        self.assertIn("2026-09-23T12:30:00+00:00", readings)
        body = {"day": "2026-09-23", "meal_id": meal["id"], "start": MEAL_AT}
        whole = self.request(
            "/api/analysis/window/preview", method="POST", body={**body, "end": "2026-09-23T13:00:00Z"}
        )
        self.assertEqual((Decimal(whole["carbs_g"]), Decimal(whole["rapid_units"])), (Decimal(40), Decimal(5)))
        self.assertEqual((Decimal(whole["delta_mgdl"]), whole["minutes"], whole["problem"]), (Decimal(20), 180, None))
        short = self.request(
            "/api/analysis/window/preview", method="POST", body={**body, "end": "2026-09-23T12:00:00Z"}
        )
        self.assertEqual((Decimal(short["rapid_units"]), short["missing_glucose"]), (Decimal(4), True))
        early = self.request(
            "/api/analysis/window/preview", method="POST", body={**body, "end": "2026-09-23T10:10:00Z"}
        )
        self.assertIn("30 Minuten", early["problem"])


if __name__ == "__main__":
    unittest.main()
