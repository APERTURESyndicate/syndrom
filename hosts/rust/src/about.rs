use crate::Wrong;

/// A function of the rules that the game may call, as the module tells of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Function {
    pub name: String,
    /// The comment above the function.
    pub about: String,
    pub params: Vec<Field>,
    /// The type of the answer as it is written in Syndrom.
    pub returns: String,
    /// Whether the function may fail with a text.
    pub fails: bool,
    pub(crate) shape: u64,
    pub(crate) shapes: Vec<u64>,
}

/// A parameter, or a field of a type.
#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    pub name: String,
    /// The type as it is written in Syndrom: `list<Town>`.
    pub kind: String,
    /// The least and the greatest number, and the only texts that are taken.
    pub min: Option<String>,
    pub max: Option<String>,
    pub values: Vec<String>,
}

/// A struct or an enum that the functions take or give.
#[derive(Clone, Debug, PartialEq)]
pub struct Type {
    pub name: String,
    pub about: String,
    pub body: Body,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Body {
    Struct(Vec<Field>),
    /// The variants with what each of them holds.
    Enum(Vec<(String, Vec<Field>)>),
}

pub(crate) struct About {
    /// The functions that it calls, each with the place where it looks for them.
    pub takes: Vec<(String, Function)>,
    pub gives: Vec<Function>,
    pub types: Vec<Type>,
}

/// How much a file may tell of itself, and how long one list in it may be: of functions, types, fields or texts. This is
/// read before the first call, where `Limits` do not count yet.
const MOST_TOLD: usize = 4 << 20;
const MOST_IN_LIST: usize = 4096;

impl About {
    pub fn read(module: &[u8]) -> Result<Self, Wrong> {
        // It would run before the game has a say, and every time when the rules are made anew.
        if sections(module).any(|(number, _)| number == START) {
            return Err(Wrong::NotRules("the file runs something as soon as it is loaded, and rules only answer their game".into()));
        }
        let data = section(module, "syndrom.rules");
        if let Some(size) = data.map(<[u8]>::len).filter(|size| *size > MOST_TOLD) {
            return Err(Wrong::NotRules(format!("the file tells of itself in {size} bytes, and {MOST_TOLD} are the most")));
        }
        let text = data.and_then(|data| std::str::from_utf8(data).ok());
        let text = text.ok_or_else(|| Wrong::NotRules("the file does not hold rules: they are built with `synd build --target wasm-rules`".into()))?;
        Self::parse(text)
    }

    /// The same about what a game gives; `synd build --emit rust` writes the text.
    pub fn parse(text: &str) -> Result<Self, Wrong> {
        let broken = || Wrong::NotRules("the rules tell of themselves in a way that this game does not understand".into());
        let mut reader = Reader { left: text, is_long: false };
        let all = reader.value(0).filter(|_| reader.left.is_empty()).ok_or_else(|| {
            if reader.is_long { Wrong::NotRules(format!("the file tells of more than {MOST_IN_LIST} functions, types or fields in one list")) } else { broken() }
        })?;
        let layout = all.get("layout").and_then(Json::number);
        if layout != Some(u64::from(crate::LAYOUT)) {
            let found = layout.map_or("another one".into(), |one| one.to_string());
            let version = all.text("syndrom").map_or("another version of Syndrom".into(), |one| format!("Syndrom {one}"));
            return Err(Wrong::NotRules(format!("the rules were built by {version}: their layout is {found}, and the game has {}", crate::LAYOUT)));
        }
        Self::from_json(&all).ok_or_else(broken)
    }

    fn from_json(all: &Json) -> Option<Self> {
        let takes = all.list("takes")?.iter().map(|one| Some((one.text("from")?, function(one)?)));
        let gives = all.list("gives")?.iter().map(function);
        let types = all.list("types")?.iter().map(|one| {
            let body = match one.list("fields") {
                Some(own) => Body::Struct(fields(own)?),
                None => Body::Enum(one.list("variants")?.iter().map(|variant| Some((variant.text("name")?, fields(variant.list("fields")?)?))).collect::<Option<_>>()?),
            };
            Some(Type { name: one.text("name")?, about: one.text("about")?, body })
        });
        Some(Self { takes: takes.collect::<Option<_>>()?, gives: gives.collect::<Option<_>>()?, types: types.collect::<Option<_>>()? })
    }
}

fn function(one: &Json) -> Option<Function> {
    let params = one.list("params")?;
    Some(Function {
        name: one.text("name")?,
        about: one.text("about")?,
        params: fields(params)?,
        returns: one.text("returns")?,
        fails: matches!(one.get("fails")?, Json::Bool(true)),
        shape: one.shape()?,
        shapes: params.iter().map(Json::shape).collect::<Option<_>>()?,
    })
}

fn fields(all: &[Json]) -> Option<Vec<Field>> {
    let read = |one: &Json| {
        let values = one.list("values").unwrap_or_default();
        Some(Field {
            name: one.text("name")?,
            kind: one.text("type")?,
            min: one.text("min"),
            max: one.text("max"),
            values: values.iter().filter_map(Json::as_text).collect(),
        })
    };
    all.iter().map(read).collect()
}

/// The function that runs as soon as a module is made.
const START: u8 = 8;

fn size(from: &mut &[u8]) -> Option<usize> {
    let mut made = 0;
    for at in 0..5 {
        let (byte, rest) = from.split_first()?;
        *from = rest;
        made |= usize::from(byte & 127) << (7 * at);
        if byte & 128 == 0 {
            return Some(made);
        }
    }
    None
}

/// Eight bytes of a head, then sections, each with a number, a size and its bytes. What is broken ends them, and the
/// machine says later what is wrong.
fn sections(module: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    let mut rest = module.strip_prefix(b"\0asm\x01\0\0\0").unwrap_or_default();
    std::iter::from_fn(move || {
        let (number, mut after) = rest.split_first()?;
        let length = size(&mut after)?;
        let (body, next) = after.split_at_checked(length)?;
        rest = next;
        Some((*number, body))
    })
}

/// The contents of a section that is not of WebAssembly itself: these have the number 0 and begin with a name.
fn section<'a>(module: &'a [u8], name: &str) -> Option<&'a [u8]> {
    sections(module).filter(|(number, _)| *number == 0).find_map(|(_, mut body)| {
        let length = size(&mut body)?;
        let (own, data) = body.split_at_checked(length)?;
        (own == name.as_bytes()).then_some(data)
    })
}

