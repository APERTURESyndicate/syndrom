// Writes std/core/_unicode.synd, the kinds of letters and the grapheme classes for std/text, std/_letters.synd, names
// and the canonical forms for it, and std/core/_categories.synd, the other general categories for std/regex.
// The data is that of the engine Bun runs on: bun tools/gen-unicode.ts

type Run = { first: number; count: number; tag: number };

// Six bits per character, from "0" to "o": every one of them stands for itself in a raw string.
function encode(value: number, width: number): string {
  let text = "";
  for (let at = width - 1; at >= 0; at--) text += String.fromCharCode(48 + (Math.floor(value / 64 ** at) & 63));
  return text;
}

function* codes(): Generator<[number, string]> {
  for (let code = 0; code < 0x110000; code++) {
    if (code < 0xd800 || code >= 0xe000) yield [code, String.fromCodePoint(code)];
  }
}

// Runs of characters that stand next to each other or one apart; the tag of a run is that step.
function kindRuns(kind: RegExp): Run[] {
  const runs: Run[] = [];
  let last = 0;
  for (const [code, char] of codes()) {
    if (!kind.test(char)) continue;
    const run = runs.at(-1);
    const gap = code - last;
    if (run && (run.count === 1 ? gap <= 2 : gap === run.tag)) {
      run.tag = gap;
      run.count++;
    } else runs.push({ first: code, count: 1, tag: 1 });
    last = code;
  }
  return runs;
}

const classes = { control: 1, extend: 2, spacing: 3, prepend: 4, joiner: 5, flag: 6, pictograph: 7, linker: 8, consonant: 9 };

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const isOne = (text: string): boolean => [...segmenter.segment(text)].length === 1;

// UAX #29, table 2: marks with a width that begin a grapheme of their own, and two vowels that do not.
const loose = new Set([
  0x102b, 0x102c, 0x1038, 0x1062, 0x1063, 0x1064, 0x1067, 0x1068, 0x1069, 0x106a, 0x106b, 0x106c, 0x106d, 0x1083, 0x1087,
  0x1088, 0x1089, 0x108a, 0x108b, 0x108c, 0x108f, 0x109a, 0x109b, 0x109c, 0x1a61, 0x1a63, 0x1a64, 0xaa7b, 0xaa7d, 0x11720,
  0x11721,
]);
const spacingVowels = new Set([0x0e33, 0x0eb3]);
// Signs that join two consonants, and the scripts they do it in (Indic_Conjunct_Break).
const linkers = [0x094d, 0x09cd, 0x0acd, 0x0b4d, 0x0c4d, 0x0d4d];
// Newer than the segmenter: the repha of Tulu-Tigalari.
const newPrepend = 0x113d1;

const isExtend = /^[\p{Grapheme_Extend}\p{Emoji_Modifier}]$/u;
const isSpacing = /^\p{Mc}$/u;
const isPictograph = /^\p{Extended_Pictographic}$/u;
const isFlag = /^\p{Regional_Indicator}$/u;
const isLetter = /^\p{Lo}$/u;

function classOf(code: number, char: string): number {
  const isHangul = (code >= 0x1100 && code < 0x1200) || (code >= 0xa960 && code < 0xa980) || (code >= 0xac00 && code < 0xd7fc);
  if (isHangul) return 0;
  if (code === 0x200d) return classes.joiner;
  if (linkers.includes(code)) return classes.linker;
  if (isExtend.test(char)) return classes.extend;
  if (spacingVowels.has(code) || (isSpacing.test(char) && !loose.has(code))) return classes.spacing;
  if (isFlag.test(char)) return classes.flag;
  if (isPictograph.test(char)) return classes.pictograph;
  if (code === newPrepend || isOne(`${char}a`)) return classes.prepend;
  if (!isOne(`${char}\u0301`)) return classes.control;
  const linker = linkers.find((sign) => sign >> 7 === code >> 7);
  if (linker !== undefined && isLetter.test(char) && isOne(`${char}${String.fromCodePoint(linker)}${char}`)) return classes.consonant;
  return 0;
}

const graphemes: Run[] = [];
for (const [code, char] of codes()) {
  const tag = classOf(code, char);
  if (tag === 0) continue;
  const run = graphemes.at(-1);
  if (run && run.tag === tag && run.first + run.count === code) run.count++;
  else graphemes.push({ first: code, count: 1, tag });
}

// The tag is the place in the list. The other letters are what \p{L} has besides these and the two cases; what no
// category has is not assigned.
const categories = "Lt Lm Mn Mc Me Nd Nl No Pc Pd Ps Pe Pi Pf Po Sm Sc Sk So Zs Zl Zp Cc Cf Co".split(" ");
const categoryTests = categories.map((name) => new RegExp(`^\\p{${name}}$`, "u"));

const kinds: Run[] = [];
for (const [code, char] of codes()) {
  const tag = categoryTests.findIndex((kind) => kind.test(char));
  if (tag < 0) continue;
  const run = kinds.at(-1);
  if (run && run.tag === tag && run.first + run.count === code) run.count++;
  else kinds.push({ first: code, count: 1, tag });
}

