"""Small Nightscout v1 adapter. Credentials come from the server environment."""

from __future__ import annotations

import hashlib
import json
import os
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.i18n import tr


class NightscoutError(Exception):
    pass


# How often this process has written to Nightscout. A local copy mirrored before a write may miss it.
_writes = 0
_writes_lock = threading.Lock()


def write_count() -> int:
    return _writes


def is_configured() -> bool:
    return bool(os.environ.get("NIGHTSCOUT_URL", "").strip() and os.environ.get("NIGHTSCOUT_CREDENTIAL", "").strip())


def _request(method: str, path: str, query: dict | None = None, body: object | None = None):
    global _writes
    base = os.environ.get("NIGHTSCOUT_URL", "").strip().rstrip("/")
    credential = os.environ.get("NIGHTSCOUT_CREDENTIAL", "").strip()
    if not base or not credential:
        raise NightscoutError(tr("Nightscout-Zugang in Umgebungsvariablen fehlt"))
    parsed = urllib.parse.urlparse(base)
    if parsed.scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1"):
        raise NightscoutError(tr("Nightscout muss per HTTPS erreichbar sein"))
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise NightscoutError(tr("Ungültige Nightscout-URL"))
    params = dict(query or {})
    mode = os.environ.get("NIGHTSCOUT_AUTH_MODE", "secret")
    headers = {"Accept": "application/json", "User-Agent": "DiabetesAnalysisPoC/1"}
    if mode == "secret":
        headers["api-secret"] = hashlib.sha1(credential.encode("utf-8")).hexdigest()
    elif mode == "token":
        params["token"] = credential
    else:
        raise NightscoutError(tr("Unbekannte Nightscout-Anmeldung"))
    url = base + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = json.dumps(body).encode("utf-8") if body is not None else None
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    if method != "GET":
        with _writes_lock:
            _writes += 1
    try:
        with urllib.request.urlopen(request, timeout=18) as response:
            raw = response.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise NightscoutError(tr("Nightscout lehnt die Anmeldung ab")) from None
        raise NightscoutError(tr("Nightscout antwortet mit HTTP {status}", status=error.code)) from None
    except urllib.error.URLError:
        raise NightscoutError(tr("Nightscout ist nicht erreichbar")) from None
    except ValueError, json.JSONDecodeError:
        raise NightscoutError(tr("Ungültige Antwort von Nightscout")) from None


def fetch_recent_glucose(now: datetime) -> list[dict]:
    start_ms = int((now - timedelta(hours=1)).timestamp() * 1000)
    end_ms = int(now.timestamp() * 1000)
    entries = _request(
        "GET",
        "/api/v1/entries/sgv.json",
        {
            "find[date][$gte]": start_ms,
            "find[date][$lt]": end_ms + 1,
            "count": 1000,
        },
    )
    if not isinstance(entries, list):
        raise NightscoutError(tr("Nightscout lieferte unerwartete CGM-Daten"))
    if len(entries) >= 1000:
        raise NightscoutError(tr("Zu viele CGM-Werte in der letzten Stunde"))
    return entries


def fetch_range(start: datetime, end: datetime) -> tuple[list[dict], list[dict]]:
    entries = []
    cursor = start
    while cursor < end:
        chunk_end = min(cursor + timedelta(hours=8), end)
        start_ms = int(cursor.timestamp() * 1000)
        end_ms = int(chunk_end.timestamp() * 1000)
        chunk = _request(
            "GET",
            "/api/v1/entries/sgv.json",
            {
                "find[date][$gte]": start_ms,
                "find[date][$lt]": end_ms,
                "count": 1000,
            },
        )
        if not isinstance(chunk, list):
            raise NightscoutError(tr("Nightscout lieferte unerwartete CGM-Daten"))
        if len(chunk) >= 1000:
            raise NightscoutError("Zu viele CGM-Werte in einem 8-Stunden-Abschnitt")
        entries.extend(chunk)
        cursor = chunk_end
    treatments = _request(
        "GET",
        "/api/v1/treatments.json",
        {
            "find[created_at][$gte]": start.isoformat().replace("+00:00", "Z"),
            "find[created_at][$lt]": end.isoformat().replace("+00:00", "Z"),
            "count": 1000,
        },
    )
    if not isinstance(entries, list) or not isinstance(treatments, list):
        raise NightscoutError(tr("Nightscout lieferte unerwartete Daten"))
    if len(treatments) >= 1000:
        raise NightscoutError(tr("Zu viele Nightscout-Behandlungen für eine Abfrage"))
    return entries, treatments


