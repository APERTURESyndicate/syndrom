// What `synd debug …` of the compiler in `self/` answers about files, given by the compiler in TypeScript.
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import type { Token } from "../compiler/src/lex/token.ts";
import { parseProgram } from "../compiler/src/parse/parser.ts";
import { readSource } from "../compiler/src/source.ts";

type Place = { line: number; col: number; len: number };
const place = ({ line, col, len }: Place): string => `${line}:${col}:${len}`;
const quoted = (text: string): string => JSON.stringify(text);

// As Syndrom writes a float.
const floatText = (value: number): string => (/^-?\d+$/.test(String(value)) ? `${value}.0` : String(value).replace("e+", "e"));

function tokenLines(token: Token, depth: number): string[] {
  const pad = "  ".repeat(depth);
  const head = `${pad}${token.kind} ${place(token.span)} ${token.spaceBefore ? "s" : "-"}`;
  if (token.kind === "int") return [`${head} ${token.value}${token.unit ?? ""}`];
  if (token.kind === "float") return [`${head} ${floatText(token.float ?? 0)}`];
  if (token.kind !== "str") return [`${head} ${quoted(token.text)}`];
  const parts = (token.parts ?? []).flatMap((part) =>
    part.kind === "text"
      ? [`${pad}  text ${place(part.span)} ${quoted(part.text)} ${quoted(part.source)}`]
      : [`${pad}  code ${place(part.span)}`, ...part.tokens.flatMap((one) => tokenLines(one, depth + 2))],
  );
  return [`${head} ${quoted(token.text)} ${token.isRaw ?? false}`, ...parts];
}

// A tree as lines `items.3.body.0.kind = "ret"`. What is absent, false or empty is left out.
function leaves(value: unknown, path = ""): string[] {
  if (value === undefined || value === null || value === false) return [];
  if (Array.isArray(value)) return value.flatMap((one, at) => leaves(one, `${path}.${at}`));
  if (typeof value !== "object") return [`${path} = ${typeof value === "string" ? quoted(value) : value}`];
  return Object.keys(value).sort().flatMap((key) => leaves((value as Tree)[key], `${path}.${key}`));
}

type Tree = Record<string, unknown>;
const isTree = (value: unknown): value is Tree => typeof value === "object" && value !== null && !Array.isArray(value);

// The tree in TypeScript: places as text, tokens of a line as their count, a failed reading as its mistake.
function tidyTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidyTree);
  if (value instanceof DiagError) return value.diags.map(({ code, span, message }) => ({ code, message, span: place(span) }))[0];
  if (value instanceof Set) return [...value];
  if (!isTree(value)) return value;
  if ("col" in value) return place(value as Place);
  const { file: _, tokens, inspects: __, ...rest } = value;
  if (Array.isArray(tokens)) rest.size = tokens.length;
  return Object.fromEntries(Object.entries(rest).map(([key, one]) => [key, tidyTree(one)]));
}

const assigns: Record<string, string> = { Set: "=", Add: "+=", Sub: "-=", Mul: "*=", Div: "/=", Rem: "%=" };
const operators: Record<string, string> = {
  Neg: "-", Not: "!", Add: "+", Sub: "-", Mul: "*", Div: "/", Rem: "%", Eq: "==", Ne: "!=", Lt: "<", Gt: ">", Le: "<=", Ge: ">=",
  Has: "has", HasNot: "!has", In: "in", InNot: "!in", Starts: "starts", Ends: "ends", Matches: "matches", And: "and", Or: "or",
};
const renamed: Record<string, string> = { gives: "ret", otherwise: "else", contract: "trait", job: "task", suffix: "unit", start: "main", startSpan: "mainSpan" };
const snake = (name: string): string => name.replace(/(?!^)[A-Z]/g, (letter) => `_${letter}`).toLowerCase();

