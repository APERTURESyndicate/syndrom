//! A small game with rules. The rules are built by `test/rules-host.test.ts`, which says where they are.

#[path = "small/game.rs"]
mod game;
#[path = "small/mods.rs"]
mod mods;
#[path = "small/rights.rs"]
mod rights;

use game::{Game, Order, Road, Town, api};
use syndrom_rules::{Body, DEEPEST, Decimal, Fx, Limits, Machine, Map, Pack, Rules, Trap, Wrong, from_bytes, to_bytes};

#[derive(Default)]
struct Small {
    lines: Vec<String>,
    calls: usize,
}

fn town(id: i64, people: u32, morale: Fx, name: &str) -> Town {
    let stores = Map(vec![("wood".into(), Decimal::new(125, 1)), ("gold".into(), Decimal::new(id * 1999, 2))]);
    Town { id, people, morale, name: name.into(), stores }
}

impl Game for Small {
    fn towns_of(&mut self, country: i64) -> Vec<Town> {
        self.calls += 1;
        vec![town(country * 10, 1000, Fx::from(1), "Ash"), town(country * 10 + 1, 3000, Fx::from_bits(16384), "Élan")]
    }

    fn log(&mut self, text: String) {
        self.lines.push(text);
    }

    fn is_enemy(&mut self, country: i32, of: u8) -> bool {
        country != i32::from(of) && of % 2 == 1
    }

    fn order_of(&mut self, id: u64) -> Result<Order, String> {
        if id == u64::MAX { Err("nobody has given it".into()) } else { Ok(Order::Move { to: id as i64, speed: Fx::from(3) }) }
    }

    fn weather(&mut self, day: i64) -> Fx {
        Fx::from_f64(day as f64 / 10.0)
    }
}

fn file(name: &str) -> Option<Vec<u8>> {
    let dir = std::env::var_os("SYNDROM_RULES")?;
    Some(std::fs::read(std::path::Path::new(&dir).join(name)).unwrap())
}

fn machine() -> Machine {
    // Rules made with `--quick` take 8 MB for their calls alone.
    Machine::new(Limits { fuel: 50_000_000, memory: 16 << 20 }).unwrap()
}

// Without the built rules there is nothing to try.
macro_rules! rules {
    () => {
        match file("rules.wasm") {
            Some(bytes) => Rules::load(&machine(), &bytes, api(), Small::default()).unwrap(),
            None => return,
        }
    };
}

