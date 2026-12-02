"""dosing.rs: the dose help's options."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

from app import core


def half_units(units: Decimal) -> Decimal:
    return core.call("dosing.half_units", units=units)


def suggest(
    carbs: object,
    settings: dict,
    entries: list[dict],
    treatments: list[dict],
    now: datetime | None = None,
    activity_change: object = 0,
    units_per_ke: Decimal | None = None,
    auto_units_per_ke: Decimal | None = None,
    auto_surcharge_mgdl: Decimal | None = None,
    surcharge_share=None,
    on_board: dict | None = None,
    finger: list[dict] | None = None,
    hold_rise: bool = False,
) -> dict:
    """surcharge_share may be a callable of the grams, as services/dose_help passes it; the core takes its value."""
    if callable(surcharge_share):
        try:
            grams = Decimal(str(carbs or 0))
        except ArithmeticError:
            grams = Decimal(0)
        surcharge_share = surcharge_share(grams) if grams.is_finite() and grams > 0 else None
    return core.call(
        "dosing.suggest",
        carbs=carbs,
        settings=settings,
        entries=entries,
        treatments=treatments,
        now=now or datetime.now(UTC),
        activity_change=activity_change,
        units_per_ke=units_per_ke,
        auto_units_per_ke=auto_units_per_ke,
        auto_surcharge_mgdl=auto_surcharge_mgdl,
        surcharge_share=surcharge_share,
        on_board=on_board,
        finger=finger,
        hold_rise=hold_rise,
    )
