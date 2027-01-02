use std::collections::HashMap;
use std::marker::PhantomData;
use std::sync::Arc;

use wasmtime::{AsContextMut, Caller, Config, Engine, Func, FuncType, Instance, Linker, Memory, ResourceLimiter, Store, TypedFunc, Val, ValType, WasmBacktrace, WasmParams, WasmResults};

use crate::about::About;
use crate::mods::{BEFORE, Change, Layer, Stack};
use crate::pack::{Bytes, Out, Way};
use crate::{Function, Fx, Pack, Type, Wrong};

/// How much the rules may take, together with all mods over them.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// How much one call may compute, about one unit for each instruction.
    pub fuel: u64,
    /// How many bytes of memory the rules may have.
    pub memory: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self { fuel: 1_000_000_000, memory: 256 << 20 }
    }
}

/// What compiles and runs rules. One is enough for all rules of a game.
#[derive(Clone)]
pub struct Machine {
    pub(crate) engine: Engine,
    pub(crate) limits: Limits,
}

impl Machine {
    pub fn new(limits: Limits) -> Result<Self, Wrong> {
        let mut config = Config::new();
        config.consume_fuel(true).wasm_multi_memory(false);
        let engine = Engine::new(&config).map_err(failed)?;
        Ok(Self { engine, limits })
    }
}

/// The table holds the functions that are called by their address.
pub(crate) const MOST_IN_TABLE: usize = 1 << 16;

/// The bytes of the text of a trap.
const MOST_SAID: u32 = 1 << 14;

pub(crate) fn failed(error: wasmtime::Error) -> Wrong {
    Wrong::Machine(format!("{error:#}"))
}

/// What a game gives to its rules: the function `api` that `synd build --emit rust` writes makes it.
pub struct Api<G: 'static> {
    /// What the functions of the game are, written as rules tell of themselves that take all of them.
    pub about: &'static str,
    pub link: fn(&mut Linker<State<G>>) -> Answer<()>,
}

/// What a function of the game sees of the rules that have called it.
pub type Inside<'a, G> = Caller<'a, State<G>>;
pub type Answer<T> = wasmtime::Result<T>;

pub struct State<G> {
    pub game: G,
    room: Room,
    /// Of every layer, the rules of the game first.
    own: Vec<Own>,
    /// The layer that runs, and after a trap the one that has stopped.
    current: usize,
    /// Whether it only gives or frees memory now.
    is_moving: bool,
}

/// What all layers may have in their memories together. The limits that wasmtime has of its own are for each memory.
struct Room {
    left: usize,
    asked: usize,
}

impl ResourceLimiter for Room {
    fn memory_growing(&mut self, current: usize, desired: usize, _most: Option<usize>) -> Answer<bool> {
        self.asked = desired.saturating_sub(current);
        let left = self.left.checked_sub(self.asked);
        match left {
            Some(left) => self.left = left,
            None => self.asked = 0,
        }
        Ok(left.is_some())
    }

    fn memory_grow_failed(&mut self, _error: wasmtime::Error) -> Answer<()> {
        self.left += std::mem::take(&mut self.asked);
        Ok(())
    }

    fn table_growing(&mut self, _current: usize, desired: usize, _most: Option<usize>) -> Answer<bool> {
        Ok(desired <= MOST_IN_TABLE)
    }
}

#[derive(Clone)]
struct Own {
    instance: Instance,
    memory: Memory,
    take: TypedFunc<i32, i32>,
    free: TypedFunc<(i32, i32), ()>,
    /// What stands for the functions of `before`, each with its layer.
    before: Arc<[(usize, Func)]>,
}

impl<G> State<G> {
    fn own(&self) -> Answer<&Own> {
        self.own.get(self.current).ok_or_else(|| wasmtime::Error::msg("the rules are not ready yet"))
    }

    /// For every function that brings values over the border. See `moving`.
    fn expect_calls(&self) -> Answer<()> {
        if self.is_moving { Err(wasmtime::Error::msg("the file calls a function of others while it gives or frees memory")) } else { Ok(()) }
    }
}

/// Calls `$take` or `$free` of the layer that runs. Whoever does so often holds a value of its own, and these could call the
/// game for one more, which would call them again: no limit counts what the game holds. So they get nothing from others.
fn moving<G: 'static, P: WasmParams, R: WasmResults>(mut inside: impl AsContextMut<Data = State<G>>, function: &TypedFunc<P, R>, values: P) -> Answer<R> {
    inside.as_context_mut().data_mut().is_moving = true;
    let made = function.call(&mut inside, values);
    inside.as_context_mut().data_mut().is_moving = false;
    made
}

/// Bytes that go over the border cost as much fuel as those that the rules copy themselves: otherwise a few instructions could
/// keep the game busy for hours.
fn pay<G>(inside: &mut Inside<'_, G>, size: usize) -> Answer<()> {
    let left = inside.get_fuel()?.checked_sub(size as u64).ok_or(wasmtime::Trap::OutOfFuel)?;
    inside.set_fuel(left)
}

