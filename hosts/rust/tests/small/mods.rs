//! Mods over the rules of the small game.

use syndrom_rules::{Body, Change, Fx, Limits, Machine, Rules, Wrong};

use super::game::{Order, Town, api};
use super::{Small, file, machine, town};

/// Without the built rules there is nothing to try.
fn laid(mods: &[&str]) -> Option<Rules<Small>> {
    Some(tried(mods)?.unwrap())
}

fn tried(mods: &[&str]) -> Option<Result<Rules<Small>, Wrong>> {
    let base = file("rules.wasm")?;
    let mods: Vec<_> = mods.iter().map(|name| (*name, file(&format!("{name}.wasm")).unwrap())).collect();
    Some(Rules::with_mods(&room_for_all(), &base, &mods, api(), Small::default()))
}

fn room_for_all() -> Machine {
    // Rules made with `--quick` take 8 MB for their calls alone, and every mod does.
    Machine::new(Limits { fuel: 50_000_000, memory: 64 << 20 }).unwrap()
}

#[test]
fn a_mod_replaces_one_function_and_calls_the_previous() {
    let Some(mut rules) = laid(&["winter"]) else { return };
    assert_eq!(rules.call::<_, Fx>("growth", (4i64, Fx::from_f64(0.5))).unwrap().to_string(), "437.5");
    assert_eq!(rules.game().lines, ["winter", "country 4: 875.0"]);
    // Lists, options, structs and texts go through both.
    let plan: Vec<Order> = rules.call("plan", (4i64, 0i64)).unwrap();
    assert_eq!(plan, [Order::Stay, Order::Move { to: 4, speed: Fx::from(0) }]);
    let best: Option<Town> = rules.call("richest", (vec![town(1, 5, Fx::MAX, "Ash"), town(7, 5, Fx::MIN, "Elm")], "GOLD".to_owned())).unwrap();
    assert_eq!(best, Some(town(7, 5, Fx::MIN, "Elm in the snow")));
    assert_eq!(rules.call::<_, u8>("enemies", (3i32,)).unwrap(), 5);
    let ask = |rules: &mut Rules<Small>, id: u64| rules.call::<_, Result<Order, String>>("ask", (id,)).unwrap();
    assert_eq!(ask(&mut rules, 7), Err("not in winter".into()));
    assert_eq!(ask(&mut rules, u64::MAX), Err("nobody has given it".into()));
    assert_eq!(ask(&mut rules, 8), Ok(Order::Move { to: 8, speed: Fx::from(3) }));
    // A text that goes from one memory into the other in several pieces.
    let long: String = (0..3000).map(|at| format!("{at} ")).collect();
    let best: Option<Town> = rules.call("richest", (vec![town(7, 5, Fx::MIN, &long)], "gold".to_owned())).unwrap();
    assert_eq!(best.unwrap().name, long + " in the snow");
    // What the mod does not have stays as it was.
    assert_eq!(rules.call::<_, Vec<i64>>("dice", (5i64,)).unwrap().len(), 8);
}

#[test]
fn mods_lie_over_one_another() {
    let Some(mut rules) = laid(&["winter", "plague"]) else { return };
    // Half of 875, and 5 less for the snow, which only the mod below knows.
    assert_eq!(rules.call::<_, Fx>("growth", (4i64, Fx::from_f64(0.5))).unwrap().to_string(), "432.5");
    assert_eq!(rules.call::<_, i64>("half", (8i64, 2i64)).unwrap(), 8);
    assert_eq!(rules.call::<_, u8>("all_enemies", (3i32,)).unwrap(), 5);
    let why = tried(&["plague", "winter"]).unwrap().err().unwrap();
    assert_eq!(why.to_string(), "the mod `plague`: it calls `before.snow`, and neither the rules nor the mods before it have a function `snow`");
    assert!(matches!(why, Wrong::Mod { name, why } if name == "plague" && matches!(*why, Wrong::Api(_))));
}

