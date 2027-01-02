use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use wasmtime::{InstancePre, Linker, Module};

use crate::about::About;
use crate::chains::Calls;
use crate::compare::{Side, difference, reach};
use crate::rules::{Machine, State, failed, link_before};
use crate::{Function, Type, Wrong};

/// Where a mod looks for the functions that were there before it: `use before`.
pub(crate) const BEFORE: &str = "before";

/// The bytes of one file. To compile more would take the game away for minutes.
const MOST_BYTES: usize = 32 << 20;

/// One file: the rules of the game themselves, which have no name, or a mod that lies over them.
pub(crate) struct Layer {
    pub name: Option<String>,
    pub about: About,
    pub module: Module,
    /// Its own functions that may call what they have replaced.
    chained: HashSet<String>,
}

impl Layer {
    pub fn read(machine: &Machine, name: Option<&str>, file: &[u8]) -> Result<Arc<Self>, Wrong> {
        let name = name.map(str::to_owned);
        let read = || {
            if file.len() > MOST_BYTES {
                return Err(Wrong::NotRules(format!("the file has {} bytes, and rules have {MOST_BYTES} at most", file.len())));
            }
            let about = About::read(file)?;
            // It counts what is in the file, so it comes before the work of compiling that.
            let calls = Calls::read(file)?;
            let module = Module::from_binary(&machine.engine, file).map_err(failed)?;
            // What the compiler makes has one table. Another file could ask for many, past the limit of memory.
            let tables = module.resources_required().num_tables;
            if tables > 1 {
                return Err(Wrong::NotRules(format!("the file has {tables} tables of functions, and rules have one")));
            }
            Ok((about, module, calls.chained()?))
        };
        let (about, module, chained) = read().map_err(|why| blame(name.as_deref(), why))?;
        Ok(Arc::new(Self { name, about, module, chained }))
    }

    pub fn blame(&self, why: Wrong) -> Wrong {
        blame(self.name.as_deref(), why)
    }
}

/// A mistake in a mod says which one it is.
fn blame(name: Option<&str>, why: Wrong) -> Wrong {
    match name {
        Some(name) => Wrong::Mod { name: name.to_owned(), why: Box::new(why) },
        None => why,
    }
}

/// The rules and the mods over them, fitted together.
pub(crate) struct Stack<G: 'static> {
    /// The rules of the game come first, and the last one has the first say.
    pub layers: Vec<Arc<Layer>>,
    pub ready: Vec<InstancePre<State<G>>>,
    /// For every layer the ones in which the functions are that it takes from `before`.
    pub before: Vec<Vec<(usize, String)>>,
    /// What the game may call: each function as the last one tells of it that has it.
    pub gives: Vec<Function>,
    pub types: Vec<Type>,
    /// Of every function the layer whose own the game calls, and the place in `gives`.
    owners: HashMap<String, (usize, usize)>,
    /// The place of every type in `types`.
    places: HashMap<String, usize>,
}