/// An argument that the rules have put into their memory. They free it themselves.
pub fn take<T: Pack, G: 'static>(inside: &mut Inside<'_, G>, at: i32, size: i32) -> Answer<T> {
    inside.data().expect_calls()?;
    pay(inside, size as u32 as usize)?;
    let memory = inside.data().own()?.memory;
    let data = place(memory.data(&*inside), at as u32, size as u32).ok_or_else(|| wasmtime::Error::msg("an argument lies outside of the memory"))?;
    Ok(Bytes::whole(data)?)
}

/// An answer for the rules: the address in the lower half, the size in the upper one.
pub fn give<T: Pack, G: 'static>(inside: &mut Inside<'_, G>, value: &T) -> Answer<i64> {
    inside.data().expect_calls()?;
    let data = Out::whole(value)?;
    pay(inside, data.len())?;
    let Own { memory, take, .. } = inside.data().own()?.clone();
    let at = moving(&mut *inside, &take, data.len() as i32)?;
    memory.write(&mut *inside, at as u32 as usize, &data)?;
    Ok(both_of(at, data.len() as i32))
}

/// The address of a block and its size as one number.
fn both_of(at: i32, size: i32) -> i64 {
    i64::from(at as u32) | (i64::from(size) << 32)
}

/// Copies a block from the memory of one layer into that of another and says where it is there. It goes in pieces, so the
/// game itself never holds it: `Limits::memory` would not count that.
fn moved<G: 'static>(inside: &mut Inside<'_, G>, from: usize, to: usize, (at, size): (i32, i32)) -> Answer<i32> {
    // A wrong block is the mistake of the one who gives it.
    inside.data_mut().current = from;
    let source = inside.data().own()?.memory;
    let (start, count) = (at as u32 as usize, size as u32 as usize);
    pay(inside, count)?;
    if place(source.data(&*inside), at as u32, size as u32).is_none() {
        return Err(wasmtime::Error::msg("a value lies outside of the memory"));
    }
    inside.data_mut().current = to;
    let Own { memory, take, .. } = inside.data().own()?.clone();
    let made = moving(&mut *inside, &take, size)?;
    let mut piece = [0; 4096];
    for done in (0..count).step_by(piece.len()) {
        let part = &mut piece[..(count - done).min(4096)];
        source.read(&*inside, start + done, part)?;
        memory.write(&mut *inside, made as u32 as usize + done, part)?;
    }
    Ok(made)
}

fn place(memory: &[u8], at: u32, size: u32) -> Option<&[u8]> {
    memory.get(at as usize..)?.get(..size as usize)
}

/// How a value of this shape goes over the border.
fn way_of(shape: u64) -> Way {
    if shape == <()>::shape() {
        Way::Nothing
    } else if [i64::shape(), u64::shape(), Fx::shape()].contains(&shape) {
        Way::I64
    } else if [bool::shape(), i8::shape(), u8::shape(), i16::shape(), u16::shape(), i32::shape(), u32::shape()].contains(&shape) {
        Way::I32
    } else {
        Way::Block
    }
}

/// Gives a layer the function that it has replaced. `at` is its number among those that the layer takes from `before`. The
/// two have memories of their own, so what does not go as a number is copied from one into the other.
pub(crate) fn link_before<G: 'static>(engine: &Engine, linker: &mut Linker<State<G>>, layer: usize, at: usize, function: &Function) -> Answer<()> {
    let ways: Vec<Way> = function.shapes.iter().map(|shape| way_of(*shape)).collect();
    let back = if function.fails { Way::Block } else { way_of(function.shape) };
    let taken = ways.iter().flat_map(|way| match way {
        Way::I32 => vec![ValType::I32],
        Way::I64 => vec![ValType::I64],
        _ => vec![ValType::I32, ValType::I32],
    });
    let given = match back {
        Way::Nothing => None,
        Way::I32 => Some(ValType::I32),
        _ => Some(ValType::I64),
    };
    let wrong = || wasmtime::Error::msg("the values of the call are not those that the rules tell of");
    linker.func_new(BEFORE, &function.name, FuncType::new(engine, taken, given), move |mut inside, values, answer| {
        inside.data().expect_calls()?;
        let &(target, callee) = inside.data().own.get(layer).and_then(|own| own.before.get(at)).ok_or_else(wrong)?;
        let mut left = values.iter();
        let mut passed = Vec::with_capacity(values.len());
        for way in &ways {
            let value = left.next().ok_or_else(wrong)?;
            if *way != Way::Block {
                passed.push(*value);
                continue;
            }
            let both = value.i32().zip(left.next().and_then(Val::i32)).ok_or_else(wrong)?;
            passed.extend([Val::I32(moved(&mut inside, layer, target, both)?), Val::I32(both.1)]);
        }
        inside.data_mut().current = target;
        callee.call(&mut inside, &passed, answer)?;
        if back != Way::Block {
            inside.data_mut().current = layer;
            return Ok(());
        }
        let both = answer[0].i64().ok_or_else(wrong)?;
        let both = (both as i32, (both >> 32) as i32);
        let made = moved(&mut inside, target, layer, both)?;
        inside.data_mut().current = target;
        let free = inside.data().own()?.free.clone();
        moving(&mut inside, &free, both)?;
        inside.data_mut().current = layer;
        answer[0] = Val::I64(both_of(made, both.1));
        Ok(())
    })?;
    Ok(())
}

