//! The same game gives one set of functions to its rules and another one to its screen.

#[path = "../rights/screen.rs"]
mod screen;
#[path = "../rights/world.rs"]
mod world;

use syndrom_rules::Rules;

use super::{file, machine};

#[derive(Default)]
struct Land {
    people: i64,
    orders: Vec<screen::Order>,
}

impl world::Game for Land {
    fn towns_of(&mut self, _country: i64) -> Vec<world::Town> {
        vec![world::Town { name: "Ash".into(), people: self.people }]
    }

    fn log(&mut self, _text: String) {}

    fn grow(&mut self, _country: i64, _town: String, people: i64) {
        self.people += people;
    }
}

impl screen::Game for Land {
    fn towns_of(&mut self, _country: i64) -> Vec<screen::Town> {
        vec![screen::Town { name: "Ash".into(), people: self.people }]
    }

    fn log(&mut self, _text: String) {}

    fn send(&mut self, _country: i64, order: screen::Order) {
        self.orders.push(order);
    }
}

#[test]
fn a_screen_cannot_change_the_world() {
    let Some(panel) = file("panel.wasm") else { return };
    let mut screen = Rules::load(&machine(), &panel, screen::api(), Land { people: 50, orders: Vec::new() }).unwrap();
    assert_eq!(screen.call::<_, String>("line", (1i64,)).unwrap(), "Ash: 50");
    assert_eq!(screen.game().orders, [screen::Order::Feed { town: "Ash".into() }]);
    let mut world = Rules::load(&machine(), &file("land.wasm").unwrap(), world::api(), Land { people: 50, orders: Vec::new() }).unwrap();
    world.call::<_, ()>("day", (1i64,)).unwrap();
    assert_eq!(world.game().people, 55);
    // The file asks for a function of the other set, and neither the screen nor the mods over it get it.
    let cheat = file("cheat.wasm").unwrap();
    let why = Rules::load(&machine(), &cheat, screen::api(), Land::default()).err().unwrap();
    assert_eq!(why.to_string(), "the rules call `grow`, and this game does not give it");
    let why = screen.replace(&cheat).unwrap_err();
    assert_eq!(why.to_string(), "the rules call `grow`, and this game does not give it");
    let why = Rules::with_mods(&machine(), &panel, &[("cheat", &cheat)], screen::api(), Land::default()).err().unwrap();
    assert_eq!(why.to_string(), "the mod `cheat`: it calls `grow`, and this game does not give it");
    let why = Rules::load(&machine(), &panel, world::api(), Land::default()).err().unwrap();
    assert_eq!(why.to_string(), "the rules call `send`, and this game does not give it");
}
