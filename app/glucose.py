"""Current Nightscout CGM status for the persistent header."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal

from app import core


def limits(settings: dict | None) -> tuple[Decimal, Decimal]:
    """The low and high limit in mg/dL (settings low_limit_mgdl / high_limit_mgdl, default 70 / 250)."""
    return core.call("glucose.limits", settings=settings)


def shown(mgdl, settings: dict | None, signed: bool = False) -> str:
    """A glucose value or change (mg/dL) as push messages show it: whole mg/dL, or mmol/L with one decimal
    (settings glucose_unit), decimal comma in German."""
    return core.call("glucose.shown", mgdl=mgdl, settings=settings, signed=signed)


def tone(value, at: datetime, settings: dict) -> str:
    """Colour class of a CGM value: below the low limit, above the high limit, else inside or outside the
    target range."""
    return core.call("glucose.tone", value=value, at=at, settings=settings)


def trend(points: list[tuple[datetime, Decimal]]) -> dict | None:
    """Least-squares slope over the CGM values of the last 15 minutes up to the latest value,
    expressed as the change per 15 minutes. Needs at least 5 minutes of course; a change below
    5 mg/dL per 15 minutes counts as flat, from 30 mg/dL (2 mg/dL/min) as fast."""
    return core.call("glucose.trend", points=points)


def current_status(entries: list[dict], settings: dict, now: datetime | None = None) -> dict:
    now = core.now_or(now)
    return core.call("glucose.current_status", entries=entries, settings=settings, now=now)
