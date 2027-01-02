import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { reservedWords } from "../lex/token.ts";
import type { System } from "../system.ts";
import { awaited } from "./child.ts";
import { findToolchain } from "./toolchain.ts";

// `synd bind`: a module of `extern "c"` for a C library by its header. clang reads the header; what is in the file is
// taken from its tree and its macros. self/driver/bind.synd writes the same.

export type BindOptions = {
  header: string;
  library: string;
  out: string;
  system: System;
  includes: string[];
  defines: string[];
  prefix: string;
  force: boolean;
};

export type Bound = { text: string; lines: string[] };

// ---- clang ----

type Node = { [key: string]: unknown; id?: string; kind?: string; name?: string; inner?: Node[] };

async function clang(args: string[], system: System): Promise<Buffer> {
  const { clang: exe } = findToolchain(system.family);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "SDKROOT"));
  const child = awaited(Bun.spawn([exe, ...args], { env, stdout: "pipe", stderr: "pipe" }));
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
  const more = process.platform === "darwin" && !macHeaders() ? "; `xcode-select --install` brings the headers of macOS itself" : "";
  const advice = stderr.includes("file not found") ? `\nthe folder where that file lies is given by --include <folder>${more}` : "";
  if (code !== 0) throw new Error(`clang could not read the header:\n${stderr.trimEnd().replaceAll("\r\n", "\n").replace(/^/gm, "  ")}${advice}`);
  return Buffer.from(stdout);
}

// Where Apple puts the headers of macOS: with its command line tools, or inside of Xcode. clang of LLVM does not look there
// by itself.
const macHeaders = (): string | undefined =>
  ["/Library/Developer/CommandLineTools", "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer"]
    .map((folder) => `${folder}/SDKs/MacOSX.sdk`)
    .find((path) => existsSync(path));

const sdkOf = ({ family }: System): string[] => {
  const path = family === "macos" ? macHeaders() : undefined;
  return path ? ["-isysroot", path] : [];
};

const common = ({ system, includes, defines }: BindOptions): string[] => [
  "-w",
  "-fno-color-diagnostics",
  `--target=${system.triple}`,
  "-x",
  "c",
  ...sdkOf(system),
  ...includes.map((dir) => `-I${dir}`),
  ...defines.map((one) => `-D${one}`),
];

const utf8 = new TextDecoder("utf-8", { fatal: true });

// A line that is not UTF-8 says nothing.
function linesOf(bytes: Buffer): string[] {
  const lines: string[] = [];
  for (let from = 0; from <= bytes.length; ) {
    let to = bytes.indexOf(10, from);
    if (to < 0) to = bytes.length;
    const end = to > from && bytes[to - 1] === 13 ? to - 1 : to;
    try {
      lines.push(utf8.decode(bytes.subarray(from, end)));
    } catch {
      lines.push("");
    }
    from = to + 1;
  }
  return lines;
}

// ---- Which files are those of the library ----

const slashed = (path: string): string => resolve(path).replaceAll("\\", "/");
const folded = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

class Own {
  private readonly folder: string;
  private readonly known = new Map<string, boolean>();

  constructor(header: string) {
    this.folder = folded(`${slashed(dirname(header))}/`);
  }

  has(file: string): boolean {
    let is = this.known.get(file);
    if (is === undefined) {
      is = file !== "" && !file.startsWith("<") && folded(slashed(file)).startsWith(this.folder);
      this.known.set(file, is);
    }
    return is;
  }
}

// ---- Macros ----

type Macro = { name: string; body: string; hasArgs: boolean; isOwn: boolean };

// The text of `-E -dD`: the macros where they are defined, and line markers that name the files.
function readMacros(lines: string[], own: Own): Map<string, Macro> {
  const macros = new Map<string, Macro>();
  let isOwn = false;
  for (const line of lines) {
    if (line.startsWith("# ")) {
      const marker = /^# \d+ "((?:[^"\\]|\\.)*)"/.exec(line);
      if (marker) isOwn = own.has((marker[1] ?? "").replace(/\\(.)/g, "$1"));
    } else if (line.startsWith("#define ")) {
      const found = /^#define ([A-Za-z_][A-Za-z0-9_]*)(\()?/.exec(line);
      if (!found) continue;
      const name = found[1] ?? "";
      macros.delete(name);
      macros.set(name, { name, body: line.slice(found[0].length).trim(), hasArgs: found[2] !== undefined, isOwn });
    } else if (line.startsWith("#undef ")) macros.delete(line.slice(7).trim());
  }
  return macros;
}

// A whole number as a sign and a size: from -2^63 to 2^64 - 1.
type Whole = { isNegative: boolean; size: bigint; isUnsigned: boolean };
type Value = { kind: "int"; value: Whole } | { kind: "float"; text: string } | { kind: "str"; bytes: number[] };

type Tok = { kind: "int"; value: Whole } | { kind: "float"; text: string } | { kind: "str"; bytes: number[] } | { kind: "name"; text: string } | { kind: "op"; text: string };

const mostUnsigned = (1n << 64n) - 1n;
const mostSigned = (1n << 63n) - 1n;

const simpleEscapes: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "'": 39, "\\": 92, "?": 63 };

