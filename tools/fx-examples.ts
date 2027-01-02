import { writeFileSync } from "node:fs";
import { join } from "node:path";

// The examples by which any implementation of `Fx` is checked: std/core/_fx.synd, hosts/rust and whatever a game has.
// Everything here is worked out with whole numbers of any length, straight from the definitions.
// bun tools/fx-examples.ts writes conformance/std/fx-examples.txt.

const one = 1n << 16n;
const greatest = (1n << 63n) - 1n;
const least = -(1n << 63n);

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const fit = (x: bigint): bigint => (x > greatest ? greatest : x < least ? least : x);

// Halves away from zero.
function divided(a: bigint, b: bigint): bigint {
  const size = (2n * abs(a) + abs(b)) / (2n * abs(b));
  return a < 0n !== b < 0n ? -size : size;
}

function root(n: bigint): bigint {
  let low = 0n;
  let high = 1n << 65n;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (middle * middle <= n) low = middle;
    else high = middle;
  }
  return n - low * low > low ? low + 1n : low;
}

// sin and atan as series, with 200 bits after the point.
const deep = 200n;
const unit = 1n << deep;
const times = (a: bigint, b: bigint): bigint => (a * b) >> deep;

function atanOf(x: bigint): bigint {
  // atan x = 2 atan (x / (1 + sqrt(1 + x²))): a small number needs few steps.
  if (x > unit / 8n) {
    const length = root4(unit * unit + x * x);
    return 2n * atanOf((x << deep) / (unit + length));
  }
  let sum = 0n;
  let power = x;
  for (let n = 1n; power !== 0n; n += 2n) {
    sum += (n % 4n === 1n ? power : -power) / n;
    power = times(power, times(x, x));
  }
  return sum;
}

function root4(n: bigint): bigint {
  let guess = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const next = (guess + n / guess) / 2n;
    if (next >= guess) return guess;
    guess = next;
  }
}

const halfTurn = 4n * atanOf(unit);

function sinOf(x: bigint): bigint {
  let sum = 0n;
  let term = x;
  for (let n = 1n; term !== 0n; n += 2n) {
    sum += term;
    term = -times(times(term, x), x) / ((n + 1n) * (n + 2n));
  }
  return sum;
}

const to32 = (x: bigint): bigint => (x + (1n << (deep - 33n))) >> (deep - 32n);
const sines = Array.from({ length: 65 }, (_, at) => to32(sinOf((halfTurn * BigInt(at)) / 128n)));
const arcs = Array.from({ length: 65 }, (_, at) => to32(atanOf((unit * BigInt(at)) / 64n)));
const turnSize = (unit << 112n) / (2n * halfTurn);
const near = (x: bigint): bigint => divided(x, one);

// The part of a turn in 2^-64, by the two halves of 2^112 / 2π; the sine is taken from the table and brought nearer with
// the first three terms of its series.
function wave(turn: bigint): bigint {
  const whole = BigInt.asUintN(64, turn);
  const quarter = whole >> 62n;
  let place = whole & ((1n << 62n) - 1n);
  if (quarter % 2n === 1n) place = (1n << 62n) - place;
  const at = Number(place >> 56n);
  let size = 1n << 32n;
  if (at < 64) {
    const step = (((place >> 24n) & 0xffffffffn) * to32(halfTurn / 128n)) >> 32n;
    const square = (step * step) >> 32n;
    const cube = (square * step) >> 32n;
    const [sine = 0n, cosine = 0n] = [sines[at], sines[64 - at]];
    size = sine - ((sine * (square >> 1n)) >> 32n) + ((cosine * (step - cube / 6n)) >> 32n);
  }
  return near(quarter >= 2n ? -size : size);
}

function turnOf(x: bigint): bigint {
  const low = turnSize & ((1n << 64n) - 1n);
  const turn = abs(x) * (turnSize >> 64n) + ((abs(x) * low) >> 64n);
  return x < 0n ? -turn : turn;
}

function atan2(y: bigint, x: bigint): bigint {
  let [less, more] = abs(y) < abs(x) ? [abs(y), abs(x)] : [abs(x), abs(y)];
  if (more === 0n) return 0n;
  while (more >= 1n << 32n) {
    less >>= 1n;
    more >>= 1n;
  }
  const ratio = (less << 32n) / more;
  const at = (ratio + (1n << 25n)) >> 26n;
  const step = ((ratio - (at << 26n)) << 32n) / ((1n << 32n) + ((ratio * at) >> 6n));
  const cube = (((step * step) >> 32n) * step) >> 32n;
  let angle = (arcs[Number(at)] ?? 0n) + step - cube / 3n;
  if (abs(y) > abs(x)) angle = to32(halfTurn / 2n) - angle;
  if (x < 0n) angle = to32(halfTurn) - angle;
  return near(y < 0n ? -angle : angle);
}

function read(text: string): bigint | undefined {
  const [, sign, whole = "", part = "", power = "0"] = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text) ?? [];
  if (whole === "") return undefined;
  const more = BigInt(Number(power) - part.length);
  const digits = BigInt(whole + part) * one * (sign === "-" ? -1n : 1n);
  const made = more >= 0n ? digits * 10n ** more : divided(digits, 10n ** -more);
  return made === fit(made) ? made : undefined;
}

