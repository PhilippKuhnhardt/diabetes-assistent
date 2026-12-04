"""Order statistics on sorted Decimal values."""

from __future__ import annotations

from decimal import Decimal

from app import core


def median(values: list[Decimal]) -> Decimal:
    return core.call("stats.median", values=values)


def quartile(values: list[Decimal], fraction: Decimal) -> Decimal:
    """Linear interpolation at positions (n - 1) × fraction in sorted values."""
    return core.call("stats.quartile", values=values, fraction=fraction)