// The tree in Syndrom, as `:json` writes it, in the shape of the one in TypeScript.
function fromSelf(text: string): unknown {
  // JSON.parse would round the big ones.
  const tree = JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|(?<![\d.])-?\d{16,}(?![\d.eE])/g, (one) => (one.startsWith('"') ? one : `"#${one}"`))) as Tree;
  const big = (value: unknown): bigint => BigInt(String(value).replace("#", ""));
  const bodies = new Map((tree.bodies as { token: number; body: unknown }[]).map(({ token, body }) => [token, body]));
  const branches = new Map((tree.arms as { token: number; arms: unknown }[]).map(({ token, arms }) => [token, arms]));
  const variant = (value: unknown): Tree => {
    if (typeof value === "string") return { kind: snake(value) };
    const [[name, fields] = ["?", {}]] = Object.entries(value as Tree);
    const made = convert(fields) as Tree;
    return { kind: snake(name), ...made };
  };
  const isVariant = (value: Tree): boolean => Object.keys(value).length === 1 && /^[A-Z]/.test(Object.keys(value)[0] ?? "");
  const convert = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(convert);
    if (typeof value === "string" && /^#-?\d{16,}$/.test(value)) return big(value);
    if (!isTree(value)) return value;
    if ("col" in value) return place(value as Place);
    if ("high" in value) return (big(value.high) << 64n) + BigInt.asUintN(64, big(value.low));
    if ("side" in value && "digits" in value) {
      const { text, side, width, isGrouped, digits, base } = value;
      return { text, isGrouped, side: side || undefined, width: width || undefined, digits: Number(digits) < 0 ? undefined : digits, base: base || undefined };
    }
    if ("Fine" in value) return { ok: convert((value.Fine as Tree).expr) };
    if ("Wrong" in value) return { error: convert((value.Wrong as Tree).diag) };
    if ("Text" in value) return convert(value.Text);
    if ("Code" in value && isTree(value.Code) && "expr" in value.Code) return convert(value.Code);
    if ("Code" in value) return convert(bodies.get((value.Code as { token: number }).token));
    if (isVariant(value) && "Value" in value && isTree(value.Value) && "expr" in value.Value) return convert(value.Value.expr);
    if (isVariant(value)) return variant(value);
    const made: Tree = {};
    for (const [key, one] of Object.entries(value)) {
      if (key === "it" || key === "tail" || (key === "block" && isTree(one))) Object.assign(made, convert(one));
      else if (key === "kind") Object.assign(made, variant(one));
      else if (key === "op") made.op = ("target" in value ? assigns : operators)[String(one)];
      else if (key === "from" && "children" in value) made.size = Number(value.to) - Number(one);
      else if (key === "to" && "children" in value) continue;
      else if (key === "isFlag") made.kind = one ? "flag" : "arg";
      // Only an argument of `dbg` keeps its text.
      else if (key === "text" && one === "" && "tag" in value) continue;
      // The TypeScript tree says these only when they are so.
      else if ((key === "isSure" || key === "isOpen") && one === false) continue;
      else if (key !== "isGrouped") made[renamed[key] ?? key] = convert(one);
    }
    if ("isUi" in value) made.kind = "fn";
    if ("either" in value) {
      const { either, ...pattern } = made;
      const parts = either as unknown[];
      if (parts.length > 0) return { ...pattern, kind: "either", patterns: parts };
      return { ...pattern, kind: value.expr === null ? "wild" : "expr" };
    }
    if ("subject" in value && "token" in value) {
      made.arms = convert(branches.get(value.token as number));
      delete made.token;
    }
    const seq = isTree(value.kind) && isTree(value.kind.Seq) ? value.kind.Seq : undefined;
    if (seq) made.isGrouped = (seq.head as Tree).isGrouped;
    return made;
  };
  const { bodies: _, arms: __, ...rest } = tree;
  return convert(rest);
}

// The answer of the compiler in Syndrom as lines that `answers` below would give.
export function readSelf(what: string, text: string): string {
  return what === "ast" && text.startsWith("{") ? leaves(fromSelf(text)).map((line) => `${line}\n`).join("") : text;
}

const answers: Record<string, (path: string) => string[]> = {
  ast(path) {
    const { tokens, inspects } = lexFile(path, readSource(path));
    return leaves(tidyTree(parseProgram(path, tokens, inspects)));
  },
  tokens(path) {
    const { tokens, inspects } = lexFile(path, readSource(path));
    return [...tokens.flatMap((token) => tokenLines(token, 0)), ...inspects.map(({ span, name }) => `inspect ${place(span)} ${quoted(name)}`)];
  },
};

export function dump(what: string, path: string): string {
  const answer = answers[what];
  if (!answer) throw new Error(`self-dump: ${what}?`);
  try {
    return answer(path).map((line) => `${line}\n`).join("");
  } catch (error) {
    if (!(error instanceof DiagError)) throw error;
    return error.diags.map((diag) => `${renderDiag(diag)}\n`).join("");
  }
}
