//! Runs the rules of a game that are written in Syndrom and built with `synd build --target wasm-rules`.
//!
//! The game describes what it gives to its rules in a `.synd` file, and `synd build --emit rust` writes the Rust side of
//! it: the structs, the trait `Game` and the function `api`. docs/rules.md shows the whole way.
//!
//! ```ignore
//! let machine = Machine::new(Limits::default())?;
//! let mut rules = Rules::load(&machine, &std::fs::read("rules.wasm")?, api(), MyGame::new())?;
//! let plan: Vec<Order> = rules.call("plan", (country, hour))?;
//! rules.replace(&std::fs::read("rules.wasm")?)?;
//! ```

mod about;
mod chains;
mod compare;
mod fx;
mod mods;
mod pack;
mod rules;
#[cfg(test)]
mod wasm;

pub use about::{Body, Field, Function, Type};
pub use fx::Fx;
pub use mods::{Change, ChangedBy};
pub use pack::{Bytes, DEEPEST, Decimal, LAYOUT, Map, Out, Pack, Set, from_bytes, to_bytes};
pub use rules::{Api, Args, Limits, Machine, Plan, Rules, Trap};

/// For the code that `synd build --emit rust` writes.
pub mod glue {
    pub use crate::pack::{Bytes, Decimal, Map, Out, Pack, Set, name_shape, with_shape};
    pub use crate::rules::{Answer, Api, Inside, give, take};
    pub use crate::{Fx, Wrong};
}

/// Why something did not work. Each has a text for a person; most are mistakes of the one who wrote the rules.
#[derive(Clone, Debug, PartialEq)]
pub enum Wrong {
    /// The file is not rules at all, or was built by another version of Syndrom.
    NotRules(String),
    /// The rules want another game, or a mod wants other rules: a function that is not there, or has other types.
    Api(String),
    /// The rules have no such function, or it takes and returns other types than the game thinks.
    Function(String),
    /// The rules have stopped in the middle of a call.
    Trap(Trap),
    /// The call has used up its fuel: an endless loop, or just too much work.
    Fuel,
    /// The bytes are not those of the value.
    Bytes(String),
    /// The machine itself has failed.
    Machine(String),
    /// Any of these in a mod, or while its function ran.
    Mod { name: String, why: Box<Wrong> },
}

impl std::fmt::Display for Wrong {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Wrong::NotRules(text) | Wrong::Api(text) | Wrong::Function(text) | Wrong::Bytes(text) | Wrong::Machine(text) => out.write_str(text),
            Wrong::Trap(trap) => trap.fmt(out),
            Wrong::Fuel => out.write_str("the rules have used up what one call may compute: is there an endless loop?"),
            Wrong::Mod { name, why } => write!(out, "the mod `{name}`: {why}"),
        }
    }
}

impl std::error::Error for Wrong {}