/// Where and why the rules have stopped.
#[derive(Clone, Debug, PartialEq)]
pub struct Trap {
    /// `index 5 is out of range 0..3`.
    pub what: String,
    /// The file from the folder of the rules; empty when the place is not known.
    pub file: String,
    pub line: u32,
}

impl std::fmt::Display for Trap {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.file.is_empty() { out.write_str(&self.what) } else { write!(out, "{} at {}:{}", self.what, self.file, self.line) }
    }
}

impl Trap {
    /// Of `trap: division by zero at rules.synd:7:12`, which the rules leave behind.
    fn read(said: &str) -> Self {
        let text = said.trim_end().strip_prefix("trap: ").unwrap_or(said.trim_end());
        let unknown = || Trap { what: text.to_owned(), file: String::new(), line: 0 };
        let Some((what, place)) = text.rsplit_once(" at ") else { return unknown() };
        let mut parts = place.rsplitn(3, ':');
        let (_, line, file) = (parts.next(), parts.next(), parts.next());
        match (line.and_then(|line| line.parse().ok()), file) {
            (Some(line), Some(file)) => Trap { what: what.to_owned(), file: file.to_owned(), line },
            _ => unknown(),
        }
    }
}

struct Live<G: 'static> {
    store: Store<State<G>>,
    functions: HashMap<String, (usize, Func)>,
}

/// Where the game is. Without memory for a new instance the rules cannot run, but what the game knows is not lost.
enum Home<G: 'static> {
    Live(Live<G>),
    Alone(G),
    /// Only in the middle of `renew`.
    Moving,
}

/// The rules of a game with the mods over them, together with the game that they are for.
pub struct Rules<G: 'static> {
    machine: Machine,
    /// What the game gives.
    given: About,
    link: fn(&mut Linker<State<G>>) -> Answer<()>,
    stack: Arc<Stack<G>>,
    home: Home<G>,
    version: u64,
    used: u64,
}