// The bytes of a literal that begins at the quote, and where it ends.
function readText(bytes: Buffer, from: number): { bytes: number[]; to: number } | undefined {
  const out: number[] = [];
  let at = from + 1;
  while (at < bytes.length) {
    const byte = bytes[at] ?? 0;
    if (byte === 34) return { bytes: out, to: at + 1 };
    if (byte !== 92) {
      out.push(byte);
      at++;
      continue;
    }
    const sign = String.fromCharCode(bytes[at + 1] ?? 0);
    const simple = simpleEscapes[sign];
    if (simple !== undefined) {
      out.push(simple);
      at += 2;
      continue;
    }
    const rest = bytes.toString("latin1", at + 1, at + 4);
    const octal = /^[0-7]{1,3}/.exec(rest)?.[0];
    const hex = /^x[0-9A-Fa-f]{1,2}(?![0-9A-Fa-f])/.exec(bytes.toString("latin1", at + 1, at + 5))?.[0];
    if (octal !== undefined && Number.parseInt(octal, 8) < 256) {
      out.push(Number.parseInt(octal, 8));
      at += 1 + octal.length;
    } else if (hex !== undefined) {
      out.push(Number.parseInt(hex.slice(1), 16));
      at += 1 + hex.length;
    } else return undefined;
  }
  return undefined;
}

function readNumber(word: string): Tok | undefined {
  if (/^(?:\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)[fFlL]?$/.test(word)) {
    let text = word.replace(/[fFlL]$/, "");
    if (text.startsWith(".")) text = `0${text}`;
    return { kind: "float", text: text.replace(/\.(?!\d)/, ".0") };
  }
  const found = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|\d+)((?:[uU]|[lL]|[iI](?:8|16|32|64))*)$/.exec(word);
  if (!found) return undefined;
  let digits = found[1] ?? "";
  if (/^0\d/.test(digits)) {
    if (/[89]/.test(digits)) return undefined;
    digits = `0o${digits.slice(1)}`;
  }
  const size = BigInt(digits);
  if (size > mostUnsigned) return undefined;
  return { kind: "int", value: { isNegative: false, size, isUnsigned: /[uU]/.test(found[2] ?? "") } };
}

const isWordByte = (byte: number): boolean => /[A-Za-z0-9_]/.test(String.fromCharCode(byte));

function tokensOf(body: string): Tok[] | undefined {
  const bytes = Buffer.from(body);
  const toks: Tok[] = [];
  let at = 0;
  while (at < bytes.length) {
    const byte = bytes[at] ?? 0;
    const next = bytes[at + 1] ?? 0;
    if (byte === 32 || byte === 9) at++;
    else if (byte === 34 || (byte === 117 && next === 56 && bytes[at + 2] === 34)) {
      const found = readText(bytes, byte === 34 ? at : at + 2);
      if (!found) return undefined;
      toks.push({ kind: "str", bytes: found.bytes });
      at = found.to;
    } else if (isWordByte(byte) || (byte === 46 && next >= 48 && next <= 57)) {
      const isNumber = byte === 46 || (byte >= 48 && byte <= 57);
      let to = at + 1;
      while (to < bytes.length) {
        const one = bytes[to] ?? 0;
        const before = bytes[to - 1] ?? 0;
        const isSign = (one === 43 || one === 45) && (before === 101 || before === 69) && !/^0[xX]/.test(bytes.toString("latin1", at, at + 2));
        if (isWordByte(one) || (isNumber && (one === 46 || isSign))) to++;
        else break;
      }
      const word = bytes.toString("latin1", at, to);
      const tok: Tok | undefined = isNumber ? readNumber(word) : { kind: "name", text: word };
      if (!tok) return undefined;
      toks.push(tok);
      at = to;
    } else {
      const two = String.fromCharCode(byte, next);
      const one = String.fromCharCode(byte);
      if (two === "<<" || two === ">>") {
        toks.push({ kind: "op", text: two });
        at += 2;
      } else if ("()+-*|&^".includes(one)) {
        toks.push({ kind: "op", text: one });
        at++;
      } else return undefined;
    }
  }
  return toks;
}

// From the loosest to the tightest.
const levels = [["|"], ["^"], ["&"], ["<<", ">>"], ["+", "-"], ["*"]];

const signed = ({ isNegative, size }: Whole): bigint => (isNegative ? -size : size);
const whole = (value: bigint, isUnsigned = false): Whole => ({ isNegative: value < 0n, size: value < 0n ? -value : value, isUnsigned });

// Far from the borders of 64 bits, so that no step of the other compiler overflows.
function apply(op: string, left: Whole, right: Whole): Whole | undefined {
  const [a, b] = [signed(left), signed(right)];
  const most = op === "*" || op === "<<" ? 1n << 31n : 1n << 62n;
  if (left.size > most || right.size > most) return undefined;
  if (op !== "+" && op !== "-" && op !== "*" && (left.isNegative || right.isNegative)) return undefined;
  if ((op === "<<" || op === ">>") && b > 31n) return undefined;
  const value = op === "|" ? a | b : op === "^" ? a ^ b : op === "&" ? a & b : op === "<<" ? a << b : op === ">>" ? a >> b : op === "+" ? a + b : op === "-" ? a - b : a * b;
  return whole(value, left.isUnsigned || right.isUnsigned);
}

const mostNested = 64;

class Evaluator {
  private readonly known = new Map<string, Value | undefined>();
  private depth = 0;

  constructor(
    private readonly macros: Map<string, Macro>,
    private readonly enums: Map<string, Whole>,
  ) {}

