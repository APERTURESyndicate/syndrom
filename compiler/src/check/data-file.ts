import { DiagError, type Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import type * as ast from "../parse/ast.ts";
import type { Program } from "../sema/collect.ts";
import type { Def, Module } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { showType, type Type } from "../sema/types.ts";
import { checkerOf } from "./stmt.ts";

// A value of a `.synx` file as `_static_dump` of the library writes it.
type Node =
  | ["null"]
  | ["env"]
  | ["secret"]
  | ["bool", boolean]
  | ["int" | "float" | "str", string]
  | ["list", Node[]]
  | ["record", Entry[]];

type Entry = [key: string, line: number, value: Node];

type DataModule = Module & { data: NonNullable<Module["data"]> };

const isData = (module: Module): module is DataModule => module.data !== undefined;

// Reads the files that the program has taken in with `use config/app.synx`: their keys become constants, and the
// records in them modules. The library itself reads the text, so that it means the same here and in a program.
export function openDataFiles(program: Program, modules: Module[]): void {
  for (const module of modules.filter(isData)) {
    program.attempt(() => {
      const span: Span = { file: module.file, line: 1, col: 1, len: 1 };
      module.data.state = "broken";
      const found: Node | string = JSON.parse(ask(program, module, "_static_dump", [module.data.text], span));
      if (typeof found === "string") failAt(module, span, found);
      if (found[0] !== "record") fail("E5001", span, `${module.path}: expected keys at the top of the file, not a list`);
      fill(module, found[1]);
      module.data.state = "read";
    });
  }
}

function fill(module: DataModule, entries: Entry[]): void {
  const { file } = module;
  const lines = module.data.text.split(/\r?\n/);
  for (const [name, line, node] of entries) {
    const at = Math.max(lines[line - 1]?.indexOf(name) ?? 0, 0);
    const span: Span = { file, line: Math.max(line, 1), col: at + 1, len: Array.from(name).length };
    module.scope.set(name, defOf(module, name, node, span));
  }
}

function defOf(module: DataModule, name: string, node: Node, span: Span): Def {
  if (node[0] === "record") {
    const { file, ast: tree, data } = module;
    const path = `${module.path}: ${[...data.keys, name].join(".")}`;
    const inner: DataModule = { path, file, isStd: false, ast: tree, scope: new Map(), allowsUnsafe: false, usesTasks: false, usesExit: false, data: { text: data.text, keys: [...data.keys, name], state: "read" } };
    fill(inner, node[1]);
    return { kind: "module", module: inner, span, isPub: true, isUsed: true };
  }
  if (node[0] === "env") return { kind: "closed", why: "comes from the environment (`:env`) and is only known when the program runs: read the file with `load_synx:safe`", span, isPub: true };
  if (node[0] === "secret") return { kind: "closed", why: "is marked `:secret`, and secrets are not written into the program: read the file at run time with `load_synx:safe`", span, isPub: true };
  if (node[0] === "null") return { kind: "closed", why: "is null in the file: read the whole record with `Type:from`", span, isPub: true };
  const init = literal(node, span);
  if (!init) return { kind: "closed", why: "is a list of records or of values of different kinds: read the whole record with `Type:from`", span, isPub: true };
  const decl: ast.Stmt = { kind: "decl", name: { name, span }, markers: [], init, block: [], span };
  return { kind: "const", const: { name, module, decl, span }, span, isPub: true };
}

function literal(node: Node, span: Span): ast.Expr | undefined {
  switch (node[0]) {
    case "bool":
      return { kind: "bool", value: node[1], span };
    case "str":
      return { kind: "str", parts: [{ text: node[1] }], isRaw: false, span };
    // The sign belongs to the literal, as the parser has it: the smallest int has no positive twin.
    case "int":
      return { kind: "int", value: BigInt(node[1]), span };
    case "float":
      return { kind: "float", value: Number(node[1]), text: node[1], span };
    case "list": {
      const [, nodes] = node;
      const items = nodes.map((item) => literal(item, span));
      const isEven = nodes.every((item) => item[0] === nodes[0]?.[0]);
      return isEven && nodes.length > 0 && items.every((item) => item !== undefined) ? { kind: "list", items, span } : undefined;
    }
    default:
      return undefined;
  }
}

// `Player:from config.default_player`: the record is read into the type while the program is built.
export function fromRecord(program: Program, record: Module, type: Type, from: Module, span: Span): Hir {
  if (!isData(record)) throw new Error("fromRecord: the module holds no data");
  const { text, keys } = record.data;
  const wrong = ask(program, from, "_static_wrong", [text, keys.join("\n")], span, type);
  if (wrong !== "") failAt(record, span, wrong);
  try {
    const value = program.evaluate(callOf(program, from, "_static_made", [text, keys.join("\n")], span, type), from);
    return checkerOf(program, from, showType(type)).callFns([program.langFn("_clone_of")], { name: "clone", isSafe: false, args: [{ hir: value, value: { kind: "unit", span } }], span });
  } catch (error) {
    if (!(error instanceof DiagError)) throw error;
    // Not every type can lie in the program ready-made, a map for one: such a value is read once more at the start.
    const piece = ask(program, from, "_static_piece", [text, keys.join("\n")], span);
    if (piece === "") failAt(record, span, `${showType(type)} cannot be put into the program ready-made, and the record has an infinity or a NaN in it: read the file at run time with \`load_synx:safe\``);
    return callOf(program, from, "_static_again", [piece], span, type);
  }
}

function callOf(program: Program, module: Module, name: string, texts: string[], span: Span, type?: Type): Hir {
  const args = texts.map((text) => ({ value: { kind: "str", parts: [{ text }], isRaw: false, span } satisfies ast.Expr }));
  return checkerOf(program, module, name).callFns([program.langFn(name)], { name, ...(type && { explicit: [type] }), isSafe: false, args, span });
}

function ask(program: Program, module: Module, name: string, texts: string[], span: Span, type?: Type): string {
  const found = program.evaluate(callOf(program, module, name, texts, span, type), module);
  if (found.kind !== "str") throw new Error(`${name}: no text`);
  return found.text;
}

// The library puts the line after the message: `: text\u{1}12` or `SYNX: line 12: text`.
function failAt(module: Module, span: Span, wrong: string): never {
  const [message = "", place] = wrong.replace(/^: /, "").split("\u{1}");
  const line = Number(place ?? /line (\d+)/.exec(message)?.[1] ?? 0);
  if (line === 0) fail("E5001", span, `${module.path}: ${message}`);
  const text = module.data?.text.split(/\r?\n/)[line - 1] ?? "";
  const col = text.length - text.trimStart().length + 1;
  fail("E5001", { file: module.file, line, col, len: Math.max(text.trim().length, 1) }, message);
}
