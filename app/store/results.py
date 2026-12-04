"""Stored analysis results. A result is valid only for the input fingerprint it was computed from."""

from __future__ import annotations

import json
from datetime import UTC, datetime

from app.store.db import connect


def day_result(day: str, fingerprint: str) -> dict | None:
    with connect() as db:
        row = db.execute("SELECT payload FROM day_results WHERE day=? AND fingerprint=?", (day, fingerprint)).fetchone()
    return json.loads(row["payload"]) if row else None


def save_day_result(day: str, fingerprint: str, payload: dict) -> None:
    with connect() as db:
        db.execute(
            "INSERT INTO day_results(day,fingerprint,payload,computed_at) VALUES(?,?,?,?) "
            "ON CONFLICT(day) DO UPDATE SET fingerprint=excluded.fingerprint,payload=excluded.payload,"
            "computed_at=excluded.computed_at",
            (
                day,
                fingerprint,
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                datetime.now(UTC).isoformat(),
            ),
        )


def summary_result(key: str, fingerprint: str) -> dict | None:
    with connect() as db:
        row = db.execute(
            "SELECT payload FROM summary_results WHERE key=? AND fingerprint=?", (key, fingerprint)
        ).fetchone()
    return json.loads(row["payload"]) if row else None


def save_summary_result(key: str, fingerprint: str, payload: dict) -> None:
    with connect() as db:
        db.execute(
            "INSERT INTO summary_results(key,fingerprint,payload,computed_at) VALUES(?,?,?,?) "
            "ON CONFLICT(key) DO UPDATE SET fingerprint=excluded.fingerprint,payload=excluded.payload,"
            "computed_at=excluded.computed_at",
            (
                key,
                fingerprint,
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                datetime.now(UTC).isoformat(),
            ),
        )


def day_inputs(start: datetime, end: datetime, day: str, shared: list | None = None) -> list:
    """Everything a calculated day reads from SQLite, in a compact comparable form.
    Mirror rows are only ever rewritten with a new synced_at or deleted, so count, newest
    sync time and total size identify them; the small local tables are taken in full.
    `shared` is shared_inputs() when the caller already read it for other days."""
    lo, hi = start.isoformat(), end.isoformat()
    with connect() as db:
        rows: list = [
            tuple(
                db.execute(
                    f"SELECT COUNT(*), MAX(synced_at), SUM(LENGTH(payload)), MAX(id), MIN(id) FROM {table} "
                    "WHERE at>=? AND at<?",
                    (lo, hi),
                ).fetchone()
            )
            for table in ("entries", "treatments")
        ]
        rows += [
            [tuple(row) for row in db.execute(sql, args).fetchall()]
            for sql, args in (
                (
                    "SELECT id,at,units,notes,nightscout_synced FROM basal_doses WHERE at>=? AND at<? ORDER BY id",
                    (lo, hi),
                ),
                ("SELECT 1 FROM synced_days WHERE day=?", (day,)),
                ("SELECT event_id,place_id FROM entry_locations WHERE at>=? AND at<? ORDER BY event_id", (lo, hi)),
                (
                    "SELECT event_id,dish_id,description FROM meal_records WHERE at>=? AND at<? ORDER BY event_id",
                    (lo, hi),
                ),
            )
        ]
        if shared is None:
            shared = _shared_inputs(db)
    return rows + shared


def mirror_inputs(start: datetime, end: datetime) -> list:
    """The mirrored readings and treatments between start and end in the compact form of day_inputs."""
    lo, hi = start.isoformat(), end.isoformat()
    with connect() as db:
        return [
            tuple(
                db.execute(
                    f"SELECT COUNT(*), MAX(synced_at), SUM(LENGTH(payload)), MAX(id), MIN(id) FROM {table} "
                    "WHERE at>=? AND at<?",
                    (lo, hi),
                ).fetchone()
            )
            for table in ("entries", "treatments")
        ]


def shared_inputs() -> list:
    """The part of day_inputs that is the same for every day: settings, profile and marks."""
    with connect() as db:
        return _shared_inputs(db)


def _shared_inputs(db) -> list:
    queries = (
        "SELECT id,effective_at FROM settings_versions ORDER BY id",
        "SELECT start_at,profile_id,profile_name,timezone,isf_schedule,ic_schedule,target_schedule "
        "FROM nightscout_profiles ORDER BY start_at",
        "SELECT meal_id,start_at,end_at FROM analysis_windows ORDER BY meal_id",
        "SELECT session_id,effect_mgdl FROM sport_session_effects ORDER BY session_id",
        "SELECT session_id,minutes FROM sport_session_minutes ORDER BY session_id",
        "SELECT meal_id FROM analysis_exclusions ORDER BY meal_id",
        "SELECT day,day_type FROM analysis_day_types ORDER BY day",
        "SELECT start_day,end_day FROM vacation_periods ORDER BY id",
        "SELECT id,name FROM places ORDER BY id",
        "SELECT start_at,zone FROM timezone_periods ORDER BY start_at,id",
        "SELECT id,name FROM dishes ORDER BY id",
    )
    return [[tuple(row) for row in db.execute(sql).fetchall()] for sql in queries]
