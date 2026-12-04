"""Early low and high warnings. Wrappers of core glucose_alerts.rs, where the rule and the replays behind its
numbers are documented."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal

from app import core


def forecast(entries: list[dict], found: dict, now: datetime, fade: Decimal | None = None) -> dict | None:
    """Forecast every 5 minutes for the next hour from the latest fresh CGM reading, or None."""
    return core.call("glucose_alerts.forecast", entries=entries, found=found, now=now, fade=fade)


def warnings(
    entries: list[dict],
    found: dict,
    now: datetime,
    timezone_name: str,
    low_pause_minutes: int | None = None,
    high_pause_minutes: int | None = None,
    low_mgdl: Decimal | None = None,
    high_mgdl: Decimal | None = None,
) -> list[dict]:
    """The low and high warnings due now: kind, the glucose now, when and how far the forecast crosses.
    No low warning within low_pause_minutes after a carb entry, no high warning within
    high_pause_minutes after rapid insulin (0 = no pause). None takes the core's default."""
    return core.call(
        "glucose_alerts.warnings",
        entries=entries,
        found=found,
        now=now,
        timezone_name=timezone_name,
        low_pause_minutes=low_pause_minutes,
        high_pause_minutes=high_pause_minutes,
        low_mgdl=low_mgdl,
        high_mgdl=high_mgdl,
    )