impl<G: Send + 'static> Rules<G> {
    /// Checks the rules against the game and makes them ready. `module` is the file that `synd build` has written.
    pub fn load(machine: &Machine, module: &[u8], api: Api<G>, game: G) -> Result<Self, Wrong> {
        Self::with_mods(machine, module, &[] as &[(&str, &[u8])], api, game)
    }

    /// The rules with mods over them, each with a name that is shown to people. A call goes to the last mod that has the
    /// function, and to the rules when no mod has it. A mod calls what it has replaced with `before.growth`.
    pub fn with_mods(machine: &Machine, module: &[u8], mods: &[(impl AsRef<str>, impl AsRef<[u8]>)], api: Api<G>, game: G) -> Result<Self, Wrong> {
        let given = About::parse(api.about)?;
        let mut layers = vec![Layer::read(machine, None, module)?];
        for (name, module) in mods {
            layers.push(Layer::read(machine, Some(name.as_ref()), module.as_ref())?);
        }
        let stack = Arc::new(Stack::new(machine, layers, &given, api.link)?);
        let live = Live::new(machine, &stack, game).map_err(|(wrong, _)| wrong)?;
        Ok(Self { machine: machine.clone(), given, link: api.link, stack, home: Home::Live(live), version: 0, used: 0 })
    }

    /// Puts other rules in the place of these; the mods stay over them. When the new ones do not suit the game or a mod,
    /// everything stays as it was. The game is the same as before, and what was in the memory of the rules is gone.
    pub fn replace(&mut self, module: &[u8]) -> Result<(), Wrong> {
        self.replace_layer(0, Layer::read(&self.machine, None, module)?)
    }

    /// Puts another version in the place of one mod. The others stay, and so does everything when the new one does not suit.
    pub fn replace_mod(&mut self, name: &str, module: &[u8]) -> Result<(), Wrong> {
        let Some(at) = self.stack.layers.iter().position(|one| one.name.as_deref() == Some(name)) else {
            return Err(Wrong::Api(format!("there is no mod `{name}` over the rules")));
        };
        self.replace_layer(at, Layer::read(&self.machine, Some(name), module)?)
    }

    fn replace_layer(&mut self, at: usize, layer: Arc<Layer>) -> Result<(), Wrong> {
        let mut layers = self.stack.layers.clone();
        layers[at] = layer;
        self.renew(Arc::new(Stack::new(&self.machine, layers, &self.given, self.link)?))?;
        self.version += 1;
        Ok(())
    }

    /// Everything in the memory of the rules is made anew; the game itself stays.
    fn renew(&mut self, stack: Arc<Stack<G>>) -> Result<(), Wrong> {
        let game = match std::mem::replace(&mut self.home, Home::Moving) {
            Home::Live(live) => live.store.into_data().game,
            Home::Alone(game) => game,
            Home::Moving => unreachable!("`renew` puts the game back"),
        };
        match Live::new(&self.machine, &stack, game) {
            Ok(live) => {
                (self.home, self.stack) = (Home::Live(live), stack);
                Ok(())
            }
            Err((wrong, game)) => {
                self.home = Live::new(&self.machine, &self.stack, game).map_or_else(|(_, game)| Home::Alone(game), Home::Live);
                Err(wrong)
            }
        }
    }

    /// The instance that runs; a new one when the last could not be made.
    fn live(&mut self) -> Result<&mut Live<G>, Wrong> {
        if !matches!(self.home, Home::Live(_)) {
            self.renew(self.stack.clone())?;
        }
        match &mut self.home {
            Home::Live(live) => Ok(live),
            _ => unreachable!("`renew` has made one"),
        }
    }

    /// The game stays whatever the rules do.
    pub fn game(&self) -> &G {
        match &self.home {
            Home::Live(live) => &live.store.data().game,
            Home::Alone(game) => game,
            Home::Moving => unreachable!("`renew` puts the game back"),
        }
    }

    pub fn game_mut(&mut self) -> &mut G {
        match &mut self.home {
            Home::Live(live) => &mut live.store.data_mut().game,
            Home::Alone(game) => game,
            Home::Moving => unreachable!("`renew` puts the game back"),
        }
    }

    /// The functions `:export` with their comments and types: enough for a list of tools. One that a mod has replaced is
    /// told of as the mod does.
    pub fn functions(&self) -> &[Function] {
        &self.stack.gives
    }

    /// The structs and enums that these functions take and give.
    pub fn types(&self) -> &[Type] {
        &self.stack.types
    }

    /// Every function that a mod has changed: which mods, whose is called, and who of them is lost for it.
    pub fn changes(&self) -> Vec<Change> {
        self.stack.changes()
    }

    /// How much the last call has computed.
    pub fn fuel_used(&self) -> u64 {
        self.used
    }

    /// Calls a function `:export`: `rules.call("plan", (country, hour))`. What the function takes and returns is told by the
    /// types, and a mistake in them is an error and not a wrong number. A `Result<T, String>` is for a function `:safe`.
    pub fn call<A: Args, R: Pack>(&mut self, name: &str, args: A) -> Result<R, Wrong> {
        self.plan::<A, R>(name)?.call(self, args)
    }

    /// The same for a function that is called often: its types are checked once.
    pub fn plan<A: Args, R: Pack>(&self, name: &str) -> Result<Plan<A, R>, Wrong> {
        self.expect::<A, R>(name)?;
        Ok(Plan { name: name.to_owned(), version: self.version, types: PhantomData })
    }

    fn expect<A: Args, R: Pack>(&self, name: &str) -> Result<(), Wrong> {
        let Some(own) = self.stack.given(name) else {
            let all: Vec<&str> = self.stack.gives.iter().map(|one| one.name.as_str()).collect();
            return Err(Wrong::Function(format!("the rules have no function `{name}`; there are: {}", all.join(", "))));
        };
        let given = A::shapes();
        if given.len() != own.shapes.len() {
            return Err(Wrong::Function(format!("`{name}` of the rules takes {} values, and the game gives {}", own.shapes.len(), given.len())));
        }
        if let Some((param, _)) = own.params.iter().zip(given.iter().zip(&own.shapes)).find(|(_, (a, b))| a != b) {
            return Err(Wrong::Function(format!("`{name}` of the rules takes `{}` of type `{}`, and the game gives another type", param.name, param.kind)));
        }
        if own.shape != R::shape() || own.fails != R::FAILS {
            let fails = if own.fails { "`:safe` and " } else { "" };
            return Err(Wrong::Function(format!("`{name}` of the rules is {fails}returns `{}`, and the game waits for another type", own.returns).replace("is returns", "returns")));
        }
        Ok(())
    }

    fn run<A: Args, R: Pack>(&mut self, name: &str, args: A) -> Result<R, Wrong> {
        let fuel = self.machine.limits.fuel;
        let slots = args.slots()?;
        let stack = self.stack.clone();
        let live = self.live()?;
        let made = live.run::<R>(&stack, name, slots, fuel);
        let used = fuel.saturating_sub(live.store.get_fuel().unwrap_or(0));
        // Before the layer is asked for its text: that may run into another one.
        let current = live.store.data().current;
        let wrong = made.map_err(|error| {
            let why = live.why(&error, fuel);
            stack.layers.get(current).map_or(why.clone(), |layer| layer.blame(why))
        });
        self.used = used;
        let wrong = match wrong {
            Ok(made) => return Ok(made),
            Err(wrong) => wrong,
        };
        // What the rules were in the middle of stays half done in their memory.
        Err(self.renew(stack).err().unwrap_or(wrong))
    }
}

