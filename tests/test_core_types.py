"""app/core_types.json must name every core function the server or the tests call, and nothing else.

An entry lists per JSON path which values come back as Decimal, datetime, date, int, float or tuple; an empty
entry says on purpose that the result stays plain JSON (numbers as text), as the page receives it. Without
this check a new core function silently returned text where a caller computes with Decimals.
"""

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CALL = re.compile(r'(?<!diabetes_)core\.call\(\s*"([a-z_]+\.[a-z_]+)"', re.S)


def called() -> set[str]:
    names = set()
    for path in [*ROOT.joinpath("app").rglob("*.py"), *ROOT.joinpath("tests").rglob("*.py")]:
        names |= set(CALL.findall(path.read_text()))
    return names - {"module.function"}


class CoreTypesTests(unittest.TestCase):
    def test_every_called_function_has_an_entry_and_every_entry_a_caller(self):
        types = json.loads((ROOT / "app" / "core_types.json").read_text())
        calls = called()
        self.assertEqual(sorted(calls - set(types)), [], "add an entry ({} for plain JSON) to app/core_types.json")
        self.assertEqual(sorted(set(types) - calls), [], "no caller left: remove the entry from app/core_types.json")


if __name__ == "__main__":
    unittest.main()