impl<G: Send + 'static> Stack<G> {
    /// `game` tells what the game gives, and `link` puts it into a linker.
    pub fn new(machine: &Machine, layers: Vec<Arc<Layer>>, game: &About, link: fn(&mut Linker<State<G>>) -> wasmtime::Result<()>) -> Result<Self, Wrong> {
        let mut made = Self { layers: Vec::new(), ready: Vec::new(), before: Vec::new(), gives: Vec::new(), types: Vec::new(), owners: HashMap::new(), places: HashMap::new() };
        for layer in layers {
            if layer.name.is_some() && made.layers.iter().any(|one| one.name == layer.name) {
                return Err(layer.blame(Wrong::Api("there are two mods with this name".into())));
            }
            made.lay(machine, layer.clone(), game, link).map_err(|why| layer.blame(why))?;
        }
        let pages = made.layers.iter().filter_map(|one| one.module.resources_required().max_initial_memory_size);
        let needed = pages.fold(0u64, |all, one| all.saturating_add(one.saturating_mul(1 << 16)));
        if made.layers.len() > 1 && needed > machine.limits.memory as u64 {
            return Err(Wrong::Machine(format!("the rules and the mods over them need {needed} bytes of memory to begin with, and `Limits::memory` is {}", machine.limits.memory)));
        }
        Ok(made)
    }

    fn lay(&mut self, machine: &Machine, layer: Arc<Layer>, game: &About, link: fn(&mut Linker<State<G>>) -> wasmtime::Result<()>) -> Result<(), Wrong> {
        let About { takes, gives, types } = &layer.about;
        let is_mod = layer.name.is_some();
        let (who, has, call, was) = if is_mod { ("the mod", "has", "it calls", "it was") } else { ("the rules", "have", "the rules call", "the rules were") };
        let own = Side { who, has, types };
        let mut before = Vec::new();
        for (place, wanted) in takes.iter().filter(|(place, _)| place != BEFORE) {
            let name = &wanted.name;
            let Some((_, given)) = game.takes.iter().find(|(from, one)| from == place && one.name == *name) else {
                return Err(Wrong::Api(format!("{call} `{name}`, and this game does not give it")));
            };
            if !wanted.is_alike(given) {
                let why = difference(wanted, own, given, Side { who: "the game", has: "has", types: &game.types });
                return Err(Wrong::Api(format!("{was} written for another version of the game: {why}")));
            }
        }
        let below = Side { who: "the rules before it", has: "have", types: &self.types };
        for (_, wanted) in takes.iter().filter(|(place, _)| place == BEFORE) {
            let name = &wanted.name;
            let Some((at, _)) = self.owners.get(name) else {
                let nobody = if is_mod { format!("neither the rules nor the mods before it have a function `{name}`") } else { "there is nothing before them: only a mod may do so".into() };
                return Err(Wrong::Api(format!("{call} `{BEFORE}.{name}`, and {nobody}")));
            };
            self.expect_alike(wanted, own, below)?;
            before.push((*at, name.clone()));
        }
        for given in gives {
            self.expect_alike(given, own, below)?;
        }
        let mut linker = Linker::new(&machine.engine);
        link(&mut linker).map_err(failed)?;
        for (at, (_, wanted)) in takes.iter().filter(|(place, _)| place == BEFORE).enumerate() {
            link_before(&machine.engine, &mut linker, self.layers.len(), at, wanted).map_err(failed)?;
        }
        self.ready.push(linker.instantiate_pre(&layer.module).map_err(|error| Wrong::Api(format!("{error:#}")))?);
        for one in gives {
            let (layer, at) = self.owners.entry(one.name.clone()).or_insert((0, self.gives.len()));
            *layer = self.layers.len();
            put(&mut self.gives, *at, one);
        }
        for one in reach(gives.iter().flat_map(Function::kinds), types) {
            let at = *self.places.entry(one.name.clone()).or_insert(self.types.len());
            put(&mut self.types, at, one);
        }
        self.before.push(before);
        self.layers.push(layer);
        Ok(())
    }

    /// What takes the place of a function, or calls it, has to have its types.
    fn expect_alike(&self, one: &Function, side: Side<'_>, below: Side<'_>) -> Result<(), Wrong> {
        match self.given(&one.name) {
            Some(known) if !one.is_alike(known) => Err(Wrong::Api(format!("it was written for other rules: {}", difference(one, side, known, below)))),
            _ => Ok(()),
        }
    }

    /// The function that the game calls by this name.
    pub fn given(&self, name: &str) -> Option<&Function> {
        self.owners.get(name).map(|(_, at)| &self.gives[*at])
    }

    /// The layer that has it.
    pub fn owner(&self, name: &str) -> Option<usize> {
        self.owners.get(name).map(|(layer, _)| *layer)
    }

    pub fn changes(&self) -> Vec<Change> {
        let mut changes: Vec<Change> = self.gives.iter().map(|one| Change { function: one.name.clone(), is_new: true, mods: Vec::new() }).collect();
        for layer in &self.layers {
            // A file may name a function twice.
            let own: HashSet<&str> = layer.about.gives.iter().map(|one| one.name.as_str()).collect();
            for name in own {
                let change = &mut changes[self.owners[name].1];
                match &layer.name {
                    Some(by) => change.mods.push(ChangedBy { name: by.clone(), calls_before: layer.chained.contains(name) }),
                    None => change.is_new = false,
                }
            }
        }
        changes.retain(|one| !one.mods.is_empty());
        changes
    }
}

/// In the place of the known one, or behind all.
fn put<T: Clone>(all: &mut Vec<T>, at: usize, one: &T) {
    match all.get_mut(at) {
        Some(known) => *known = one.clone(),
        None => all.push(one.clone()),
    }
}

/// A function that mods have put in the place of another.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub function: String,
    /// The rules of the game have no such function: a mod helps another one, or its name has a typo.
    pub is_new: bool,
    /// The mods that have the function, in the order in which they lie over one another.
    pub mods: Vec<ChangedBy>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChangedBy {
    /// The name of the mod.
    pub name: String,
    /// Whether its function may call the one that it has replaced, `before.growth`.
    pub calls_before: bool,
}

impl Change {
    /// The mod whose function the game calls.
    pub fn winner(&self) -> &str {
        self.mods.last().map_or("", |one| &one.name)
    }

    /// The mods that changed the function for nothing: one that lies over them does not call what was before it. When there
    /// is none, the mods do not argue but continue one another.
    pub fn lost(&self) -> Vec<&str> {
        let last = self.mods.iter().rposition(|one| !one.calls_before).unwrap_or(0);
        self.mods[..last].iter().map(|one| one.name.as_str()).collect()
    }
}

impl std::fmt::Display for Change {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let list = |names: Vec<&str>| names.iter().map(|name| format!("`{name}`")).collect::<Vec<_>>().join(", ");
        write!(out, "`{}` is changed by {}", self.function, list(self.mods.iter().map(|one| one.name.as_str()).collect()))?;
        let lost = self.lost();
        if lost.is_empty() { Ok(()) } else { write!(out, ", and nothing is left of what {} did", list(lost)) }
    }
}
