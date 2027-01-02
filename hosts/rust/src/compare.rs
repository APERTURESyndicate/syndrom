use std::collections::HashMap;
use std::fmt::{Display, Formatter, Result as Written};

use crate::{Body, Field, Function, Type};

/// One of two sides that speak of the same function: who it is, in the plural or not, and the types that it knows.
#[derive(Clone, Copy)]
pub(crate) struct Side<'a> {
    pub who: &'static str,
    pub has: &'static str,
    pub types: &'a [Type],
}

impl Display for Function {
    /// As it is written in Syndrom: `fn growth country(int) rate(Fx) -> Fx`.
    fn fmt(&self, out: &mut Formatter<'_>) -> Written {
        write!(out, "fn{} {}", if self.fails { ":safe" } else { "" }, self.name)?;
        for Field { name, kind, min, max, values } in &self.params {
            write!(out, " {name}({kind})")?;
            match (min, max) {
                _ if !values.is_empty() => write!(out, "<enum: {}>", values.join(", "))?,
                (Some(min), Some(max)) => write!(out, "<{min}..{max}>")?,
                (Some(min), None) => write!(out, "<min:{min}>")?,
                (None, Some(max)) => write!(out, "<max:{max}>")?,
                (None, None) => {}
            }
        }
        if self.returns == "unit" { Ok(()) } else { write!(out, " -> {}", self.returns) }
    }
}

impl Function {
    /// Whether a call of one may come to the other. What the parameters are called and limited to is not asked: a function
    /// looks at the numbers itself.
    pub(crate) fn is_alike(&self, other: &Self) -> bool {
        self.shapes == other.shapes && self.shape == other.shape && self.fails == other.fails
    }

    pub(crate) fn kinds(&self) -> impl Iterator<Item = &str> {
        self.params.iter().map(|one| one.kind.as_str()).chain([self.returns.as_str()])
    }
}

/// How two functions that are not alike differ, in the words of their code and not in numbers.
pub(crate) fn difference(one: &Function, side: Side<'_>, other: &Function, other_side: Side<'_>) -> String {
    let is_written_alike = one.fails == other.fails && one.kinds().eq(other.kinds());
    let inner = is_written_alike.then(|| reach(one.kinds(), side.types)).and_then(|types| {
        types.into_iter().find_map(|own| {
            let theirs = other_side.types.iter().find(|one| one.name == own.name)?;
            let found = of_bodies(&own.body, side, &theirs.body, other_side);
            (!found.is_empty()).then(|| format!("`{}` has another `{}`: {}", one.name, own.name, found.join("; ")))
        })
    });
    inner.unwrap_or_else(|| format!("`{}` is `{one}` for {} and `{other}` for {}", one.name, side.who, other_side.who))
}

/// The types that stand in these and in one another, in the order of the list.
pub(crate) fn reach<'a>(kinds: impl Iterator<Item = &'a str>, types: &'a [Type]) -> Vec<&'a Type> {
    let places: HashMap<&str, usize> = types.iter().enumerate().map(|(at, one)| (one.name.as_str(), at)).collect();
    let mut is_met = vec![false; types.len()];
    let mut left: Vec<&str> = kinds.collect();
    while let Some(kind) = left.pop() {
        for word in kind.split(|sign: char| !sign.is_alphanumeric() && sign != '_') {
            let Some(&at) = places.get(word) else { continue };
            if !std::mem::replace(&mut is_met[at], true) {
                left.extend(types[at].body.fields().map(|one| one.kind.as_str()));
            }
        }
    }
    types.iter().zip(is_met).filter_map(|(one, is_met)| is_met.then_some(one)).collect()
}

impl Body {
    fn fields(&self) -> impl Iterator<Item = &Field> {
        let (own, variants) = match self {
            Body::Struct(fields) => (fields.as_slice(), &[][..]),
            Body::Enum(variants) => (&[][..], variants.as_slice()),
        };
        own.iter().chain(variants.iter().flat_map(|(_, fields)| fields))
    }
}

fn of_bodies(one: &Body, side: Side<'_>, other: &Body, other_side: Side<'_>) -> Vec<String> {
    match (one, other) {
        (Body::Struct(one), Body::Struct(other)) => of_fields("", one, side, other, other_side),
        (Body::Enum(one), Body::Enum(other)) => {
            let names = |all: &[(String, Vec<Field>)]| all.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>();
            let mut found = of_names("", &names(one), side, &names(other), other_side);
            for (name, fields) in one {
                if let Some((_, theirs)) = other.iter().find(|(known, _)| known == name) {
                    found.extend(of_fields(&format!("{name}."), fields, side, theirs, other_side));
                }
            }
            found
        }
        (Body::Struct(_), _) => vec![format!("it is a struct for {} and an enum for {}", side.who, other_side.who)],
        (Body::Enum(_), _) => vec![format!("it is an enum for {} and a struct for {}", side.who, other_side.who)],
    }
}

fn of_fields(place: &str, one: &[Field], side: Side<'_>, other: &[Field], other_side: Side<'_>) -> Vec<String> {
    let names = |all: &[Field]| all.iter().map(|one| one.name.clone()).collect::<Vec<_>>();
    let mut found = of_names(place, &names(one), side, &names(other), other_side);
    for own in one {
        if let Some(theirs) = other.iter().find(|one| one.name == own.name && one.kind != own.kind) {
            found.push(format!("`{place}{}` is `{}` for {} and `{}` for {}", own.name, own.kind, side.who, theirs.kind, other_side.who));
        }
    }
    found
}

fn of_names(place: &str, one: &[String], side: Side<'_>, other: &[String], other_side: Side<'_>) -> Vec<String> {
    let only = |own: &[String], side: Side<'_>, other: &[String]| {
        let names: Vec<String> = own.iter().filter(|name| !other.contains(name)).map(|name| format!("`{place}{name}`")).collect();
        (!names.is_empty()).then(|| format!("only {} {} {}", side.who, side.has, names.join(", ")))
    };
    let found: Vec<String> = [only(one, side, other), only(other, other_side, one)].into_iter().flatten().collect();
    if !found.is_empty() || one == other {
        return found;
    }
    let list = |all: &[String]| all.iter().map(|name| format!("`{place}{name}`")).collect::<Vec<_>>().join(", ");
    vec![format!("the order is {} for {} and {} for {}", list(one), side.who, list(other), other_side.who)]
}