  named(name: string): Value | undefined {
    const found = this.enums.get(name);
    if (found) return { kind: "int", value: found };
    if (this.known.has(name)) return this.known.get(name);
    const macro = this.macros.get(name);
    if (!macro || macro.hasArgs || this.depth >= mostNested) return undefined;
    // While it is being worked out, a macro that leads to itself has no value.
    this.known.set(name, undefined);
    this.depth++;
    const value = this.body(macro.body);
    this.depth--;
    this.known.set(name, value);
    return value;
  }

  private body(body: string): Value | undefined {
    const toks = tokensOf(body);
    if (!toks || toks.length === 0) return undefined;
    if (toks.every((tok) => tok.kind === "str")) return { kind: "str", bytes: toks.flatMap((tok) => (tok.kind === "str" ? tok.bytes : [])) };
    const at = { index: 0, nested: 0 };
    const value = this.binary(toks, at, 0);
    return at.index === toks.length ? value : undefined;
  }

  private binary(toks: Tok[], at: { index: number; nested: number }, level: number): Value | undefined {
    const ops = levels[level];
    if (!ops) return this.unary(toks, at);
    let left = this.binary(toks, at, level + 1);
    for (;;) {
      const tok = toks[at.index];
      if (!left || tok?.kind !== "op" || !ops.includes(tok.text)) return left;
      at.index++;
      const right = this.binary(toks, at, level + 1);
      if (left.kind !== "int" || right?.kind !== "int") return undefined;
      const value = apply(tok.text, left.value, right.value);
      left = value && { kind: "int", value };
    }
  }

  private unary(toks: Tok[], at: { index: number; nested: number }): Value | undefined {
    const tok = toks[at.index++];
    if (!tok || at.nested >= mostNested) return undefined;
    if (tok.kind === "int" || tok.kind === "float") return tok;
    if (tok.kind === "name") return this.named(tok.text);
    if (tok.kind === "str") return undefined;
    at.nested++;
    if (tok.text === "(") {
      const value = this.binary(toks, at, 0);
      const close = toks[at.index++];
      at.nested--;
      return close?.kind === "op" && close.text === ")" ? value : undefined;
    }
    const value = tok.text === "-" || tok.text === "+" ? this.unary(toks, at) : undefined;
    at.nested--;
    if (!value || value.kind === "str") return undefined;
    if (tok.text === "+") return value;
    if (value.kind === "float") return { kind: "float", text: value.text.startsWith("-") ? value.text.slice(1) : `-${value.text}` };
    const { isNegative, size, isUnsigned } = value.value;
    if (isUnsigned || (!isNegative && size > mostSigned + 1n)) return undefined;
    return { kind: "int", value: { isNegative: !isNegative && size !== 0n, size, isUnsigned } };
  }
}

// ---- The tree ----

type Place = { file: string; line: number };

// clang names a file and a line only where they differ from the last ones that it has named, so every place is read.
function walk(value: unknown, at: Place): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, at);
  } else if (value !== null && typeof value === "object") {
    for (const [key, inside] of Object.entries(value)) {
      if (key === "includedFrom") continue;
      if (key === "file" && typeof inside === "string") at.file = inside;
      else if (key === "line" && typeof inside === "number") at.line = inside;
      else walk(inside, at);
    }
  }
}

// Where a declaration begins.
function track(node: Node, at: Place): Place {
  let start = { ...at };
  for (const [key, inside] of Object.entries(node)) {
    if (key === "range") {
      const { begin, end } = inside as { begin?: unknown; end?: unknown };
      walk(begin, at);
      start = { ...at };
      walk(end, at);
    } else walk(inside, at);
  }
  return start;
}

type Field = { name: string; type: string; anon: string; isBits: boolean };

type Struct = {
  key: string;
  tag: string;
  alias: string;
  isUnion: boolean;
  isComplete: boolean;
  isOwn: boolean;
  hasLayout: boolean;
  fields: Field[];
  // The name that a nested structure without one gets.
  inner: string;
};

type Param = { name: string; type: string };
type Function = { name: string; type: string; params: Param[]; why: string; place: Place };

type Enum = { isOwn: boolean; names: string[] };

type Alias = { type: string; record: string; isEnum: boolean };

type Tree = {
  structs: Map<string, Struct>;
  aliases: Map<string, Alias>;
  enums: Enum[];
  values: Map<string, Whole>;
  functions: Function[];
  variables: string[];
};

const has = (node: Node, kind: string): boolean => node.inner?.some((one) => one.kind === kind) ?? false;
const typeOf = (node: Node): string => ((node.type as { qualType?: string } | undefined)?.qualType ?? "");

// The record or the enumeration that a `typedef` names right away.
function declOf(node: Node): { id: string; kind: string } | undefined {
  for (const one of node.inner ?? []) {
    const found = (one.ownedTagDecl ?? one.decl) as { id?: string; kind?: string } | undefined;
    if (found?.id && (found.kind === "RecordDecl" || found.kind === "EnumDecl")) return { id: found.id, kind: found.kind };
    if (one.kind === "ElaboratedType" || one.kind === "RecordType" || one.kind === "EnumType") {
      const inside = declOf(one);
      if (inside) return inside;
    }
  }
  return undefined;
}

function constantOf(node: Node): string | undefined {
  if (node.kind === "ConstantExpr" && typeof node.value === "string") return node.value;
  for (const one of node.inner ?? []) {
    const found = constantOf(one);
    if (found !== undefined) return found;
  }
  return undefined;
}

class Reader {
  readonly tree: Tree = { structs: new Map(), aliases: new Map(), enums: [], values: new Map(), functions: [], variables: [] };
  private readonly keys = new Map<string, string>();
  private readonly seen = new Set<string>();