def fetch_current_profile() -> dict | None:
    try:
        record = _request("GET", "/api/v1/profile/current")
    except NightscoutError as error:
        # Older Nightscout releases may not expose /profile/current.
        if "HTTP 404" not in str(error):
            raise
        records = _request("GET", "/api/v1/profile.json", {"count": 1})
        if not isinstance(records, list):
            raise NightscoutError(tr("Nightscout lieferte ein ungültiges Profil")) from None
        record = records[0] if records else None
    if record is None:
        return None
    if isinstance(record, list):
        record = record[0] if record else None
    return record


def fetch_profiles() -> list[dict]:
    """Read Nightscout's current profile and normalize its ISF and I:C schedules."""
    record = fetch_current_profile()
    if record is None:
        return []
    try:
        start = datetime.fromisoformat(str(record["startDate"]).replace("Z", "+00:00"))
        if start.tzinfo is None:
            raise ValueError
        start_at = start.astimezone(UTC).isoformat().replace("+00:00", "Z")
        profile_name = str(record["defaultProfile"])
        profile = record["store"][profile_name]
        profile_timezone = str(profile["timezone"])
        ZoneInfo(profile_timezone)
        units = str(profile.get("units", "mg/dl")).strip().lower().replace(" ", "")
        if units in ("mmol", "mmol/l", "mmoll"):
            conversion = Decimal("18.0182")
        elif units in ("mg/dl", "mgdl"):
            conversion = Decimal(1)
        else:
            raise ValueError
        source_schedule = profile["sens"]
        if not isinstance(source_schedule, list) or not source_schedule or len(source_schedule) > 48:
            raise ValueError
        schedule = []
        seen = set()
        for row in source_schedule:
            time_text = row.get("time")
            if isinstance(time_text, str) and len(time_text) == 5 and time_text[2:3] == ":":
                hour, minute = int(time_text[:2]), int(time_text[3:5])
            else:
                seconds = int(row["timeAsSeconds"])
                if not 0 <= seconds < 86400 or seconds % 60:
                    raise ValueError
                hour, minute = divmod(seconds // 60, 60)
            if not (0 <= hour < 24 and 0 <= minute < 60):
                raise ValueError
            start_minute = hour * 60 + minute
            value = Decimal(str(row["value"])) * conversion
            if not (0 <= start_minute < 1440 and 0 < value <= 1000) or start_minute in seen:
                raise ValueError
            seen.add(start_minute)
            schedule.append({"start_minute": start_minute, "mgdl_per_unit": str(value)})
        if 0 not in seen:
            raise ValueError
        schedule.sort(key=lambda item: item["start_minute"])
        ratio_schedule = []
        ratio_seen = set()
        source_ratios = profile.get("carbratio", [])
        if not isinstance(source_ratios, list) or len(source_ratios) > 48:
            raise ValueError
        for row in source_ratios:
            time_text = row.get("time")
            if isinstance(time_text, str) and len(time_text) == 5 and time_text[2:3] == ":":
                hour, minute = int(time_text[:2]), int(time_text[3:5])
            else:
                seconds = int(row["timeAsSeconds"])
                if not 0 <= seconds < 86400 or seconds % 60:
                    raise ValueError
                hour, minute = divmod(seconds // 60, 60)
            start_minute = hour * 60 + minute
            value = Decimal(str(row["value"]))
            if not (0 <= hour < 24 and 0 <= minute < 60 and 0 < value <= 1000) or start_minute in ratio_seen:
                raise ValueError
            ratio_seen.add(start_minute)
            ratio_schedule.append({"start_minute": start_minute, "grams_per_unit": str(value)})
        if ratio_schedule and 0 not in ratio_seen:
            raise ValueError
        ratio_schedule.sort(key=lambda item: item["start_minute"])
        targets = {}
        for field in ("target_low", "target_high"):
            rows = profile.get(field, [])
            if not isinstance(rows, list) or len(rows) > 48:
                raise ValueError
            values = {}
            for row in rows:
                seconds = row.get("timeAsSeconds")
                if seconds is None:
                    hour, minute = map(int, str(row["time"]).split(":"))
                    minute_of_day = hour * 60 + minute
                else:
                    seconds = int(seconds)
                    if seconds % 60:
                        raise ValueError
                    minute_of_day = seconds // 60
                value = Decimal(str(row["value"])) * conversion
                if not 0 <= minute_of_day < 1440 or not 0 < value <= 1000 or minute_of_day in values:
                    raise ValueError
                values[minute_of_day] = value
            targets[field] = values
        target_schedule = []
        low, high = targets["target_low"], targets["target_high"]
        if low and high:
            if 0 not in low or 0 not in high:
                raise ValueError
            for minute_of_day in sorted(low.keys() | high.keys()):
                lower = low[max(key for key in low if key <= minute_of_day)]
                upper = high[max(key for key in high if key <= minute_of_day)]
                if lower > upper:
                    raise ValueError
                target_schedule.append({"start_minute": minute_of_day, "low_mgdl": str(lower), "high_mgdl": str(upper)})
        return [
            {
                "start_at": start_at,
                "profile_id": str(record.get("_id", "")),
                "profile_name": profile_name,
                "timezone": profile_timezone,
                "isf_schedule": schedule,
                "ic_schedule": ratio_schedule,
                "target_schedule": target_schedule,
            }
        ]
    except AttributeError, KeyError, TypeError, ValueError, InvalidOperation, ZoneInfoNotFoundError:
        raise NightscoutError(tr("Nightscout lieferte ein ungültiges Profil")) from None


def update_profile_schedule(field: str, values: list[dict], expected_profile_id: str) -> list[dict]:
    """Update one schedule on the current Nightscout profile, preserving other fields."""
    if field not in ("carbratio", "sens"):
        raise ValueError(tr("Unbekannter Profil-Zeitplan"))
    value_key = "grams_per_unit" if field == "carbratio" else "mgdl_per_unit"
    record = fetch_current_profile()
    if not isinstance(record, dict) or not record.get("_id") or str(record["_id"]) != expected_profile_id:
        raise NightscoutError(tr("Nightscout-Profil hat sich geändert. Bitte neu synchronisieren"))
    try:
        profile = record["store"][record["defaultProfile"]]
        rows = profile[field]
        if len(rows) != len(values):
            raise ValueError
        units = str(profile.get("units", "mg/dl")).strip().lower().replace(" ", "")
        conversion = Decimal("18.0182") if field == "sens" and units in ("mmol", "mmol/l", "mmoll") else Decimal(1)
        if field == "sens" and units not in ("mmol", "mmol/l", "mmoll", "mg/dl", "mgdl"):
            raise ValueError
        new_values = {}
        for item in values:
            minute = int(item["start_minute"])
            value = Decimal(str(item[value_key]))
            if minute in new_values or not (0 < value <= 1000):
                raise ValueError
            new_values[minute] = value
        for row in rows:
            seconds = int(row.get("timeAsSeconds", -1))
            if seconds < 0 and isinstance(row.get("time"), str):
                hour, minute_text = row["time"].split(":")
                seconds = (int(hour) * 60 + int(minute_text)) * 60
            minute = seconds // 60
            if seconds % 60 or minute not in new_values:
                raise ValueError
            row["value"] = float(new_values.pop(minute) / conversion)
        if new_values:
            raise ValueError
    except KeyError, TypeError, ValueError, InvalidOperation:
        raise NightscoutError(tr("Ungültiger Profil-Zeitplan")) from None
    _request("PUT", "/api/v1/profile/", body=record)
    profiles = fetch_profiles()
    actual = profiles[0]["ic_schedule" if field == "carbratio" else "isf_schedule"] if profiles else []
    requested = {int(item["start_minute"]): Decimal(str(item[value_key])) for item in values}
    if len(actual) != len(requested) or any(
        requested.get(item["start_minute"]) is None
        or abs(requested[item["start_minute"]] - Decimal(item[value_key])) > Decimal("0.001")
        for item in actual
    ):
        raise NightscoutError(tr("Nightscout hat den Profil-Zeitplan nicht bestätigt"))
    return profiles


def write_treatment(record: dict) -> None:
    response = _request("POST", "/api/v1/treatments.json", body=[record])
    # Nightscout versions differ in the POST response. Verify a nonempty response
    # against the authoritative treatments endpoint before calling it a rejection.
    if isinstance(response, list) and response:
        at = datetime.fromisoformat(record["created_at"].replace("Z", "+00:00"))
        found = _request(
            "GET",
            "/api/v1/treatments.json",
            {
                "find[created_at][$gte]": (at - timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
                "find[created_at][$lt]": (at + timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
                "count": 100,
            },
        )
        identifier = record.get("identifier")
        if not isinstance(found, list) or not any(
            item.get("identifier") == identifier or f"[DAE:{identifier}]" in str(item.get("notes") or "")
            for item in found
        ):
            raise NightscoutError(tr("Nightscout hat den Eintrag nicht bestätigt"))


def delete_treatment(record_id: str) -> None:
    safe_id = urllib.parse.quote(record_id, safe="")
    _request("DELETE", f"/api/v1/treatments/{safe_id}")


def update_treatment(record_id: str, record: dict) -> None:
    """Update a Nightscout v1 treatment by its authoritative ID."""
    if not record_id or record.get("_id") != record_id:
        raise NightscoutError(tr("Eintrag-ID stimmt nicht überein"))
    _request("PUT", "/api/v1/treatments", body=record)