#[test]
fn values_go_both_ways() {
    let mut rules = rules!();
    let grown: Fx = rules.call("growth", (4i64, Fx::from_f64(0.5))).unwrap();
    assert_eq!(grown.to_string(), "875.0");
    assert_eq!(rules.game().lines, ["country 4: 875.0"]);
    let plan: Vec<Order> = rules.call("plan", (4i64, 5i64)).unwrap();
    assert_eq!(plan, [Order::Many { orders: vec![Order::Move { to: 40, speed: Fx::from(2) }] }, Order::Stay]);
    assert_eq!(rules.call::<_, Vec<Order>>("plan", (4i64, 0i64)).unwrap(), [Order::Stay]);
    let towns = vec![town(1, 5, Fx::MAX, "a"), town(7, 5, Fx::MIN, ""), town(3, 5, Fx::from(0), "c")];
    let best: Option<Town> = rules.call("richest", (towns.clone(), "gold".to_owned())).unwrap();
    assert_eq!(best.as_ref(), Some(&towns[1]));
    assert_eq!(rules.call::<_, Option<Town>>("richest", (Vec::<Town>::new(), "gold".to_owned())).unwrap(), None);
    let road: Road = rules.call("way", (3u8,)).unwrap();
    assert_eq!((road.to, road.r#type, road.then.as_ref().map(|next| next.to)), (3, Some(3), Some(2)));
    assert_eq!(rules.call::<_, u8>("enemies", (3i32,)).unwrap(), 4);
    assert!(rules.fuel_used() > 0);
}

#[test]
fn a_function_may_fail() {
    let mut rules = rules!();
    let found: Result<Order, String> = rules.call("ask", (u64::MAX - 1,)).unwrap();
    assert_eq!(found, Ok(Order::Move { to: -2, speed: Fx::from(3) }));
    assert_eq!(rules.call::<_, Result<Order, String>>("ask", (u64::MAX,)).unwrap(), Err("nobody has given it".into()));
}

#[test]
fn bytes_are_the_same_on_both_sides() {
    let mut rules = rules!();
    let ash = town(5, 1, Fx::from_f64(0.25), "Ash");
    let data: Result<Vec<u8>, String> = rules.call("saved", (ash.clone(),)).unwrap();
    let data = data.unwrap();
    assert_eq!(data, to_bytes(&ash).unwrap());
    assert_eq!(from_bytes::<Town>(&data).unwrap(), ash);
    assert_eq!(rules.call::<_, Result<Town, String>>("opened", (data.clone(),)).unwrap(), Ok(ash));
    let cut = rules.call::<_, Result<Town, String>>("opened", (data[..20].to_vec(),)).unwrap();
    assert_eq!(cut, Err("the bytes end too early".into()));
    assert!(from_bytes::<Order>(&data).is_err());
}

#[test]
fn a_trap_says_where() {
    let mut rules = rules!();
    let wrong = rules.call::<_, i64>("half", (1i64, 0i64)).unwrap_err();
    let Wrong::Trap(trap) = &wrong else { panic!("{wrong}") };
    assert_eq!((trap.what.as_str(), trap.file.as_str()), ("division by zero", "rules.synd"));
    assert_eq!(wrong.to_string(), format!("division by zero at rules.synd:{}", trap.line));
    // The rules and the game go on.
    rules.game_mut().calls = 7;
    assert_eq!(rules.call::<_, i64>("half", (8i64, 2i64)).unwrap(), 4);
    assert_eq!(rules.game().calls, 7);
    let limits = rules.call::<_, Option<Town>>("richest", (vec![town(1, 6_000_000, Fx::from(0), "")], String::new())).unwrap_err();
    assert_eq!(limits.to_string().split(" at ").next(), Some("richest: a wrong `towns`: `people` is outside <0..5000000>"));
}

#[test]
fn nothing_runs_forever() {
    let mut rules = rules!();
    assert_eq!(rules.call::<_, ()>("forever", ()).unwrap_err(), Wrong::Fuel);
    let Wrong::Trap(greedy) = rules.call::<_, ()>("greedy", ()).unwrap_err() else { panic!() };
    assert_eq!(greedy.what, "out of memory");
    let Wrong::Trap(Trap { what, .. }) = rules.call::<_, i64>("fall", ()).unwrap_err() else { panic!() };
    assert!(what.starts_with("stack overflow"), "{what}");
    assert_eq!(rules.call::<_, i64>("half", (8i64, 2i64)).unwrap(), 4);
}

#[test]
fn rules_are_replaced() {
    let mut rules = rules!();
    let better = file("better.wasm").unwrap();
    let mut half = rules.plan::<(i64, i64), i64>("half").unwrap();
    rules.game_mut().calls = 3;
    rules.replace(&better).unwrap();
    assert_eq!(rules.game().calls, 3);
    assert_eq!(rules.call::<_, Fx>("growth", (1i64, Fx::from(2))).unwrap(), Fx::from(4));
    // The function gives another type now.
    assert!(matches!(half.call(&mut rules, (1, 2)), Err(Wrong::Function(_))));
    // Those that do not suit the game leave everything as it was.
    assert!(rules.replace(b"not rules at all").is_err());
    assert!(rules.replace(&file("other.wasm").unwrap()).is_err());
    assert_eq!(rules.call::<_, Fx>("half", (1i64, 2i64)).unwrap().to_string(), "0.5");
}

#[test]
fn two_sides_cannot_differ() {
    let Some(other) = file("other.wasm") else { return };
    let load = |bytes: &[u8]| Rules::load(&machine(), bytes, api(), Small::default()).err().unwrap().to_string();
    assert_eq!(load(&other), "the rules were written for another version of the game: `towns_of` has another `Town`: only the game has `people`, `morale`, `name`, `stores`");
    assert_eq!(load(&file("wants.wasm").unwrap()), "the rules call `price_of`, and this game does not give it");
    assert_eq!(load(b"\0asm\x01\0\0\0"), "the file does not hold rules: they are built with `synd build --target wasm-rules`");
    let mut rules = rules!();
    let text = |wrong: Result<i64, Wrong>| wrong.unwrap_err().to_string();
    assert_eq!(text(rules.call("half", (1i64,))), "`half` of the rules takes 2 values, and the game gives 1");
    assert_eq!(text(rules.call("half", (1i64, Fx::from(1)))), "`half` of the rules takes `by` of type `int`, and the game gives another type");
    assert_eq!(text(rules.call("growth", (1i64, Fx::from(1)))), "`growth` of the rules returns `Fx`, and the game waits for another type");
    assert!(text(rules.call("grow", ())).starts_with("the rules have no function `grow`; there are: growth, plan, "));
}

#[test]
fn rules_tell_of_themselves() {
    let rules = rules!();
    let growth = &rules.functions()[0];
    assert_eq!((growth.name.as_str(), growth.about.as_str()), ("growth", "How much the towns of a country grow in a day."));
    let params: Vec<_> = growth.params.iter().map(|one| (one.name.as_str(), one.kind.as_str())).collect();
    assert_eq!(params, [("country", "int"), ("rate", "Fx")]);
    assert_eq!((growth.returns.as_str(), growth.fails), ("Fx", false));
    let town = rules.types().iter().find(|one| one.name == "Town").unwrap();
    let Body::Struct(fields) = &town.body else { panic!() };
    assert_eq!((fields[1].min.as_deref(), fields[1].max.as_deref(), fields[4].kind.as_str()), (Some("0"), Some("5000000"), "map<str, decimal>"));
}

#[test]
fn fx_is_that_of_the_rules() {
    let examples = concat!(env!("CARGO_MANIFEST_DIR"), "/../../conformance/std/fx-examples.txt");
    for line in std::fs::read_to_string(examples).unwrap().lines() {
        let words: Vec<&str> = line.split(' ').collect();
        let fx = |at: usize| Fx::from_bits(words[at].parse().unwrap());
        let made = match words[0] {
            "add" => fx(1) + fx(2),
            "sub" => fx(1) - fx(2),
            "mul" => fx(1) * fx(2),
            "div" => fx(1) / fx(2),
            "neg" => -fx(1),
            "show" => {
                assert_eq!(fx(1).to_string(), words[2], "{line}");
                words[2].parse().unwrap()
            }
            _ => continue,
        };
        let wanted = if words[0] == "show" { fx(1) } else { fx(words.len() - 1) };
        assert_eq!(made, wanted, "{line}");
    }
}

#[test]
fn a_value_survives_any_bytes() {
    let road = Road { to: -1, r#type: None, then: Some(Box::new(Road { to: 2, r#type: Some(9), then: None })) };
    let data = to_bytes(&road).unwrap();
    assert_eq!(from_bytes::<Road>(&data).unwrap(), road);
    for at in 0..data.len() {
        assert!(from_bytes::<Road>(&data[..at]).is_err());
        let mut broken = data.clone();
        broken[at] ^= 0xFF;
        let _ = from_bytes::<Road>(&broken);
    }
    assert_ne!(Road::shape(), Town::shape());
}

fn long_road(boxes: usize) -> Road {
    (0..boxes).fold(Road { to: 0, r#type: None, then: None }, |road, _| Road { to: 0, r#type: None, then: Some(Box::new(road)) })
}

#[test]
fn a_stranger_cannot_take_the_stack() {
    // Less than the first thread of a program has on any system.
    let small = std::thread::Builder::new().stack_size(512 << 10);
    let tried = small.spawn(|| {
        let most = long_road(DEEPEST);
        let data = to_bytes(&most).unwrap();
        assert_eq!(from_bytes::<Road>(&data).unwrap(), most);
        let deep = Wrong::Bytes("nested too deeply: more than 128 lists, maps, sets and boxes in one another".into());
        assert_eq!(to_bytes(&long_road(DEEPEST + 1)), Err(deep.clone()));
        // Every road takes ten bytes: where it leads, no type, and that there is another one.
        for boxes in [DEEPEST + 1, 1_000_000] {
            let mut stranger = data[..9].to_vec();
            (0..boxes).for_each(|_| stranger.extend([0, 0, 0, 0, 0, 0, 0, 0, 0, 1]));
            stranger.extend([0; 10]);
            assert_eq!(from_bytes::<Road>(&stranger), Err(deep.clone()));
        }
    });
    tried.unwrap().join().unwrap();
}

#[test]
fn both_sides_stop_at_the_same_depth() {
    let mut rules = rules!();
    assert_eq!(rules.call::<_, i64>("length", (long_road(DEEPEST),)).unwrap(), DEEPEST as i64 + 1);
    assert!(matches!(rules.call::<_, i64>("length", (long_road(DEEPEST + 1),)), Err(Wrong::Bytes(_))));
    assert_eq!(rules.call::<_, Road>("way", (DEEPEST as u8,)).unwrap().to, DEEPEST as i64);
    let Wrong::Trap(trap) = rules.call::<_, Road>("way", (DEEPEST as u8 + 1,)).unwrap_err() else { panic!() };
    assert!(trap.what.starts_with("nested too deeply") && trap.file == "rules.synd", "{trap}");
}
