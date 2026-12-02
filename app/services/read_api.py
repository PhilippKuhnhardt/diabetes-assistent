"""Read-only view of the local mirror for the read API."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from urllib.parse import parse_qs

from app import tables as api_tables
from app.common import local_zone, parse_instant, zone_name_at
from app.i18n import tr
from app.services import day_view
from app.store import config, marks, mirror


class ApiNotFound(Exception):
    pass


API_TABLES = {
    "meals": "meals",
    "window-events": "window_events",
    "entries": "entries",
    "treatments": "treatments",
    "basal": "basal",
    "meal-records": "meal_records",
}
API_MAX_DAYS = 3650


def api_day_range(params: dict, today: date) -> tuple[date, date]:
    """Local days for the read API: from/to (YYYY-MM-DD, inclusive) or the last `days` days (default 30)."""
    if "from" in params or "to" in params:
        try:
            last = date.fromisoformat(params["to"][0]) if "to" in params else today
            first = date.fromisoformat(params["from"][0]) if "from" in params else last - timedelta(days=29)
        except ValueError:
            raise ValueError(tr("Ungültiges Datum, erwartet JJJJ-MM-TT")) from None
    else:
        days = int(params.get("days", ["30"])[0])
        if not 1 <= days <= API_MAX_DAYS:
            raise ValueError(tr("Ungültiger Zeitraum"))
        first, last = today - timedelta(days=days - 1), today
    last = min(last, today)
    if first > last or (last - first).days >= API_MAX_DAYS:
        raise ValueError(tr("Ungültiger Zeitraum"))
    return first, last


def api_read(path: str, query: str) -> dict:
    """Read-only JSON view of the local SQLite mirror; never asks Nightscout."""
    _, settings = config.get_settings()
    zone = local_zone(settings["timezone"])
    today = datetime.now(zone).date()
    first_at = mirror.first_cached_at()
    first_cached = parse_instant(first_at).astimezone(zone).date() if first_at else None
    if path in ("/api/v1", "/api/v1/"):
        return {
            "version": 1,
            "timezone": settings["timezone"],
            "today": today.isoformat(),
            "timezone_now": zone_name_at(settings["timezone"], datetime.now(UTC)),
            "first_day": first_cached.isoformat() if first_cached else None,
            "query": "?days=N (Standard 30) oder ?from=JJJJ-MM-TT&to=JJJJ-MM-TT, lokale Tage inklusive",
            "endpoints": {
                "/api/v1/data": "alle Tabellen auf einmal",
                **{
                    f"/api/v1/{name}": f"Spalten: {', '.join(api_tables.TABLE_COLUMNS[table])}"
                    for name, table in API_TABLES.items()
                },
                "/api/v1/profile": "Einstellungen und aktuelles Nightscout-Profil",
                "/api/v1/dishes": "Gerichte-Katalog: je Gericht Einträge, übliche KH, Ergebnis (ratio = "
                "Mahlzeitfaktor ÷ üblicher Faktor der Mahlzeitenart in den 30 Tagen davor, "
                "effective_carbs = übliche KH × ratio) und die letzten Hauptmahlzeiten; ?days=N",
            },
            "notes": api_tables.README,
        }
    if path == "/api/v1/profile":
        return {"timezone": settings["timezone"], "settings": settings}
    if path == "/api/v1/dishes":
        from app.services import dishes

        return dishes.view(parse_qs(query))
    name = path.removeprefix("/api/v1/")
    if name != "data" and name not in API_TABLES:
        raise ApiNotFound(path)
    first, last = api_day_range(parse_qs(query), today)
    loaded_first = max(first, first_cached) if first_cached else last + timedelta(days=1)
    tables = api_tables.collect(
        loaded_first, last, lambda day: day_view.day_payload(day, refresh=False), marks.analysis_exclusions(), settings
    )
    if tables["meal_records"]:
        from app.services import agent

        estimates = agent.records([row["event_id"] for row in tables["meal_records"] if row.get("event_id")])
        tables["meal_records"] = [{**row, **estimates.get(row.get("event_id"), {})} for row in tables["meal_records"]]
    tables = {table: api_tables.rows_for(table, rows) for table, rows in tables.items()}
    result = {"from": first.isoformat(), "to": last.isoformat(), "timezone": settings["timezone"]}
    if name == "data":
        return {**result, "tables": tables}
    return {**result, "rows": tables[API_TABLES[name]]}
