"""Python call shapes of core functions the app itself does not call, for the rule tests.

Each function maps its arguments onto `core.call("module.function", ...)`; the rules, their constants and the
reasons behind them live in the Rust core (core/diabetes-core/src/<module>.rs). An argument left as None takes
the core's default.
"""
