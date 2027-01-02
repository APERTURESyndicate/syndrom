use std::hash::Hash;

use crate::{Fx, Wrong};

/// The number of the layout of bytes, which docs/rules.md describes.
pub const LAYOUT: u8 = 1;

/// How many lists, maps, sets and boxes may stand in one another. Without an end to it a few bytes of a stranger would
/// take the whole stack. The same number stands in std/core/_pack.synd.
pub const DEEPEST: usize = 128;

/// A value that goes between a game and its rules, or into a file. The code for the types of a game is written by
/// `synd build --emit rust`.
pub trait Pack: Sized {
    /// A number made of the name of the type and of the names and types of its fields.
    fn shape() -> u64;

    fn pack(&self, out: &mut Out);

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong>;

    /// Numbers that go over the border as they are say here how.
    #[doc(hidden)]
    const WAY: Way = Way::Block;

    /// A `Result`: the function may fail.
    #[doc(hidden)]
    const FAILS: bool = false;

    #[doc(hidden)]
    fn to_raw(&self) -> i64 {
        0
    }

    #[doc(hidden)]
    fn from_raw(_raw: i64) -> Option<Self> {
        None
    }

    #[doc(hidden)]
    fn pack_all(all: &[Self], out: &mut Out) {
        for one in all {
            one.pack(out);
        }
    }

    #[doc(hidden)]
    fn unpack_all(from: &mut Bytes<'_>, count: usize) -> Result<Vec<Self>, Wrong> {
        // A wrong number cannot ask for more memory than there are bytes: the rest comes as the items are really there.
        let mut all = Vec::with_capacity(count.min(from.left() / size_of::<Self>().max(1)));
        for _ in 0..count {
            all.push(Self::unpack(from)?);
        }
        Ok(all)
    }
}

#[doc(hidden)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    Nothing,
    I32,
    I64,
    Block,
}

fn too_deep() -> Wrong {
    Wrong::Bytes(format!("nested too deeply: more than {DEEPEST} lists, maps, sets and boxes in one another"))
}

/// Where a value is written. A value that does not fit into bytes is found out at the end.
#[derive(Default)]
pub struct Out {
    data: Vec<u8>,
    depth: usize,
    wrong: Option<Wrong>,
}

impl Out {
    #[inline]
    pub fn add(&mut self, data: &[u8]) {
        self.data.extend_from_slice(data);
    }

    fn count(&mut self, count: usize) {
        match u32::try_from(count) {
            Ok(count) => count.pack(self),
            Err(_) => self.wrong = Some(Wrong::Bytes("more than 4294967295 items do not fit into bytes".into())),
        }
    }

    /// Writes what stands in a list, a map, a set or a box.
    pub fn inside(&mut self, write: impl FnOnce(&mut Self)) {
        if self.depth == DEEPEST {
            self.wrong = Some(too_deep());
            return;
        }
        self.depth += 1;
        write(self);
        self.depth -= 1;
    }

    pub fn done(self) -> Result<Vec<u8>, Wrong> {
        self.wrong.map_or(Ok(self.data), Err)
    }

    /// The bytes of one value.
    pub fn whole<T: Pack>(value: &T) -> Result<Vec<u8>, Wrong> {
        let mut out = Self::default();
        value.pack(&mut out);
        out.done()
    }
}

/// What is still to be read.
pub struct Bytes<'a> {
    data: &'a [u8],
    depth: usize,
}

