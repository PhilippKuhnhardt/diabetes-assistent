"""The meal agent: estimate a meal from photos and a description, transcribe a voice note, and the
agent's settings (provider, model, web search). The rules are in app/meal_agent.py, the provider
calls in app/ingestion/llm.py; this module joins them with the dish catalogue and stores each estimate."""

from __future__ import annotations

import base64
import binascii
import json
import re
import threading
import time
import uuid
from datetime import UTC, datetime

from app import episodes, fpe
from app import meal_agent as rules
from app.common import local_zone, parse_instant
from app.i18n import pick, tr
from app.ingestion import llm, nightscout
from app.services import dishes, factors
from app.store import agent as store
from app.store import config
from app.store import dishes as dish_store
from app.store import places as place_store

DEFAULT_TRANSCRIBE_MODEL = "google/gemini-2.5-flash"
TRANSCRIBE_INSTRUCTION = pick(
    "Transkribiere diese Sprachnotiz wörtlich auf Deutsch. Es geht um eine Mahlzeit "
    "(Lebensmittel, Mengen in Gramm, Marken). Gib nur den gesprochenen Text zurück, "
    "ohne Anführungszeichen und ohne Kommentar. Ist nichts zu verstehen, gib nichts zurück.",
    "Transcribe this voice note word for word, in the language it is spoken in. It is about a meal "
    "(foods, amounts in grams, brands). Return only the spoken text, without quotation marks and "
    "without comment. If nothing can be understood, return nothing.",
)
MAX_AUDIO_BYTES = 6_000_000
AUDIO_FORMATS = ("wav", "mp3")


def _settings() -> dict:
    stored = store.settings()
    available = llm.configured()
    provider = stored.get("provider") if stored.get("provider") in available else (available[0] if available else None)
    return {
        "provider": provider,
        "models": {name: stored.get("model_" + name) or llm.PROVIDERS[name]["default_model"] for name in llm.PROVIDERS},
        "web_search": stored.get("web_search", "1") == "1",
        "transcribe_model": stored.get("transcribe_model") or DEFAULT_TRANSCRIBE_MODEL,
    }


def view(params: dict | None = None) -> dict:
    """What the page needs to offer the agent and its settings; never a key."""
    current = _settings()
    zone = local_zone(config.get_settings()[1]["timezone"])
    month = datetime.now(zone).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return {
        "available": bool(current["provider"] and current["models"][current["provider"]]),
        "provider": current["provider"],
        "providers": [
            {
                "id": name,
                "label": info["label"],
                "key": info["key"],
                "configured": bool(llm.api_key(name)),
                "model": current["models"][name],
            }
            for name, info in llm.PROVIDERS.items()
        ],
        "web_search": current["web_search"],
        "transcribe_model": current["transcribe_model"],
        "transcribe_available": bool(llm.api_key("openrouter")),
        "limits": {"photos": rules.MAX_PHOTOS, "session_photos": rules.MAX_SESSION_PHOTOS, "text": rules.MAX_TEXT},
        "usage_month": store.usage_since(month),
    }


def save_settings(payload: dict) -> dict:
    values = {}
    if "provider" in payload:
        if payload["provider"] not in llm.configured():
            raise ValueError(tr("Für diesen Anbieter ist kein Schlüssel hinterlegt"))
        values["provider"] = payload["provider"]
    for name in llm.PROVIDERS:
        if "model_" + name in payload:
            values["model_" + name] = str(payload["model_" + name] or "").strip()[:120]
    if "web_search" in payload:
        values["web_search"] = "1" if payload["web_search"] is True else "0"
    if "transcribe_model" in payload:
        values["transcribe_model"] = str(payload["transcribe_model"] or "").strip()[:120]
    store.set_settings(values)
    return view()


def models(params: dict) -> dict:
    """The provider's models for the settings' pick list."""
    provider = (params.get("provider") or [""])[0]
    try:
        return {"provider": provider, "models": llm.models(provider)}
    except llm.LLMError as error:
        raise ValueError(str(error)) from None