  declare(node: Node, place: Place, isOwn: boolean): void {
    if (node.kind === "RecordDecl") this.struct(node, place, isOwn);
    else if (node.kind === "EnumDecl") this.enumeration(node, isOwn);
    else if (node.kind === "TypedefDecl") this.alias(node, isOwn);
    else if (node.kind === "FunctionDecl" && isOwn) this.fn(node, place);
    else if (node.kind === "VarDecl" && isOwn && node.name && !this.seen.has(node.name)) {
      this.seen.add(node.name);
      this.tree.variables.push(node.name);
    }
  }

  private struct(node: Node, place: Place, isOwn: boolean): string {
    const id = node.id ?? "";
    const tag = node.name ?? "";
    const key = tag === "" ? id : `tag ${tag}`;
    this.keys.set(id, key);
    let found = this.tree.structs.get(key);
    if (!found) {
      found = { key, tag, alias: "", isUnion: node.tagUsed === "union", isComplete: false, isOwn, hasLayout: false, fields: [], inner: "" };
      this.tree.structs.set(key, found);
    }
    if (node.completeDefinition !== true || found.isComplete) return key;
    found.isComplete = true;
    found.isOwn = isOwn;
    const isLayout = (one: Node): boolean => one.kind === "PackedAttr" || one.kind === "MaxFieldAlignmentAttr" || one.kind === "AlignedAttr";
    found.hasLayout = node.inner?.some(isLayout) ?? false;
    let anon = "";
    for (const one of node.inner ?? []) {
      if (one.kind === "RecordDecl") {
        const inside = this.struct(one, place, isOwn);
        if (!one.name) anon = inside;
      } else if (one.kind === "EnumDecl") this.enumeration(one, isOwn);
      else if (one.kind === "FieldDecl") {
        const type = typeOf(one);
        const isUnnamed = type.includes("(unnamed") || type.includes("(anonymous");
        if (one.inner?.some(isLayout)) found.hasLayout = true;
        found.fields.push({ name: one.name ?? "", type, anon: isUnnamed ? anon : "", isBits: one.isBitfield === true });
        const nested = isUnnamed ? this.tree.structs.get(anon) : undefined;
        if (nested && one.name && nested.inner === "") nested.inner = one.name;
      }
    }
    return key;
  }

  private enumeration(node: Node, isOwn: boolean): void {
    let next = 0n;
    const found: Enum = { isOwn, names: [] };
    for (const one of node.inner ?? []) {
      if (one.kind !== "EnumConstantDecl" || !one.name) continue;
      const said = constantOf(one);
      const value = said === undefined ? next : BigInt(said);
      next = value + 1n;
      if (this.tree.values.has(one.name) || value > mostUnsigned || value < -mostSigned - 1n) continue;
      this.tree.values.set(one.name, whole(value));
      found.names.push(one.name);
    }
    if (found.names.length > 0) this.tree.enums.push(found);
  }

  private alias(node: Node, isOwn: boolean): void {
    const name = node.name ?? "";
    if (this.tree.aliases.has(name)) return;
    const type = typeOf(node);
    const decl = /[*[(]/.test(type.replace(/\((?:unnamed|anonymous)[^)]*\)/g, "")) ? undefined : declOf(node);
    const record = decl?.kind === "RecordDecl" ? (this.keys.get(decl.id) ?? "") : "";
    this.tree.aliases.set(name, { type, record, isEnum: decl?.kind === "EnumDecl" });
    const struct = this.tree.structs.get(record);
    if (struct && isOwn && struct.alias === "") struct.alias = name;
  }

  private fn(node: Node, place: Place): void {
    const name = node.name ?? "";
    if (node.isImplicit === true || name === "" || this.seen.has(name)) return;
    this.seen.add(name);
    const params = (node.inner ?? []).filter((one) => one.kind === "ParmVarDecl").map((one) => ({ name: one.name ?? "", type: typeOf(one) }));
    const why =
      node.storageClass === "static"
        ? "it is static: the library has no such function"
        : node.inline === true && node.storageClass !== "extern"
          ? "it is inline: the library may not have it"
          : node.variadic === true
            ? "it takes any number of arguments"
            : has(node, "AsmLabelAttr")
              ? "the library has it under another name"
              : "";
    this.tree.functions.push({ name, type: typeOf(node), params, why, place });
  }
}

// ---- Types ----

// `base` is a number, "void", "func" (a function or a pointer to an array), "struct" with its key, or "" with why not.
type CType = { base: string; key: string; stars: number; sizes: string[]; why: string };

const numbers: Record<string, string> = {
  char: "u8",
  "signed char": "i8",
  "unsigned char": "u8",
  short: "i16",
  "unsigned short": "u16",
  int: "i32",
  "unsigned int": "u32",
  unsigned: "u32",
  "long long": "i64",
  "unsigned long long": "u64",
  float: "f32",
  double: "f64",
  _Bool: "bool",
  bool: "bool",
  __int8: "i8",
  __int16: "i16",
  __int32: "i32",
  __int64: "i64",
  "unsigned __int64": "u64",
};

const qualifiers = /\b(?:const|volatile|restrict|__restrict|__restrict__|_Nonnull|_Nullable|_Null_unspecified|__unaligned|__ptr64|__sptr|__uptr)\b/g;

// Takes `__attribute__((...))` out, whatever brackets stand in it.
function withoutAttributes(type: string): string {
  let text = type;
  for (let at = text.indexOf("__attribute__"); at >= 0; at = text.indexOf("__attribute__")) {
    let to = at + "__attribute__".length;
    let depth = 0;
    while (to < text.length) {
      const sign = text[to++];
      if (sign === "(") depth++;
      else if (sign === ")" && --depth === 0) break;
    }
    text = text.slice(0, at) + text.slice(to);
  }
  return text;
}

const tidy = (type: string): string => withoutAttributes(type).replace(qualifiers, "").replace(/ {2,}/g, " ").trim();

const cannot = (why: string): CType => ({ base: "", key: "", stars: 0, sizes: [], why });

class Types {
  constructor(
    private readonly tree: Tree,
    private readonly system: System,
  ) {}

