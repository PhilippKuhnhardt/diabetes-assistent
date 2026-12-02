"""Model Context Protocol server (Streamable HTTP, JSON responses only) for a conversational agent.

One POST /mcp carries one JSON-RPC message; the answer is plain JSON (no event stream, no server
sessions). The tools live in app/services/agent_tools.py and reuse the entry form's services.
"""

from __future__ import annotations

import json

from app.common import json_safe
from app.i18n import pick, tr
from app.ingestion import nightscout
from app.services import agent_tools

PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
SERVER_INFO = {"name": "diabetes-assistent", "title": tr("Diabetes-Tagebuch"), "version": "1"}
INSTRUCTIONS = pick(
    """Diabetes-Tagebuch (Typ 1, CGM-Werte aus Nightscout, schnell wirkendes Insulin per Pen).
Begriffe: KH = Kohlenhydrate in Gramm. KE = 10 g KH. IE = Insulineinheiten. BZ = Blutzucker in mg/dL. \
Faktor = IE pro KE. KF (Korrekturfaktor) = mg/dL, um die 1 IE den BZ senkt. Basal = Langzeitinsulin. \
Split = Mahlzeitendosis in zwei Teilen, Rest später. Snack = Zwischenmahlzeit, die zu einer Hauptmahlzeit \
zählt. KH-Sicherheit: weighed = gewogen oder genormt, \
known = Zutaten bekannt, nur Gewicht geschätzt, unsure = unbekannte Zutaten oder sehr unklare Menge. fat_protein = fett-/ \
eiweißreich. fast = wirkt schnell (nur erfasst). Optionen: normal = auf Zielwert, carbs = nur KH ohne Korrektur, \
fast / slow = wenig / viel bei einer Korrektur nach dem Essen. Slider = Spanne von wenig bis viel Bedarf mit Empfehlung \
und Korridor (wo der BZ nach etwa 4 h meist landet, Abweichung vom erwarteten Wert in mg/dL). Wirkt noch = Insulin und KH, die noch wirken.""",
    """Diabetes diary of one person (type 1, CGM readings from Nightscout, rapid-acting insulin by pen).
Terms: carbs (KH) = carbohydrates in grams. CU (KE) = 10 g carbs. U (IE) = insulin units. BG (BZ) = blood glucose in mg/dL. \
Factor = U per CU. CF (KF, correction factor) = mg/dL by which 1 U lowers BG. Basal = long-acting insulin. \
Split = meal dose in two parts, the rest later. Snack = in-between meal that counts towards a main meal. \
Carb certainty: weighed = weighed or standardised, \
known = ingredients known, only the weight estimated, unsure = unknown ingredients or a very unclear amount. fat_protein = rich in \
fat/protein. fast = acts fast (recorded only). Options: normal = to target, carbs = carbs only without correction, \
fast / slow = little / much in a correction after eating. Slider = range from little to much need with a recommendation \
and corridor (where BG usually lands after about 4 h, deviation from the expected value in mg/dL). On board = insulin and carbs still acting.""",
)


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


def _tool(name: str) -> dict:
    tool = next((item for item in agent_tools.TOOLS if item["name"] == name), None)
    if tool is None:
        raise RpcError(-32602, tr("Unbekanntes Tool: {name}", name=name))
    return tool


def _call(params: dict) -> dict:
    tool = _tool(str(params.get("name")))
    arguments = params.get("arguments") or {}
    if not isinstance(arguments, dict):
        raise RpcError(-32602, tr("arguments muss ein Objekt sein"))
    try:
        result = json_safe(tool["handler"](arguments))
    except (ValueError, KeyError, nightscout.NightscoutError) as error:
        # Tool errors go back to the agent as a result it can read, not as a protocol error.
        message = str(error) or tr("Ungültige Eingabe")
        return {"content": [{"type": "text", "text": message}], "isError": True}
    return {
        "content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}],
        "structuredContent": result,
        "isError": False,
    }


def _dispatch(method: str, params: dict) -> dict:
    if method == "initialize":
        requested = params.get("protocolVersion")
        return {
            "protocolVersion": requested if requested in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
            "instructions": INSTRUCTIONS,
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {
            "tools": [{key: value for key, value in tool.items() if key != "handler"} for tool in agent_tools.TOOLS]
        }
    if method == "tools/call":
        return _call(params)
    raise RpcError(-32601, tr("Unbekannte Methode: {method}", method=method))


def handle(message: object) -> dict | None:
    """Answer one JSON-RPC message; notifications and responses from the client get None (HTTP 202)."""
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": tr("Ungültige Anfrage")}}
    if "method" not in message or "id" not in message:
        return None
    request_id = message["id"]
    params = message.get("params") or {}
    try:
        if not isinstance(params, dict):
            raise RpcError(-32602, tr("params muss ein Objekt sein"))
        return {"jsonrpc": "2.0", "id": request_id, "result": _dispatch(str(message["method"]), params)}
    except RpcError as error:
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": error.code, "message": str(error)}}
    except Exception:
        return {"jsonrpc": "2.0", "id": request_id, "error": {"code": -32603, "message": "Interner Fehler"}}
