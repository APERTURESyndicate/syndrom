import type { Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";

// One translation: text, parameters in braces and choices by a number or a word.

export type Mode = "plural" | "ordinal" | "select";

export type Piece =
  | { kind: "text"; text: string }
  // `format` as std/i18n reads it: the letter of the kind and its options; `units` have to be the same in every language.
  | { kind: "param"; name: string; type: ParamType; format: string; units: string[]; span: Span }
  | { kind: "choice"; name: string; mode: Mode; branches: Branch[]; span: Span };

export type Branch = { key: string; body: Piece[] };

// What a parameter has to be: `any` and `word` take everything that has a text.
export type ParamType = "any" | "number" | "date" | "bool" | "word";

const param = /^([\p{L}_][\p{L}\p{N}_]*)(?::(.+))?$/u;
const dateStyles = ["short", "medium", "long", "full"];
const timeStyles = ["short", "medium"];

type Format = Pick<Extract<Piece, { kind: "param" }>, "type" | "format" | "units">;

const digitsOf = (word: string | undefined): string | undefined => (word === undefined ? "-" : /^\d$/.test(word) ? word : undefined);
const styleOf = (word: string | undefined, known: string[], usual: string): string | undefined =>
  word === undefined ? usual.charAt(0) : known.includes(word) ? word.charAt(0) : undefined;

const formats: Record<string, { usage: string; read: (words: string[]) => Format | undefined }> = {
  plain: { usage: "plain", read: ([extra]) => (extra === undefined ? { type: "number", format: "p", units: [] } : undefined) },
  number: { usage: "`number` or `number 2`", read: ([word]) => withDigits("n", digitsOf(word), []) },
  percent: { usage: "`percent` or `percent 1`", read: ([word]) => withDigits("c", digitsOf(word), ["percent"]) },
  currency: {
    usage: "currency EUR",
    read: ([code = ""]) => (/^[A-Z]{3}$/.test(code) ? { type: "number", format: `m${code}`, units: [`currency ${code}`] } : undefined),
  },
  date: { usage: "`date` or `date long` (short, medium, long, full)", read: ([word]) => withStyles("d", [styleOf(word, dateStyles, "medium")], ["date"]) },
  time: { usage: "`time` or `time medium` (short, medium)", read: ([word]) => withStyles("t", [styleOf(word, timeStyles, "short")], ["time"]) },
  datetime: {
    usage: "`datetime` or `datetime long short`",
    read: ([date, time]) => withStyles("b", [styleOf(date, dateStyles, "medium"), styleOf(time, timeStyles, "short")], ["date", "time"]),
  },
};

function withDigits(letter: string, digits: string | undefined, units: string[]): Format | undefined {
  return digits === undefined ? undefined : { type: "number", format: letter + digits, units };
}

function withStyles(letter: string, styles: (string | undefined)[], units: string[]): Format | undefined {
  return styles.some((style) => style === undefined) ? undefined : { type: "date", format: letter + styles.join(""), units };
}

function formatOf(text: string, span: Span): Format {
  const [name = "", ...words] = text.trim().split(/\s+/);
  const known = formats[name];
  if (!known) fail("E7001", span, `there is no format \`${name}\`; there are: ${Object.keys(formats).join(", ")}`);
  const limit = name === "datetime" ? 2 : 1;
  const found = words.length <= limit ? known.read(words) : undefined;
  return found ?? fail("E7001", span, `\`${text}\` is an unknown format: write ${known.usage}`);
}

function paramOf(text: string, span: Span): Piece {
  const [, name, format] = param.exec(text) ?? [];
  if (name === undefined) {
    fail("E7001", span, `\`{${text}}\`: the braces hold only a parameter name and a format, like {name} or {price:currency EUR}; translations do not evaluate expressions, and a brace itself is \`{{\``);
  }
  const plain: Format = { type: "any", format: "a", units: [] };
  return { kind: "param", name, ...(format === undefined ? plain : formatOf(format, span)), span };
}

export function readTemplate(text: string, span: Span): Piece[] {
  if (/(?![\t\n])\p{Cc}/u.test(text)) fail("E7001", span, "the translation has a control character in it");
  const pieces: Piece[] = [];
  let plain = "";
  const flush = (): void => {
    if (plain !== "") pieces.push({ kind: "text", text: plain });
    plain = "";
  };
  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at);
    if ((char === "{" || char === "}") && text.charAt(at + 1) === char) at++;
    else if (char === "}") fail("E7001", span, "a lone `}` in a translation: write `}}`");
    else if (char === "{") {
      const end = text.indexOf("}", at);
      if (end < 0) fail("E7001", span, "`{` in a translation is not closed; a brace itself is written `{{`");
      flush();
      pieces.push(paramOf(text.slice(at + 1, end), span));
      at = end;
      continue;
    }
    plain += char;
  }
  flush();
  return pieces;
}

// Goes over everything inside, the branches too.
export function* piecesIn(pieces: Piece[]): Generator<Piece> {
  for (const piece of pieces) {
    yield piece;
    if (piece.kind === "choice") for (const { body } of piece.branches) yield* piecesIn(body);
  }
}

// Six bits per character, from "0" to "o", as `_decode` of the library reads them.
export function encode(value: number, width: number): string {
  if (value >= 64 ** width) throw new Error(`encode: ${value} does not fit into ${width}`);
  return Array.from({ length: width }, (_, at) => String.fromCharCode(48 + (Math.floor(value / 64 ** (width - 1 - at)) & 63))).join("");
}

export const sizeOf = (text: string): number => Buffer.byteLength(text);

// Turns a translation into the text that `_i18n_write` of std/i18n carries out; `params` are in the order of the message.
export function pack(pieces: Piece[], params: string[]): string {
  const numberOf = (name: string): string => encode(params.indexOf(name), 1);
  return pieces.map((piece) => {
    switch (piece.kind) {
      case "text":
        return piece.text;
      case "param":
        return `\u{1}${numberOf(piece.name)}${piece.format}`;
      case "choice": {
        const branches = piece.branches.map(({ key, body }) => {
          const inner = pack(body, params);
          return `${encode(sizeOf(key), 1)}${key}${encode(sizeOf(inner), 4)}${inner}`;
        });
        const mode = { plural: "c", ordinal: "o", select: "s" }[piece.mode];
        return `\u{2}${numberOf(piece.name)}${mode}${encode(branches.length, 1)}${branches.join("")}`;
      }
    }
  }).join("");
}