impl<'a> Bytes<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, depth: 0 }
    }

    /// Reads what stands in a list, a map, a set or a box.
    pub fn inside<T>(&mut self, read: impl FnOnce(&mut Self) -> Result<T, Wrong>) -> Result<T, Wrong> {
        if self.depth == DEEPEST {
            return Err(too_deep());
        }
        self.depth += 1;
        let made = read(self);
        self.depth -= 1;
        made
    }

    pub fn left(&self) -> usize {
        self.data.len()
    }

    #[inline]
    pub fn take(&mut self, size: usize) -> Result<&'a [u8], Wrong> {
        let Some((taken, rest)) = self.data.split_at_checked(size) else {
            return Err(Wrong::Bytes("the bytes end too early".into()));
        };
        self.data = rest;
        Ok(taken)
    }

    #[inline]
    fn number<const N: usize>(&mut self) -> Result<[u8; N], Wrong> {
        let Some((taken, rest)) = self.data.split_first_chunk::<N>() else {
            return Err(Wrong::Bytes("the bytes end too early".into()));
        };
        self.data = rest;
        Ok(*taken)
    }

    fn count(&mut self) -> Result<usize, Wrong> {
        let count = u32::from_le_bytes(self.number()?) as usize;
        if count > self.left() { Err(Wrong::Bytes("the bytes end too early".into())) } else { Ok(count) }
    }

    /// A whole value, with nothing behind it.
    pub fn whole<T: Pack>(data: &'a [u8]) -> Result<T, Wrong> {
        let mut from = Self::new(data);
        let made = T::unpack(&mut from)?;
        if from.left() > 0 {
            return Err(Wrong::Bytes(format!("{} bytes are left over", from.left())));
        }
        Ok(made)
    }
}

impl Wrong {
    pub fn variant(name: &str, number: u8) -> Self {
        Wrong::Bytes(format!("`{name}` has no variant number {number}"))
    }
}

/// What `value.to_bytes` gives in Syndrom: the number of the layout, the shape and the value. Only a value with too many
/// lists or boxes in one another is refused.
pub fn to_bytes<T: Pack>(value: &T) -> Result<Vec<u8>, Wrong> {
    let mut out = Out::default();
    LAYOUT.pack(&mut out);
    T::shape().pack(&mut out);
    value.pack(&mut out);
    out.done()
}

/// What `Type:from_bytes:safe data` reads in Syndrom.
pub fn from_bytes<T: Pack>(data: &[u8]) -> Result<T, Wrong> {
    let mut from = Bytes::new(data);
    if from.left() < 9 || u8::unpack(&mut from)? != LAYOUT {
        return Err(Wrong::Bytes("these bytes do not come from `to_bytes`".into()));
    }
    if u64::unpack(&mut from)? != T::shape() {
        return Err(Wrong::Bytes("these bytes were written for another type: its fields have changed since then".into()));
    }
    Bytes::whole(from.data)
}

pub fn name_shape(name: &str) -> u64 {
    name.bytes().fold(0xcbf29ce484222325, |made, byte| (made ^ u64::from(byte)).wrapping_mul(0x100000001b3))
}

pub fn with_shape(shape: u64, part: u64) -> u64 {
    (shape.rotate_left(5) ^ part).wrapping_mul(0x9e3779b97f4a7c15)
}

macro_rules! numbers {
    ($($type:ty, $way:ident);*) => {$(
        impl Pack for $type {
            fn shape() -> u64 {
                name_shape(match stringify!($type) { "i64" => "int", "f64" => "float", own => own })
            }

            #[inline]
            fn pack(&self, out: &mut Out) {
                out.add(&self.to_le_bytes());
            }

            #[inline]
            fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
                Ok(Self::from_le_bytes(from.number()?))
            }

            const WAY: Way = Way::$way;

            fn to_raw(&self) -> i64 {
                *self as i64
            }

            fn from_raw(raw: i64) -> Option<Self> {
                Some(raw as Self)
            }

            fn unpack_all(from: &mut Bytes<'_>, count: usize) -> Result<Vec<Self>, Wrong> {
                const SIZE: usize = size_of::<$type>();
                let (rows, _) = from.take(count.saturating_mul(SIZE))?.as_chunks::<SIZE>();
                Ok(rows.iter().map(|row| Self::from_le_bytes(*row)).collect())
            }
        }
    )*};
}

numbers!(i8, I32; i16, I32; i32, I32; i64, I64; u8, I32; u16, I32; u32, I32; u64, I64; f32, Block; f64, Block);