def _photos(raw) -> list[bytes]:
    if raw in (None, ""):
        return []
    if not isinstance(raw, list) or len(raw) > rules.MAX_PHOTOS:
        raise ValueError(tr("Höchstens {count} Fotos", count=rules.MAX_PHOTOS))
    photos = []
    for item in raw:
        text = str(item or "")
        try:
            data = base64.b64decode(text.split(",", 1)[1] if text.startswith("data:") else text, validate=True)
        except binascii.Error, ValueError, IndexError:
            raise ValueError(tr("Foto konnte nicht gelesen werden")) from None
        if not data.startswith(b"\xff\xd8") or len(data) > rules.MAX_PHOTO_BYTES:
            raise ValueError(tr("Foto muss ein JPEG bis 3 MB sein"))
        photos.append(data)
    return photos


def _examples() -> dict[int, list[dict]]:
    """Recent entries per dish with what was written about them."""
    zone = local_zone(config.get_settings()[1]["timezone"])
    described = dish_store.records()
    result: dict[int, list[dict]] = {}
    for record in dish_store.dish_records():
        result.setdefault(record["dish_id"], []).append(
            {
                "day": parse_instant(record["at"]).astimezone(zone).date().isoformat(),
                "carbs_g": record["carbs_g"],
                "description": (described.get(record["event_id"]) or {}).get("description") or "",
            }
        )
    return result


def _call_tool(name: str, args: dict) -> str:
    """Answer one of the agent's lookups as JSON text; a bad call gets its reason back, never an exception."""
    try:
        if name == "search_meals":
            result = dishes.lookup_meals(
                args.get("query") or "",
                args.get("meal") or None,
                args.get("place") or None,
                args.get("dish") or None,
                args.get("days") or dishes.VIEW_DAYS,
            )
        elif name == "dish_history":
            wanted = " ".join(str(args.get("dish") or "").split()).casefold()
            days = max(1, min(int(args.get("days") or dishes.VIEW_DAYS), dishes.VIEW_MAX_DAYS))
            catalogue = dishes.view({"days": [str(days)]})["dishes"]
            found = next((dish for dish in catalogue if dish["name"].casefold() == wanted), None)
            result = (
                found
                if found
                else {
                    "error": tr("Unbekanntes Gericht. Vorhandene Gerichte: ")
                    + (", ".join(dish["name"] for dish in catalogue) or tr("keine"))
                }
            )
        else:
            result = {"error": tr("Unbekanntes Werkzeug {name}", name=name)}
    except (TypeError, ValueError) as error:
        result = {"error": str(error) or tr("Ungültige Anfrage")}
    return json.dumps(result, ensure_ascii=False, default=str)


# Background turns (user report 2026-11-28: the chat sometimes got no answer). A turn can take minutes
# (tool rounds, web search); a phone that locks or switches apps meanwhile loses the open request, and a
# proxy may cut it. With a `request_id` the page starts the turn and asks for its result until it is done,
# so a lost connection or a reloaded page picks up the same answer, and sending the same id again never
# runs the turn twice. Jobs live in this process only and are dropped an hour after they finished.
JOB_KEEP_SECONDS = 3600
_REQUEST_ID = re.compile(r"[A-Za-z0-9-]{8,64}")
_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()


# "Fire and forget" (user request 2026-12-03): the page sends a turn with `save_entry` and closes at once; the
# turn then also saves the estimate as a meal without insulin (fired_entry). Its outcome is kept a day, since the
# page may only ask again the next time it opens; after a restart a saved one is still found by its event id.
FIRED_KEEP_SECONDS = 86400
_FIRED = uuid.UUID("5f1d7a52-3c8e-4b5e-9d0a-6a1f2b7c9e41")


def fired_event_id(request_id: str) -> str:
    """The event id of a fired turn's entry: fixed per request, so the same request never saves twice."""
    return str(uuid.uuid5(_FIRED, request_id))


def _job_view(request_id: str, job: dict | None) -> dict:
    if job is None:
        saved = store.sessions_for([fired_event_id(request_id)]) if _REQUEST_ID.fullmatch(request_id) else {}
        if saved:
            # A fired turn this process has forgotten (restart) whose entry was saved.
            return {"request_id": request_id, "status": "done", "saved": {"event_id": fired_event_id(request_id)}}
        return {"request_id": request_id, "status": "unknown"}
    view = {"request_id": request_id, "status": job["status"]}
    if job["status"] == "done":
        view["result"] = job["result"]
        if job.get("saved"):
            view["saved"] = job["saved"]
    elif job["status"] == "error":
        view["error"] = job["error"]
        if job.get("session_id"):
            view["session_id"] = job["session_id"]
    return view


