"""split.rs: split bolus for large main meals."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal

from app import core


def offer(carbs: Decimal, snack: bool, settings: dict, fat: bool = False) -> dict | None:
    return core.call("split.offer", carbs=carbs, snack=snack, settings=settings, fat=fat)


def worth_it(full_units, settings: dict) -> bool:
    return core.call("split.worth_it", full_units=full_units, settings=settings)


def parts(full_units: Decimal, first_percent: int, later_units: Decimal | None = None) -> tuple[Decimal, Decimal]:
    return core.call("split.parts", full_units=full_units, first_percent=first_percent, later_units=later_units)


def open_plan(treatments: list[dict], now: datetime) -> dict | None:
    return core.call("split.open_plan", treatments=treatments, now=now)
