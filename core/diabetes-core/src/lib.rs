//! Calculation core of the diabetes assistant, ported line by line from the Python reference in app/.
//!
//! Every function keeps the name, rules and result fields of its Python original; typed structs
//! replace the reference's dicts and rust_decimal its Decimal (28 significant digits). Results agree
//! with the reference within rounding of the last digits; doses in 0.5 IE steps and every rule
//! decision agreed exactly when it was ported; the rule tests in tests/rules pin them now.

pub mod api;
pub mod calculation;
pub mod context;
pub mod correction_check;
pub mod correction_scale;
pub mod day;
pub mod diary;
pub mod dishes;
pub mod dosing;
pub mod drift;
pub mod entry;
pub mod episodes;
pub mod forecast;
pub mod fpe;
pub mod glucose;
pub mod glucose_alerts;
pub mod insulin;
pub mod kinds;
pub mod limits;
pub mod model;
pub mod notifications;
pub mod on_board;
pub mod services;
pub mod split;
pub mod stats;
pub mod summary;
pub mod window;
pub mod wire;
pub mod zone;

/// An error the Python reference raises: ValueError with its (translated) message, or an
/// ArithmeticError from Decimal.
#[derive(Clone, Debug, PartialEq)]
pub enum CoreError {
    Value(String),
    Arithmetic(String),
}

impl std::fmt::Display for CoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CoreError::Value(message) | CoreError::Arithmetic(message) => f.write_str(message),
        }
    }
}

pub type Res<T> = Result<T, CoreError>;

/// Raise ValueError(message), as the reference does.
pub fn value_error<T>(message: String) -> Res<T> {
    Err(CoreError::Value(message))
}
