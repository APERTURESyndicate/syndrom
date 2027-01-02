// Written by `synd build --emit rust game.synd`: change that file and write this one again.
#![allow(clippy::all, non_camel_case_types, non_snake_case, unused_imports, unused_mut)]

use syndrom_rules::glue::*;

/// A town of a country.
#[derive(Clone, Debug, PartialEq)]
pub struct Town {
    pub id: i64,
    /// The rules take <0..5000000>.
    pub people: u32,
    /// From 0 to 1.
    pub morale: Fx,
    pub name: String,
    /// What lies in its stores, by the name.
    pub stores: Map<String, Decimal>,
}

impl Pack for Town {
    fn shape() -> u64 {
        let shape = name_shape("struct Town");
        let shape = with_shape(with_shape(shape, name_shape("id")), <i64>::shape());
        let shape = with_shape(with_shape(shape, name_shape("people")), <u32>::shape());
        let shape = with_shape(with_shape(shape, name_shape("morale")), <Fx>::shape());
        let shape = with_shape(with_shape(shape, name_shape("name")), <String>::shape());
        let shape = with_shape(with_shape(shape, name_shape("stores")), <Map<String, Decimal>>::shape());
        shape
    }

    fn pack(&self, out: &mut Out) {
        self.id.pack(out);
        self.people.pack(out);
        self.morale.pack(out);
        self.name.pack(out);
        self.stores.pack(out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(Self {
            id: Pack::unpack(from)?,
            people: Pack::unpack(from)?,
            morale: Pack::unpack(from)?,
            name: Pack::unpack(from)?,
            stores: Pack::unpack(from)?,
        })
    }
}

/// What a country does next.
#[derive(Clone, Debug, PartialEq)]
pub enum Order {
    Stay,
    /// Goes there.
    Move { to: i64, speed: Fx },
    Many { orders: Vec<Order> },
}

impl Pack for Order {
    fn shape() -> u64 {
        let shape = name_shape("enum Order");
        let shape = with_shape(shape, name_shape("Stay"));
        let shape = with_shape(shape, name_shape("Move"));
        let shape = with_shape(with_shape(shape, name_shape("to")), <i64>::shape());
        let shape = with_shape(with_shape(shape, name_shape("speed")), <Fx>::shape());
        let shape = with_shape(shape, name_shape("Many"));
        let shape = with_shape(with_shape(shape, name_shape("orders")), name_shape("list<Order>"));
        shape
    }

    fn pack(&self, out: &mut Out) {
        match self {
            Order::Stay => {
                0u8.pack(out);
            }
            Order::Move { to, speed } => {
                1u8.pack(out);
                to.pack(out);
                speed.pack(out);
            }
            Order::Many { orders } => {
                2u8.pack(out);
                orders.pack(out);
            }
        }
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(match u8::unpack(from)? {
            0 => Order::Stay,
            1 => Order::Move {
                to: Pack::unpack(from)?,
                speed: Pack::unpack(from)?,
            },
            2 => Order::Many {
                orders: Pack::unpack(from)?,
            },
            number => return Err(Wrong::variant("Order", number)),
        })
    }
}

/// A road and the one that follows it.
#[derive(Clone, Debug, PartialEq)]
pub struct Road {
    pub to: i64,
    pub r#type: Option<u8>,
    pub then: Option<Box<Road>>,
}

impl Pack for Road {
    fn shape() -> u64 {
        let shape = name_shape("struct Road");
        let shape = with_shape(with_shape(shape, name_shape("to")), <i64>::shape());
        let shape = with_shape(with_shape(shape, name_shape("type")), <Option<u8>>::shape());
        let shape = with_shape(with_shape(shape, name_shape("then")), name_shape("option<box<Road>>"));
        shape
    }

    fn pack(&self, out: &mut Out) {
        self.to.pack(out);
        self.r#type.pack(out);
        self.then.pack(out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(Self {
            to: Pack::unpack(from)?,
            r#type: Pack::unpack(from)?,
            then: Pack::unpack(from)?,
        })
    }
}

/// What the game gives to its rules.
pub trait Game: Send + 'static {
    /// All towns of the country, the capital first.
    fn towns_of(&mut self, country: i64) -> Vec<Town>;

    /// Gets every line that the rules print.
    fn log(&mut self, text: String);

    fn is_enemy(&mut self, country: i32, of: u8) -> bool;