impl Pack for bool {
    fn shape() -> u64 {
        name_shape("bool")
    }

    fn pack(&self, out: &mut Out) {
        out.add(&[u8::from(*self)]);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        match u8::unpack(from)? {
            0 => Ok(false),
            1 => Ok(true),
            byte => Err(Wrong::Bytes(format!("a `bool` is 0 or 1, not {byte}"))),
        }
    }

    const WAY: Way = Way::I32;

    fn to_raw(&self) -> i64 {
        i64::from(*self)
    }

    fn from_raw(raw: i64) -> Option<Self> {
        Some(raw != 0)
    }
}

impl Pack for Fx {
    fn shape() -> u64 {
        name_shape("Fx")
    }

    #[inline]
    fn pack(&self, out: &mut Out) {
        self.to_bits().pack(out);
    }

    #[inline]
    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(Fx::from_bits(i64::unpack(from)?))
    }

    const WAY: Way = Way::I64;

    fn to_raw(&self) -> i64 {
        self.to_bits()
    }

    fn from_raw(raw: i64) -> Option<Self> {
        Some(Fx::from_bits(raw))
    }
}

impl Pack for () {
    fn shape() -> u64 {
        name_shape("unit")
    }

    fn pack(&self, _: &mut Out) {}

    fn unpack(_: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(())
    }

    const WAY: Way = Way::Nothing;

    fn from_raw(_: i64) -> Option<Self> {
        Some(())
    }
}

impl Pack for String {
    fn shape() -> u64 {
        name_shape("str")
    }

    fn pack(&self, out: &mut Out) {
        out.count(self.len());
        out.add(self.as_bytes());
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        let size = from.count()?;
        let text = std::str::from_utf8(from.take(size)?);
        text.map(str::to_owned).map_err(|_| Wrong::Bytes("a text is not UTF-8".into()))
    }
}

impl<T: Pack> Pack for Vec<T> {
    fn shape() -> u64 {
        with_shape(name_shape("list"), T::shape())
    }

    fn pack(&self, out: &mut Out) {
        out.inside(|out| {
            out.count(self.len());
            T::pack_all(self, out);
        });
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        from.inside(|from| {
            let count = from.count()?;
            T::unpack_all(from, count)
        })
    }
}

impl<T: Pack, const N: usize> Pack for [T; N] {
    fn shape() -> u64 {
        with_shape(with_shape(name_shape("array"), T::shape()), N as u64)
    }

    fn pack(&self, out: &mut Out) {
        T::pack_all(self, out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        T::unpack_all(from, N)?.try_into().map_err(|_| Wrong::Bytes("the bytes end too early".into()))
    }
}

impl<T: Pack> Pack for Option<T> {
    fn shape() -> u64 {
        with_shape(name_shape("option"), T::shape())
    }

    fn pack(&self, out: &mut Out) {
        self.is_some().pack(out);
        if let Some(value) = self {
            value.pack(out);
        }
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        bool::unpack(from)?.then(|| T::unpack(from)).transpose()
    }
}

impl<T: Pack> Pack for Box<T> {
    fn shape() -> u64 {
        T::shape()
    }

    fn pack(&self, out: &mut Out) {
        out.inside(|out| (**self).pack(out));
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        from.inside(T::unpack).map(Box::new)
    }
}

/// The answer of a function that may fail.
impl<T: Pack> Pack for Result<T, String> {
    fn shape() -> u64 {
        T::shape()
    }

    fn pack(&self, out: &mut Out) {
        self.is_err().pack(out);
        match self {
            Ok(value) => value.pack(out),
            Err(text) => text.pack(out),
        }
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Ok(if bool::unpack(from)? { Err(String::unpack(from)?) } else { Ok(T::unpack(from)?) })
    }

