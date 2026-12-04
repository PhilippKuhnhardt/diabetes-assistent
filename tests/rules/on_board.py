"""on_board.rs: what still acts on glucose right now."""

from __future__ import annotations

from datetime import datetime, timedelta
from decimal import Decimal

from app import core


def stomach(entries: list[tuple[datetime, Decimal]]) -> list[list[float]]:
    return core.call("on_board.stomach", entries=entries)


def attach_stomach(rows: list[dict]) -> list[dict]:
    """Writes each row's absorption curve into the row itself, as the core's caller sees it."""
    for item, new in zip(rows, core.call("on_board.attach_stomach", rows=rows), strict=True):
        item.update(new)
    return rows


def carb_left(row: dict, moment: datetime) -> Decimal:
    return core.call("on_board.carb_left", row=row, moment=moment)


def stomach_grams(treatments: list[dict], now: datetime) -> Decimal:
    return core.call("on_board.stomach_grams", treatments=treatments, now=now)


def surcharge_remaining(minutes: Decimal, duration: Decimal | None = None) -> Decimal:
    return core.call("on_board.surcharge_remaining", minutes=minutes, duration=duration)


def sport_minutes(item: dict, settings: dict, overrides: dict | None = None) -> Decimal:
    return core.call("on_board.sport_minutes", item=item, settings=settings, overrides=overrides)


def sport_share(item: dict, start: datetime, end: datetime, duration: Decimal | None = None) -> Decimal:
    return core.call("on_board.sport_share", item=item, start=start, end=end, duration=duration)


def sources(
    treatments: list[dict],
    now: datetime,
    settings: dict,
    carb_factor,
    surcharge_mgdl: Decimal | None,
    keep_all: bool = False,
    sport_overrides: dict | None = None,
    fat_surcharge_mgdl: Decimal = Decimal(0),
    scale=None,
    sport_minutes_overrides: dict | None = None,
) -> dict:
    """carb_factor(at) gives the IE/KE of a carb entry made at `at`, scale(item) an entry's place factor; the core
    takes both as data."""
    carb_factors = [
        [item["at"], carb_factor(item["at"])] for item in treatments if Decimal(str(item.get("carbs") or 0)) > 0
    ]
    return core.call(
        "on_board.sources",
        treatments=treatments,
        now=now,
        settings=settings,
        carb_factors=carb_factors,
        scales=[scale(item) for item in treatments] if scale else None,
        surcharge_mgdl=surcharge_mgdl,
        keep_all=keep_all,
        sport_overrides=sport_overrides,
        fat_surcharge_mgdl=fat_surcharge_mgdl,
        sport_minutes_overrides=sport_minutes_overrides,
    )


def effects_at(found: dict, moment: datetime, cutoff: datetime | None = None) -> dict:
    return core.call("on_board.effects_at", found=found, moment=moment, cutoff=cutoff)


def forecast_band(lowering_mgdl: Decimal, raising_mgdl: Decimal) -> tuple[Decimal, Decimal]:
    return core.call("on_board.forecast_band", lowering_mgdl=lowering_mgdl, raising_mgdl=raising_mgdl)


def summary(found: dict, now: datetime) -> dict:
    return core.call("on_board.summary", found=found, now=now)


def timeline(
    found: dict, entries: list[dict], start: datetime, end: datetime, horizon: timedelta = timedelta(hours=3)
) -> list[dict]:
    return core.call(
        "on_board.timeline", found=found, entries=entries, start=start, end=end, horizon_seconds=horizon.total_seconds()
    )