// `count` digits after the point, halves away from zero.
function fixed(x: bigint, count: number): string {
  const size = divided(abs(x) * 10n ** BigInt(count), one);
  const digits = size.toString().padStart(count + 1, "0");
  const sign = x < 0n && size !== 0n ? "-" : "";
  return count === 0 ? `${sign}${digits}` : `${sign}${digits.slice(0, -count)}.${digits.slice(-count)}`;
}

function shown(x: bigint): string {
  for (let count = 1; count < 5; count += 1) if (read(fixed(x, count)) === x) return fixed(x, count);
  return fixed(x, 5);
}

const floor = (x: bigint): bigint => (x >> 16n) << 16n;
const two: [string, (a: bigint, b: bigint) => bigint | undefined][] = [
  ["add", (a, b) => fit(a + b)],
  ["sub", (a, b) => fit(a - b)],
  ["mul", (a, b) => fit(divided(a * b, one))],
  ["div", (a, b) => (b === 0n ? undefined : fit(divided(a * one, b)))],
  ["rem", (a, b) => (b === 0n ? undefined : a % b)],
  ["hypot", (a, b) => fit(root(a * a + b * b))],
  ["atan2", (a, b) => atan2(a, b)],
];
const alone: [string, (a: bigint) => bigint | undefined][] = [
  ["neg", (a) => fit(-a)],
  ["abs", (a) => fit(abs(a))],
  ["floor", floor],
  ["ceil", (a) => fit(-floor(-a))],
  ["round", (a) => fit(divided(a, one) * one)],
  ["sqrt", (a) => (a < 0n ? undefined : root(a * one))],
  ["sin", (a) => wave(turnOf(a))],
  ["cos", (a) => wave(turnOf(a) + (1n << 62n))],
];

// The same numbers every time.
function* chance(): Generator<bigint, never> {
  let state = 0x9e3779b97f4a7c15n;
  for (;;) {
    state = BigInt.asUintN(64, state * 6364136223846793005n + 1442695040888963407n);
    yield state >> 8n;
  }
}

export function examples(): string {
  const lines = [
    "# Examples for any implementation of Fx. A number is written as the count of its steps, 1/65536 each: 32768 is 0.5.",
    "# The name of the operation, what it gets and what it gives. bun tools/fx-examples.ts writes this file.",
  ];
  const edges = [0n, 1n, -1n, 32767n, 32768n, -32768n, 32769n, one, -one, 98304n, -98304n, 19661n, 205887n, 102944n, -411775n, 7n * one, -3n * one, 2147483647n, -2147483648n, 6553600000n, -8095334400123n, 1n << 47n, (1n << 47n) - 1n, greatest, greatest - 65534n, least, least + 1n];
  const random = chance();
  const some = (bits: bigint): bigint => {
    const size = BigInt.asUintN(Number(bits), random.next().value);
    return random.next().value % 2n === 0n ? size : -size;
  };
  for (const [name, work] of two) {
    const pairs = edges.flatMap((a, at) => [1, 3, 8, 14, 21].map((step): [bigint, bigint] => [a, edges[(at * step + step) % edges.length] ?? 0n]));
    for (const a of [18n, 22n, 31n, 40n, 50n, 56n]) for (const b of [12n, 18n, 30n, 47n]) pairs.push([some(a), some(b)], [some(b), some(a)]);
    const seen = new Set<string>();
    for (const [a, b] of pairs) {
      const answer = work(a, b);
      const line = `${name} ${a} ${b} ${answer}`;
      if (answer !== undefined && !seen.has(line)) lines.push(line);
      seen.add(line);
    }
  }
  for (const [name, work] of alone) {
    for (const a of [...edges, ...[16n, 18n, 19n, 20n, 22n, 26n, 30n, 34n, 40n, 50n, 56n].flatMap((bits) => [some(bits), some(bits)])]) {
      const answer = work(a);
      if (answer !== undefined) lines.push(`${name} ${a} ${answer}`);
    }
  }
  const texts = "0 1 -1 0.5 0.1 0.3 3.14159 0.00001 0.0000076293945312 0.00000762939453125 -0.00000762939453125 1e-3 2.5e3 1e14 123456.789 -0.99999999 140737488355327.99998 -140737488355328 000123.4500 0.33333333333333333333333333".split(" ");
  for (const text of texts) lines.push(`read ${text} ${read(text)}`);
  for (const a of [...edges, ...[12n, 16n, 20n, 24n, 30n, 40n, 50n].flatMap((bits) => [some(bits), some(bits), some(bits)])]) lines.push(`show ${a} ${shown(a)}`);
  for (const count of [0, 1, 2, 3, 5, 8]) for (const a of [0n, 1n, 32768n, -32768n, 65535n, 205887n, -8192n, 9830n, greatest]) lines.push(`fixed ${a} ${count} ${fixed(a, count)}`);
  return `${lines.join("\n")}\n`;
}

// How far the tables and the series are from the real sine: for a look by hand.
export const tables = { sines, arcs, turnSize, halfTurn: to32(halfTurn), rightAngle: to32(halfTurn / 2n), step: to32(halfTurn / 128n) };

if (import.meta.main) {
  const file = join(import.meta.dir, "../conformance/std/fx-examples.txt");
  writeFileSync(file, examples());
  console.log(`${file}: ${examples().split("\n").length - 3} examples`);
}
