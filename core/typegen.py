"""Write web/core-types.ts: the TypeScript shape of every type the Rust core serializes.

The page's API types (web/api.ts) build on these, so a changed struct in core/diabetes-core/src changes the
page's types and `pnpm check` shows every place that reads it. CI runs `python3 core/typegen.py --check`,
which fails when the file is not current.

The script reads the Rust sources as rustfmt writes them: every struct or enum deriving Serialize, with the
serde attributes that change the JSON (rename, rename_all, skip, skip_serializing_if, flatten, untagged,
serialize_with). Decimal, instants and dates are text on the wire; serde_json Values stay `unknown`.

    python3 core/typegen.py           # write web/core-types.ts
    python3 core/typegen.py --check   # fail when it is out of date
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "core" / "diabetes-core" / "src"
TARGET = ROOT / "web" / "core-types.ts"

# Types with a hand-written Serialize impl, as they appear on the wire.
MANUAL = {
    # summary.rs Column: a percentile, or "surcharge" for the configured percentile with the surcharge.
    "Column": 'string | "surcharge"',
}
# Shapes the generated types share that have no struct of their own.
SHARED = {
    "Num": ("A number as Nightscout or the user wrote it: a JSON number or numeric text.", "number | string"),
    "RawTreatment": (
        "A serialized treatment with carbs, insulin, basal units and duration as Nightscout wrote them.",
        'Omit<Treatment, "carbs" | "insulin" | "basal_units" | "duration"> & {\n'
        "  carbs: Num;\n  insulin: Num;\n  basal_units: Num;\n  duration: Num;\n}",
    ),
}
# What a field holds on the wire when its Rust type does not say ("Type.field"): serde_json Values (any other
# Value stays `unknown`) and closed sets kept as text.
FIELDS = {
    "TimelineRow.fpe_level": '"none" | "normal" | "fat"',
    "SurchargeChoice.mode": '"static" | "fpe"',
    "BasalRow.id": "string",
    "BasalRow.at": "string",
    "BasalRow.units": "Num",
    "BasalRow.notes": "string",
    "BasalRow.nightscout_synced": "boolean | number",
    "EntryPoint.sgv": "number",
    "Exercise.duration_minutes": "Num | null",
    "MealView.carbs": "Num",
    "MealView.events": "RawTreatment[]",
    "OtherEvent.carbs": "Num | null",
    "OtherEvent.insulin": "Num | null",
    "OtherEvent.basal_units": "Num | null",
    "TimelineRow.carbs": "Num | null",
    "TimelineRow.insulin": "Num | null",
    "TimelineRow.basal_units": "Num | null",
    "TimelineRow.duration_minutes": "Num | null",
    "TimelineRow.nightscout_synced": "boolean | number",
    "TreatmentRow.treatment": "RawTreatment",
    "MealPoint.id": "Num",
    "SessionView.id": "Num",
    "InfluencedMeal.session_ids": "Num[]",
    "SurchargeChoice.fat_g": "Num | null",
    "SurchargeChoice.protein_g": "Num | null",
}
PRIMITIVE = {
    "Decimal": "string",
    "Instant": "string",
    "NaiveDate": "string",
    "NaiveDateTime": "string",
    "String": "string",
    "str": "string",
    "char": "string",
    "bool": "boolean",
    "Value": "unknown",
    "Number": "number",
    **dict.fromkeys(["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize", "f32", "f64"], "number"),
}
LISTS = {"Vec", "HashSet", "BTreeSet", "VecDeque"}
MAPS = {"HashMap", "BTreeMap", "Map", "IndexMap"}
# Py (wire.rs) only rewrites the instants inside as Python isoformat.
WRAPPERS = {"Box", "Arc", "Rc", "Cow", "Py"}
# serialize_with functions and what they write.
WRITERS = {"py_iso": "string", "py_iso_opt": "string | null"}

ITEM = re.compile(r"^pub (struct|enum) (\w+)(?:<[^>{]*>)?\s*(\{|\(|;)", re.M)
ATTRIBUTE = re.compile(r"#\[(?:[^\[\]]|\[[^\]]*\])*\]")
ALIAS = re.compile(r"^(?:pub )?type (\w+) = ([^;]+);", re.M)
SERDE = re.compile(r"#\[serde\((.*?)\)\]", re.S)


def serde_args(attributes: str) -> dict[str, str | bool]:
    found: dict[str, str | bool] = {}
    for match in SERDE.finditer(attributes):
        for part in split_top(match.group(1)):
            key, _, value = part.partition("=")
            found[key.strip()] = value.strip().strip('"') if value else True
    return found


def split_top(text: str, sep: str = ",") -> list[str]:
    """Split at `sep` outside brackets and strings."""
    parts, depth, current, quoted = [], 0, "", False
    for char in text:
        if char == '"':
            quoted = not quoted
        elif not quoted and char in "<([{":
            depth += 1
        elif not quoted and char in ">)]}":
            depth -= 1
        if char == sep and depth == 0 and not quoted:
            parts.append(current)
            current = ""
        else:
            current += char
    if current.strip():
        parts.append(current)
    return [part.strip() for part in parts if part.strip()]


def block(text: str, start: int, opening: str) -> str:
    """The text between the bracket at `start` and its partner."""
    closing = {"{": "}", "(": ")"}[opening]
    depth = 0
    for index in range(start, len(text)):
        if text[index] == opening:
            depth += 1
        elif text[index] == closing:
            depth -= 1
            if depth == 0:
                return text[start + 1 : index]
    raise ValueError("unbalanced")


def preamble(text: str, start: int) -> str:
    """The doc comments and attributes right above an item: back to the previous blank line or item end."""
    lines = text[:start].split("\n")[:-1]
    kept: list[str] = []
    for line in reversed(lines):
        stripped = line.strip()
        if not stripped or (stripped.endswith(("}", ";")) and not stripped.startswith(("#", "///", ")"))):
            break
        kept.insert(0, line)
    return "\n".join(kept) + "\n"


def leading(text: str) -> tuple[str, str]:
    """The attributes at the start of a field or variant, and the rest."""
    attributes = []
    text = text.strip()
    while match := ATTRIBUTE.match(text):
        attributes.append(match.group(0))
        text = text[match.end() :].strip()
    return "\n".join(attributes), text


def strip_comments(text: str) -> str:
    return re.sub(r"//[^\n]*", "", text)


class Generator:
    def __init__(self) -> None:
        self.aliases: dict[str, str] = {}
        self.items: dict[str, str] = {}
        self.origin: dict[str, str] = {}
        self.docs: dict[str, str] = {}
        self.valued: set[str] = set()

    def ts(self, rust: str) -> str:
        rust = re.sub(r"^&\s*(?:'\w+\s+)?(?:mut\s+)?", "", rust.strip())
        if rust.startswith("(") and rust.endswith(")"):
            inner = split_top(rust[1:-1])
            return "[" + ", ".join(self.ts(part) for part in inner) + "]"
        if rust.startswith("[") and rust.endswith("]"):
            return self.list_of(split_top(rust[1:-1], ";")[0])
        match = re.fullmatch(r"(?:[\w:]+::)?(\w+)(?:<(.*)>)?", rust, re.S)
        if not match:
            raise ValueError(f"cannot read type {rust!r}")
        name, generics = match.group(1), match.group(2)
        args = split_top(generics) if generics else []
        args = [arg for arg in args if not arg.startswith("'")]
        if name in PRIMITIVE and not args:
            return PRIMITIVE[name]
        if name == "DateTime":
            return "string"
        if name == "Option":
            inner = self.ts(args[0])
            return inner if inner == "unknown" or inner.endswith(" | null") else f"{inner} | null"
        if name in LISTS:
            return self.list_of(args[0])
        if name in MAPS:
            return f"Record<string, {self.ts(args[-1]) if args else 'unknown'}>"
        if name in WRAPPERS:
            return self.ts(args[-1])
        if name in self.aliases:
            return self.ts(self.aliases[name])
        return name

    def list_of(self, rust: str) -> str:
        inner = self.ts(rust)
        return f"({inner})[]" if " " in inner else f"{inner}[]"

    def read(self) -> None:
        for name, (doc, shape) in SHARED.items():
            self.items[name], self.origin[name], self.docs[name] = f"export type {name} = {shape};", "", doc
        sources = {path: path.read_text() for path in sorted(SOURCE.rglob("*.rs"))}
        for text in sources.values():
            for name, value in ALIAS.findall(text):
                if "dyn " not in value and name not in ("Res",):
                    self.aliases[name] = value.strip()
        for path, text in sources.items():
            derived = 0
            for match in ITEM.finditer(text):
                kind, name, opening = match.groups()
                attributes = preamble(text, match.start())
                derives = " ".join(re.findall(r"#\[derive\(([^)]*)\)\]", attributes, re.S))
                if "Serialize" not in re.findall(r"\b\w+\b", derives) and name not in MANUAL:
                    continue
                derived += "Serialize" in re.findall(r"\b\w+\b", derives)
                doc = " ".join(
                    line.strip()[3:].strip() for line in attributes.splitlines() if line.strip().startswith("///")
                )
                if name in self.items and self.origin[name] != path.name:
                    raise SystemExit(f"{name} is serialized in {self.origin[name]} and {path.name}: rename one")
                self.origin[name], self.docs[name] = path.name, doc
                if name in MANUAL:
                    self.items[name] = f"export type {name} = {MANUAL[name]};"
                    continue
                body = block(text, match.end() - 1, opening) if opening in "{(" else ""
                serde = serde_args(attributes)
                if kind == "struct":
                    self.items[name] = self.struct(name, strip_comments(body), serde, opening)
                else:
                    self.items[name] = self.enum(name, strip_comments(body), serde)
            if derived != len(re.findall(r"#\[derive\([^)]*\bSerialize\b", text)):
                raise SystemExit(f"{path.name}: a serialized type is not a plain `pub struct` or `pub enum` (macro?)")

    def struct(self, name: str, body: str, serde: dict, opening: str) -> str:
        if opening == "(":
            fields = split_top(body)
            types = [self.ts(re.sub(r"^pub\s+", "", field)) for field in fields]
            shape = types[0] if len(types) == 1 else "[" + ", ".join(types) + "]"
            return f"export type {name} = {shape};"
        members, flattened = [], []
        for field in split_top(body):
            attributes, declaration = leading(field)
            match = re.fullmatch(r"(?:pub(?:\([^)]*\))?\s+)?(\w+)\s*:\s*(.+)", declaration, re.S)
            if not match:
                raise ValueError(f"{name}: cannot read field {declaration!r}")
            field_name, rust_type = match.group(1), " ".join(match.group(2).split())
            args = serde_args(attributes)
            if args.get("skip") or args.get("skip_serializing"):
                continue
            writer = args.get("serialize_with") or args.get("with")
            ts_type = WRITERS.get(str(writer).split("::")[-1]) if writer else None
            if f"{name}.{field_name}" in FIELDS:
                self.valued.add(f"{name}.{field_name}")
                ts_type = FIELDS[f"{name}.{field_name}"]
            ts_type = ts_type or self.ts(rust_type)
            if args.get("flatten"):
                flattened.append(ts_type.removesuffix(" | null"))
                continue
            key = str(args.get("rename") or self.renamed(field_name, serde.get("rename_all")))
            optional = "?" if args.get("skip_serializing_if") else ""
            if args.get("skip_serializing_if") == "Option::is_none" and not re.match(r"Option<\s*Option<", rust_type):
                ts_type = ts_type.removesuffix(" | null")
            members.append(f"  {key}{optional}: {ts_type};")
        shape = "{\n" + "\n".join(members) + "\n}" if members else "Record<string, never>"
        if flattened:
            return f"export type {name} = {' & '.join([*flattened, shape] if members else flattened)};"
        return f"export interface {name} " + shape

    def enum(self, name: str, body: str, serde: dict) -> str:
        variants = []
        for variant in split_top(body):
            attributes, declaration = leading(variant)
            args = serde_args(attributes)
            match = re.fullmatch(r"(\w+)\s*(?:\((.*)\)|\{(.*)\})?", declaration, re.S)
            if not match:
                raise ValueError(f"{name}: cannot read variant {declaration!r}")
            variant_name, tuple_body, struct_body = match.groups()
            if serde.get("untagged"):
                if tuple_body is not None:
                    variants.append(self.ts(split_top(tuple_body)[0]))
                elif struct_body is not None:
                    inner = self.struct("_", struct_body, {}, "{")
                    variants.append(re.sub(r"^export (?:interface _ |type _ = )", "", inner).removesuffix(";"))
                else:
                    variants.append("null")
                continue
            if tuple_body is not None or struct_body is not None:
                raise ValueError(f"{name}: only unit variants or untagged enums are supported")
            variants.append('"' + str(args.get("rename") or self.renamed(variant_name, serde.get("rename_all"))) + '"')
        return f"export type {name} = {' | '.join(variants)};"

    @staticmethod
    def renamed(name: str, rule) -> str:
        if not rule:
            return name
        words = re.findall(r"[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])", name) if not name.islower() else name.split("_")
        if rule == "lowercase":
            return name.lower()
        if rule == "snake_case":
            return "_".join(word.lower() for word in words)
        if rule == "camelCase":
            return words[0].lower() + "".join(word.capitalize() for word in words[1:])
        raise ValueError(f"rename_all {rule} not supported")

    def output(self) -> str:
        lines = [
            "// Generated by core/typegen.py from the Rust core's serialized types; do not edit by hand.",
            "// Decimal numbers, instants and dates arrive as text.",
            "",
        ]
        for name in sorted(self.items, key=lambda key: (self.origin[key], key)):
            if not self.origin[name]:
                lines.append(f"/** {self.docs[name]} */")
            elif self.docs[name]:
                lines.append(f"/** {self.docs[name]} ({self.origin[name]}) */")
            else:
                lines.append(f"/** {self.origin[name]} */")
            lines.extend([self.items[name], ""])
        return "\n".join(lines)


def main() -> None:
    generator = Generator()
    generator.read()
    text = generator.output()
    unknown = sorted(
        {name for item in generator.items.values() for name in re.findall(r"\b[A-Z]\w*\b", item)}
        - set(generator.items)
        - {"Record", "Omit"}
    )
    if stale := sorted(set(FIELDS) - generator.valued):
        raise SystemExit(f"FIELDS names fields that do not exist: {', '.join(stale)}")
    if unknown:
        raise SystemExit(f"types without a serialized definition: {', '.join(unknown)}")
    if "--check" in sys.argv:
        if not TARGET.exists() or TARGET.read_text() != text:
            raise SystemExit("web/core-types.ts is out of date: run `python3 core/typegen.py`")
        return
    TARGET.write_text(text)


if __name__ == "__main__":
    main()
