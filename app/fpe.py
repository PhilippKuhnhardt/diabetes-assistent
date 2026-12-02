"""Calculated meal surcharge from the estimated fat and protein. Wrappers of core fpe.rs, where the rule and its
calibration are documented."""

from __future__ import annotations

from decimal import Decimal

from app import core

# Static and calculated surcharge, as the entry form sends the choice.
MODES = ("static", "fpe")
# Fat/protein levels a manual carb entry can pick (their FPE: core fpe.rs LEVELS).
LEVELS = ("none", "normal", "fat")


def units(fat_g, protein_g) -> Decimal | None:
    """FPE of a meal, None without an estimate."""
    return core.call("fpe.units", fat_g=fat_g, protein_g=protein_g)


def minutes(fpe: Decimal) -> int:
    """How long the surcharge acts, linearly from the meal start."""
    return core.call("fpe.minutes", fpe=fpe)


def estimate(values: dict | None, settings: dict) -> dict | None:
    """The calculated surcharge for fat_g and protein_g (an entry payload or the agent's estimate), else for the
    payload's fpe_level (LEVELS): FPE, mg/dL, minutes and the level (None for grams). None without either, or
    while the Automatik does not use the surcharge method, since only that one has a meal surcharge to replace.
    Every caller (dose help, entry form, meal card, agent session) reads it here."""
    return core.call("fpe.estimate", values=values, settings=settings)


def chosen(found: dict | None, payload: dict) -> bool:
    """Whether the dose and the saved entry use the calculated surcharge: always for a level, for the agent's
    grams when the form picked it (surcharge_mode "fpe")."""
    return core.call("fpe.chosen", found=found, payload=payload)


def level_of(surcharge: dict | None, fat_mark: bool) -> str:
    """The level a saved entry shows: from its stored surcharge's duration ([DAZ], unique per level), else
    from the former fat mark (fat) or the static surcharge (normal)."""
    return core.call("fpe.level_of", surcharge=surcharge, fat_mark=fat_mark)


def plan(found: dict) -> dict:
    """What a meal saved with the calculated surcharge stores ([DAZ:<mgdl>@<minutes>], episodes.surcharge_tag)."""
    return {"mgdl": str(found["mgdl"]), "minutes": found["minutes"]}


def view(found: dict | None, values: dict) -> dict | None:
    """The calculated surcharge as the page shows it next to the static one."""
    return found and {
        "fpe": str(found["fpe"].quantize(Decimal("0.1"))),
        "mgdl": str(found["mgdl"]),
        "minutes": found["minutes"],
        "fat_g": values.get("fat_g"),
        "protein_g": values.get("protein_g"),
    }
