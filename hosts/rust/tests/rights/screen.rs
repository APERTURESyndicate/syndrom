// Written by `synd build --emit rust screen.synd`: change that file and write this one again.
#![allow(clippy::all, non_camel_case_types, non_snake_case, unused_imports, unused_mut)]

use syndrom_rules::glue::*;

/// A town of a country.
#[derive(Clone, Debug, PartialEq)]
pub struct Town {
    pub name: String,
    pub people: i64,
}

impl Pack for Town {
    fn shape() -> u64 {
        let shape = name_shape("struct Town");
        let shape = with_shape(with_shape(shape, name_shape("name")), <String>::shape());
        let shape = with_shape(with_shape(shape, name_shape("people")), <i64>::shape());
        shape
    }

    fn pack(&self, out: &mut Out) {
        self.name.pack(out);
        self.people.pack(out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(Self {
            name: Pack::unpack(from)?,
            people: Pack::unpack(from)?,
        })
    }
}

/// What a player asks for.
#[derive(Clone, Debug, PartialEq)]
pub enum Order {
    Feed { town: String },
    Nothing,
}

impl Pack for Order {
    fn shape() -> u64 {
        let shape = name_shape("enum Order");
        let shape = with_shape(shape, name_shape("Feed"));
        let shape = with_shape(with_shape(shape, name_shape("town")), <String>::shape());
        let shape = with_shape(shape, name_shape("Nothing"));
        shape
    }

    fn pack(&self, out: &mut Out) {
        match self {
            Order::Feed { town } => {
                0u8.pack(out);
                town.pack(out);
            }
            Order::Nothing => {
                1u8.pack(out);
            }
        }
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(match u8::unpack(from)? {
            0 => Order::Feed {
                town: Pack::unpack(from)?,
            },
            1 => Order::Nothing,
            number => return Err(Wrong::variant("Order", number)),
        })
    }
}

/// What the game gives to its rules.
pub trait Game: Send + 'static {
    /// All towns of the country.
    fn towns_of(&mut self, country: i64) -> Vec<Town>;

    /// Gets every line that is printed.
    fn log(&mut self, text: String);

    fn send(&mut self, country: i64, order: Order);
}

/// For `Rules::load`.
pub fn api<G: Game>() -> Api<G> {
    Api {
        about: "{\"layout\":1,\"takes\":[{\"from\":\"game\",\"name\":\"log\",\"about\":\"Gets every line that is printed.\",\"params\":[{\"name\":\"text\",\"type\":\"str\",\"shape\":\"826e83195d0d60f0\"}],\"returns\":\"unit\",\"shape\":\"6498dfe4855bb3a7\",\"fails\":false},{\"from\":\"game\",\"name\":\"send\",\"about\":\"\",\"params\":[{\"name\":\"country\",\"type\":\"int\",\"shape\":\"2b9fff192bd4c83e\"},{\"name\":\"order\",\"type\":\"Order\",\"shape\":\"081d1e8205efb917\"}],\"returns\":\"unit\",\"shape\":\"6498dfe4855bb3a7\",\"fails\":false},{\"from\":\"game\",\"name\":\"towns_of\",\"about\":\"All towns of the country.\",\"params\":[{\"name\":\"country\",\"type\":\"int\",\"shape\":\"2b9fff192bd4c83e\"}],\"returns\":\"list<Town>\",\"shape\":\"48f029261f1f7521\",\"fails\":false}],\"gives\":[],\"types\":[{\"name\":\"Town\",\"about\":\"A town of a country.\",\"fields\":[{\"name\":\"name\",\"type\":\"str\"},{\"name\":\"people\",\"type\":\"int\"}]},{\"name\":\"Order\",\"about\":\"What a player asks for.\",\"variants\":[{\"name\":\"Feed\",\"fields\":[{\"name\":\"town\",\"type\":\"str\"}]},{\"name\":\"Nothing\",\"fields\":[]}]}]}",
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
            linker.func_wrap("game", "send", |mut inside: Inside<'_, G>, a0: i64, a1: i32, n1: i32| -> Answer<()> {
                let v0 = a0;
                let v1 = take(&mut inside, a1, n1)?;
                inside.data_mut().game.send(v0, v1);
                Ok(())
            })?;
            Ok(())
        },
    }
}
