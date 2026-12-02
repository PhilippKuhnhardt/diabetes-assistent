"""Nightscout records, note markers and meal episodes: wrappers of core episodes.rs plus the markers the server
writes itself."""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

from app import core
from app.i18n import tr

BASAL_MARKER = "[DA2:basal]"
# Most to least certain; a meal takes the least certain level of its marked carb entries.
CERTAINTIES = ("weighed", "known", "unsure")
DAE_TAG = re.compile(r"\[DAE:([a-f0-9-]{36})\]")


def event_id(item: dict) -> str | None:
    """The app's own id of a Nightscout treatment (its [DAE:…] note marker), stable across edits."""
    match = DAE_TAG.search(str(item.get("notes") or ""))
    return match.group(1) if match else None


def carbs_certainty(notes: str) -> str | None:
    return core.call("episodes.carbs_certainty", notes=notes)


def split_plan(notes: str) -> dict | None:
    return core.call("episodes.split_plan", notes=notes)


def split_tag(units, delay_minutes: int) -> str:
    return f"[DASP:{units}@{int(delay_minutes)}]"


def surcharge_plan(notes: str) -> dict | None:
    return core.call("episodes.surcharge_plan", notes=notes)


def surcharge_tag(mgdl, minutes: int) -> str:
    return f"[DAZ:{mgdl}@{int(minutes)}]"


SPORT_LABELS = {"jogging": "Joggen", "gym": "Gym", "light_cardio": "Leichtes Cardio", "racing": "Rennsport"}
# The same in the configured language (app/i18n.py): shown and written into new notes. Reading a note strips
# either spelling, since notes written before a language switch keep theirs.
SPORT_NAMES = {kind: tr(label) for kind, label in SPORT_LABELS.items()}


def sport_names(settings: dict | None) -> dict[str, str]:
    """Every sport kind with its name: the built-in kinds in the configured language, then the user's own
    kinds (setting `sport_custom`, key -> name), hidden ones included so older sessions keep their name."""
    return {**SPORT_NAMES, **((settings or {}).get("sport_custom") or {})}


def parse_at(value: dict) -> datetime:
    if value.get("created_at"):
        return datetime.fromisoformat(value["created_at"].replace("Z", "+00:00")).astimezone(UTC)
    millis = int(value["date"])
    return datetime.fromtimestamp(millis // 1000, UTC) + timedelta(milliseconds=millis % 1000)


def tag(episode_id: str, meal: str, role: str) -> str:
    if meal not in ("breakfast", "lunch", "dinner") or role not in ("meal", "meal-dose", "correction", "snack"):
        raise ValueError(tr("Ungültiger Ereignistyp"))
    if not re.fullmatch(r"[a-f0-9-]{36}", episode_id):
        raise ValueError(tr("Ungültige Mahlzeit-ID"))
    return f"[DA1:{episode_id}:{meal}:{role}]"


def normalize_entries(raw: list[dict]) -> list[dict]:
    return core.call("episodes.normalize_entries", raw=raw)


def normalize_treatments(raw: list[dict]) -> list[dict]:
    return core.call("episodes.normalize_treatments", raw=raw)


def group_diary_followups(treatments: list[dict], settings: dict) -> None:
    """Group later diary carb entries as snacks of the preceding main meal.

    A diary entry becomes a snack when it starts less than 2 h after the
    previous main meal, or inside the analysis window of a main meal of the
    same clock-based meal kind. A diary entry whose meal kind already has a
    main meal that day becomes a snack of no meal, so each kind appears at most
    once per day. Imported Nightscout meals, explicitly tagged roots and
    entries the user marked as main meal ([DA2:meal]) of a free kind remain
    distinct, so a second main meal can still block an overlapping analysis.
    A diary snack stored as such ([DA2:snack]) whose meal became a snack of
    no meal this way is classified afresh, so it can become the main meal.
    """
    core.update_in_place(
        treatments, core.call("episodes.group_diary_followups", treatments=treatments, settings=settings)
    )


def meal_kind_at(at: datetime, settings: dict) -> tuple:
    return core.call("episodes.meal_kind_at", at=at, settings=settings)


def taken_meal(at: datetime, treatments: list[dict], settings: dict) -> dict | None:
    """An earlier main meal of the same day and clock-based kind as `at`; each kind counts once a day."""
    return core.call("episodes.taken_meal", at=at, treatments=treatments, settings=settings)


def meals_for_day(treatments: list[dict], day: str, timezone_name: str, settings: dict | None = None) -> list[dict]:
    return core.call(
        "episodes.meals_for_day", treatments=treatments, day=day, timezone_name=timezone_name, settings=settings
    )
