// Numbers of std/core/_decimal and std/core/_fx while the program is built: `price(decimal) 19.99` keeps the digits of
// the source, `morale(Fx) 0.3` is the nearest step of 1/65536, and no float is made of either. They are counted here as
// the library counts them; self/sema/exact.synd does the same.

// `units` of an `Fx` are its steps and `places` are zero; those of a `decimal` have the point `places` digits from the right.
export type Exact = { kind: "fx" | "decimal"; units: bigint; places: number };

const mostPlaces = 18;
const top = 10n ** BigInt(mostPlaces);
const one = 65536n;
// An `Fx` counts its steps in 64 bits.
const mostSteps = 1n << 63n;

const tens = (power: number): bigint => 10n ** BigInt(power);
const sizeOf = (units: bigint): bigint => (units < 0n ? -units : units);
const signed = (isBelow: boolean, size: bigint): bigint => (isBelow ? -size : size);

// What an error says after the name of the type.
export const greatest = { fx: "the greatest one is 140737488355327.99998", decimal: "it has at most 18 digits" } as const;

const partsOf = (text: string): string[] => /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text.replaceAll("_", "")) ?? [];

// The number of a literal, or nothing when it does not fit. The sign is there only in data files and computed numbers.
export const exactOf = (kind: Exact["kind"], text: string): Exact | undefined => (kind === "fx" ? stepsOf(text) : digitsOf(text));

function digitsOf(text: string): Exact | undefined {
  const [, sign, whole = "0", part = "", power = "0"] = partsOf(text);
  let units = BigInt(whole + part);
  let places = part.length - Number(power);
  if (units === 0n) return { kind: "decimal", units, places: Math.min(Math.max(places, 0), mostPlaces) };
  while (places > 0 && units % 10n === 0n && (places > mostPlaces || units >= top)) {
    units /= 10n;
    places -= 1;
  }
  while (places < 0 && units < top) {
    units *= 10n;
    places += 1;
  }
  if (units >= top || places > mostPlaces) return undefined;
  return { kind: "decimal", units: signed(sign === "-", units), places };
}

// The nearest step, halves away from zero. Seventeen digits after the point say on which side of a half step it lies.
function stepsOf(text: string): Exact | undefined {
  const [, sign, whole = "0", part = "", power = "0"] = partsOf(text);
  const digits = (whole + part).replace(/^0+/, "");
  if (digits === "") return steps(0n);
  const before = digits.length - part.length + Number(power);
  if (before > 15) return undefined;
  const spread = before >= 0 ? digits.padEnd(before + 17, "0") : "0".repeat(Math.min(-before, 17)) + digits;
  const at = Math.max(before, 0);
  const ends = BigInt(`0${spread.slice(0, at)}`) * tens(17) + BigInt(spread.slice(at, at + 17).padEnd(17, "0"));
  return steps(signed(sign === "-", ((ends * 2n * one) / tens(17) + 1n) >> 1n));
}

const steps = (units: bigint): Exact | undefined => (units >= mostSteps || units < -mostSteps ? undefined : { kind: "fx", units, places: 0 });

export const negated = (value: Exact): Exact => ({ ...value, units: -value.units });

// The units of both with the same number of places.
function aligned(a: Exact, b: Exact): { x: bigint; y: bigint; places: number } {
  const places = Math.max(a.places, b.places);
  return { x: a.units * tens(places - a.places), y: b.units * tens(places - b.places), places };
}

// Below zero, zero or above it. Both are of one kind.
export function compareExact(a: Exact, b: Exact): number {
  const { x, y } = aligned(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// Nothing when the answer does not fit. The divisor is not zero.
export function calculateExact(op: "+" | "-" | "*" | "/" | "%", a: Exact, b: Exact): Exact | undefined {
  if (op === "-") return calculateExact("+", a, negated(b));
  return a.kind === "fx" ? steps(ofSteps(op, a.units, b.units)) : ofDigits(op, a, b);
}

function ofSteps(op: "+" | "*" | "/" | "%", a: bigint, b: bigint): bigint {
  if (op === "+") return a + b;
  if (op === "%") return a % b;
  const isBelow = a < 0n !== b < 0n;
  const [x, y] = [sizeOf(a), sizeOf(b)];
  return signed(isBelow, op === "*" ? (x * y + one / 2n) / one : nearest(x * one, y));
}

const nearest = (size: bigint, by: bigint): bigint => size / by + (size % by >= by - (size % by) ? 1n : 0n);

function ofDigits(op: "+" | "*" | "/" | "%", a: Exact, b: Exact): Exact | undefined {
  if (op === "*") return fitted(a.units * b.units, a.places + b.places);
  if (op === "/") return divided(a, b);
  const { x, y, places } = aligned(a, b);
  return fitted(op === "+" ? x + y : x % y, places);
}

// What does not fit is rounded off digit by digit, as in the library.
function fitted(units: bigint, places: number): Exact | undefined {
  let size = sizeOf(units);
  let left = places;
  let last = 0n;
  while (size >= top || left > mostPlaces) {
    last = size % 10n;
    size /= 10n;
    left -= 1;
  }
  if (last >= 5n) size += 1n;
  if (size === top) {
    size /= 10n;
    left -= 1;
  }
  return left < 0 ? undefined : { kind: "decimal", units: signed(units < 0n, size), places: left };
}

function divided(a: Exact, b: Exact): Exact | undefined {
  const by = sizeOf(b.units);
  let units = sizeOf(a.units) / by;
  let rest = sizeOf(a.units) % by;
  let places = a.places - b.places;
  while ((places < 0 || (rest !== 0n && places < mostPlaces)) && units < top / 10n) {
    units = units * 10n + (rest * 10n) / by;
    rest = (rest * 10n) % by;
    places += 1;
  }
  if (places < 0) return undefined;
  if (rest !== 0n && rest >= by - rest) units += 1n;
  return fitted(signed(a.units < 0n !== b.units < 0n, units), places);
}

// As `print` shows it.
export function showExact({ kind, units, places }: Exact): string {
  return kind === "fx" ? showSteps(units) : written(units < 0n, sizeOf(units), places);
}

function written(isBelow: boolean, size: bigint, places: number): string {
  const digits = String(size).padStart(places + 1, "0");
  const at = digits.length - places;
  return `${isBelow ? "-" : ""}${digits.slice(0, at)}${places > 0 ? `.${digits.slice(at)}` : ""}`;
}

// The shortest text that reads back as the same number: five digits after the point are always enough.
function showSteps(units: bigint): string {
  const size = sizeOf(units);
  const part = size % one;
  for (let count = 1; ; count++) {
    const digits = (part * tens(count) + one / 2n) / one;
    if (count === 5 || ((digits * 2n * one) / tens(count) + 1n) >> 1n === part) return written(units < 0n, (size / one) * tens(count) + digits, count);
  }
}
