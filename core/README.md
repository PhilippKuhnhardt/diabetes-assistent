# Rust calculation core

The one implementation of the app's calculation rules. The server calls it through the PyO3 module
`diabetes-core-py` (`app/core.py` is the only bridge), and a native client (iPhone app, widget, Watch
through the phone) can link the same crate to compute offline. Python in `app/` is the outer layer
(web, APIs, sync, storage, LLMs) and holds no rule of its own for the modules below. The target picture is in
[docs/architecture.svg](../docs/architecture.svg).

![Target architecture](../docs/architecture.svg)

## What lives here

| Rust module | What it decides (and the Python wrapper the server calls, if any) |
| --- | --- |
| `calculation` | `app/calculation.py`: meal window, pre-bolus, endpoint, meal factor |
| `episodes` | `app/episodes.py`: normalizing Nightscout records, snack grouping, meals of a day |
| `on_board` | "Wirkt noch" (insulin, stomach, surcharge, sport); read through `services.dose_help` and the day |
| `dosing` | dose options; read through `services.dose_help` and `entry` |
| `split`, `correction_scale`, `fpe` | split bolus, correction scale and dose slider, fat/protein surcharge |
| `glucose`, `glucose_alerts`, `correction_check` | CGM status and trend, early warnings, "BZ prüfen" |
| `drift` | basal drift per night and day, the Basal tab's drift and adjustment cards (setting `basal_drift`) |
| `forecast`, `stats` | Automatik incl. place factor, backtest, tuning, trade-offs |
| `services` | `app/services/dose_help.py` with the parts of `factors.py` and `store/marks.py` it reads |
| `notifications` | which push reminders are due and their texts (`services/notifications.py`) |
| `window` | manual-window limits, editor readings and candidate totals (`services/window_editor.py`) |
| `dishes` | a dish's reference factor, ratio, spread, typical carbs and hint (`app/dishes.py`) |
| `entry` | the entry form: assignment, closing a meal, chips, dose options and slider, save plan (`services/entry.py`) |
| `diary` | a diary entry's Nightscout record and checks, card edits, sport session changes (`services/diary.py`) |
| `insulin` | rapid-insulin profiles (`APP_INSULIN` picks one, `app/insulin.py` passes the key) |
| `limits` | input limits shared by the entry form, the card, the sport-session and basal endpoints and MCP |
| `zone`, `context` | travel time zones (`common.TravelZone`); the per-call context: language of the texts (`app/i18n.py`), insulin profile, travel switches |
| `wire` | the JSON shape exchanged with the server (Python isoformat instants, truthiness of loose values) |

The day payload and the analysis page take a whole snapshot each (`day_view.day_snapshot`,
`summary.summary_snapshot`): Python reads the store, the core computes the page. Coarse calls matter, since a
call per reading would cost more in JSON than it saves.

Every rule now lives here, with the reasons and analyses behind its numbers in the module docs; Python keeps only adapters that read the store and Nightscout, call the core and
write the result (storage, Nightscout sync, the places catalogue, the meal agent, push sending and texts stay
outside).

## Differences to the former Python reference

Typed structs replace the former dicts and `rust_decimal` Python's `Decimal` (28 digits). Values agree
with the former reference within the last digits; every rule decision and every dose in 0.5 IE steps agrees
exactly on the recorded calls. Numbers in JSON results are strings in their natural form (`"2.5"`, not
`"2.50"`), instants are RFC 3339 in UTC.

## Interface

One function, JSON in and out: `api::call("module.function", args, context)` with the reference's
parameter names; `services.dose_help` takes a whole snapshot (see `services::Snapshot`). The context
(`context::Context`: language, insulin profile, travel switches) comes with every call and holds only
for it, so the core keeps no settings between calls; the server builds it in `app/core.py context()`,
a native app passes it to `core_call(name, args, context)`. `core-call` exposes it as a line protocol on
stdin/stdout (a line's `context` holds until another line brings one):

```
{"fn": "dosing.half_units", "args": {"units": "2.26"}}
{"ok":"2.5"}
```

## Building for the server

```
python3 core/build.py              # cargo build -p diabetes-core-py, copies it to app/diabetes_core.abi3.so
```

The Rust version is pinned in `rust-toolchain.toml` at the repository root (rustup installs it on the
first build); the Dockerfile's `rust:` image tag names the same version, so change both together.

## Formatting and lints

```
cargo fmt --manifest-path core/Cargo.toml --all
cargo clippy --manifest-path core/Cargo.toml --workspace --all-targets -- -D warnings
```

CI fails on unformatted code and on any clippy warning. The crates share edition, version and lints
through `[workspace.package]` and `[workspace.lints]` in `core/Cargo.toml`.

The Dockerfile builds it in a Rust stage. `app/core_types.json` tells `app/core.py` which result paths
are Decimal, datetime, date, int, float or tuple; a new core function gets its entry there by hand.

## Tests

`diabetes-core/tests/rules/` holds the rule tests, one module per core module (`calculation.rs`,
`summary.rs`, …) plus `common.rs` with the shared builders for settings, readings and treatments. Each
test calls the core through `api::call`, the JSON interface the server uses, with synthetic inputs and
is named after the rule it checks. Unit tests for parts without a JSON entry point (input limits, insulin
profiles, marker parsing) sit next to the code. They replaced the golden calls recorded from the former
Python reference without losing a covered line.

```
cargo test --manifest-path core/Cargo.toml -p diabetes-core
cargo llvm-cov --manifest-path core/Cargo.toml -p diabetes-core --summary-only   # CI: --fail-under-lines 80
```

A deliberate rule change updates the affected expectations together with the Rust change; a new rule
gets its test in the module of its core module.
