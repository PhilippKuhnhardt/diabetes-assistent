"""Local mirror of Nightscout CGM readings and treatments, per synced day."""

from __future__ import annotations

import json
from datetime import UTC, datetime

from app.store.db import connect


def _utc_iso(value: str) -> str:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(UTC).isoformat()


def mirror_day(day: str, entries: list[dict], treatments: list[dict], start: datetime, end: datetime) -> None:
    """Replace authoritative records in the fetched range; preserve other days. A table whose rows
    come back unchanged is left alone, and a row that comes back unchanged keeps its synced_at, so
    every stored result that reads it (also the neighbouring day, whose range overlaps) stays valid
    until Nightscout really has something new there."""
    now = datetime.now(UTC).isoformat()
    lo, hi = start.isoformat(), end.isoformat()
    rows = {
        "entries": [
            (
                str(entry.get("_id") or f"entry:{entry.get('date')}:{entry.get('type')}"),
                _utc_iso(entry["dateString"])
                if entry.get("dateString")
                else datetime.fromtimestamp(entry["date"] / 1000, UTC).isoformat(),
                json.dumps(entry),
            )
            for entry in entries
        ],
        "treatments": [],
    }
    for treatment in treatments:
        at = (
            _utc_iso(treatment["created_at"])
            if treatment.get("created_at")
            else datetime.fromtimestamp(treatment["date"] / 1000, UTC).isoformat()
        )
        key = str(treatment.get("_id") or treatment.get("identifier") or f"treatment:{at}:{treatment.get('eventType')}")
        rows["treatments"].append((key, at, json.dumps(treatment)))
    with connect() as db:
        for table, fresh in rows.items():
            stored = {
                (row[0], row[1], row[2]): row[3]
                for row in db.execute(f"SELECT id,at,payload,synced_at FROM {table} WHERE at>=? AND at<?", (lo, hi))
            }
            if set(stored) == set(fresh):
                continue
            db.execute(f"DELETE FROM {table} WHERE at>=? AND at<?", (lo, hi))
            # An unchanged row keeps its synced_at: the neighbouring day's range overlaps this one, and
            # its stored result stays valid while its own rows are unchanged.
            db.executemany(
                f"INSERT OR REPLACE INTO {table}(id,at,payload,synced_at) VALUES(?,?,?,?)",
                [(*row, stored.get(row, now)) for row in fresh],
            )
        db.execute(
            "INSERT INTO synced_days(day,synced_at) VALUES(?,?) ON CONFLICT(day) DO UPDATE SET synced_at=excluded.synced_at",
            (day, now),
        )


def cached_between(start: datetime, end: datetime) -> tuple[list[dict], list[dict]]:
    lo, hi = start.isoformat(), end.isoformat()
    with connect() as db:
        entries = db.execute("SELECT payload FROM entries WHERE at>=? AND at<? ORDER BY at", (lo, hi)).fetchall()
        treatments = db.execute("SELECT payload FROM treatments WHERE at>=? AND at<? ORDER BY at", (lo, hi)).fetchall()
    return [json.loads(row["payload"]) for row in entries], [json.loads(row["payload"]) for row in treatments]


def first_cached_at() -> str | None:
    """Earliest mirrored CGM reading, treatment or local basal dose (UTC ISO), or None for an empty mirror."""
    with connect() as db:
        row = db.execute(
            "SELECT MIN(at) AS at FROM (SELECT MIN(at) AS at FROM entries "
            "UNION ALL SELECT MIN(at) FROM treatments UNION ALL SELECT MIN(at) FROM basal_doses)"
        ).fetchone()
    return row["at"] if row else None


def delete_cached_treatment(record_id: str) -> None:
    with connect() as db:
        db.execute("DELETE FROM treatments WHERE id=?", (record_id,))


def never_synced(days: list[str]) -> list[str]:
    """The given days that were never mirrored from Nightscout, in the given order."""
    with connect() as db:
        known = {row["day"] for row in db.execute("SELECT day FROM synced_days")}
    return [day for day in days if day not in known]


def synced_at(day: str) -> str | None:
    with connect() as db:
        row = db.execute("SELECT synced_at FROM synced_days WHERE day=?", (day,)).fetchone()
    return row["synced_at"] if row else None
