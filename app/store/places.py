"""The user's eating places with their spots, and where each diary carb entry was eaten.
Local only, never sent to Nightscout; positions of entries are not stored."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime

from app.i18n import tr
from app.store.db import connect, inserted_id


def _now() -> str:
    return datetime.now(UTC).isoformat()


def all_places() -> list[dict]:
    with connect() as db:
        rows = db.execute("SELECT id,name,quick,fallback,adjust FROM places ORDER BY name COLLATE NOCASE,id").fetchall()
    return [
        {**dict(row), "quick": bool(row["quick"]), "fallback": bool(row["fallback"]), "adjust": bool(row["adjust"])}
        for row in rows
    ]


def all_spots() -> list[dict]:
    with connect() as db:
        rows = db.execute("SELECT id,place_id,lat,lon FROM place_spots ORDER BY id").fetchall()
    return [dict(row) for row in rows]


def place_counts() -> dict[int, int]:
    with connect() as db:
        rows = db.execute(
            "SELECT place_id,COUNT(*) AS n FROM entry_locations WHERE place_id IS NOT NULL GROUP BY place_id"
        ).fetchall()
    return {row["place_id"]: row["n"] for row in rows}


def _check_name(db: sqlite3.Connection, name: str, place_id: int | None) -> None:
    if db.execute("SELECT 1 FROM places WHERE name=? COLLATE NOCASE AND id IS NOT ?", (name, place_id)).fetchone():
        raise ValueError(tr("Einen Ort mit diesem Namen gibt es schon"))


def _check_place(db: sqlite3.Connection, place_id: int) -> None:
    if not db.execute("SELECT 1 FROM places WHERE id=?", (place_id,)).fetchone():
        raise ValueError(tr("Ort nicht gefunden"))


def create_place(name: str) -> int:
    with connect() as db:
        _check_name(db, name, None)
        return inserted_id(db.execute("INSERT INTO places(name,created_at) VALUES(?,?)", (name, _now())))


def rename_place(place_id: int, name: str) -> None:
    with connect() as db:
        _check_place(db, place_id)
        _check_name(db, name, place_id)
        db.execute("UPDATE places SET name=? WHERE id=?", (name, place_id))


def set_quick(place_id: int, quick: bool) -> None:
    """Whether the place has its own chip in the entry form; the others sit behind "Weitere"."""
    with connect() as db:
        _check_place(db, place_id)
        db.execute("UPDATE places SET quick=? WHERE id=?", (int(quick), place_id))


def set_adjust(place_id: int, adjust: bool) -> None:
    """Whether the dose of main meals at the place is scaled by its own place factor."""
    with connect() as db:
        _check_place(db, place_id)
        db.execute("UPDATE places SET adjust=? WHERE id=?", (int(adjust), place_id))


def set_fallback(place_id: int, fallback: bool) -> None:
    """The place preselected when the position lies in no spot (Auswärts); at most one."""
    with connect() as db:
        _check_place(db, place_id)
        if fallback:
            db.execute("UPDATE places SET fallback=0 WHERE id<>?", (place_id,))
        db.execute("UPDATE places SET fallback=? WHERE id=?", (int(fallback), place_id))


def delete_place(place_id: int) -> None:
    """Entries of a deleted place lose their place."""
    with connect() as db:
        db.execute("DELETE FROM entry_locations WHERE place_id=?", (place_id,))
        db.execute("DELETE FROM place_spots WHERE place_id=?", (place_id,))
        db.execute("DELETE FROM places WHERE id=?", (place_id,))


def add_spot(place_id: int, spot: dict) -> int:
    with connect() as db:
        _check_place(db, place_id)
        spot_id = inserted_id(
            db.execute(
                "INSERT INTO place_spots(place_id,lat,lon,created_at) VALUES(?,?,?,?)",
                (place_id, spot["lat"], spot["lon"], _now()),
            )
        )
    return spot_id


def delete_spot(spot_id: int) -> None:
    """Entries keep their place; a spot only decides future suggestions."""
    with connect() as db:
        db.execute("DELETE FROM place_spots WHERE id=?", (spot_id,))


def entry_places() -> dict[str, int]:
    """Place id per diary entry (event id) that has one."""
    with connect() as db:
        rows = db.execute("SELECT event_id,place_id FROM entry_locations WHERE place_id IS NOT NULL").fetchall()
    return {row["event_id"]: row["place_id"] for row in rows}


def set_entry_location(event_id: str, at: datetime, place_id: int | None) -> None:
    """Record where an entry was eaten; no place removes the record."""
    with connect() as db:
        if place_id is None:
            db.execute("DELETE FROM entry_locations WHERE event_id=?", (event_id,))
            return
        _check_place(db, place_id)
        db.execute(
            "INSERT INTO entry_locations(event_id,at,place_id,updated_at) VALUES(?,?,?,?) "
            "ON CONFLICT(event_id) DO UPDATE SET at=excluded.at,place_id=excluded.place_id,"
            "updated_at=excluded.updated_at",
            (event_id, at.astimezone(UTC).isoformat(), place_id, _now()),
        )
