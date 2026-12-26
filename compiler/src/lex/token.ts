import type { Span } from "../diag.ts";

// The reserved words of the language.
export const reservedWords: ReadonlySet<string> = new Set(
  (
    "use as main fn struct enum trait impl for in if elif else while loop break next pass ret fail recover on_fail " +
    "match defer unsafe extern test assert task await select on and or true false none unit raw yield"
  ).split(" "),
);

export type TokenKind =
  | "id"
  | "int"
  | "float"
  | "str"
  | "kw"
  | "op"
  | "directive"
  | "nl"
  | "indent"
  | "dedent"
  | "eof";

// `source` is the text as it is written, with its escapes, and `span` its first character.
export type StrPart = { kind: "text"; text: string; source: string; span: Span } | { kind: "expr"; tokens: Token[]; span: Span };

export type Token = {
  kind: TokenKind;
  text: string;
  span: Span;
  spaceBefore: boolean;
  value?: bigint;
  float?: number;
  // The suffix of a unit literal: `200_ms`, `64_mb`.
  unit?: string;
  parts?: StrPart[];
  isRaw?: boolean;
};

// `//? check gold`: a question to the inspector, not code.
// Expressions, types, blocks and strings go no deeper: whatever walks over them calls itself for every level.
export const mostDeep = 1000;

export type Inspect = { name: string; span: Span };

export const unitSuffixes: ReadonlyMap<string, { kind: "time" | "size"; scale: bigint }> = new Map([
  ["ns", { kind: "time", scale: 1n }],
  ["us", { kind: "time", scale: 1_000n }],
  ["ms", { kind: "time", scale: 1_000_000n }],
  ["s", { kind: "time", scale: 1_000_000_000n }],
  ["min", { kind: "time", scale: 60_000_000_000n }],
  ["h", { kind: "time", scale: 3_600_000_000_000n }],
  ["d", { kind: "time", scale: 86_400_000_000_000n }],
  ["kb", { kind: "size", scale: 1024n }],
  ["mb", { kind: "size", scale: 1024n ** 2n }],
  ["gb", { kind: "size", scale: 1024n ** 3n }],
]);