def _run_job(request_id: str, payload: dict) -> None:
    outcome: dict = {}
    try:
        result = _stored_turn(payload) if _save_only(payload) else estimate(payload)
        outcome = {"status": "done", "result": result}
        if isinstance(payload.get("save_entry"), dict):
            # The estimate is kept: a failed save leaves its session to continue in the chat.
            outcome["session_id"] = result["session_id"]
            outcome["saved"] = fired_entry(request_id, payload, result)
    except (ValueError, nightscout.NightscoutError) as error:
        outcome.update(status="error", error=_fired_error(outcome, str(error)))
    except Exception as error:  # the page must learn that the turn failed instead of waiting forever
        print(tr("Essens-Agent fehlgeschlagen: {error}", error=type(error).__name__), flush=True)
        outcome.update(
            status="error", error=_fired_error(outcome, tr("Einschätzung fehlgeschlagen, bitte erneut senden"))
        )
    with _jobs_lock:
        _jobs[request_id].update(outcome, finished=time.monotonic())


def _save_only(payload: dict) -> bool:
    """A fired request without anything new: save the estimate the chat shows, without asking the agent again."""
    return (
        isinstance(payload.get("save_entry"), dict)
        and bool(payload.get("session_id"))
        and not str(payload.get("text") or "").strip()
        and not payload.get("photos")
    )


def _stored_turn(payload: dict) -> dict:
    """The stored estimate of a session, shaped like an answered turn."""
    try:
        session = store.session(str(uuid.UUID(str(payload["session_id"]))))
    except ValueError:
        session = None
    if not session or not session["estimate"]:
        raise ValueError(tr("Einschätzung nicht gefunden"))
    return {
        "session_id": session["id"],
        "estimate": session["estimate"],
        "conversation": _conversation(session["messages"], session["photos"]),
        "photos": session["photos"],
    }


def _fired_error(outcome: dict, message: str) -> str:
    if outcome.get("status") == "done":
        return tr("Eingeschätzt, aber nicht gespeichert: {error}", error=message)
    return message


def fired_entry(request_id: str, payload: dict, result: dict) -> dict:
    """Save a fired turn's estimate as the entry form would with its values taken over: the agent's carbs,
    certainty, fast mark, dish, description, fat and protein, and no insulin (the dose stays with the dose
    help, the user injects and records it later, e.g. with "Nachspritzen")."""
    from app.services import entry

    options = payload["save_entry"]
    # What the chat picked on the shown estimate (portion slider, certainty, Schnell); a new turn has none.
    portion = portion_value(options.get("portion")) or 1.0
    found = scaled(result["estimate"], portion) or {}
    _, settings = config.get_settings()
    at = parse_instant(str(payload["at"])) if payload.get("at") else datetime.now(UTC)
    carbs = round(float(found["carbs_g"]) * portion)
    certainty = options.get("certainty") if options.get("certainty") in rules.CERTAINTIES else found["certainty"]
    fast = options["fast"] if isinstance(options.get("fast"), bool) else found["fast"]
    if carbs <= 0:
        raise ValueError(tr("Keine Kohlenhydrate eingeschätzt, nichts gespeichert"))
    saved = entry.save(
        {
            "day": at.astimezone(local_zone(settings["timezone"])).date().isoformat(),
            "at": at.isoformat(),
            "mode": "meal",
            "carbs": str(carbs),
            "insulin": "0",
            "carbs_certainty": certainty,
            "fast": fast,
            "fat_g": found.get("fat_g"),
            "protein_g": found.get("protein_g"),
            "surcharge_mode": "fpe" if options.get("surcharge_mode") == "fpe" else "static",
            "place_id": options.get("place_id", payload.get("place_id")),
            "notes": "",
            "event_id": fired_event_id(request_id),
            "dish_name": (found.get("dish") or {}).get("name") or None,
            "description": found.get("description") or "",
            "agent_session": result["session_id"],
            "portion": portion,
        }
    )
    return {"event_id": saved["event_id"], "id": saved["id"], "day": saved["day"], "carbs": saved["carbs"]}