  read(said: string, anon = "", depth = 0): CType {
    let text = tidy(said);
    if (anon !== "" && (text.includes("(unnamed") || text.includes("(anonymous"))) {
      const shape = text.replace(/\((?:unnamed|anonymous)[^)]*\)/g, "");
      const stars = shape.split("*").length - 1;
      const sizes = [...shape.matchAll(/\[(\d*)\]/g)].map((found) => found[1] ?? "");
      return text.startsWith("enum") ? { base: "i32", key: "", stars, sizes, why: "" } : { base: "struct", key: anon, stars, sizes, why: "" };
    }
    const bracket = text.indexOf("(");
    if (bracket >= 0) {
      if (text.startsWith("_Atomic") || text.includes("typeof")) return cannot(`the type \`${text}\``);
      let stars = 0;
      if (text[bracket + 1] === "*") {
        for (let at = bracket + 1; at < text.length && (text[at] === "*" || text[at] === " "); at++) if (text[at] === "*") stars++;
      }
      return { base: "func", key: "", stars, sizes: [], why: "" };
    }
    const sizes: string[] = [];
    for (let found = /\[(\d*)\]$/.exec(text); found; found = /\[(\d*)\]$/.exec(text)) {
      sizes.unshift(found[1] ?? "");
      text = text.slice(0, found.index).trim();
    }
    let stars = 0;
    while (text.endsWith("*")) {
      stars++;
      text = text.slice(0, -1).trim();
    }
    const made = this.base(text, depth);
    return { ...made, stars: made.stars + stars, sizes: [...sizes, ...made.sizes] };
  }

  private base(name: string, depth: number): CType {
    const plain = (base: string, key = ""): CType => ({ base, key, stars: 0, sizes: [], why: "" });
    if (name === "void") return plain("void");
    const number = Object.hasOwn(numbers, name) ? numbers[name] : undefined;
    if (number) return plain(number);
    if (name === "long" || name === "unsigned long") {
      const bits = this.system.family === "windows" || this.system.pointer === 4 ? 32 : 64;
      return plain(`${name === "long" ? "i" : "u"}${bits}`);
    }
    if (name === "long double") {
      // Where C has nothing longer than `double`.
      return this.system.family === "windows" || this.system.family === "macos" ? plain("f64") : cannot("the type `long double`");
    }
    // What clang itself declares `size_t` and its kin as.
    if (name === "__size_t") return plain(`u${this.system.pointer * 8}`);
    if (name === "__signed_size_t" || name === "__ptrdiff_t") return plain(`i${this.system.pointer * 8}`);
    if (name.startsWith("struct ") || name.startsWith("union ")) return plain("struct", `tag ${name.slice(name.indexOf(" ") + 1)}`);
    if (name.startsWith("enum ")) return plain("i32");
    if (name.includes("va_list")) return cannot("a `va_list`");
    const alias = this.tree.aliases.get(name);
    if (!alias || depth >= mostNested) return cannot(`the type \`${name}\``);
    if (alias.record !== "") return plain("struct", alias.record);
    if (alias.isEnum) return plain("i32");
    return this.read(alias.type, "", depth + 1);
  }
}

// ---- Names ----

const typeWords = new Set("int float bool unit f32 f64 i8 i16 i32 i64 u8 u16 u32 u64 str ptr array tuple func dyn list map set option result buf chan mutex atomic shared Error".split(" "));

// A name that Syndrom has a meaning for gets a sign at its end, and so does one that stands there already.
function free(name: string, given: Set<string>, isTaken: (name: string) => boolean): string {
  let made = name;
  while (given.has(made) || isTaken(made)) made += "_";
  given.add(made);
  return made;
}

const isWord = (name: string): boolean => reservedWords.has(name);
const isWordOfParam = (name: string): boolean => reservedWords.has(name) || name === "self";
const isWordOfType = (name: string): boolean => reservedWords.has(name) || typeWords.has(name) || name === "mem";

// ---- Structures ----

type Shape = { name: string; type: string }[];
// `uses` are the structures that lie in this one. A packed structure can only hold ones that are `:copy`.
type Written = { name: string; fields: Shape; size: number; align: number; isPacked: boolean; isCopy: boolean; why: string; struct: Struct; uses: Written[] };

function markCopy(written: Written): void {
  for (const one of written.uses) {
    if (one.isCopy) continue;
    one.isCopy = true;
    markCopy(one);
  }
}

const wrap = (item: string, stars: number): string => (stars > 0 ? `ptr<${wrap(item, stars - 1)}>` : item);

const numberSize = (type: string, pointer: number): number => (type.startsWith("ptr<") ? pointer : type === "bool" ? 1 : Number(type.slice(1)) / 8);