enum Json {
    Nothing,
    Bool(bool),
    Number(u64),
    Text(String),
    List(Vec<Json>),
    Record(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, name: &str) -> Option<&Json> {
        let Json::Record(all) = self else { return None };
        all.iter().find(|(own, _)| own == name).map(|(_, value)| value)
    }

    fn list(&self, name: &str) -> Option<&[Json]> {
        match self.get(name)? {
            Json::List(all) => Some(all),
            _ => None,
        }
    }

    fn as_text(&self) -> Option<String> {
        match self {
            Json::Text(text) => Some(text.clone()),
            _ => None,
        }
    }

    fn text(&self, name: &str) -> Option<String> {
        self.get(name)?.as_text()
    }

    fn number(&self) -> Option<u64> {
        match self {
            Json::Number(number) => Some(*number),
            _ => None,
        }
    }

    fn shape(&self) -> Option<u64> {
        u64::from_str_radix(&self.text("shape")?, 16).ok()
    }
}

/// Reads what the compiler writes: no spaces between the parts, and whole numbers only.
struct Reader<'a> {
    left: &'a str,
    /// Whether it has stopped at a list with too much in it.
    is_long: bool,
}

impl Reader<'_> {
    fn eat(&mut self, text: &str) -> bool {
        let rest = self.left.strip_prefix(text);
        self.left = rest.unwrap_or(self.left);
        rest.is_some()
    }

    fn value(&mut self, depth: usize) -> Option<Json> {
        // A file from a stranger may hold anything.
        if depth > 32 {
            return None;
        }
        if self.left.starts_with('"') {
            return self.string().map(Json::Text);
        }
        if self.eat("[") {
            return self.items("]", |reader| reader.value(depth + 1)).map(Json::List);
        }
        if self.eat("{") {
            let pair = |reader: &mut Self| {
                let name = reader.string()?;
                reader.eat(":").then_some(())?;
                Some((name, reader.value(depth + 1)?))
            };
            return self.items("}", pair).map(Json::Record);
        }
        for (word, value) in [("true", Json::Bool(true)), ("false", Json::Bool(false)), ("null", Json::Nothing)] {
            if self.eat(word) {
                return Some(value);
            }
        }
        let size = self.left.find(|sign: char| !sign.is_ascii_digit()).unwrap_or(self.left.len());
        let (digits, rest) = self.left.split_at(size);
        self.left = rest;
        digits.parse().ok().map(Json::Number)
    }

    fn items<T>(&mut self, end: &str, mut read: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let mut all = Vec::new();
        if self.eat(end) {
            return Some(all);
        }
        loop {
            if all.len() == MOST_IN_LIST {
                self.is_long = true;
                return None;
            }
            all.push(read(self)?);
            if self.eat(end) {
                return Some(all);
            }
            self.eat(",").then_some(())?;
        }
    }

    fn string(&mut self) -> Option<String> {
        self.eat("\"").then_some(())?;
        let mut made = String::new();
        loop {
            let at = self.left.find(['"', '\\'])?;
            made.push_str(&self.left[..at]);
            let sign = self.left.as_bytes()[at];
            self.left = &self.left[at + 1..];
            if sign == b'"' {
                return Some(made);
            }
            let code = self.left.chars().next()?;
            self.left = &self.left[code.len_utf8()..];
            made.push(match code {
                'n' => '\n',
                't' => '\t',
                'r' => '\r',
                'b' => '\u{8}',
                'f' => '\u{c}',
                'u' => {
                    let (digits, rest) = self.left.split_at_checked(4)?;
                    self.left = rest;
                    char::from_u32(u32::from_str_radix(digits, 16).ok()?)?
                }
                own => own,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wasm::{HEAD, text};

    #[test]
    fn a_file_tells_only_so_much_of_itself() {
        let why = |own: &str| {
            let body = [text("syndrom.rules"), own.as_bytes().to_vec()].concat();
            About::read(&[HEAD.to_vec(), crate::wasm::section(0, &body)].concat()).err().unwrap().to_string()
        };
        assert_eq!(why(&"[".repeat(MOST_TOLD + 1)), "the file tells of itself in 4194305 bytes, and 4194304 are the most");
        // Each of these would be ten times as large in the memory of the game.
        let long = format!(r#"{{"layout":1,"takes":[],"gives":[],"types":[[]{}]}}"#, ",[]".repeat(MOST_IN_LIST));
        assert_eq!(why(&long), "the file tells of more than 4096 functions, types or fields in one list");
        assert_eq!(why(&"[".repeat(1000)), "the rules tell of themselves in a way that this game does not understand");
    }
}
