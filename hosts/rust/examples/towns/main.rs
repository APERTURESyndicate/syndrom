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
