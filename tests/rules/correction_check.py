"""correction_check.rs: the "BZ prüfen" reminder."""

from __future__ import annotations

from datetime import datetime

from app import core


def due(entries: list[dict], found: dict, treatments: list[dict], now: datetime) -> dict | None:
    return core.call("correction_check.due", entries=entries, found=found, treatments=treatments, now=now)