class Structs {
  // By the key of a structure; those that could not be written have their `why`.
  readonly made = new Map<string, Written>();
  readonly order: Written[] = [];
  usesCalls = false;
  readonly opaque = new Set<string>();
  private readonly busy = new Set<string>();

  constructor(
    private readonly tree: Tree,
    readonly types: Types,
    private readonly system: System,
    private readonly given: Set<string>,
    // What clang says about the layouts that have to be asked for.
    private readonly layouts: Map<string, { size: number; align: number }>,
  ) {}

  cName(struct: Struct): string {
    return struct.alias !== "" ? struct.alias : struct.tag === "" ? "" : `${struct.isUnion ? "union" : "struct"} ${struct.tag}`;
  }

  get(key: string, outer = ""): Written | undefined {
    const struct = this.tree.structs.get(key);
    if (!struct || !struct.isComplete || !struct.isOwn) return undefined;
    const known = this.made.get(key);
    if (known) return known;
    if (this.busy.has(key)) return undefined;
    this.busy.add(key);
    const written = this.write(struct, outer);
    this.busy.delete(key);
    this.made.set(key, written);
    this.order.push(written);
    return written;
  }

  private write(struct: Struct, outer: string): Written {
    const tagged = struct.alias !== "" ? struct.alias : struct.tag !== "" ? struct.tag : struct.inner !== "" && outer !== "" ? `${outer}_${struct.inner}` : "";
    const fail = (why: string): Written => ({ name: tagged, fields: [], size: 0, align: 1, isPacked: false, isCopy: false, why, struct, uses: [] });
    if (struct.isUnion) return fail("it is a union");
    if (tagged === "") return fail("it has no name");
    if (struct.fields.length === 0) return fail("it has no fields");
    const bare = tagged.replace(/^_+/, "") || tagged;
    const fields: Shape = [];
    const names = new Set<string>();
    const uses: Written[] = [];
    let size = 0;
    let align = 1;
    let packedSize = 0;
    for (const field of struct.fields) {
      if (field.isBits) return fail("it has bit fields");
      if (field.name === "") return fail("it has a member without a name");
      const made = this.field(field, bare, uses);
      if (typeof made === "string") return fail(`its field \`${field.name}\` is ${made}`);
      size = Math.ceil(size / made.align) * made.align + made.size;
      align = Math.max(align, made.align);
      packedSize += made.size;
      fields.push({ name: free(field.name.replace(/^_+/, "") || field.name, names, isWord), type: made.type });
    }
    size = Math.ceil(size / align) * align;
    let isPacked = false;
    if (struct.hasLayout) {
      const real = this.layouts.get(struct.key);
      if (!real) return fail("its layout cannot be asked for");
      if (real.size !== size || real.align !== align) {
        if (real.size !== packedSize || real.align !== 1) return fail("its layout cannot be written in Syndrom");
        isPacked = true;
        size = packedSize;
        align = 1;
      }
    }
    return { name: free(bare, this.given, isWordOfType), fields, size, align, isPacked, isCopy: false, why: "", struct, uses };
  }

  private field(field: Field, outer: string, uses: Written[]): { type: string; size: number; align: number } | string {
    const type = this.types.read(field.type, field.anon);
    if (type.base === "") return type.why;
    if (type.sizes.some((size) => size === "" || Number(size) === 0)) return "an array of no given size";
    let made: { type: string; size: number; align: number };
    if (type.stars > 0) {
      made = { type: this.pointer(type), size: this.system.pointer, align: this.system.pointer };
    } else if (type.base === "struct") {
      const inner = this.get(type.key, outer);
      if (!inner) return "a structure that is declared elsewhere";
      if (inner.why !== "") return `a structure that cannot be written: ${inner.why}`;
      uses.push(inner);
      made = { type: inner.name, size: inner.size, align: inner.align };
    } else if (type.base === "void" || type.base === "func") return "not a value";
    else {
      const size = numberSize(type.base, this.system.pointer);
      made = { type: type.base, size, align: size };
    }
    for (let at = type.sizes.length - 1; at >= 0; at--) {
      made = { type: `array<${made.type}, ${type.sizes[at]}>`, size: made.size * Number(type.sizes[at]), align: made.align };
    }
    return made;
  }

  // A pointer to what cannot be written here points at nothing in particular.
  pointer(type: CType): string {
    if (type.base === "func") {
      this.usesCalls = true;
      return wrap("unit", Math.max(type.stars, 1));
    }
    if (type.base === "struct") {
      const struct = this.tree.structs.get(type.key);
      // A structure that is being written may point at its own kind.
      const inner = this.busy.has(type.key) ? undefined : this.get(type.key);
      const name = this.busy.has(type.key) ? (struct?.alias || struct?.tag || "") : inner && inner.why === "" ? inner.name : "";
      if (name !== "") return wrap(this.busy.has(type.key) ? (name.replace(/^_+/, "") || name) : name, type.stars);
      if (struct && !struct.isComplete && (struct.alias || struct.tag)) this.opaque.add(struct.alias || struct.tag);
      return wrap("unit", type.stars);
    }
    return wrap(type.base === "void" ? "u8" : type.base === "" ? "unit" : type.base, type.stars);
  }
}

// ---- Comments ----

const hidden = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