// The canonical forms (NFC). A character that falls apart does so in two steps at most: into itself, then into pairs.
const apart = (char: string): string => char.normalize("NFD");
const isHangul = (code: number): boolean => code >= 0xac00 && code <= 0xd7a3;
const signs: number[] = [];
const wholes: { code: number; parts: number[] }[] = [];
const below = "\u0334";
const above = "\u0345";
for (const [code, char] of codes()) {
  if (isHangul(code)) continue;
  const parts = [...apart(char)];
  if (parts.length > 1 || parts[0] !== char) wholes.push({ code, parts: parts.map((part) => part.codePointAt(0) ?? 0) });
  // A sign changes places with one of a lower class before it.
  else if (apart(char + below) !== char + below || apart(above + char) !== above + char || char === below || char === above) signs.push(code);
}
// Only the order of the classes matters, so a class is its number among them.
const orderOf = (a: number, b: number): number => {
  const [first, second] = [String.fromCodePoint(a), String.fromCodePoint(b)];
  if (apart(first + second) !== first + second) return 1;
  return apart(second + first) !== second + first ? -1 : 0;
};
const classHeads: number[] = [];
for (const sign of signs) {
  const at = classHeads.findIndex((head) => orderOf(head, sign) >= 0);
  const head = classHeads[at];
  if (head === undefined) classHeads.push(sign);
  else if (orderOf(head, sign) > 0) classHeads.splice(at, 0, sign);
}
const signRuns: Run[] = [];
for (const sign of signs) {
  const tag = classHeads.findIndex((head) => orderOf(head, sign) === 0) + 1;
  const run = signRuns.at(-1);
  if (run && run.tag === tag && run.first + run.count === sign) run.count++;
  else signRuns.push({ first: sign, count: 1, tag });
}
if (classHeads.length > 63) throw new Error("too many classes of signs");
const longest = Math.max(...wholes.map(({ parts }) => parts.length));
if (longest > 4) throw new Error(`a character falls into ${longest} parts`);
const wholeText = wholes.map(({ code, parts }) => [code, ...parts, 0, 0, 0].slice(0, 5).map((part) => encode(part, 4)).join("")).join("");
// Pairs that become one character, by the first of them and then by the second.
const pairs = wholes.flatMap(({ code }) => {
  const char = String.fromCodePoint(code);
  if (char.normalize("NFC") !== char) return [];
  const last = [...apart(char)].at(-1) ?? "";
  const first = apart(char).slice(0, -last.length).normalize("NFC");
  if ([...first].length !== 1) throw new Error(`no pair makes ${code.toString(16)}`);
  return [[first.codePointAt(0) ?? 0, last.codePointAt(0) ?? 0, code] as const];
});
pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
const pairText = pairs.map((pair) => pair.map((part) => encode(part, 4)).join("")).join("");

const pack = (runs: Run[]): string => runs.map(({ first, count, tag }) => encode(first, 4) + encode(count, 3) + encode(tag, 1)).join("");

const head = [
  "// Made by tools/gen-unicode.ts, do not edit. Six bits per character, counted from \"0\".",
  "// A run is its first character, how many there are and a tag: four, three and one characters.",
  "",
];
const lines = [
  ...head,
  "// Letters, capital and small ones; the tag is the step from one to the next.",
  `_LETTERS:const raw "${pack(kindRuns(/^\p{L}$/u))}"`,
  `_CAPITALS:const raw "${pack(kindRuns(/^\p{Lu}$/u))}"`,
  `_SMALLS:const raw "${pack(kindRuns(/^\p{Ll}$/u))}"`,
  "// Marks and dots that are passed over in search of the letter beside a sigma.",
  `_CASE_IGNORED:const raw "${pack(kindRuns(/^\p{Case_Ignorable}$/u))}"`,
  "",
  `// Grapheme classes: ${Object.entries(classes).map(([name, tag]) => `${tag} ${name}`).join(", ")}.`,
  `_GRAPHEMES:const raw "${pack(graphemes)}"`,
  "",
];
await Bun.write(new URL("../std/core/_unicode.synd", import.meta.url), lines.join("\n"));
const nameLines = [
  ...head,
  "// Characters that a name may begin with and those that may follow; the tag is a step again.",
  `_NAME_STARTS:const raw "${pack(kindRuns(/^\p{XID_Start}$/u))}"`,
  `_NAME_PARTS:const raw "${pack(kindRuns(/^\p{XID_Continue}$/u))}"`,
  "",
  "// Signs that stand on a letter; the tag is the place of their class, by which they are put in order.",
  `_SIGNS:const raw "${pack(signRuns)}"`,
  "// Characters that fall apart: the character and up to four parts, 0 for none; four characters each.",
  `_WHOLES:const raw "${wholeText}"`,
  "// Pairs that become one: the first, the second and what they make; four characters each.",
  `_PAIRS:const raw "${pairText}"`,
  "",
];
await Bun.write(new URL("../std/_letters.synd", import.meta.url), nameLines.join("\n"));
const categoryLines = [
  ...head,
  "// The names of the general categories; the tag of a run is the place of its name.",
  `_CATEGORY_NAMES:const "${categories.join(" ")}"`,
  `_CATEGORIES:const raw "${pack(kinds)}"`,
  "",
];
await Bun.write(new URL("../std/core/_categories.synd", import.meta.url), categoryLines.join("\n"));