    fn order_of(&mut self, id: u64) -> Result<Order, String>;

    fn weather(&mut self, day: i64) -> Fx;
}

/// For `Rules::load`.
pub fn api<G: Game>() -> Api<G> {
    Api {
        about: "{\"layout\":1,\"takes\":[{\"from\":\"game\",\"name\":\"is_enemy\",\"about\":\"\",\"params\":[{\"name\":\"country\",\"type\":\"i32\",\"shape\":\"2af2b3192b419145\"},{\"name\":\"of\",\"type\":\"u8\",\"shape\":\"08c48207b56753d8\"}],\"returns\":\"bool\",\"shape\":\"cd2fd49bc6b014bd\",\"fails\":false},{\"from\":\"game\",\"name\":\"log\",\"about\":\"Gets every line that the rules print.\",\"params\":[{\"name\":\"text\",\"type\":\"str\",\"shape\":\"826e83195d0d60f0\"}],\"returns\":\"unit\",\"shape\":\"6498dfe4855bb3a7\",\"fails\":false},{\"from\":\"game\",\"name\":\"order_of\",\"about\":\"\",\"params\":[{\"name\":\"id\",\"type\":\"u64\",\"shape\":\"4d35d3193e8d66f2\"}],\"returns\":\"Order\",\"shape\":\"c3a461ec3624d848\",\"fails\":true},{\"from\":\"game\",\"name\":\"towns_of\",\"about\":\"All towns of the country, the capital first.\",\"params\":[{\"name\":\"country\",\"type\":\"int\",\"shape\":\"2b9fff192bd4c83e\"}],\"returns\":\"list<Town>\",\"shape\":\"32b1998f6d03aa63\",\"fails\":false},{\"from\":\"game\",\"name\":\"weather\",\"about\":\"\",\"params\":[{\"name\":\"day\",\"type\":\"int\",\"shape\":\"2b9fff192bd4c83e\"}],\"returns\":\"Fx\",\"shape\":\"09054407b59e8173\",\"fails\":false}],\"gives\":[],\"types\":[{\"name\":\"Town\",\"about\":\"A town of a country.\",\"fields\":[{\"name\":\"id\",\"type\":\"int\"},{\"name\":\"people\",\"type\":\"u32\",\"min\":\"0\",\"max\":\"5000000\"},{\"name\":\"morale\",\"type\":\"Fx\"},{\"name\":\"name\",\"type\":\"str\"},{\"name\":\"stores\",\"type\":\"map<str, decimal>\"}]},{\"name\":\"Order\",\"about\":\"What a country does next.\",\"variants\":[{\"name\":\"Stay\",\"fields\":[]},{\"name\":\"Move\",\"fields\":[{\"name\":\"to\",\"type\":\"int\"},{\"name\":\"speed\",\"type\":\"Fx\"}]},{\"name\":\"Many\",\"fields\":[{\"name\":\"orders\",\"type\":\"list<Order>\"}]}]}]}",
        link: |linker| {
            linker.func_wrap("game", "towns_of", |mut inside: Inside<'_, G>, a0: i64| -> Answer<i64> {
                let v0 = a0;
                let made = inside.data_mut().game.towns_of(v0);
                give(&mut inside, &made)
            })?;
            linker.func_wrap("game", "log", |mut inside: Inside<'_, G>, a0: i32, n0: i32| -> Answer<()> {
                let v0 = take(&mut inside, a0, n0)?;
                inside.data_mut().game.log(v0);
                Ok(())
            })?;
            linker.func_wrap("game", "is_enemy", |mut inside: Inside<'_, G>, a0: i32, a1: i32| -> Answer<i32> {
                let v0 = a0;
                let v1 = a1 as u8;
                let made = inside.data_mut().game.is_enemy(v0, v1);
                Ok(made as i32)
            })?;
            linker.func_wrap("game", "order_of", |mut inside: Inside<'_, G>, a0: i64| -> Answer<i64> {
                let v0 = a0 as u64;
                let made = inside.data_mut().game.order_of(v0);
                give(&mut inside, &made)
            })?;
            linker.func_wrap("game", "weather", |mut inside: Inside<'_, G>, a0: i64| -> Answer<i64> {
                let v0 = a0;
                let made = inside.data_mut().game.weather(v0);
                Ok(made.to_bits())
            })?;
            Ok(())
        },
    }
}
