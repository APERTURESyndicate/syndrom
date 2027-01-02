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
