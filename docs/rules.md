# Syndrom as the rules of a game

A game in Rust (or in anything that runs WebAssembly) can keep its rules in Syndrom: how fast a town grows, what a ware costs, where an army goes. The author of a mod writes ordinary code with ordinary fractions, and it gives the same numbers on every machine. The game gets one ready file, limits what it may compute and remember, and can take a new one without being started again.

The author needs Syndrom; the player does not.

## The whole way

The three files lie in [`hosts/rust/examples/towns`](../hosts/rust/examples/towns).

**1. What the game gives.** `game.synd` is the only description of it: both sides are made from this file.

```synd game.synd
// What the game gives to its rules.

// A town as the rules see it.
struct:pub Town
	name(str)
	people(int)
	// From 0 to 1.
	morale(Fx)

extern host "game"
	// All towns of a country.
	fn:pub towns_of country(int) -> list<Town>
	// Gets every line that the rules print.
	fn:pub log text(str)
```

**2. The rules.** Functions marked `:export` are for the game. Tests stand next to them, and `fake` puts a function in the place of one that the game gives.

```synd rules.synd
use game

// How many people join the army of a country in some days: one of a hundred every day, and fewer from a sad town.
fn:export recruits country(int) days(int)<1..30> -> int
	total Fx 0
	for town in game.towns_of country
		if town.morale >= 0.25
			total += town.people * days * town.morale / 100
	print "country {country} gives {total:.1}"
	ret total.round_int

// The town that has to be helped first. A happy country needs no help.
fn:export saddest country(int) -> option<game.Town>
	lowest Fx 1
	worst(option<game.Town>) none
	for town in game.towns_of country
		if town.morale < lowest
			lowest = town.morale
			worst = some (town clone)
	ret worst

test "a sad town gives fewer people"
	fake game.towns_of fn country => [(game.Town "Ash" 1000 0.5), (game.Town "Elm" 1000 1), (game.Town "Oak" 1000 0.1)]
	assert (recruits 1 2) == 30

test "a country without towns needs no help"
	fake game.towns_of fn country => []
	assert (saddest 1) == none
```

```
synd test rules.synd
synd build rules.synd --target wasm-rules --release --out rules.wasm
```

In a project the target stands in `project.synx`, and `synd build` is enough:

```synx
project
  name my-rules
  target wasm-rules
```

**3. The game.** `synd build --emit rust game.synd --out game.rs` writes the Rust side: the types, the trait `Game` with a function for everything under `extern host`, and `api`. The crate `syndrom-rules` is `hosts/rust`; it needs Rust 1.96 and runs the rules with wasmtime.

```toml
[dependencies]
syndrom-rules = { path = "syndrom/hosts/rust" }
```

```rust main.rs
mod game;

use game::{Game, Town, api};
use syndrom_rules::{Fx, Limits, Machine, Rules, Wrong};

struct World {
    towns: Vec<Town>,
}

impl Game for World {
    fn towns_of(&mut self, _country: i64) -> Vec<Town> {
        self.towns.clone()
    }

    fn log(&mut self, text: String) {
        println!("rules: {text}");
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let file = std::env::args().nth(1).ok_or("say where the built rules are")?;
    let towns = vec![
        Town { name: "Ash".into(), people: 1000, morale: Fx::from_f64(0.5) },
        Town { name: "Elm".into(), people: 3000, morale: Fx::from(1) },
    ];
    let machine = Machine::new(Limits { fuel: 10_000_000, memory: 16 << 20 })?;
    let mut rules = Rules::load(&machine, &std::fs::read(&file)?, api(), World { towns })?;

    let joined: i64 = rules.call("recruits", (1i64, 2i64))?;
    println!("{joined} people have joined");
    rules.game_mut().towns[0].people -= joined;

    let saddest: Option<Town> = rules.call("saddest", (1i64,))?;
    println!("help goes to {}", saddest.map_or("nobody".into(), |town| town.name));

    // The author of the rules has changed the file: the world stays as it is.
    rules.replace(&std::fs::read(&file)?)?;
    match rules.call::<_, i64>("recruits", (1i64, 100i64)) {
        Ok(joined) => println!("{joined} people have joined"),
        Err(Wrong::Trap(trap)) => println!("the rules have stopped: {trap}"),
        Err(other) => return Err(other.into()),
    }
    Ok(())
}
```

It prints:

```
rules: country 1 gives 70.0
70 people have joined
help goes to Ash
the rules have stopped: value out of <1..30> at rules.synd:4
```

## Mods

A player puts several mods over the rules of a game. A mod is a file of the same kind: whatever function `:export` it has takes the place of the one in the rules, and the others stay. What the function was before is called with `before`:

```synd winter.synd
use before

// In winter half as many people join the army.
fn:export recruits country(int) days(int)<1..30> -> int
	ret (before.recruits country days) / 2

test "half as many in winter"
	fake before.recruits fn country days => 30
	assert (recruits 1 2) == 15
```

`use before` needs no file: it stands for the functions `:export` of this very file, each as it was before the mod. They have the same types, so there is nothing to repeat and no `unsafe`. When three mods change one function, `before` is the next one below, and so on down to the rules.

```synd volunteers.synd
use before

// Ten people come by themselves.
fn:export recruits country(int) days(int)<1..30> -> int
	ret (before.recruits country days) + 10

test "ten people more"
	fake before.recruits fn country days => 30
	assert (recruits 1 2) == 40
```

A mod that does not call `before` replaces the function for good:

```synd levy.synd
use game

// Every tenth has to go, whoever asked for something else.
fn:export recruits country(int) days(int)<1..30> -> int
	total 0
	for town in game.towns_of country
		total += town.people / 10
	ret total

test "every tenth"
	fake game.towns_of fn country => [(game.Town "Ash" 1000 0.5)]
	assert (recruits 1 2) == 100
```

Mods are built like rules: `synd build winter.synd --target wasm-rules --release --out winter.wasm`. The game gives the crate the rules and the mods in their order:

```rust mods.rs
#[path = "towns/game.rs"]
mod game;

use std::path::PathBuf;

use game::{Game, Town, api};
use syndrom_rules::{Fx, Limits, Machine, Rules, Wrong};

struct World;

impl Game for World {
    fn towns_of(&mut self, _country: i64) -> Vec<Town> {
        vec![
            Town { name: "Ash".into(), people: 1000, morale: Fx::from_f64(0.5) },
            Town { name: "Elm".into(), people: 3000, morale: Fx::from(1) },
        ]
    }

    fn log(&mut self, text: String) {
        println!("rules: {text}");
    }
}

fn show(rules: &mut Rules<World>) -> Result<(), Wrong> {
    let joined: i64 = rules.call("recruits", (1i64, 2i64))?;
    println!("{joined} people have joined");
    for change in rules.changes() {
        println!("{change}");
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let folder = PathBuf::from(std::env::args().nth(1).ok_or("say in which folder the built rules are")?);
    let read = |name: &str| std::fs::read(folder.join(name));
    let machine = Machine::new(Limits { fuel: 10_000_000, memory: 64 << 20 })?;

    // The order is that of the game: the last mod has the first say.
    let mods = [("winter", read("winter.wasm")?), ("recruiting", read("volunteers.wasm")?)];
    let mut rules = Rules::with_mods(&machine, &read("rules.wasm")?, &mods, api(), World)?;
    show(&mut rules)?;

    // The author of one mod has made it anew: the other one and the world stay.
    rules.replace_mod("recruiting", &read("levy.wasm")?)?;
    show(&mut rules)?;
    Ok(())
}
```

It prints:

```
rules: country 1 gives 70.0
45 people have joined
`recruits` is changed by `winter`, `recruiting`
400 people have joined
`recruits` is changed by `winter`, `recruiting`, and nothing is left of what `winter` did
```

- A function that the mod calls but does not replace is declared with its types, as those of a game are: `fn tax country(int) -> Fx` under `extern host "before"`, and then `tax 1` calls it. A game may also send a file `before.synd` with all its functions written this way; `use before` takes that file when it is there.
- A mod may bring functions that the rules do not have, and the mods over it may call them.
- Inside one file functions call one another directly. When a mod replaces `growth`, the rules themselves go on calling their own `growth`; only the game and the mods above see the new one.
- A function that takes the place of another has the same types of parameters and of the answer. The names of the parameters and their limits may differ.
- A test has nothing below: `fake before.recruits fn country days => 30` puts a function there.

`rules.changes()` tells which functions are changed: the mods that have each one, in their order, `winner()`, the one that the game calls, and `lost()`, the mods that changed it for nothing, for one above them does not call `before`. An empty `lost()` means that they continue one another and there is nothing to argue about. Whether a function calls what it has replaced is read from its code. `is_new` marks a function that the rules do not have: often it is a name with a typo.

`rules.replace_mod("winter", &file)` takes another version of one mod while the game runs, and `rules.replace(&file)` other rules under the same mods. The world of the game stays. When the new file does not fit, the error says why, and everything goes on with the old one.