#[test]
fn the_game_knows_who_has_changed_what() {
    let Some(rules) = laid(&["winter", "plague", "mute"]) else { return };
    let changes = rules.changes();
    let of = |name: &str| changes.iter().find(|one| one.function == name).unwrap();
    let told = |one: &Change| one.mods.iter().map(|one| format!("{}{}", one.name, if one.calls_before { "+" } else { "" })).collect::<Vec<_>>().join(" ");
    assert_eq!((told(of("growth")).as_str(), of("growth").winner(), of("growth").lost()), ("winter+ plague+ mute", "mute", vec!["winter", "plague"]));
    assert_eq!(of("growth").to_string(), "`growth` is changed by `winter`, `plague`, `mute`, and nothing is left of what `winter`, `plague` did");
    assert_eq!((told(of("half")).as_str(), of("half").lost()), ("winter+ plague", vec!["winter"]));
    // It is another function of the mod that calls the one before.
    assert_eq!((told(of("enemies")).as_str(), of("enemies").lost()), ("winter+ plague", vec!["winter"]));
    assert_eq!((told(of("ask")).as_str(), of("ask").lost()), ("winter+", vec![]));
    assert_eq!(of("ask").to_string(), "`ask` is changed by `winter`");
    assert!(of("snow").is_new && of("all_enemies").is_new && !of("growth").is_new);
    assert!(changes.iter().all(|one| one.function != "dice"));
    let chain = laid(&["winter", "plague"]).unwrap();
    let growth = chain.changes().into_iter().find(|one| one.function == "growth").unwrap();
    assert!(growth.lost().is_empty());
    assert!(laid(&[]).unwrap().changes().is_empty());
}

#[test]
fn rules_and_mods_tell_of_themselves_as_one() {
    let Some(rules) = laid(&["winter"]) else { return };
    let names: Vec<_> = rules.functions().iter().map(|one| one.name.as_str()).collect();
    assert_eq!((names[0], names.iter().filter(|name| **name == "growth").count(), names.last()), ("growth", 1, Some(&"snow")));
    // The comment is that of the mod.
    let richest = rules.functions().iter().find(|one| one.name == "richest").unwrap();
    assert_eq!(richest.to_string(), "fn richest towns(list<Town>) ware(str) -> option<Town>");
    assert!(richest.about.starts_with("The names come back changed"));
    let types: Vec<_> = rules.types().iter().map(|one| (one.name.as_str(), matches!(one.body, Body::Struct(_)))).collect();
    assert_eq!(types, [("Order", false), ("Town", true), ("Road", true)]);
}

#[test]
fn a_mod_has_to_have_the_types_of_the_rules() {
    let Some(strange) = tried(&["strange"]) else { return };
    assert_eq!(
        strange.err().unwrap().to_string(),
        "the mod `strange`: it was written for other rules: `plan` is `fn plan country(int) day(str) -> list<Order>` for the mod and `fn plan country(int) day(int) -> list<Order>` for the rules before it"
    );
    assert_eq!(
        tried(&["stranger"]).unwrap().err().unwrap().to_string(),
        "the mod `stranger`: it was written for other rules: `richest` has another `Town`: only the rules before it have `stores`; `people` is `int` for the mod and `u32` for the rules before it"
    );
    let text = |mods: &[&str]| tried(mods).unwrap().err().unwrap().to_string();
    assert_eq!(text(&["lonely"]), "the mod `lonely`: it calls `before.famine`, and neither the rules nor the mods before it have a function `famine`");
    assert_eq!(text(&["wants"]), "the mod `wants`: it calls `price_of`, and this game does not give it");
    assert_eq!(text(&["winter", "winter"]), "the mod `winter`: there are two mods with this name");
    let alone = Rules::load(&machine(), &file("winter.wasm").unwrap(), api(), Small::default()).err().unwrap();
    assert!(alone.to_string().ends_with("and there is nothing before them: only a mod may do so"), "{alone}");
}

