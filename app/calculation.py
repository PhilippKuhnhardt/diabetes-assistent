"""Meal-endpoint calculation: wrappers of core calculation.rs, where the model and its assumptions are documented."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal, getcontext

from app import core

getcontext().prec = 28


def dec(value: object) -> Decimal:
    return Decimal(str(value))


def insulin_remaining(minutes: Decimal) -> Decimal:
    """Share of a rapid dose that has not acted yet, `minutes` after the injection."""
    return core.call("calculation.insulin_remaining", minutes=minutes)


def isf_at(moment: datetime, schedule: list[dict], timezone: str) -> Decimal:
    return core.call("calculation.isf_at", moment=moment, schedule=schedule, timezone=timezone)


def interpolate_glucose(entries: list[dict], moment: datetime, max_gap_minutes: int = 15) -> dict:
    """Piecewise linear interpolation; no silent nearest-reading substitution."""
    return core.call("calculation.interpolate_glucose", entries=entries, moment=moment, max_gap_minutes=max_gap_minutes)


def calculate_episode(
    episode: dict,
    all_treatments: list[dict],
    entries: list[dict],
    settings: dict,
    sport_effect_mgdl: Decimal = Decimal(0),
    manual_window: dict | None = None,
) -> dict:
    """Solve one endpoint balance for every carb and rapid dose in a meal window.

    A user-confirmed manual window replaces the automatic start and endpoint.
    Its start may lie after the recorded meal time (e.g. eating began later);
    the meal's own entry, carbs and bolus, always counts in full.
    """
    return core.call(
        "calculation.calculate_episode",
        episode=episode,
        all_treatments=all_treatments,
        entries=entries,
        settings=settings,
        sport_effect_mgdl=sport_effect_mgdl,
        manual_window=manual_window,
    )