`Limits` are for a call as a whole: the fuel and the memory of the rules and of all mods count together. Bytes that go between the game and the rules or from one file to another cost fuel too, one unit for each. Each file takes its 1 MB at once (8 MB with `--quick`), so fifty mods need more than 50 MB. A call of `before` costs about as much as one more call from the game. An error in a mod comes as `Wrong::Mod` with its name: "the mod `winter`: division by zero at winter.synd:5". After it everything works on.

## The game and the mods change apart

Two numbers do not depend on one another.

- **The version of Syndrom** matters only for the layout of bytes. Files of any version with the same layout work together, and the error about another layout says which Syndrom has built the file.
- **What the game gives** has no number at all: every function is compared on its own, by the types of its parameters and of its answer. A new version of the game may add functions, rename parameters and put the functions in another order, and old mods work. Only functions that a mod really calls are compared.

When a function that a mod calls has changed, the error says how: "the mod `winter`: it was written for another version of the game: `towns_of` has another `Town`: only the game has `morale`". When it is gone: "it calls `price_of`, and this game does not give it".

So a field added to a struct breaks the mods that use the struct. A function that gives one thing more, `morale_of town`, breaks nobody. And when a function starts to mean something else with the same types, give it another name: nobody but you can see that.

## Two sets of rights

Rules change the world. A panel on the screen only looks at it and sends orders, and the same machine runs both. Write what each of them may do in a file of its own, and what both may do in a third one:

```synd
// look.synd
extern host "game"
	fn:pub towns_of country(int) -> list<Town>

// world.synd
use look

extern host "game"
	fn:pub grow country(int) town(str) people(int)

// screen.synd
use look

extern host "game"
	fn:pub send country(int) order(Order)
```

`synd build --emit rust` makes `world.rs` and `screen.rs` from two of them, each with its own `Game` and its own `api`. The author of a panel writes `use screen`, and the game loads panels with `screen::api()`. A file that asks for more is not loaded, whatever its author has written down: "the rules call `grow`, and this game does not give it". The whole example is in [`hosts/rust/tests/rights`](../hosts/rust/tests/rights).

## What rules are like

- A fraction is an `Fx`: an exact number with steps of 1/65536, which is the same on every machine. `attack * 0.5` needs nothing special. A step is small but not zero: `0.01` is really 0.00999, so a hundredth of something large is better written `people / 100`.
- An `Fx` and a `decimal` have bounds like any number: `morale(Fx)<0..1>`, `tax(decimal)<0..0.25>`, `<min:0>`, and `morale(Fx)<0..1>:clamp` keeps the value inside by itself. A `float` takes no part in it, so every machine refuses the same values. An end that is not on a step of an `Fx` is the nearest step, as with any number written for one.
- There is no `float` and no `f32`: the compiler says so and names `Fx`, or `decimal` for money.
- `std/math` has `sqrt`, `sin`, `cos`, `atan2` and the others for `Fx`.
- `print` goes to `fn log text(str)` of the game. Without that function it is an error.
- `test "morale stays" morale(Fx)<0..1> rate(Fx)` tries the ends and zero first, then the numbers one step away from them, then any.
- There are no files, no network, no clock and no `rand`: take the hour as a parameter, and draw dice from a seed, `math.Rng seed`.
- There is no `main`. What a rule keeps in memory lasts for one call; what has to stay belongs to the game.
- The same source gives the same file, byte for byte, wherever it lies.

In `synd test` there is no game. A function of the game that has no `fake` stops the test and says which one is missing.

## What can go between them

| Syndrom | Rust |
|---|---|
| `int`, `i8` … `i64`, `u8` … `u64`, `bool` | `i64`, the same, `bool` |
| `Fx`, `decimal` | `Fx`, `Decimal` |
| `str` | `String` |
| `list<T>`, `buf<T>`, `array<T, 3>` | `Vec<T>`, `Vec<T>`, `[T; 3]` |
| `map<K, V>`, `set<T>` | `Map<K, V>`, `Set<T>`: they keep the order in which things were put in |
| `option<T>`, `box<T>` | `Option<T>`, `Box<T>` |
| your struct, your enum | a struct, an enum |
| `fn:safe … -> T` | `Result<T, String>` |

Limits such as `people(u32)<0..5000000>` are checked when a value comes into the rules. Tuples and functions do not travel.

## When something goes wrong

`Rules::load`, `replace` and `call` return a `Wrong`, which has a text for a person.

| | When |
|---|---|
| `Api` | the rules call a function that this game does not have, or has with other types; a mod wants the same of the rules. Found while loading |
| `NotRules` | another file, rules of another version of Syndrom, or a file with far more in it than rules have: 32 MB, 100000 functions |
| `Function` | the game calls a function that the rules do not have, or with other types |
| `Trap` | the rules have stopped: `what`, `file` and `line` |
| `Fuel` | one call has computed more than `Limits::fuel` |
| `Bytes` | the bytes are not those of the value |
| `Machine` | wasmtime has refused: no memory, a broken file |
| `Mod` | any of these in a mod: `name` is the mod, `why` is the rest |

