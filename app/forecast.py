"""Automatik: suggested meal factor, place factor, backtest, tuning and trade-offs. Wrappers of core forecast.rs,
where the rules and the analyses behind their numbers are documented."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from functools import lru_cache

from app import core

LOOKBACKS = (8, 15, 30)


def weighted_quantile(pairs: list[tuple[Decimal, Decimal]], fraction: Decimal) -> Decimal:
    """Quantile of (value, weight) pairs; equal weights give linear interpolation at (n − 1) × p.
    Each value sits at the midpoint of its cumulative weight, rescaled so the smallest value
    is at 0 and the largest at 1."""
    return core.call("forecast.weighted_quantile", pairs=pairs, fraction=fraction)


def history(points: list[dict], key: tuple, day: date, lookback: int) -> list[tuple[Decimal, int]]:
    """(factor, age in days) of the same meal key from the lookback days before day; today is left out."""
    return core.call("forecast.history", points=points, key=key, day=day, lookback=lookback)


@lru_cache(maxsize=1024)
def weight(age: int, half_life: Decimal) -> Decimal:
    return core.call("forecast.weight", age=age, half_life=half_life)


def predict(points: list[dict], key: tuple, day: date, percentile: Decimal, half_life: Decimal, lookback: int) -> dict:
    """Weighted percentile of the meal key's factors before day; None below 4 meals."""
    return core.call(
        "forecast.predict",
        points=points,
        key=key,
        day=day,
        percentile=percentile,
        half_life=half_life,
        lookback=lookback,
    )


METHODS = ("percentile", "surcharge")


def surcharge_share(grams: Decimal) -> Decimal:
    """Share of the full meal surcharge: grows linearly with the carbs up to 40 g."""
    return core.call("forecast.surcharge_share", grams=grams)


def surcharge_units_per_ke(grams: Decimal, carbs_isf: Decimal, mgdl: Decimal | None = None) -> Decimal:
    """The surcharge expressed in IE/KE of a meal with Σ[g × KF] = carbs_isf."""
    return core.call("forecast.surcharge_units_per_ke", grams=grams, carbs_isf=carbs_isf, mgdl=mgdl)


def base_factor(point: dict, mgdl: Decimal | None = None, fat_mgdl: Decimal = Decimal(0)) -> Decimal | None:
    """A meal's factor without its surcharge share; None without carbs or meal size."""
    return core.call("forecast.base_factor", point=point, mgdl=mgdl, fat_mgdl=fat_mgdl)


def base_history(
    points: list[dict],
    key: tuple,
    day: date,
    lookback: int,
    mgdl: Decimal | None = None,
    fat_mgdl: Decimal = Decimal(0),
) -> list[tuple[Decimal, int]]:
    """(factor without surcharge, age in days) of the same meal key before day."""
    return core.call(
        "forecast.base_history", points=points, key=key, day=day, lookback=lookback, mgdl=mgdl, fat_mgdl=fat_mgdl
    )


def place_scale(
    points: list[dict],
    place_id: int,
    day: date,
    percentile: Decimal,
    half_life: Decimal,
    lookback: int,
    method: str,
    mgdl: Decimal | None = None,
    fat_mgdl: Decimal = Decimal(0),
) -> dict:
    """How much the main meals at one place needed compared with the Automatik: the weighted median of
    actual ÷ suggested factor over the place's meals of the last 60 days before day (each
    suggestion as the Automatik would have made it on that meal's day, with its own surcharge share).
    `scale` is None below 3 meals; else clamped to 0.5..1.5.
    `points` must reach 60 + lookback days back."""
    return core.call(
        "forecast.place_scale",
        points=points,
        place_id=place_id,
        day=day,
        percentile=percentile,
        half_life=half_life,
        lookback=lookback,
        method=method,
        mgdl=mgdl,
        fat_mgdl=fat_mgdl,
    )


def median(values: list[Decimal]) -> Decimal | None:
    """Median of sorted values; None when empty."""
    return core.call("forecast.median", values=values)


def day_type_ratios(
    points: list[dict],
    today: date,
) -> dict:
    """Stress surcharge of work days over free days at breakfast, over the last 30 days.
    Free days are the base: work = free × (1 + surcharge). Overall: median work factor / median free
    factor − 1. Per free-day meal: the median of the same meal kind on the two nearest work
    days before and after it (at most 7 days away; needs two) divided by its factor − 1, so a
    stable surcharge shows up as tightly grouped single values. For information only."""
    return core.call(
        "forecast.day_type_ratios",
        points=points,
        today=today,
    )