    const FAILS: bool = true;
}

/// A `map` of Syndrom: pairs in the order in which they have come into it.
#[derive(Clone, Debug, PartialEq)]
pub struct Map<K, V>(pub Vec<(K, V)>);

impl<K, V> Default for Map<K, V> {
    fn default() -> Self {
        Map(Vec::new())
    }
}

impl<K: PartialEq, V> Map<K, V> {
    /// Looks through the pairs one after another: many questions are better asked of a `HashMap` made of them.
    pub fn get(&self, key: &K) -> Option<&V> {
        self.0.iter().find(|(own, _)| own == key).map(|(_, value)| value)
    }
}

impl<K, V> FromIterator<(K, V)> for Map<K, V> {
    fn from_iter<I: IntoIterator<Item = (K, V)>>(pairs: I) -> Self {
        Map(pairs.into_iter().collect())
    }
}

impl<K: Pack, V: Pack> Pack for Map<K, V> {
    fn shape() -> u64 {
        with_shape(with_shape(name_shape("map"), K::shape()), V::shape())
    }

    fn pack(&self, out: &mut Out) {
        out.inside(|out| {
            out.count(self.0.len());
            for (key, value) in &self.0 {
                key.pack(out);
                value.pack(out);
            }
        });
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        from.inside(|from| {
            let count = from.count()?;
            (0..count).map(|_| Ok((K::unpack(from)?, V::unpack(from)?))).collect::<Result<_, _>>().map(Map)
        })
    }
}

/// A `set` of Syndrom: items in the order in which they have come into it.
#[derive(Clone, Debug, PartialEq)]
pub struct Set<T>(pub Vec<T>);

impl<T> Default for Set<T> {
    fn default() -> Self {
        Set(Vec::new())
    }
}

impl<T: Eq + Hash> Set<T> {
    pub fn has(&self, item: &T) -> bool {
        self.0.contains(item)
    }
}

impl<T: Pack> Pack for Set<T> {
    fn shape() -> u64 {
        with_shape(name_shape("set"), T::shape())
    }

    fn pack(&self, out: &mut Out) {
        self.0.pack(out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        Vec::unpack(from).map(Set)
    }
}

/// Money: whole units and how many digits stand after the point. `Decimal::new(1999, 2)` is 19.99.
#[derive(Clone, Copy, Debug, Default)]
pub struct Decimal {
    units: i64,
    places: u8,
}

impl Decimal {
    /// Panics when there are more than 18 digits.
    pub fn new(units: i64, places: u8) -> Self {
        assert!(units.unsigned_abs() < 10u64.pow(18) && places <= 18, "a decimal has at most 18 digits");
        Self { units, places }
    }

    pub fn units(self) -> i64 {
        self.units
    }

    pub fn places(self) -> u8 {
        self.places
    }
}

/// 1.50 and 1.5 are one number.
impl PartialEq for Decimal {
    fn eq(&self, other: &Self) -> bool {
        let wide = |one: &Self, by: u8| i128::from(one.units) * 10i128.pow(u32::from(by));
        wide(self, other.places.saturating_sub(self.places)) == wide(other, self.places.saturating_sub(other.places))
    }
}

impl std::fmt::Display for Decimal {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (size, top) = (self.units.unsigned_abs(), 10u64.pow(u32::from(self.places)));
        write!(out, "{}{}", if self.units < 0 { "-" } else { "" }, size / top)?;
        if self.places > 0 { write!(out, ".{:0width$}", size % top, width = usize::from(self.places)) } else { Ok(()) }
    }
}

impl Pack for Decimal {
    fn shape() -> u64 {
        name_shape("decimal")
    }

    fn pack(&self, out: &mut Out) {
        self.units.pack(out);
        self.places.pack(out);
    }

    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {
        let (units, places) = (i64::unpack(from)?, u8::unpack(from)?);
        if units.unsigned_abs() >= 10u64.pow(18) || places > 18 {
            return Err(Wrong::Bytes("these nine bytes are not a `decimal`".into()));
        }
        Ok(Self { units, places })
    }
}