After a trap the memory of the rules is made anew and the game stays as it was, so the next call works. `replace` takes other rules while the game runs; if they do not suit the game, the old ones stay.

`Limits { fuel, memory }` holds for each call and for the whole memory of the rules. Rules take 1 MB at once for their calls, and 8 MB when they were built with `--quick`: with less than that they do not load. `fuel_used` says what the last call has taken: about one unit for an instruction. A function of the game costs no fuel, so it should not do endless work for the rules either.

A function that is called often: `let mut grow = rules.plan::<(i64, Fx), Fx>("growth")?;` checks the types once, and `grow.call(&mut rules, (1, rate))?` is the call.

## Rules tell of themselves

`rules.functions()` lists every `:export` function with its comment, parameters, limits and types, and `rules.types()` the structs and enums that they use. It is enough to show a list of tools in an editor, or to give it to a language model.

## Values as bytes

The same bytes serve for saving a game or sending a value over the network.

```synd
struct Hero
	name(str)
	hp(int)

main
	hero Hero "Ash" 30
	data hero.to_bytes
	again Hero:from_bytes:safe data or (Hero "nobody" 0)
	print data.len again.name
```

In Rust these are `to_bytes(&hero)?` and `from_bytes::<Hero>(&data)?`. The first byte is the version of the layout, now 1; the next eight are the shape, a number made of the names and types of all fields. Bytes of another shape are an error and not a wrong hero. To change a struct and still read old files, keep the old struct under its old name and make the new one from it.

Bytes from a stranger are safe to read: a wrong number of items asks for no memory, and a value has at most 128 lists, maps, sets and boxes in one another.

## The layout, version 1

For a game that is not in Rust. Everything stands one after another without gaps, the lowest byte first.

| Type | Bytes |
|---|---|
| a whole number | its own size: 1, 2, 4 or 8 |
| `bool` | 1: 0 or 1 |
| `Fx` | 8: the number of steps, `i64` |
| `decimal` | 9: `i64` units, then a byte with the number of decimal places |
| `float`, `f32` | 8, 4; only in `to_bytes` of ordinary programs |
| `str` | `u32` number of bytes, then UTF-8 |
| `list`, `buf`, `set` | `u32` number of items, then the items; an item takes a byte at least |
| `map` | `u32` number of pairs, then a key and its value, again and again |
| `array` | the items |
| `option` | a byte 0, or 1 and the value |
| `box` | the value |
| a struct | its fields in their order |
| an enum | a byte with the number of the variant from 0, then its fields |

The module exports `memory`, the `:export` functions and three more:

- `$take(size) -> address` gives room for an argument;
- `$free(address, size)` takes back a result that has been read;
- `$said() -> address | size << 32` is the text of the last trap: `trap: division by zero at rules.synd:7:12`. After a trap nothing else may be called: make a new instance.

An `int` and the other 64-bit numbers and `Fx` go as `i64`, smaller numbers and `bool` as `i32`. Any other argument is two `i32`, the address and the size of its bytes, and whoever gets it frees it. Any other result is one `i64`, `address | size << 32`. The result of a `fn:safe` is always such a block: a byte 0 and the value, or a byte 1 and the text of the error. The functions of the game are imported from the module named in `extern host` and follow the same rules: they ask for room with `$take`. What a mod has replaced is imported from the module `before`. While `$take` and `$free` run they call nobody: whoever waits for them holds a value of its own.

The section `syndrom.rules` is JSON: `layout`, `syndrom` (the version that has built the file), `takes` (the functions that are used, each with the module `from` which it comes), `gives` (the `:export` functions) and `types`. The ends of bounds are `min` and `max`, texts as `print` shows the numbers: `"min":"0.25"`. Each parameter and each answer carries `shape`, sixteen hexadecimal digits; compare those in `takes` with your own before the first call.

## How fast it is

Measured with wasmtime 49 on an ordinary working machine that was busy with other things: the best times, so take them as an order of size.

| | |
|---|---|
| a call with one number | 0.3 µs |
| 5000 structs of 20 fields into the rules (575 KB) | 0.5 ms |
| the same there and back | 0.8 ms; with a name in every struct 1.2 ms |
| a battle of 5000 divisions, one hour | 1.2 to 1.7 ms; with fuel 1.3 to 1.9 ms; an ordinary program 0.9 to 1.1 ms |

Every overflow and every index is checked in all of them.
