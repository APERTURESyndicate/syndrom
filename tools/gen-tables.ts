// Writes std/core/_tables.synd: powers of ten for floats and the letter cases of Unicode.
// Run after a change of the encoding: bun tools/gen-tables.ts

// Six bits per character, from "0" to "o": every one of them stands for itself in a raw string.
function encode(value: bigint, width: number): string {
  let text = "";
  for (let at = width - 1; at >= 0; at--) text += String.fromCharCode(48 + Number((value >> BigInt(6 * at)) & 63n));
  return text;
}

// The first 128 bits of 10^k, rounded down.
function powerOf(k: number): bigint {
  const size = (value: bigint): number => value.toString(2).length;
  if (k >= 0) {
    const value = 10n ** BigInt(k);
    const shift = size(value) - 128;
    return shift > 0 ? value >> BigInt(shift) : value << BigInt(-shift);
  }
  const value = 10n ** BigInt(-k);
  const quotient = (1n << BigInt(size(value) + 128)) / value;
  return quotient >> BigInt(size(quotient) - 128);
}

let powers = "";
for (let k = -342; k <= 324; k++) powers += encode(powerOf(k), 22);

type Change = (char: string) => string;

// Runs of letters whose other case lies at the same distance: first, last, step (1 or 2), distance.
function simpleCases(change: Change): { runs: string; special: string } {
  type Run = { first: number; last: number; step: number; delta: number };
  const runs: Run[] = [];
  let special = "";
  for (let code = 128; code < 0x110000; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const from = String.fromCodePoint(code);
    const to = [...change(from)];
    if (to.length === 1 && to[0] === from) continue;
    if (to.length > 1) {
      const codes = [...to, "\0", "\0"].slice(0, 3).map((char) => BigInt(char.codePointAt(0) ?? 0));
      special += [BigInt(code), ...codes].map((value) => encode(value, 4)).join("");
      continue;
    }
    const delta = (to[0]?.codePointAt(0) ?? 0) - code;
    const run = runs.at(-1);
    const gap = run ? code - run.last : 0;
    if (run && run.delta === delta && (run.first === run.last ? gap <= 2 : gap === run.step)) {
      run.step = gap;
      run.last = code;
    } else runs.push({ first: code, last: code, step: 1, delta });
  }
  const text = runs
    .map(({ first, last, step, delta }) => [first, last, step, delta + (1 << 23)].map((value) => encode(BigInt(value), 4)).join(""))
    .join("");
  return { runs: text, special };
}

const upper = simpleCases((char) => char.toUpperCase());
const lower = simpleCases((char) => char.toLowerCase());

const lines = [
  "// Made by tools/gen-tables.ts, do not edit. Six bits per character, counted from \"0\".",
  "",
  "// The first 128 bits of 10^k for k from -342 to 324, 22 characters each.",
  `_POWERS:const raw "${powers}"`,
  "",
  "// Letters with another case: first, last, step, distance + 2^23; four characters each.",
  `_UPPER:const raw "${upper.runs}"`,
  `_LOWER:const raw "${lower.runs}"`,
  "",
  "// Letters whose other case is several letters: the letter and up to three others, 0 for none.",
  `_UPPER_LONG:const raw "${upper.special}"`,
  `_LOWER_LONG:const raw "${lower.special}"`,
  "",
];
await Bun.write(`${import.meta.dir}/../std/core/_tables.synd`, lines.join("\n"));
console.log({ powers: powers.length, upper: upper.runs.length / 16, lower: lower.runs.length / 16, upperLong: upper.special.length / 16, lowerLong: lower.special.length / 16 });