def estimate_request(payload: dict) -> dict:
    """POST /api/agent/estimate: one turn at once (as before), or with `request_id` in the background,
    answered with the job's state; GET /api/agent/job then gives its result."""
    request_id = str(payload.get("request_id") or "")
    if not request_id:
        if payload.get("save_entry"):
            raise ValueError(tr("Ungültige Anfrage"))
        return estimate(payload)
    if not _REQUEST_ID.fullmatch(request_id):
        raise ValueError(tr("Ungültige Anfrage"))
    now = time.monotonic()
    with _jobs_lock:
        for key in [
            key
            for key, job in _jobs.items()
            if job.get("finished")
            and now - job["finished"] > (FIRED_KEEP_SECONDS if job.get("fired") else JOB_KEEP_SECONDS)
        ]:
            del _jobs[key]
        job = _jobs.get(request_id)
        if job is None:
            job = _jobs[request_id] = {
                "status": "running",
                "started": now,
                "fired": isinstance(payload.get("save_entry"), dict),
            }
            threading.Thread(
                target=_run_job, args=(request_id, payload), daemon=True, name="agent-" + request_id
            ).start()
        return _job_view(request_id, dict(job))


def job(params: dict) -> dict:
    """GET /api/agent/job?id=: the state of a background turn (running, done with its result, error, or
    unknown when this process never ran it or has forgotten it, e.g. after a restart)."""
    request_id = (params.get("id") or [""])[0]
    with _jobs_lock:
        found = _jobs.get(request_id)
        return _job_view(request_id, dict(found) if found else None)


def estimate(payload: dict) -> dict:
    """One turn with the agent: a new meal (text and/or photos) or a follow-up to its last answer."""
    current = _settings()
    provider = current["provider"]
    if not provider:
        raise ValueError(
            tr(
                "Kein Anbieter eingerichtet: ANTHROPIC_API_KEY, OPENAI_API_KEY oder OPENROUTER_API_KEY "
                "in der Bereitstellung setzen"
            )
        )
    model = current["models"][provider]
    text = str(payload.get("text") or "").strip()[: rules.MAX_TEXT]
    at = parse_instant(str(payload["at"])) if payload.get("at") else datetime.now(UTC)
    session = store.session(str(payload["session_id"])) if payload.get("session_id") else None
    if payload.get("session_id") and session is None:
        raise ValueError(tr("Einschätzung nicht gefunden"))
    new_photos = _photos(payload.get("photos"))
    if session:
        if not text and not new_photos:
            raise ValueError(tr("Bitte eine Antwort, Korrektur oder ein Foto schicken"))
        if len(session["messages"]) >= rules.MAX_TURNS * 2:
            raise ValueError(tr("Zu viele Rückfragen, bitte neu einschätzen"))
        if session["photos"] + len(new_photos) > rules.MAX_SESSION_PHOTOS:
            raise ValueError(tr("Höchstens {count} Fotos je Einschätzung", count=rules.MAX_SESSION_PHOTOS))
        session_id, earlier = session["id"], session["photos"]
        photos = store.load_photos(session_id, earlier) + new_photos
        history = session["messages"]
    else:
        if not text and not new_photos:
            raise ValueError(tr("Bitte ein Foto aufnehmen oder das Essen beschreiben"))
        session_id, earlier, photos, history = str(uuid.uuid4()), 0, new_photos, []
    _, settings = config.get_settings()
    zone = local_zone(settings["timezone"])
    catalogue = dishes.view()["dishes"]
    place_id = payload.get("place_id")
    place = next((item["name"] for item in place_store.all_places() if str(item["id"]) == str(place_id)), None)
    context = rules.context_text(
        at.astimezone(zone).strftime("%A, %d.%m.%Y %H:%M"),
        episodes.meal_kind_at(at, settings)[1],
        place,
        rules.catalogue_text(catalogue, _examples()),
        [item["name"] for item in place_store.all_places()],
    )
    turns: list[dict] = [*history, {"role": "user", "text": text or tr("(nur Fotos)"), "photos": len(new_photos)}]
    encoded = [base64.b64encode(photo).decode() for photo in photos]
    shares = _photo_shares(turns, len(photos))
    messages = [
        {
            "role": turn["role"],
            "text": (context + "\n\n" + tr("Nutzer") + ": " + turn["text"]) if index == 0 else turn["text"],
            "images": encoded[shares[index][0] : shares[index][1]],
        }
        for index, turn in enumerate(turns)
    ]
    try:
        answer = llm.run(
            provider, model, rules.SYSTEM, messages, rules.SCHEMA, rules.TOOLS, _call_tool, current["web_search"]
        )
        result = rules.check(answer["data"], catalogue)
    except llm.LLMError as error:
        raise ValueError(str(error)) from None
    result["sources"] = answer["sources"]
    result["lookups"] = rules.lookups(answer.get("tool_calls") or [])
    store.save_photos(session_id, new_photos, start=earlier)
    turns.append({"role": "assistant", "text": rules.answer_text(result)})
    store.save_session(session_id, at, provider, model, turns, result, len(photos), answer["usage"])
    store.log_usage("estimate", provider, model, answer["usage"])
    return {
        "session_id": session_id,
        "estimate": result,
        "provider": provider,
        "model": model,
        "turns": [turn["text"] for turn in turns if turn["role"] == "user"],
        "conversation": _conversation(turns, len(photos)),
        "photos": len(photos),
    }