/// A function of the rules with its types checked.
pub struct Plan<A, R> {
    name: String,
    version: u64,
    types: PhantomData<fn(A) -> R>,
}

impl<A: Args, R: Pack> Plan<A, R> {
    pub fn call<G: Send + 'static>(&mut self, rules: &mut Rules<G>, args: A) -> Result<R, Wrong> {
        if self.version != rules.version {
            rules.expect::<A, R>(&self.name)?;
            self.version = rules.version;
        }
        rules.run(&self.name, args)
    }
}

impl<G: Send + 'static> Live<G> {
    fn new(machine: &Machine, stack: &Stack<G>, game: G) -> Result<Self, (Wrong, G)> {
        let room = Room { left: machine.limits.memory, asked: 0 };
        let mut store = Store::new(&machine.engine, State { game, room, own: Vec::new(), current: 0, is_moving: false });
        store.limiter(|state| &mut state.room);
        let made = stack.ready.iter().zip(&stack.before).try_for_each(|(ready, before)| {
            store.set_fuel(machine.limits.fuel)?;
            let instance = ready.instantiate(&mut store)?;
            let memory = instance.get_memory(&mut store, "memory").ok_or_else(|| wasmtime::Error::msg("the rules have no memory"))?;
            let take = instance.get_typed_func(&mut store, "$take")?;
            let free = instance.get_typed_func(&mut store, "$free")?;
            let before: Answer<_> = before.iter().map(|(at, name)| Ok((*at, function_of(&mut store, *at, name)?))).collect();
            let own = Own { instance, memory, take, free, before: before? };
            store.data_mut().own.push(own);
            Ok(())
        });
        match made {
            Ok(()) => Ok(Self { store, functions: HashMap::new() }),
            Err(error) => Err((failed(error), store.into_data().game)),
        }
    }

    fn run<R: Pack>(&mut self, stack: &Stack<G>, name: &str, slots: Vec<Slot>, fuel: u64) -> Answer<R> {
        let (layer, function) = match self.functions.get(name) {
            Some(known) => *known,
            None => {
                let layer = stack.owner(name).unwrap_or(0);
                let found = (layer, function_of(&mut self.store, layer, name)?);
                self.functions.insert(name.to_owned(), found);
                found
            }
        };
        self.store.data_mut().current = layer;
        self.store.set_fuel(fuel)?;
        let Own { memory, take, free, .. } = self.store.data().own()?.clone();
        let mut given = Vec::new();
        for one in slots {
            match one {
                Slot::I32(value) => given.push(Val::I32(value)),
                Slot::I64(value) => given.push(Val::I64(value)),
                Slot::Block(data) => {
                    let at = moving(&mut self.store, &take, data.len() as i32)?;
                    memory.write(&mut self.store, at as u32 as usize, &data)?;
                    given.extend([Val::I32(at), Val::I32(data.len() as i32)]);
                }
            }
        }
        let mut answer = [Val::I64(0)];
        let wanted = usize::from(R::WAY != Way::Nothing);
        function.call(&mut self.store, &given, &mut answer[..wanted])?;
        let raw = match answer[0] {
            Val::I32(value) => i64::from(value),
            Val::I64(value) => value,
            _ => 0,
        };
        if let Some(made) = R::from_raw(raw) {
            return Ok(made);
        }
        let (at, size) = (raw as u32, (raw >> 32) as u32);
        let data = place(memory.data(&self.store), at, size).ok_or_else(|| wasmtime::Error::msg("the answer lies outside of the memory"))?;
        let made = Bytes::whole(data)?;
        moving(&mut self.store, &free, (at as i32, size as i32))?;
        Ok(made)
    }

    fn why(&mut self, error: &wasmtime::Error, fuel: u64) -> Wrong {
        if let Some(wrong) = error.downcast_ref::<Wrong>() {
            return wrong.clone();
        }
        let Some(trap) = error.downcast_ref::<wasmtime::Trap>() else { return Wrong::Machine(error.root_cause().to_string()) };
        if *trap == wasmtime::Trap::OutOfFuel {
            return Wrong::Fuel;
        }
        let said = self.said(fuel).unwrap_or_default();
        if !said.is_empty() {
            return Wrong::Trap(Trap::read(&said));
        }
        let frame = error.downcast_ref::<WasmBacktrace>().and_then(|trace| trace.frames().first()?.func_name().map(str::to_owned));
        let place = frame.map_or(String::new(), |name| format!(" in `{}`", name.split('#').next().unwrap_or_default()));
        let what = if *trap == wasmtime::Trap::StackOverflow { "stack overflow".to_owned() } else { trap.to_string() };
        Wrong::Trap(Trap { what: what + &place, file: String::new(), line: 0 })
    }

    /// The text that the rules have left behind before they stopped.
    fn said(&mut self, fuel: u64) -> Option<String> {
        self.store.set_fuel(fuel).ok()?;
        let Own { instance, memory, .. } = self.store.data().own().ok()?.clone();
        let said = instance.get_typed_func::<(), i64>(&mut self.store, "$said").ok()?;
        let both = moving(&mut self.store, &said, ()).ok()?;
        // Nobody reads more of it, and a file of a stranger may leave all its memory.
        let data = place(memory.data(&self.store), both as u32, ((both >> 32) as u32).min(MOST_SAID))?;
        Some(String::from_utf8_lossy(data).into_owned())
    }
}

