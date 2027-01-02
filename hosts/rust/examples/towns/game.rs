// Written by `synd build --emit rust game.synd`: change that file and write this one again.
#![allow(clippy::all, non_camel_case_types, non_snake_case, unused_imports, unused_mut)]

use syndrom_rules::glue::*;

/// A town as the rules see it.
#[derive(Clone, Debug, PartialEq)]
pub struct Town {
    pub name: String,
    pub people: i64,
    /// From 0 to 1.
    pub morale: Fx,
}

impl Pack for Town {
    fn shape() -> u64 {
        let shape = name_shape("struct Town");
        let shape = with_shape(with_shape(shape, name_shape("name")), <String>::shape());
        let shape = with_shape(with_shape(shape, name_shape("people")), <i64>::shape());
        let shape = with_shape(with_shape(shape, name_shape("morale")), <Fx>::shape());
        shape
    }

    fn pack(&self, out: &mut Out) {
        self.name.pack(out);
        self.people.pack(out);
        self.morale.pack(out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(Self {
            name: Pack::unpack(from)?,
            people: Pack::unpack(from)?,
            morale: Pack::unpack(from)?,
        })
    }
}

/// What the game gives to its rules.
pub trait Game: Send + 'static {
    /// All towns of a country.
    fn towns_of(&mut self, country: i64) -> Vec<Town>;

    /// Gets every line that the rules print.
    fn log(&mut self, text: String);
}

/// For `Rules::load`.
pub fn api<G: Game>() -> Api<G> {
    Api {
        about: "{\"layout\":1,\"takes\":[{\"from\":\"game\",\"name\":\"log\",\"about\":\"Gets every line that the rules print.\",\"params\":[{\"name\":\"text\",\"type\":\"str\",\"shape\":\"826e83195d0d60f0\"}],\"returns\":\"unit\",\"shape\":\"6498dfe4855bb3a7\",\"fails\":false},{\"from\":\"game\",\"name\":\"towns_of\",\"about\":\"All towns of a country.\",\"params\":[{\"name\":\"country\",\"type\":\"int\",\"shape\":\"2b9fff192bd4c83e\"}],\"returns\":\"list<Town>\",\"shape\":\"806fd8206c634b5e\",\"fails\":false}],\"gives\":[],\"types\":[{\"name\":\"Town\",\"about\":\"A town as the rules see it.\",\"fields\":[{\"name\":\"name\",\"type\":\"str\"},{\"name\":\"people\",\"type\":\"int\"},{\"name\":\"morale\",\"type\":\"Fx\"}]}]}",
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
            Ok(())
        },
    }
}