def predict_surcharge(
    values: list[tuple[Decimal, int]],
    percentile: Decimal,
    half_life: Decimal,
    target: dict,
    mgdl: Decimal | None = None,
    fat_mgdl: Decimal = Decimal(0),
) -> Decimal | None:
    """Full factor for the target meal: percentile without surcharge plus the meal's surcharge share."""
    return core.call(
        "forecast.predict_surcharge",
        values=values,
        percentile=percentile,
        half_life=half_life,
        target=target,
        mgdl=mgdl,
        fat_mgdl=fat_mgdl,
    )


def backtest(
    points: list[dict],
    since: date,
    variants: list[tuple],
    target_glucose: Decimal = Decimal(120),
    surcharge_percentile: Decimal = Decimal("37.5"),
    surcharge_mgdl: Decimal | None = None,
    fat_mgdl: Decimal = Decimal(0),
) -> dict:
    """Simulate each (lookback, half-life, percentile or "surcharge") variant on the meals since `since`.
    Only meals every variant can predict count, so all cells compare the same meals.
    "surcharge" uses `surcharge_percentile` on factors without `surcharge_mgdl` and adds the meal's own share.
    A variant (lookback, half-life, percentile, surcharge mg/dL) with a surcharge above 0 does the same
    at its own percentile and surcharge."""
    return core.call(
        "forecast.backtest",
        points=points,
        since=since,
        variants=variants,
        target_glucose=target_glucose,
        surcharge_percentile=surcharge_percentile,
        surcharge_mgdl=surcharge_mgdl,
        fat_mgdl=fat_mgdl,
    )


def tuning(
    points: list[dict],
    since: date,
    lookback: int,
    half_life: Decimal,
    percentile: Decimal,
    surcharge_mgdl: Decimal,
    target_glucose: Decimal = Decimal(120),
    fat_mgdl: Decimal = Decimal(0),
) -> list[dict]:
    """One row per setting: every option of that setting with the other three as configured
    (surcharge 0 = plain percentile). Each row replays the meals since `since` that all its options
    can predict, so the lookback row (which needs 8 days of history) does not shrink the others."""
    return core.call(
        "forecast.tuning",
        points=points,
        since=since,
        lookback=lookback,
        half_life=half_life,
        percentile=percentile,
        surcharge_mgdl=surcharge_mgdl,
        target_glucose=target_glucose,
        fat_mgdl=fat_mgdl,
    )


def judge(options: list[dict]) -> dict:
    """Verdict of one tuning row. The best option has the most endpoints in range, then the fewest
    below. It is 'better' when it beats the configured option by more than chance; otherwise a
    spread of the lows or highs beyond chance means the setting trades lows against highs ('shift');
    else the setting makes no difference ('none')."""
    result = core.call("forecast.judge", options=options)
    for option, judged in zip(options, result["options"], strict=True):
        option["best"] = judged["best"]
    return result["verdict"]


def explain(
    points: list[dict],
    key: tuple,
    day: date,
    lookback: int,
    half_life: Decimal,
    percentile: Decimal,
    surcharge_mgdl: Decimal,
    fat_mgdl: Decimal = Decimal(0),
) -> dict:
    """The configured suggestion for a typical meal of `key`, step by step: the meals it uses with
    their weight, the weighted percentile (of factors without surcharge), and the dose for the
    median meal size of those meals at their median KF (Σ[g × KF] / g): KE × factor + surcharge IE."""
    return core.call(
        "forecast.explain",
        points=points,
        key=key,
        day=day,
        lookback=lookback,
        half_life=half_life,
        percentile=percentile,
        surcharge_mgdl=surcharge_mgdl,
        fat_mgdl=fat_mgdl,
    )


def tradeoffs(
    points: list[dict],
    since: date,
    lookback: int,
    half_life: Decimal,
    percentile: Decimal,
    surcharge_mgdl: Decimal,
    target_glucose: Decimal = Decimal(120),
    fat_mgdl: Decimal = Decimal(0),
) -> dict:
    """Every combination of the tuning options, replayed on the same meals as the configured one.
    Lows and highs pull against each other, so there is no single best strategy: the trade-off line
    holds the combinations no other one beats on both fewer endpoints below and fewer above the range.
    Combinations with the same counts are represented by the one that changes the fewest settings."""
    return core.call(
        "forecast.tradeoffs",
        points=points,
        since=since,
        lookback=lookback,
        half_life=half_life,
        percentile=percentile,
        surcharge_mgdl=surcharge_mgdl,
        target_glucose=target_glucose,
        fat_mgdl=fat_mgdl,
    )