fn function_of<G>(store: &mut Store<State<G>>, layer: usize, name: &str) -> Answer<Func> {
    let instance = store.data().own.get(layer).map(|own| own.instance);
    let found = instance.and_then(|one| one.get_func(&mut *store, name));
    found.ok_or_else(|| wasmtime::Error::msg(format!("the module has no `{name}`")))
}

/// The values for a call: a tuple, as in `(country, hour)`; `()` when there are none.
pub trait Args {
    #[doc(hidden)]
    fn shapes() -> Vec<u64>;
    #[doc(hidden)]
    fn slots(self) -> Result<Vec<Slot>, Wrong>;
}

#[doc(hidden)]
pub enum Slot {
    I32(i32),
    I64(i64),
    Block(Vec<u8>),
}

fn slot<T: Pack>(value: &T) -> Result<Slot, Wrong> {
    Ok(match T::WAY {
        Way::I32 => Slot::I32(value.to_raw() as i32),
        Way::I64 => Slot::I64(value.to_raw()),
        _ => Slot::Block(Out::whole(value)?),
    })
}

macro_rules! args {
    ($($name:ident)*) => {
        impl<$($name: Pack),*> Args for ($($name,)*) {
            fn shapes() -> Vec<u64> {
                vec![$($name::shape()),*]
            }

            fn slots(self) -> Result<Vec<Slot>, Wrong> {
                #[allow(non_snake_case)]
                let ($($name,)*) = self;
                Ok(vec![$(slot(&$name)?),*])
            }
        }
    };
}

