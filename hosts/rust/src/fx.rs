use std::fmt;
use std::ops::{Add, Div, Mul, Neg, Sub};
use std::str::FromStr;

/// An exact number with a fraction: it counts steps of 1/65536, and every machine gives the same answer to the last bit.
/// What falls between two steps goes to the nearest one, halves away from zero; what is too great stays the greatest. It
/// is the same as `Fx` in Syndrom.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Fx(i64);

const ONE: i128 = 65536;

impl Fx {
    pub const MIN: Fx = Fx(i64::MIN);
    pub const MAX: Fx = Fx(i64::MAX);

    /// The number that has so many steps of 1/65536.
    pub const fn from_bits(bits: i64) -> Self {
        Fx(bits)
    }

    pub const fn to_bits(self) -> i64 {
        self.0
    }

    fn fitted(steps: i128) -> Self {
        Fx(steps.clamp(i64::MIN as i128, i64::MAX as i128) as i64)
    }

    /// The nearest `Fx`, for numbers that come from outside. Rules never see the `f64` itself.
    pub fn from_f64(value: f64) -> Self {
        Fx((value * 65536.0).round() as i64)
    }

    pub fn to_f64(self) -> f64 {
        self.0 as f64 / 65536.0
    }

    /// The whole number below.
    pub const fn floor(self) -> i64 {
        self.0 >> 16
    }

    /// The nearest whole number, halves away from zero.
    pub fn round(self) -> i64 {
        divided(self.0 as i128, ONE) as i64
    }

    /// Nothing when it is divided by zero.
    pub fn checked_div(self, other: Fx) -> Option<Self> {
        (other.0 != 0).then(|| Fx::fitted(divided(self.0 as i128 * ONE, other.0 as i128)))
    }
}

/// To the nearest whole number, halves away from zero.
fn divided(a: i128, b: i128) -> i128 {
    let (size, by) = (a.unsigned_abs(), b.unsigned_abs());
    let (whole, rest) = (size / by, size % by);
    let whole = if rest >= by - rest { whole + 1 } else { whole } as i128;
    if (a < 0) != (b < 0) { -whole } else { whole }
}

impl From<i32> for Fx {
    fn from(value: i32) -> Self {
        Fx((value as i64) << 16)
    }
}

impl Add for Fx {
    type Output = Fx;
    fn add(self, other: Fx) -> Fx {
        Fx(self.0.saturating_add(other.0))
    }
}

impl Sub for Fx {
    type Output = Fx;
    fn sub(self, other: Fx) -> Fx {
        Fx(self.0.saturating_sub(other.0))
    }
}

impl Mul for Fx {
    type Output = Fx;
    fn mul(self, other: Fx) -> Fx {
        Fx::fitted(divided(self.0 as i128 * other.0 as i128, ONE))
    }
}

impl Div for Fx {
    type Output = Fx;
    /// Panics when it is divided by zero, as whole numbers do.
    fn div(self, other: Fx) -> Fx {
        self.checked_div(other).expect("division by zero")
    }
}

impl Neg for Fx {
    type Output = Fx;
    fn neg(self) -> Fx {
        Fx(0i64.saturating_sub(self.0))
    }
}

/// The digits after the point as one number, rounded where they end.
fn digits(part: u64, count: u32) -> u64 {
    let (mut made, mut rest) = (0, part);
    for _ in 0..count {
        rest *= 10;
        made = made * 10 + (rest >> 16);
        rest &= 65535;
    }
    made + u64::from(rest >= 32768)
}

/// The shortest text that reads back as the same number.
impl fmt::Display for Fx {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        let size = self.0.unsigned_abs();
        let part = size & 65535;
        let (mut count, mut top) = (1, 10u64);
        while count < 5 && ((digits(part, count) << 17) / top + 1) >> 1 != part {
            count += 1;
            top *= 10;
        }
        let (mut whole, mut shown) = (size >> 16, digits(part, count));
        if shown == top {
            whole += 1;
            shown = 0;
        }
        let sign = if self.0 < 0 && (whole != 0 || shown != 0) { "-" } else { "" };
        write!(out, "{sign}{whole}.{shown:0width$}", width = count as usize)
    }
}

/// `1.25`: digits with a point and a sign, without an exponent.
impl FromStr for Fx {
    type Err = crate::Wrong;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let wrong = || crate::Wrong::Bytes(format!("`{text}` is not an Fx"));
        let bare = text.strip_prefix(['-', '+']).unwrap_or(text);
        let (whole, part) = bare.split_once('.').unwrap_or((bare, "0"));
        if whole.is_empty() || part.is_empty() || !(whole.to_owned() + part).bytes().all(|sign| sign.is_ascii_digit()) {
            return Err(wrong());
        }
        // Seventeen digits say on which side of a half step the number lies.
        let kept: String = part.chars().chain("00000000000000000".chars()).take(17).collect();
        let whole: i128 = whole.parse().map_err(|_| wrong())?;
        if whole > 1 << 47 {
            return Err(wrong());
        }
        let parts: i128 = kept.parse().map_err(|_| wrong())?;
        let steps = whole * ONE + ((parts << 17) / 100_000_000_000_000_000 + 1 >> 1);
        let signed = if text.starts_with('-') { -steps } else { steps };
        i64::try_from(signed).map(Fx).map_err(|_| wrong())
    }
}
