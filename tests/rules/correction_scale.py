"""correction_scale.rs: a correction as a scale by how fast the last main meal rose."""

from __future__ import annotations

from datetime import datetime

from app import core


def meal_rise(entries: list[dict], treatments: list[dict], now: datetime) -> dict | None:
    return core.call("correction_scale.meal_rise", entries=entries, treatments=treatments, now=now)


def scale(result: dict, rise: dict | None) -> dict | None:
    return core.call("correction_scale.scale", result=result, rise=rise)


def situation(treatments: list[dict], now: datetime) -> dict:
    return core.call("correction_scale.situation", treatments=treatments, now=now)


def dose_range(normal_units, correction: bool, tempo: str | None = None, situation: dict | None = None) -> dict:
    return core.call(
        "correction_scale.dose_range",
        normal_units=normal_units,
        correction=correction,
        tempo=tempo,
        situation=situation,
    )
