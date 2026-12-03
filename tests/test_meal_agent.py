import base64
import copy
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from app import meal_agent
from app.ingestion import llm
from app.services import agent
from app.store import agent as agent_store
from app.store import db
from app.store import dishes as dish_store

ANSWER = {
    "items": [
        {"name": "Haferflocken", "amount": "50 g", "carbs_g": 29.5, "fat_g": 3.5, "protein_g": 6.5},
        {"name": "Banane", "amount": "1", "carbs_g": 24, "fat_g": 0.3, "protein_g": 1.4},
    ],
    "carbs_g": 58.4,
    "carbs_low_g": 60,
    "carbs_high_g": 70,
    "history_adjustment_g": 5,
    "fat_g": 4.2,
    "protein_g": 8,
    "certainty": "known",
    "fat_protein": False,
    "fast": False,
    "dish_name": "porridge",
    "dish_category": "Frühstück",
    "description": "Porridge mit Banane",
    "reasoning": "Bekanntes Gericht.",
    "question": "",
}


def ns(value):
    """An SDK-like response object: attributes instead of keys, all the way down."""
    if isinstance(value, dict):
        # A tool call's input stays a plain dict, as in the SDKs.
        return SimpleNamespace(**{key: item if key == "input" else ns(item) for key, item in value.items()})
    if isinstance(value, list):
        return [ns(item) for item in value]
    return value


class FakeAPI:
    """Stands in for every SDK client: each create() records its arguments and returns the next answer."""

    def __init__(self, answers):
        self.answers, self.requests = list(answers), []
        self.client = SimpleNamespace(messages=self, responses=self, chat=SimpleNamespace(completions=self))

    def create(self, **kwargs):
        self.requests.append(copy.deepcopy(kwargs))
        return ns(self.answers.pop(0))


JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + b"0" * 100).decode()


class MealAgentRuleTests(unittest.TestCase):
    def test_check_rounds_widens_the_range_and_matches_the_dish_by_name(self):
        catalogue = [{"id": 3, "name": "Porridge", "category": "Frühstück", "hint": "9× eingetragen"}]
        result = meal_agent.check(ANSWER, catalogue)
        self.assertEqual((result["carbs_g"], result["carbs_low_g"], result["carbs_high_g"]), (58, 58, 70))
        self.assertEqual(
            result["dish"],
            {"id": 3, "name": "Porridge", "new": False, "category": "Frühstück", "hint": "9× eingetragen"},
        )
        new = meal_agent.check({**ANSWER, "dish_name": "Kantine Pasta"}, catalogue)["dish"]
        self.assertEqual((new["id"], new["new"], new["category"]), (None, True, "Frühstück"))
        self.assertIsNone(meal_agent.check({**ANSWER, "dish_name": " "}, catalogue)["dish"])
        self.assertEqual(meal_agent.check({**ANSWER, "certainty": "sure"}, [])["certainty"], "unsure")
        with self.assertRaises(ValueError):
            meal_agent.check({**ANSWER, "carbs_g": "viel"}, [])

    def test_check_keeps_fat_and_protein_and_sums_the_items_without_a_total(self):
        result = meal_agent.check(ANSWER, [])
        self.assertEqual((result["fat_g"], result["protein_g"]), (4, 8))
        self.assertEqual((result["items"][0]["fat_g"], result["items"][0]["protein_g"]), (3.5, 6.5))
        summed = meal_agent.check(
            {key: value for key, value in ANSWER.items() if key not in ("fat_g", "protein_g")}, []
        )
        self.assertEqual((summed["fat_g"], summed["protein_g"]), (4, 8))
        self.assertEqual(json.loads(meal_agent.answer_text(result))["protein_g"], 8)

    def test_the_schema_is_strict_and_the_prompt_names_no_dose(self):
        self.assertEqual(sorted(meal_agent.SCHEMA["required"]), sorted(meal_agent.SCHEMA["properties"]))
        self.assertFalse(meal_agent.SCHEMA["additionalProperties"])
        self.assertIn("nie Insulineinheiten", meal_agent.SYSTEM)

    def test_catalogue_text_lists_outcome_and_recent_entries(self):
        text = meal_agent.catalogue_text(
            [
                {"id": 3, "name": "Porridge", "category": "Frühstück", "hint": "9× eingetragen, meist 50 g"},
                {"id": 4, "name": "Alt", "category": "", "hint": "", "archived": True},
            ],
            {3: [{"day": "2026-11-15", "carbs_g": 50.0, "description": "50 g Haferflocken"}]},
        )
        self.assertIn("- Porridge [Frühstück]: 9× eingetragen, meist 50 g", text)
        self.assertIn("2026-11-15: 50 g, 50 g Haferflocken", text)
        self.assertNotIn("Alt", text)


class ProviderTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(
            os.environ, {"ANTHROPIC_API_KEY": "a-key", "OPENAI_API_KEY": "o-key", "OPENROUTER_API_KEY": "r-key"}
        )
        self.env.start()
        self.addCleanup(self.env.stop)
        self.messages = [{"role": "user", "text": "Porridge", "images": [JPEG]}]

    def test_links_leave_the_text_and_sources_lose_tracking(self):
        # User report 2026-11-19: a raw Markdown link with utm_source=openai in the reasoning.
        self.assertEqual(
            meal_agent.plain_text(
                "Mini-Pains au chocolat. ([fdc.nal.usda.gov](https://fdc.nal.usda.gov/"
                "food-search/?query=bread&utm_source=openai)) Die Spanne"
            ),
            "Mini-Pains au chocolat. Die Spanne",
        )
        self.assertEqual(
            meal_agent.plain_text("Laut [USDA](https://x.y/a) 20 g (https://a.b/c). Ende"), "Laut USDA 20 g. Ende"
        )
        self.assertEqual(llm.clean_url("https://a.b/s?query=bread&utm_source=openai"), "https://a.b/s?query=bread")

    def test_json_is_found_inside_a_fence_or_prose(self):
        self.assertEqual(llm.parse_json('```json\n{"a": 1}\n```'), {"a": 1})
        self.assertEqual(llm.parse_json('Hier: {"a": {"b": 2}} fertig'), {"a": {"b": 2}})
        with self.assertRaises(llm.LLMError):
            llm.parse_json("keine Ahnung")

    def test_anthropic_tool_loop_with_paused_search_turn(self):
        fake = FakeAPI(
            [
                {
                    "stop_reason": "tool_use",
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                    "content": [
                        {"type": "text", "text": "Ich schaue nach."},
                        {"type": "tool_use", "id": "t1", "name": "search_meals", "input": {"query": "Reis"}},
                    ],
                },
                {
                    "stop_reason": "pause_turn",
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                    "content": [
                        {
                            "type": "server_tool_use",
                            "id": "s1",
                            "name": "web_search",
                            "input": {"query": "Reis gekocht KH"},
                        },
                        {
                            "type": "web_search_tool_result",
                            "tool_use_id": "s1",
                            "content": [{"type": "web_search_result", "url": "https://example.org/a", "title": "A"}],
                        },
                    ],
                },
                {
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 20, "output_tokens": 7},
                    "content": [{"type": "text", "text": json.dumps(ANSWER)}],
                },
            ]
        )
        asked = []
        with patch.object(llm, "_client", return_value=fake.client):
            result = llm.run(
                "anthropic",
                "claude-opus-5-5",
                "system",
                self.messages,
                meal_agent.SCHEMA,
                meal_agent.TOOLS,
                lambda name, args: asked.append((name, args)) or '{"total": 0}',
                True,
            )
        first = fake.requests[0]
        self.assertEqual([tool.get("name") for tool in first["tools"]], ["search_meals", "dish_history", "web_search"])
        self.assertEqual(first["tools"][0]["input_schema"]["type"], "object")
        self.assertEqual(first["tools"][2]["type"], "web_search_20260209")
        self.assertNotIn("output_config", first)
        self.assertNotIn("temperature", first)
        self.assertEqual(first["messages"][0]["content"][0]["source"]["media_type"], "image/jpeg")
        # The tool's answer goes back as a tool_result; the paused turn is resent without a new user message.
        self.assertEqual(asked, [("search_meals", {"query": "Reis"})])
        second = fake.requests[1]["messages"]
        self.assertEqual([message["role"] for message in second], ["user", "assistant", "user"])
        self.assertEqual(
            second[2]["content"], [{"type": "tool_result", "tool_use_id": "t1", "content": '{"total": 0}'}]
        )
        self.assertEqual(
            [message["role"] for message in fake.requests[2]["messages"]], ["user", "assistant", "user", "assistant"]
        )
        self.assertEqual(result["data"]["carbs_g"], 58.4)
        self.assertEqual(result["sources"], [{"url": "https://example.org/a", "title": "A"}])
        self.assertEqual(result["usage"]["input_tokens"], 40)
        self.assertEqual([call["name"] for call in result["tool_calls"]], ["search_meals", "web_search"])
        self.assertEqual(
            meal_agent.lookups(result["tool_calls"]), ["Frühere Mahlzeiten: „Reis“", "Websuche: „Reis gekocht KH“"]
        )
        # Without web search the schema is enforced; an older model gets the basic search tool.
        done = {"stop_reason": "end_turn", "usage": {}, "content": [{"type": "text", "text": json.dumps(ANSWER)}]}
        fake = FakeAPI([done, done])
        with patch.object(llm, "_client", return_value=fake.client):
            llm.run("anthropic", "claude-opus-5-5", "system", self.messages, meal_agent.SCHEMA, meal_agent.TOOLS)
            llm.run("anthropic", "claude-haiku-4-5", "system", self.messages, meal_agent.SCHEMA, [], web_search=True)
        self.assertEqual(fake.requests[0]["output_config"]["format"]["type"], "json_schema")
        self.assertEqual(
            fake.requests[1]["tools"],
            [{"type": "web_search_20250305", "name": "web_search", "max_uses": llm.MAX_SEARCHES}],
        )
        with (
            patch.object(llm, "_client", return_value=FakeAPI([{"stop_reason": "refusal", "content": []}]).client),
            self.assertRaises(llm.LLMError),
        ):
            llm.run("anthropic", "claude-opus-5-5", "system", self.messages, meal_agent.SCHEMA)
        looping = {
            "stop_reason": "tool_use",
            "usage": {},
            "content": [{"type": "tool_use", "id": "t", "name": "dish_history", "input": {"dish": "x"}}],
        }
        with (
            patch.object(llm, "_client", return_value=FakeAPI([looping] * llm.MAX_TOOL_ROUNDS).client),
            self.assertRaisesRegex(llm.LLMError, "zu viele"),
        ):
            llm.run(
                "anthropic",
                "claude-opus-5-5",
                "system",
                self.messages,
                meal_agent.SCHEMA,
                meal_agent.TOOLS,
                lambda name, args: "{}",
            )

    def test_openai_tool_loop(self):
        fake = FakeAPI(
            [
                {
                    "id": "r1",
                    "status": "completed",
                    "usage": {"input_tokens": 3, "output_tokens": 4},
                    "output": [
                        {
                            "type": "function_call",
                            "call_id": "c1",
                            "name": "dish_history",
                            "arguments": '{"dish": "Porridge"}',
                        }
                    ],
                },
                {
                    "id": "r2",
                    "status": "completed",
                    "usage": {"input_tokens": 5, "output_tokens": 6},
                    "output": [
                        {"type": "web_search_call", "action": {"query": "Haferflocken KH"}},
                        {
                            "type": "message",
                            "content": [
                                {
                                    "type": "output_text",
                                    "text": json.dumps(ANSWER),
                                    "annotations": [
                                        {"type": "url_citation", "url": "https://example.org/b", "title": "B"}
                                    ],
                                }
                            ],
                        },
                    ],
                },
            ]
        )
        with patch.object(llm, "_client", return_value=fake.client):
            result = llm.run(
                "openai",
                "gpt-x",
                "system",
                self.messages,
                meal_agent.SCHEMA,
                meal_agent.TOOLS,
                lambda name, args: '{"name": "Porridge"}',
                True,
            )
        first, second = fake.requests
        self.assertEqual(first["input"][0]["content"][0]["type"], "input_image")
        self.assertTrue(first["text"]["format"]["strict"])
        self.assertEqual([tool["type"] for tool in first["tools"]], ["function", "function", "web_search"])
        self.assertNotIn("previous_response_id", first)
        self.assertEqual(second["previous_response_id"], "r1")
        self.assertEqual(
            second["input"], [{"type": "function_call_output", "call_id": "c1", "output": '{"name": "Porridge"}'}]
        )
        self.assertEqual(result["sources"][0]["url"], "https://example.org/b")
        self.assertEqual(result["usage"]["output_tokens"], 10)
        self.assertEqual([call["name"] for call in result["tool_calls"]], ["dish_history", "web_search"])

    def test_openrouter_tool_loop_and_transcription(self):
        fake = FakeAPI(
            [
                {
                    "usage": {"prompt_tokens": 3, "completion_tokens": 4, "cost": 0.001},
                    "choices": [
                        {
                            "finish_reason": "tool_calls",
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "k1",
                                        "type": "function",
                                        "function": {"name": "search_meals", "arguments": '{"meal": "breakfast"}'},
                                    }
                                ],
                            },
                        }
                    ],
                },
                {
                    "usage": {"prompt_tokens": 3, "completion_tokens": 4, "cost": 0.002},
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "content": "```json\n" + json.dumps(ANSWER) + "\n```",
                                "tool_calls": None,
                                "annotations": [
                                    {
                                        "type": "url_citation",
                                        "url_citation": {"url": "https://example.org/c", "title": "C"},
                                    }
                                ],
                            },
                        }
                    ],
                },
                {
                    "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                    "choices": [{"finish_reason": "stop", "message": {"content": "Porridge mit Banane"}}],
                },
            ]
        )
        with patch.object(llm, "_client", return_value=fake.client):
            result = llm.run(
                "openrouter",
                "vendor/model",
                "system",
                self.messages,
                meal_agent.SCHEMA,
                meal_agent.TOOLS,
                lambda name, args: '{"total": 3}',
                True,
            )
            text = llm.transcribe("vendor/audio", "AAAA", "wav", "Transkribiere")
        first, second, audio = fake.requests
        self.assertEqual(first["messages"][1]["content"][1]["type"], "image_url")
        self.assertEqual(first["extra_body"]["plugins"][0]["id"], "web")
        self.assertEqual(first["tools"][0]["function"]["name"], "search_meals")
        self.assertEqual([message["role"] for message in second["messages"]], ["system", "user", "assistant", "tool"])
        self.assertEqual(second["messages"][3], {"role": "tool", "tool_call_id": "k1", "content": '{"total": 3}'})
        self.assertEqual((round(result["usage"]["cost_usd"], 3), result["sources"][0]["title"]), (0.003, "C"))
        self.assertEqual(
            audio["messages"][0]["content"][1],
            {"type": "input_audio", "input_audio": {"data": "AAAA", "format": "wav"}},
        )
        self.assertEqual(text["text"], "Porridge mit Banane")

    def test_missing_key_or_model_is_named(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": ""}):
            self.assertEqual(llm.configured(), ["anthropic", "openrouter"])
            with self.assertRaisesRegex(llm.LLMError, "OPENAI_API_KEY"):
                llm.run("openai", "gpt-x", "s", self.messages, meal_agent.SCHEMA)
        with self.assertRaisesRegex(llm.LLMError, "Modell"):
            llm.run("openrouter", "", "s", self.messages, meal_agent.SCHEMA)


class AgentServiceTests(unittest.TestCase):
    def setUp(self):
        self.old_db = db.DB_PATH
        self.temp = tempfile.TemporaryDirectory()
        db.DB_PATH = Path(self.temp.name) / "app.sqlite3"
        db.init()
        self.env = patch.dict(
            os.environ, {"ANTHROPIC_API_KEY": "a-key", "OPENAI_API_KEY": "", "OPENROUTER_API_KEY": "r-key"}
        )
        self.env.start()

    def tearDown(self):
        self.env.stop()
        db.DB_PATH = self.old_db
        self.temp.cleanup()

    def test_settings_name_configured_providers_and_never_a_key(self):
        view = agent.view()
        self.assertEqual((view["provider"], view["available"], view["transcribe_available"]), ("anthropic", True, True))
        self.assertEqual([item["configured"] for item in view["providers"]], [True, False, True])
        self.assertNotIn("a-key", json.dumps(view))
        with self.assertRaises(ValueError):
            agent.save_settings({"provider": "openai"})
        view = agent.save_settings({"provider": "openrouter", "model_openrouter": "vendor/model", "web_search": False})
        self.assertEqual((view["provider"], view["web_search"], view["available"]), ("openrouter", False, True))

    def test_estimate_stores_session_photos_and_usage_and_a_follow_up_replays_them(self):
        dish_store.create_dish("Porridge", "Frühstück")
        answer = {
            "data": ANSWER,
            "sources": [],
            "usage": {"input_tokens": 100, "output_tokens": 50, "cost_usd": None},
            "tool_calls": [{"name": "dish_history", "args": {"dish": "Porridge"}}],
        }
        with patch.object(llm, "run", return_value=answer) as complete:
            first = agent.estimate(
                {
                    "text": "Porridge wie immer",
                    "photos": ["data:image/jpeg;base64," + JPEG],
                    "at": "2026-11-16T07:30:00+00:00",
                }
            )
            provider, model, _system, messages, _schema, tools, call_tool, web = complete.call_args.args
            self.assertEqual((provider, model, web), ("anthropic", "claude-opus-5-5", True))
            self.assertEqual(tools, meal_agent.TOOLS)
            self.assertEqual(json.loads(call_tool("dish_history", {"dish": "porridge"}))["name"], "Porridge")
            self.assertIn("Unbekanntes Gericht", call_tool("dish_history", {"dish": "Pizza"}))
            self.assertEqual(json.loads(call_tool("search_meals", {"query": "Reis"}))["entries"], [])
            self.assertIn("error", json.loads(call_tool("dish_history", {"dish": "x", "days": "viele"})))
            self.assertIn("error", json.loads(call_tool("rm", {})))
            self.assertIn("- Porridge [Frühstück]", messages[0]["text"])
            self.assertIn("Nutzer: Porridge wie immer", messages[0]["text"])
            self.assertEqual(len(messages[0]["images"]), 1)
            self.assertEqual(first["estimate"]["dish"]["new"], False)
            self.assertEqual(first["estimate"]["lookups"], ["Verlauf: Porridge"])
            second = agent.estimate({"session_id": first["session_id"], "text": "mit 2 Bananen"})
            messages = complete.call_args.args[3]
            self.assertEqual([message["role"] for message in messages], ["user", "assistant", "user"])
            self.assertEqual((len(messages[0]["images"]), messages[2]["text"]), (1, "mit 2 Bananen"))
        self.assertEqual(second["session_id"], first["session_id"])
        self.assertEqual(second["turns"], ["Porridge wie immer", "mit 2 Bananen"])
        # The chat shows the whole conversation: the user's words and each answer's carbs.
        self.assertEqual([row["role"] for row in second["conversation"]], ["user", "assistant", "user", "assistant"])
        self.assertEqual(second["conversation"][1]["carbs_g"], 58)
        self.assertEqual(second["conversation"][2]["text"], "mit 2 Bananen")
        session = agent_store.session(first["session_id"])
        assert session is not None
        self.assertEqual((session["calls"], session["input_tokens"], session["photos"]), (2, 200, 1))
        self.assertTrue((agent.photo(first["session_id"], "0") or b"").startswith(b"\xff\xd8"))
        self.assertIsNone(agent.photo(first["session_id"], "1"))
        self.assertIsNone(agent.photo("../etc", "0"))
        agent.link(first["session_id"], "11111111-1111-1111-1111-111111111111")
        linked = agent.records(["11111111-1111-1111-1111-111111111111"])["11111111-1111-1111-1111-111111111111"]
        self.assertEqual((linked["agent_carbs_g"], len(linked["photos"])), (58, 1))
        self.assertEqual((linked["agent_fat_g"], linked["agent_protein_g"]), (4, 8))
        # The edit dialog continues the linked estimate.
        earlier = agent.for_entry({"event_id": ["11111111-1111-1111-1111-111111111111"]})["session"]
        self.assertEqual(
            (earlier["session_id"], earlier["turns"], earlier["photos"], earlier["can_continue"]),
            (first["session_id"], ["Porridge wie immer", "mit 2 Bananen"], 1, True),
        )
        self.assertEqual(earlier["estimate"]["carbs_g"], 58)
        self.assertEqual(len(earlier["conversation"]), 4)
        self.assertIsNone(agent.for_entry({"event_id": ["nope"]})["session"])
        self.assertIsNone(agent.for_entry({})["session"])
        self.assertEqual(agent.view()["usage_month"][0]["calls"], 2)

    def test_a_follow_up_can_add_photos_that_stay_with_its_turn(self):
        # User request 2026-11-19: "Nachbessern" takes a photo of the second plate.
        answer = {
            "data": ANSWER
            | {
                "reasoning": "Laut ([fdc.nal.usda.gov](https://fdc.nal.usda.gov/?q=bread&utm_source=openai)) passt das."
            },
            "sources": [],
            "usage": {},
            "tool_calls": [],
        }
        with patch.object(llm, "run", return_value=answer) as complete:
            first = agent.estimate({"text": "Brot", "photos": [JPEG], "at": "2026-11-19T02:00:00+00:00"})
            second = agent.estimate({"session_id": first["session_id"], "photos": [JPEG, JPEG]})
            messages = complete.call_args.args[3]
            self.assertEqual([len(message["images"]) for message in messages], [1, 0, 2])
            self.assertEqual(messages[2]["text"], "(nur Fotos)")
            third = agent.estimate({"session_id": first["session_id"], "text": "noch ein Ei"})
            self.assertEqual([len(message["images"]) for message in complete.call_args.args[3]], [1, 0, 2, 0, 0])
            with self.assertRaisesRegex(ValueError, "Höchstens 10 Fotos"):
                agent.estimate({"session_id": first["session_id"], "photos": [JPEG] * 11})
            self.assertEqual(agent.estimate({"session_id": first["session_id"], "photos": [JPEG] * 10})["photos"], 13)
            self.assertEqual(agent.estimate({"session_id": first["session_id"], "photos": [JPEG] * 6})["photos"], 19)
            with self.assertRaisesRegex(ValueError, "Höchstens 20 Fotos"):
                agent.estimate({"session_id": first["session_id"], "photos": [JPEG] * 2})
        self.assertEqual((second["photos"], third["photos"]), (3, 3))
        users = [row for row in third["conversation"] if row["role"] == "user"]
        self.assertEqual(
            [(row["text"], row["photos"]) for row in users], [("Brot", [0]), ("", [1, 2]), ("noch ein Ei", [])]
        )
        self.assertEqual(third["conversation"][1]["reasoning"], "Laut passt das.")
        self.assertTrue((agent.photo(first["session_id"], "2") or b"").startswith(b"\xff\xd8"))

    def test_search_meals_finds_a_product_by_the_users_words_and_shows_the_items(self):
        # Per-100-g values and the weight per waffle were only in the user's words.
        from app.services import dishes as dish_service

        answer = {
            "data": ANSWER
            | {
                "items": [
                    {"name": "Hähnchenburger", "amount": "70 g", "carbs_g": 32.9, "fat_g": 5, "protein_g": 7},
                    {"name": "Schokowaffeln", "amount": "2 Stück à 23 g", "carbs_g": 25, "fat_g": 9, "protein_g": 3},
                ]
            },
            "sources": [],
            "usage": {},
            "tool_calls": [],
        }
        with patch.object(llm, "run", return_value=answer):
            first = agent.estimate({"text": "Belgi Waffel 54 g KH pro 100 g, eine wiegt 23 g", "photos": [JPEG]})
        agent.link(first["session_id"], "ev-1")
        entry = {
            "day": "2026-11-25",
            "at": "2026-11-25T12:14+07:00",
            "kind": "meal",
            "meal": "lunch",
            "meal_id": "m1",
            "event_id": "ev-1",
            "carbs_g": 58.0,
            "dish": "Burger",
            "description": "Burger und zwei Waffeln",
            "place": None,
            "carbs_certainty": "weighed",
            "fat_protein": False,
            "fast": False,
        }
        other = entry | {"event_id": "ev-2", "description": "Reis", "dish": None}
        with patch.object(dish_service, "_rows", return_value=([], [entry, other])):
            found = dish_service.lookup_meals("belgi")
            self.assertEqual(found["total"], 1)
            row = found["entries"][0]
            self.assertIn("54 g KH pro 100 g", row["agent"]["user_said"])
            self.assertEqual(
                row["agent"]["items"][1], {"name": "Schokowaffeln", "amount": "2 Stück à 23 g", "carbs_g": 25}
            )
            self.assertNotIn("event_id", row)
            self.assertEqual(dish_service.lookup_meals("schokowaffeln")["total"], 1)
            everything = dish_service.lookup_meals("")["entries"]
            self.assertEqual([("agent" in item) for item in everything], [False, True])

    def test_a_background_turn_answers_once_per_request_id(self):
        # User report 2026-11-28: a lost connection must not lose the answer or run the turn twice.
        answer = {"data": ANSWER, "sources": [], "usage": {}, "tool_calls": []}
        release = threading.Event()

        def slow(*args, **kwargs):
            release.wait(5)
            return answer

        with patch.object(llm, "run", side_effect=slow) as complete:
            started = agent.estimate_request({"request_id": "req-00000001", "text": "Brot"})
            self.assertEqual(started["status"], "running")
            self.assertEqual(
                agent.estimate_request({"request_id": "req-00000001", "text": "Brot"})["status"], "running"
            )
            self.assertEqual(agent.job({"id": ["req-00000001"]})["status"], "running")
            release.set()
            for _ in range(100):
                done = agent.job({"id": ["req-00000001"]})
                if done["status"] != "running":
                    break
                time.sleep(0.02)
            self.assertEqual(complete.call_count, 1)
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["result"]["estimate"]["carbs_g"], 58)
        self.assertEqual(
            agent.estimate_request({"request_id": "req-00000001", "text": "Brot"})["result"]["session_id"],
            done["result"]["session_id"],
        )
        self.assertEqual(agent.job({"id": ["req-unknown1"]})["status"], "unknown")
        with patch.object(llm, "run", side_effect=llm.LLMError("kein Guthaben")):
            agent.estimate_request({"request_id": "req-00000002", "text": "Brot"})
            for _ in range(100):
                failed = agent.job({"id": ["req-00000002"]})
                if failed["status"] != "running":
                    break
                time.sleep(0.02)
        self.assertEqual(failed, {"request_id": "req-00000002", "status": "error", "error": "kein Guthaben"})
        with self.assertRaises(ValueError):
            agent.estimate_request({"request_id": "../x", "text": "Brot"})

    def _finished(self, request_id: str) -> dict:
        for _ in range(200):
            state = agent.job({"id": [request_id]})
            if state["status"] != "running":
                return state
            time.sleep(0.02)
        self.fail("job did not finish")

    def test_a_fired_turn_saves_the_estimate_as_a_meal_without_insulin(self):
        # User request 2026-12-03: send, close the app, and the meal is saved without insulin.
        from app.ingestion import nightscout
        from app.services import entry

        answer = {"data": ANSWER, "sources": [], "usage": {}, "tool_calls": []}
        saved_payloads = []

        def fake_save(payload):
            saved_payloads.append(payload)
            agent.link(payload["agent_session"], payload["event_id"], payload["portion"])
            return {"event_id": payload["event_id"], "id": "t1", "day": payload["day"], "carbs": payload["carbs"]}

        fire = {"surcharge_mode": "fpe", "place_id": "none"}
        with patch.object(llm, "run", return_value=answer), patch.object(entry, "save", side_effect=fake_save):
            agent.estimate_request(
                {"request_id": "fire-0001", "text": "Porridge", "at": "2026-12-03T08:00:00Z", "save_entry": fire}
            )
            done = self._finished("fire-0001")
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["saved"]["event_id"], agent.fired_event_id("fire-0001"))
        payload = saved_payloads[0]
        self.assertEqual(
            {key: payload[key] for key in ("mode", "carbs", "insulin", "carbs_certainty", "surcharge_mode")},
            {"mode": "meal", "carbs": "58", "insulin": "0", "carbs_certainty": "known", "surcharge_mode": "fpe"},
        )
        self.assertEqual((payload["place_id"], payload["description"]), ("none", "Porridge mit Banane"))
        found = done["result"]["estimate"]
        self.assertEqual(
            (payload["fat_g"], payload["protein_g"], payload["portion"]), (found["fat_g"], found["protein_g"], 1)
        )
        self.assertEqual(payload["agent_session"], done["result"]["session_id"])
        # After a restart the process has forgotten the job, but the saved meal is found by its event id.
        agent._jobs.clear()
        self.assertEqual(agent.job({"id": ["fire-0001"]})["status"], "done")
        self.assertEqual(agent.job({"id": ["fire-0002"]})["status"], "unknown")
        # Nothing new to send: the shown estimate is saved with the chat's picks, without asking the agent again.
        with patch.object(llm, "run") as complete, patch.object(entry, "save", side_effect=fake_save):
            agent.estimate_request(
                {
                    "request_id": "fire-0004",
                    "session_id": done["result"]["session_id"],
                    "save_entry": {**fire, "portion": 0.5, "certainty": "unsure", "fast": True},
                }
            )
            self.assertEqual(self._finished("fire-0004")["status"], "done")
            complete.assert_not_called()
        picked = saved_payloads[-1]
        self.assertEqual(
            (picked["carbs"], picked["portion"], picked["carbs_certainty"], picked["fast"]), ("29", 0.5, "unsure", True)
        )
        # A failed save keeps the estimate's session, so the chat can continue it.
        with (
            patch.object(llm, "run", return_value=answer),
            patch.object(entry, "save", side_effect=nightscout.NightscoutError("down")),
        ):
            agent.estimate_request({"request_id": "fire-0003", "text": "Porridge", "save_entry": fire})
            failed = self._finished("fire-0003")
        self.assertEqual(failed["status"], "error")
        self.assertIn("down", failed["error"])
        self.assertTrue(agent_store.session(failed["session_id"]))
        with self.assertRaises(ValueError):
            agent.estimate_request({"text": "Porridge", "save_entry": fire})

    def test_older_sessions_keep_all_photos_on_the_first_turn(self):
        turns = [{"role": "user", "text": "a"}, {"role": "assistant", "text": "{}"}, {"role": "user", "text": "b"}]
        self.assertEqual(agent._photo_shares(turns, 2), [(0, 2), (2, 2), (2, 2)])

    def test_estimate_needs_input_and_valid_photos(self):
        for payload in (
            {},
            {"photos": ["data:image/jpeg;base64,AAAA"]},
            {"photos": [JPEG] * 11},
            {"session_id": "nope", "text": "x"},
        ):
            with self.assertRaises(ValueError):
                agent.estimate(payload)
        with (
            patch.object(llm, "run", side_effect=llm.LLMError("Anbieter lehnt ab (402, kein Guthaben): x")),
            self.assertRaisesRegex(ValueError, "kein Guthaben"),
        ):
            agent.estimate({"text": "Brot"})


if __name__ == "__main__":
    unittest.main()