args!();
args!(A);
args!(A B);
args!(A B C);
args!(A B C D);
args!(A B C D E);
args!(A B C D E F);
args!(A B C D E F H);
args!(A B C D E F H I);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wasm::{HEAD, code, export, import, list, section, text};

    /// What a file of rules tells of itself: the functions that it takes, each with its place, and those that it gives.
    fn telling(takes: &[(&str, String)], gives: &[String]) -> Vec<u8> {
        let takes: Vec<String> = takes.iter().map(|(from, one)| format!(r#"{{"from":"{from}",{one}}}"#)).collect();
        let gives: Vec<String> = gives.iter().map(|one| format!("{{{one}}}")).collect();
        let about = format!(r#"{{"layout":1,"takes":[{}],"gives":[{}],"types":[]}}"#, takes.join(","), gives.join(","));
        section(0, &[text("syndrom.rules"), about.into_bytes()].concat())
    }

    fn function<R: Pack>(name: &str, returns: &str) -> String {
        function_with::<R>(name, "", returns)
    }

    fn function_with<R: Pack>(name: &str, params: &str, returns: &str) -> String {
        format!(r#""name":"{name}","about":"","params":[{params}],"returns":"{returns}","shape":"{:x}","fails":false"#, R::shape())
    }

    /// A game that gives a text of a hundred bytes and counts how often it was asked.
    fn game() -> Api<u32> {
        let about = format!(r#"{{"layout":1,"takes":[{{"from":"game",{}}}],"gives":[],"types":[]}}"#, function::<String>("name", "str"));
        Api {
            about: about.leak(),
            link: |linker| {
                linker.func_wrap("game", "name", |mut inside: Inside<'_, u32>| -> Answer<i64> {
                    inside.data_mut().game += 1;
                    give(&mut inside, &"a".repeat(96))
                })?;
                linker.func_wrap("game", "log", |mut inside: Inside<'_, u32>, at: i32, size: i32| -> Answer<()> {
                    inside.data_mut().game += 1;
                    take::<String, _>(&mut inside, at, size)?;
                    Ok(())
                })?;
                Ok(())
            },
        }
    }

    fn machine() -> Machine {
        Machine::new(Limits { fuel: 1000, memory: 1 << 20 }).unwrap()
    }

    fn load(sections: &[Vec<u8>]) -> Result<Rules<u32>, Wrong> {
        Rules::load(&machine(), &file(sections), game(), 7)
    }

    fn file(sections: &[Vec<u8>]) -> Vec<u8> {
        [HEAD.to_vec(), telling(&[], &[function::<()>("stop", "unit")]), sections.concat()].concat()
    }

    const MEMORY: &[u8] = b"\x06memory\x02\x00";

    /// `$take`, `$free`, one page of memory, and `stop`, which ends in a trap.
    fn stopping() -> Vec<Vec<u8>> {
        vec![
            list(1, &[&b"\x60\x01\x7f\x01\x7f"[..], b"\x60\x02\x7f\x7f\x00", b"\x60\x00\x00"]),
            section(3, b"\x03\x00\x01\x02"),
            section(5, b"\x01\x00\x01"),
            list(7, &[MEMORY.to_vec(), export("$take", 0), export("$free", 1), export("stop", 2)]),
            list(10, &[code(b"\x41\x00"), code(b""), code(b"\x00")]),
        ]
    }

    #[test]
    fn the_game_outlives_rules_that_cannot_be_made_anew() {
        let mut rules = load(&stopping()).unwrap();
        // As if the computer had no memory left.
        rules.machine.limits.memory = 0;
        assert!(matches!(rules.call::<_, ()>("stop", ()), Err(Wrong::Machine(_))));
        assert_eq!(*rules.game(), 7);
        *rules.game_mut() = 8;
        assert!(matches!(rules.replace(&file(&stopping())), Err(Wrong::Machine(_))));
        assert!(matches!(rules.call::<_, ()>("stop", ()), Err(Wrong::Machine(_))));
        assert_eq!(*rules.game(), 8);
        rules.machine.limits.memory = 1 << 20;
        assert!(matches!(rules.call::<_, ()>("stop", ()), Err(Wrong::Trap(_))));
        rules.machine.limits.memory = 0;
        assert!(rules.call::<_, ()>("stop", ()).is_err());
        rules.machine.limits.memory = 1 << 20;
        rules.replace(&file(&stopping())).unwrap();
        assert_eq!(*rules.game(), 8);
    }

    #[test]
    fn a_file_cannot_take_more_than_its_memory() {
        let why = |sections: &[Vec<u8>]| load(sections).err().unwrap().to_string();
        assert!(why(&[section(8, b"\x00")]).contains("as soon as it is loaded"));
        // Two memories; a table of ten million functions; two tables.
        let memories = why(&[section(5, b"\x02\x00\x01\x00\x01")]);
        assert!(memories.contains("memor"), "{memories}");
        let table = why(&[section(4, b"\x01\x70\x00\x80\xad\xe2\x04")]);
        assert!(table.contains("table"), "{table}");
        let tables = why(&[section(4, b"\x02\x70\x00\x01\x70\x00\x01")]);
        assert!(tables.contains("table"), "{tables}");
    }

    /// Rules with a function `text`. They take nothing, or one function: `before.text`, `game.name` or `game.log`. It has the
    /// number 0, and the codes may call it.
    #[derive(Clone, Copy)]
    struct Speaking<'a> {
        import: Option<(&'a str, &'a str, u8)>,
        take: &'a [u8],
        free: &'a [u8],
        text: &'a [u8],
    }

    /// An empty text at the address 0: its length, four bytes.
    const EMPTY: &[u8] = b"\x42\x80\x80\x80\x80\xc0\x00";

    /// It gives an empty text and takes nothing.
    const PLAIN: Speaking<'_> = Speaking { import: None, take: b"\x41\x00", free: b"", text: EMPTY };
    const BEFORE_TEXT: Option<(&str, &str, u8)> = Some((BEFORE, "text", 2));

    impl Speaking<'_> {
        fn file(self) -> Vec<u8> {
            let takes = self.import.filter(|(_, name, _)| *name != "log").map(|(from, name, _)| (from, function::<String>(name, "str")));
            let first = usize::from(self.import.is_some());
            let sections = [
                telling(takes.as_slice(), &[function::<String>("text", "str")]),
                list(1, &[&b"\x60\x01\x7f\x01\x7f"[..], b"\x60\x02\x7f\x7f\x00", b"\x60\x00\x01\x7e"]),
                self.import.map_or(Vec::new(), |(from, name, kind)| list(2, &[import(from, name, kind)])),
                section(3, b"\x03\x00\x01\x02"),
                section(5, b"\x01\x00\x01"),
                list(7, &[MEMORY.to_vec(), export("$take", first), export("$free", first + 1), export("text", first + 2)]),
                list(10, &[code(self.take), code(self.free), code(self.text)]),
            ];
            [HEAD.to_vec(), sections.concat()].concat()
        }
    }

    fn laid(files: &[Speaking<'_>]) -> Result<Rules<u32>, Wrong> {
        let names = ["first", "second"];
        let mods: Vec<_> = names.iter().zip(&files[1..]).map(|(name, one)| (*name, one.file())).collect();
        Rules::with_mods(&machine(), &files[0].file(), &mods, game(), 0)
    }

    fn why(files: &[Speaking<'_>]) -> (String, u32) {
        let mut rules = laid(files).unwrap();
        let why = rules.call::<_, String>("text", ()).unwrap_err();
        (why.to_string(), *rules.game())
    }

    #[test]
    fn a_strange_file_reaches_no_memory_through_another() {
        let over = Speaking { import: BEFORE_TEXT, text: b"\x10\x00", ..PLAIN };
        assert_eq!(laid(&[PLAIN, over]).unwrap().call::<_, String>("text", ()).unwrap(), "");
        // No bytes at the address 0: an empty text would be four of them.
        assert_eq!(why(&[Speaking { text: b"\x42\x00", ..PLAIN }, over]).0, "the mod `first`: the bytes end too early");
        // Four gigabytes at the last address.
        assert_eq!(why(&[Speaking { text: b"\x42\x7f", ..PLAIN }, over]).0, Wrong::Fuel.to_string());
        // 128 bytes that begin behind the only page.
        assert_eq!(why(&[Speaking { text: b"\x42\x80\x80\x84\x80\x80\x10", ..PLAIN }, over]).0, "a value lies outside of the memory");
        // The code asks for another function than the one that the file tells of.
        let why = laid(&[PLAIN, Speaking { import: Some((BEFORE, "text", 1)), ..PLAIN }]).err().unwrap();
        assert!(matches!(&why, Wrong::Mod { why, .. } if matches!(**why, Wrong::Api(_))), "{why}");
    }

    #[test]
    fn what_a_file_tells_of_itself_may_be_anything() {
        // Another number of parameters than in the code, a function that is told of twice, and one that is not there.
        let param = format!(r#"{{"name":"a","type":"str","shape":"{:x}"}}"#, String::shape());
        let text = |params: &str| function_with::<String>("text", params, "str");
        let many = text(&vec![param; 4096].join(","));
        let bare = |sections: &[Vec<u8>]| [&[HEAD.to_vec()], sections].concat().concat();
        let code = PLAIN.file()[HEAD.len() + telling(&[], &[text("")]).len()..].to_vec();
        let lay = |base: Vec<u8>, over: Vec<u8>| Rules::with_mods(&machine(), &base, &[("over", over)], game(), 0);
        let over = Speaking { import: BEFORE_TEXT, text: b"\x10\x00", ..PLAIN }.file();
        let over_code = over[HEAD.len() + telling(&[(BEFORE, text(""))], &[text("")]).len()..].to_vec();
        let base = bare(&[telling(&[], &[many.clone()]), code.clone()]);
        let why = lay(base, bare(&[telling(&[(BEFORE, many.clone())], &[many]), over_code.clone()])).err().unwrap();
        assert!(why.to_string().contains("incompatible import type"), "{why}");
        let twice = lay(PLAIN.file(), bare(&[telling(&[(BEFORE, text("")), (BEFORE, text(""))], &[text(""), text("")]), over_code.clone()]));
        assert!(twice.err().unwrap().to_string().contains("defined twice"));
        let missing = bare(&[telling(&[], &[function::<String>("nobody", "str")]), code]);
        assert_eq!(Rules::load(&machine(), &missing, game(), 0).unwrap().call::<_, String>("nobody", ()).unwrap_err().to_string(), "the module has no `nobody`");
    }

    #[test]
    fn taking_and_freeing_memory_calls_nobody() {
        let over = Speaking { import: BEFORE_TEXT, text: b"\x10\x00", ..PLAIN };
        let alone = "the file calls a function of others while it gives or frees memory";
        // The game holds a text, and each call would make it hold one more, which no limit counts.
        let asks = Some(("game", "name", 2));
        let (said, times) = why(&[Speaking { import: asks, take: b"\x10\x00\x1a\x41\x00", text: b"\x10\x00", ..PLAIN }]);
        assert_eq!((said.as_str(), times), (alone, 2));
        let (said, times) = why(&[Speaking { import: asks, free: b"\x10\x00\x1a", ..PLAIN }]);
        assert_eq!((said.as_str(), times), (alone, 1));
        // The same between two mods, when one frees what the other has got.
        let (said, _) = why(&[PLAIN, Speaking { free: b"\x10\x00\x1a", ..over }, over]);
        assert_eq!(said, format!("the mod `first`: {alone}"));
        let (said, _) = why(&[PLAIN, Speaking { take: b"\x10\x00\x1a\x41\x00", ..over }]);
        assert_eq!(said, format!("the mod `first`: {alone}"));
    }

    #[test]
    fn what_goes_to_the_game_costs_fuel() {
        // A whole page, 65532 letters behind their number, goes to the game again and again with a handful of instructions.
        let endless = b"\x41\x00\x41\xfc\xff\x03\x36\x02\x00\x03\x40\x41\x00\x41\x80\x80\x04\x10\x00\x0c\x00\x0b\x42\x00";
        let (said, times) = why(&[Speaking { import: Some(("game", "log", 1)), text: endless, ..PLAIN }]);
        assert_eq!((said, times), (Wrong::Fuel.to_string(), 1));
    }
}