def _photo_shares(turns: list[dict], total: int) -> list[tuple[int, int]]:
    """Which of a session's photos belong to each turn, as [start, end) indices. A turn stores how many
    photos it added; the first turn of an older session has no count and holds all photos before the
    later turns' ones (photos used to come only with the first message)."""
    later = sum(turn.get("photos") or 0 for turn in turns[1:] if turn["role"] == "user")
    shares, at = [], 0
    for index, turn in enumerate(turns):
        count = 0 if turn["role"] != "user" else (max(0, total - later) if index == 0 else turn.get("photos") or 0)
        shares.append((at, min(at + count, total)))
        at += count
    return shares


def _conversation(messages: list[dict], photos: int = 0) -> list[dict]:
    """The session as the chat shows it: the user's words with the indices of the photos they sent with
    them and, for each answer, its carbs with range and reasoning (the stored answer is the JSON
    replayed to the model; links in older answers are dropped, user report 2026-11-19)."""
    rows = []
    for (start, end), turn in zip(_photo_shares(messages, photos), messages, strict=True):
        if turn["role"] == "user":
            rows.append(
                {
                    "role": "user",
                    "text": "" if turn["text"] == tr("(nur Fotos)") else turn["text"],
                    "photos": list(range(start, end)),
                }
            )
            continue
        try:
            data = json.loads(turn["text"])
        except TypeError, ValueError:
            continue
        rows.append(
            {
                "role": "assistant",
                "carbs_g": data.get("carbs_g"),
                "carbs_low_g": data.get("carbs_low_g"),
                "carbs_high_g": data.get("carbs_high_g"),
                "reasoning": rules.plain_text(data.get("reasoning")),
                "question": rules.plain_text(data.get("question")),
            }
        )
    return rows


def transcribe(payload: dict) -> dict:
    """A voice note as text for the description field (always through OpenRouter)."""
    audio_format = payload.get("format")
    if audio_format not in AUDIO_FORMATS:
        raise ValueError(tr("Unbekanntes Audioformat"))
    text = str(payload.get("audio") or "")
    try:
        data = base64.b64decode(text, validate=True)
    except binascii.Error, ValueError:
        raise ValueError(tr("Aufnahme konnte nicht gelesen werden")) from None
    if not data or len(data) > MAX_AUDIO_BYTES:
        raise ValueError(tr("Aufnahme ist leer oder zu lang"))
    model = _settings()["transcribe_model"]
    try:
        answer = llm.transcribe(model, text, audio_format, TRANSCRIBE_INSTRUCTION)
    except llm.LLMError as error:
        raise ValueError(str(error)) from None
    store.log_usage("transcribe", "openrouter", model, answer["usage"])
    return {"text": answer["text"][: rules.MAX_TEXT]}


PORTION_MIN, PORTION_MAX = 0.1, 3.0


def portion_value(raw) -> float | None:
    """A portion factor from a request (0.8 = 0.8× the estimated portion), None when missing or out of range."""
    try:
        value = float(raw)
    except TypeError, ValueError:
        return None
    return round(value, 2) if PORTION_MIN <= value <= PORTION_MAX else None


def scaled(estimate: dict | None, portion: float | None = None) -> dict | None:
    """The estimate's fat and protein for the portion taken over (user request 2026-11-21: The user scales the
    whole portion on a slider, as the agent gets the mix right more often than the amount). `portion` overrides
    the stored one; the carbs come from the entry itself."""
    if not estimate:
        return estimate
    factor = portion if portion is not None else portion_value(estimate.get("portion")) or 1.0

    def scale(value):
        return None if value in (None, "") else round(float(value) * factor, 1)

    return {
        **estimate,
        "portion": factor,
        "fat_g": scale(estimate.get("fat_g")),
        "protein_g": scale(estimate.get("protein_g")),
    }