// The first lines of the comment right above a line of the header.
function noteAbove(lines: string[], line: number): string[] {
  let from = line - 2;
  const to = from;
  const trimmed = (at: number): string => (lines[at] ?? "").trim();
  if (trimmed(from).startsWith("//")) {
    while (from > 0 && trimmed(from - 1).startsWith("//")) from--;
  } else if (trimmed(from).endsWith("*/")) {
    while (from > 0 && !trimmed(from).includes("/*")) from--;
    if (!trimmed(from).startsWith("/*")) return [];
  } else return [];
  const said: string[] = [];
  for (let at = from; at <= to && said.length < 3; at++) {
    let text = trimmed(at).replace(hidden, " ");
    text = text.startsWith("//") ? text.replace(/^\/+!?<?/, "") : text.replace(/^\/\*+!?<?/, "").replace(/\*+\/$/, "").trim().replace(/^\*+/, "");
    text = text.trim();
    if (/^[-*=_/#+~ ]*$/.test(text)) {
      if (said.length > 0) break;
    } else if (!text.startsWith("lint:") && !text.startsWith("?")) said.push(text);
  }
  return said;
}

// ---- Writing ----

function quoted(bytes: number[]): string | undefined {
  let text: string;
  try {
    text = utf8.decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) return undefined;
  const escapes: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\n": "\\n", "\t": "\\t", "\r": "\\r", "{": "{{", "}": "}}" };
  return `"${text.replace(/[\\"\n\t\r{}]/g, (sign) => escapes[sign] ?? sign)}"`;
}

function constant(name: string, value: Value): string | undefined {
  if (value.kind === "float") return `${name}:const:pub ${value.text}`;
  if (value.kind === "str") {
    const text = quoted(value.bytes);
    return text === undefined ? undefined : `${name}:const:pub ${text}`;
  }
  const { isNegative, size } = value.value;
  if (isNegative) return size > mostSigned + 1n ? undefined : `${name}:const:pub -${size}`;
  return `${name}${size > mostSigned ? "(u64)" : ""}:const:pub ${size}`;
}

type Made = { note: string[]; line: string };

function functionOf(shape: Function, structs: Structs, lines: string[]): Made | string {
  if (shape.why !== "") return shape.why;
  if (isWord(shape.name)) return "its name is a word of Syndrom";
  const whole = tidy(shape.type);
  const bracket = whole.indexOf("(");
  if (bracket < 0) return "it is declared by the name of a type";
  const given = new Set<string>();
  const params: string[] = [];
  const value = (type: CType, what: string): { type: string } | string => {
    if (type.base === "") return `${what} ${type.why}`;
    if (type.stars > 0) return { type: structs.pointer(type) };
    if (type.sizes.length > 0 || type.base === "func") return `${what} what cannot be passed`;
    if (type.base !== "struct") return { type: type.base === "void" ? "unit" : type.base };
    const inner = structs.get(type.key);
    if (!inner) return `${what} a structure by value that is declared elsewhere`;
    return inner.why === "" ? { type: inner.name } : `${what} a structure by value that cannot be written: ${inner.why}`;
  };
  for (const [at, param] of shape.params.entries()) {
    const made = value(structs.types.read(param.type), "it takes");
    if (typeof made === "string") return made;
    const name = param.name === "" || param.name === "_" ? `p${at + 1}` : param.name;
    params.push(` ${free(name, given, isWordOfParam)}(${made.type})`);
  }
  // A function that returns a pointer to a function is written around its own parameters.
  const returned = whole[bracket + 1] === "*" ? structs.types.read("void (*)(void)") : structs.types.read(whole.slice(0, bracket));
  const result = value(returned, "it returns");
  if (typeof result === "string") return result;
  const arrow = result.type === "unit" ? "" : ` -> ${result.type}`;
  return { note: noteAbove(lines, shape.place.line), line: `fn:pub ${shape.name}${params.join("")}${arrow}` };
}

// ---- The whole ----

// What clang says about the size and the alignment of structures whose layout is not the usual one.
async function askLayouts(options: BindOptions, structs: Struct[], cName: (struct: Struct) => string): Promise<Map<string, { size: number; align: number }>> {
  const asked = structs.filter((one) => one.hasLayout && one.isOwn && one.isComplete && cName(one) !== "");
  const found = new Map<string, { size: number; align: number }>();
  if (asked.length === 0) return found;
  const dir = await mkdtemp(join(tmpdir(), "syndrom-bind-"));
  try {
    const probe = join(dir, "probe.c");
    const lines = asked.map((one, at) => `unsigned long long synd_size_${at} = sizeof(${cName(one)});\nunsigned long long synd_align_${at} = _Alignof(${cName(one)});\n`);
    writeFileSync(probe, `#include "${slashed(options.header)}"\n${lines.join("")}`);
    const ir = (await clang([...common(options), "-S", "-emit-llvm", "-o", "-", probe], options.system)).toString();
    const said = new Map([...ir.matchAll(/^@synd_(size|align)_(\d+) = .*global i64 (\d+)/gm)].map((one) => [`${one[1]} ${one[2]}`, Number(one[3])]));
    asked.forEach((one, at) => found.set(one.key, { size: said.get(`size ${at}`) ?? 0, align: said.get(`align ${at}`) ?? 0 }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return found;
}

export async function bindText(options: BindOptions): Promise<Bound> {
  const header = resolve(options.header);
  const macroText = await clang([...common(options), "-E", "-dD", header], options.system);
  const dump = await clang([...common(options), "-fsyntax-only", "-Xclang", "-ast-dump=json", header], options.system);
  const own = new Own(header);
  const reader = new Reader();
  const at: Place = { file: "", line: 0 };
  for (const node of (JSON.parse(dump.toString()) as Node).inner ?? []) {
    const place = track(node, at);
    reader.declare(node, place, node.isImplicit !== true && own.has(place.file));
  }
  const { tree } = reader;
  const types = new Types(tree, options.system);
  const cName = (struct: Struct): string => new Structs(tree, types, options.system, new Set(), new Map()).cName(struct);
  const layouts = await askLayouts(options, [...tree.structs.values()], cName);

  const macros = readMacros(linesOf(macroText), own);
  const evaluator = new Evaluator(macros, tree.values);
  const skipped: [string, string][] = [];
  const sources = new Map<string, string[]>();
  const linesIn = (file: string): string[] => {
    let lines = sources.get(file);
    if (!lines) {
      lines = existsSync(file) ? linesOf(readFileSync(file)) : [];
      sources.set(file, lines);
    }
    return lines;
  };

  // The names of functions are those in the library, so they are taken before all the others.
  const isAsked = (name: string): boolean => name.startsWith(options.prefix);
  const given = new Set<string>(tree.functions.filter((one) => isAsked(one.name)).map((one) => one.name));
  const structs = new Structs(tree, types, options.system, given, layouts);
  for (const struct of tree.structs.values()) if (struct.isOwn && struct.isComplete && (struct.alias || struct.tag)) structs.get(struct.key);

  const functions: Made[] = [];
  for (const shape of tree.functions) {
    if (!isAsked(shape.name)) continue;
    const made = functionOf(shape, structs, linesIn(shape.place.file));
    if (typeof made === "string") skipped.push([shape.name, made]);
    else functions.push(made);
  }
  for (const name of tree.variables) if (isAsked(name)) skipped.push([name, "it is a variable, and only functions can be declared"]);

  for (const one of structs.order) if (one.why === "" && one.isPacked) markCopy(one);
  const structTexts: string[] = [];
  let structCount = 0;
  for (const one of structs.order) {
    if (one.why !== "") {
      if (one.name !== "") skipped.push([one.name, one.why]);
      continue;
    }
    structCount++;
    const fields = one.fields.map(({ name, type }) => `\t${name}(${type})\n`).join("");
    structTexts.push(`struct:pub${one.isCopy ? ":copy" : ""}:repr_c${one.isPacked ? ":packed" : ""} ${one.name}\n${fields}`);
  }

  const constants: string[] = [];
  let enumCount = 0;
  const named = new Set<string>();
  const addConstant = (name: string, value: Value): boolean => {
    const bare = name;
    const made = constant(free(bare, given, isWordOfType), value);
    if (made === undefined) return false;
    constants.push(made);
    named.add(name);
    return true;
  };
  for (const one of tree.enums) {
    if (!one.isOwn) continue;
    enumCount++;
    for (const name of one.names) {
      const value = tree.values.get(name);
      if (value) addConstant(name, { kind: "int", value });
    }
  }
  for (const macro of macros.values()) {
    if (!macro.isOwn || named.has(macro.name) || (!macro.hasArgs && (macro.body === "" || macro.body === macro.name))) continue;
    if (macro.hasArgs) {
      skipped.push([macro.name, "it is a macro with arguments"]);
      continue;
    }
    const value = evaluator.named(macro.name);
    if (!value || !addConstant(macro.name, value)) skipped.push([macro.name, "its value is not a plain number or text"]);
  }

  const parts = [`// Written by synd bind from ${basename(header)}.\n!unsafe\nuse std/mem\n`];
  const notes = [
    ...(structs.opaque.size > 0 ? [`// Opaque in C, a ptr<unit> here: ${[...structs.opaque].join(", ")}.\n`] : []),
    ...(structs.usesCalls ? ["// A pointer to a function is a ptr<unit> here: only mem.null can be given for one.\n"] : []),
    ...skipped.map(([name, why]) => `// Left out: ${name}: ${why}.\n`),
  ];
  if (notes.length > 0) parts.push(notes.join(""));
  if (constants.length > 0) parts.push(constants.map((line) => `${line}\n`).join(""));
  parts.push(...structTexts);
  if (functions.length > 0) {
    const library = quoted([...Buffer.from(options.library)]) ?? '""';
    const list = functions.map(({ note, line }) => `${note.map((text) => `\t// ${text}\n`).join("")}\t${line}\n`).join("");
    parts.push(`extern "c" ${library}\n${list}`);
  }
  const lines = skipped.map(([name, why]) => `left out: ${name}: ${why}`);
  lines.push(`functions: ${functions.length}, structs: ${structCount}, enums: ${enumCount}, constants: ${constants.length}, left out: ${skipped.length}`);
  return { text: parts.join("\n"), lines };
}

// The module of a header: `sqlite3.h` is `sqlite3.synd`, and a sign that a name cannot have becomes `_`.
export function moduleName(header: string): string {
  const name = parse(header).name.replace(/[^A-Za-z0-9_]/g, "_");
  if (/^[0-9]/.test(name)) return `c_${name}`;
  return reservedWords.has(name) ? `${name}_` : name;
}

// The header where it is, or in one of the folders of `--include`.
export function findHeader(header: string, includes: string[]): string | undefined {
  return [header, ...includes.map((dir) => join(dir, header))].find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
}

export async function bind(options: BindOptions): Promise<string[]> {
  const { out, force } = options;
  const shown = relative(process.cwd(), out).replaceAll("\\", "/");
  if (!force && existsSync(out)) throw new Error(`${shown} is there already: --force writes it anew`);
  const { text, lines } = await bindText(options);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, text);
  return [...lines, `wrote ${shown}`];
}