#[test]
fn a_trap_says_in_which_mod() {
    let Some(mut rules) = laid(&["winter", "plague"]) else { return };
    let why = rules.call::<_, i64>("half", (8i64, 0i64)).unwrap_err();
    assert!(why.to_string().starts_with("the mod `plague`: division by zero at plague.synd:"), "{why}");
    let why = rules.call::<_, ()>("forever", ()).unwrap_err();
    assert_eq!(why, Wrong::Mod { name: "plague".into(), why: Box::new(Wrong::Fuel) });
    // One that the mod calls stops in the rules, and the mod is not to blame.
    let mut rules = laid(&["winter"]).unwrap();
    rules.game_mut().calls = 7;
    let why = rules.call::<_, i64>("half", (8i64, 0i64)).unwrap_err();
    assert!(why.to_string().starts_with("division by zero at rules.synd:"), "{why}");
    assert_eq!(rules.call::<_, ()>("forever", ()).unwrap_err(), Wrong::Fuel);
    assert_eq!(rules.call::<_, i64>("half", (8i64, 2i64)).unwrap(), 104);
    assert_eq!(rules.game().calls, 7);
}

#[test]
fn a_call_has_one_measure_for_all_layers() {
    let Some(mut alone) = laid(&[]) else { return };
    let mut both = laid(&["winter"]).unwrap();
    let count = 100_000i64;
    assert_eq!(alone.call::<_, i64>("hoard", (count,)).unwrap(), count);
    assert_eq!(both.call::<_, i64>("hoard", (count,)).unwrap(), 2 * count);
    let (one, two) = (alone.fuel_used(), both.fuel_used());
    assert!(two > one * 19 / 10 && two < one * 21 / 10, "{one} and {two}");

    // There is room for the list of one layer, and not for those of two.
    let run = |mods: &[(&str, Vec<u8>)], count: i64| {
        let machine = Machine::new(Limits { fuel: 1_000_000_000, memory: 48 << 20 }).unwrap();
        Rules::with_mods(&machine, &file("rules.wasm").unwrap(), mods, api(), Small::default()).unwrap().call::<_, i64>("hoard", (count,))
    };
    let count = 1_500_000;
    assert_eq!(run(&[], count).unwrap(), count);
    let why = run(&[("winter", file("winter.wasm").unwrap())], count).unwrap_err();
    assert!(why.to_string().contains("out of memory"), "{why}");

    let tight = Machine::new(Limits { fuel: 1_000_000, memory: 1 << 20 }).unwrap();
    let mods = [("winter", file("winter.wasm").unwrap())];
    let why = Rules::with_mods(&tight, &file("rules.wasm").unwrap(), &mods, api(), Small::default()).err().unwrap();
    assert!(why.to_string().starts_with("the rules and the mods over them need "), "{why}");
}

#[test]
fn one_mod_is_replaced() {
    let Some(mut rules) = laid(&["winter", "plague"]) else { return };
    let mut growth = rules.plan::<(i64, Fx), Fx>("growth").unwrap();
    let mut grow = |rules: &mut Rules<Small>| growth.call(rules, (4, Fx::from_f64(0.5))).unwrap().to_string();
    rules.game_mut().calls = 40;
    assert_eq!(grow(&mut rules), "432.5");
    // `plague` needs `snow`, which the new one does not have: everything stays.
    let why = rules.replace_mod("winter", &file("mute.wasm").unwrap()).unwrap_err();
    assert_eq!(why.to_string(), "the mod `plague`: it calls `before.snow`, and neither the rules nor the mods before it have a function `snow`");
    assert!(rules.replace_mod("plague", &file("strange.wasm").unwrap()).is_err());
    assert!(rules.replace_mod("plague", b"not rules at all").unwrap_err().to_string().starts_with("the mod `plague`: "));
    assert_eq!(rules.replace_mod("spring", &file("mute.wasm").unwrap()).unwrap_err().to_string(), "there is no mod `spring` over the rules");
    assert_eq!(grow(&mut rules), "432.5");
    rules.replace_mod("plague", &file("mute.wasm").unwrap()).unwrap();
    assert_eq!(grow(&mut rules), "2.0");
    assert_eq!(rules.call::<_, i64>("half", (8i64, 2i64)).unwrap(), 104);
    // Other rules come under the mods, which call them now. These have no `ask`, and then nothing changes.
    let why = rules.replace(&file("better.wasm").unwrap()).unwrap_err();
    assert_eq!(why.to_string(), "the mod `winter`: it calls `before.ask`, and neither the rules nor the mods before it have a function `ask`");
    rules.replace(&file("rules.wasm").unwrap()).unwrap();
    assert_eq!(grow(&mut rules), "2.0");
    assert_eq!(rules.game().calls, 42);
}