def link(session_id, event_id: str, portion=None) -> None:
    """A saved entry keeps the estimate it came from, with the portion it was taken over with."""
    try:
        session_id = str(uuid.UUID(str(session_id)))
    except ValueError:
        return
    if store.session(session_id):
        store.link_session(session_id, event_id)
        if (value := portion_value(portion)) is not None:
            store.set_portion(session_id, value)


def photo(session_id: str, index: str) -> bytes | None:
    """One photo of an estimate, or None."""
    try:
        path = store.photo_path(str(uuid.UUID(session_id)), int(index))
    except ValueError:
        return None
    return path.read_bytes() if path.is_file() else None


def for_entry(params: dict) -> dict:
    """The newest estimate linked to a diary entry, or the one named by `session_id`, so the chat can
    continue it."""
    event_id = str((params.get("event_id") or [""])[0])
    session_id = str((params.get("session_id") or [""])[0])
    # The chat's slider shows the calculated surcharge for the portion picked before the entry is saved.
    portion = portion_value((params.get("portion") or [None])[0])
    # An estimate taken over into a form that is not saved yet is continued by its own id (correcting works
    # the same before and after saving).
    if session_id:
        try:
            session = store.session(str(uuid.UUID(session_id)))
        except ValueError:
            session = None
    else:
        session = store.sessions_for([event_id]).get(event_id) if event_id else None
    if not session:
        return {"session": None}
    return {
        "session": {
            "session_id": session["id"],
            "photos": session["photos"],
            "estimate": session["estimate"]
            and {
                **session["estimate"],
                "sources": [
                    {**source, "url": llm.clean_url(source["url"])}
                    for source in session["estimate"].get("sources") or []
                ],
            },
            "turns": [turn["text"] for turn in session["messages"] if turn["role"] == "user"],
            "conversation": _conversation(session["messages"], session["photos"]),
            "can_continue": len(session["messages"]) < rules.MAX_TURNS * 2,
            # The calculated fat/protein surcharge the meal card offers next to the static one (app/fpe.py).
            "fpe": _surcharge_view(scaled(session["estimate"], portion)),
        }
    }


def _surcharge_view(estimate: dict | None) -> dict | None:
    """The calculated surcharge (app/fpe.py) with the static one beside it, without and with the fat mark,
    since the card switches that mark itself."""
    _, settings = config.get_settings()
    view = fpe.view(fpe.estimate(estimate, settings), estimate or {})
    return view and {
        **view,
        "static_mgdl": {
            "plain": str(factors.meal_surcharge_mgdl(settings, False)),
            "fat": str(factors.meal_surcharge_mgdl(settings, True)),
        },
    }


def records(event_ids: list[str]) -> dict[str, dict]:
    """What the read API adds to a meal record: the agent's estimate and its photos."""
    result = {}
    for event_id, session in store.sessions_for(event_ids).items():
        estimate = session["estimate"] or {}
        result[event_id] = {
            "agent_carbs_g": estimate.get("carbs_g"),
            "agent_carbs_low_g": estimate.get("carbs_low_g"),
            "agent_carbs_high_g": estimate.get("carbs_high_g"),
            "agent_history_adjustment_g": estimate.get("history_adjustment_g"),
            "agent_fat_g": estimate.get("fat_g"),
            "agent_protein_g": estimate.get("protein_g"),
            # The portion the user took the estimate over with (1 = as estimated); carbs_g of the entry already has it.
            "agent_portion": portion_value(estimate.get("portion")) or 1.0,
            "agent_items": estimate.get("items"),
            "agent_model": session["provider"] + ":" + session["model"],
            # The user's own words to the agent, in order, with how many photos each message added
            # (a benchmark of carb estimates needs what the user said, not the agent's description).
            "agent_user_turns": [
                {"text": "" if turn["text"] == tr("(nur Fotos)") else turn["text"], "photos": turn.get("photos") or 0}
                for turn in session["messages"]
                if turn.get("role") == "user"
            ],
            "photos": [f"/api/v1/photo?session={session['id']}&n={index}" for index in range(session["photos"])],
        }
    return result
