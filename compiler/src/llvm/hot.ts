import { createHash } from "node:crypto";
import type { Fn } from "../sema/defs.ts";
import { showLimit, showType, substitute, substOf, type Limit, type Type } from "../sema/types.ts";

// A program built with `--hot` calls its functions `:hot` through a table, and a module, which is a library with the same
// functions built anew, brings another table. Both sides share the runtime and the data, so everything that passes
// between them has to look the same: that is what the shapes are for.

export const hotFns = (fns: Fn[]): Fn[] => fns.filter((fn) => fn.markers.has("hot") && !fn.module.isStd);

export function hotName({ name, module, owner }: Fn): string {
  return `${module.path}.${owner?.kind === "impl" ? `${showType(owner.impl.self)}.` : ""}${name}`;
}

const showParam = (type: string, limit?: Limit): string => type + (limit ? showLimit(limit) : "");

class Shapes {
  private readonly known = new Set<string>();
  readonly parts: string[] = [];

  // The name of the type; what the types of the program are made of goes into `parts`.
  of(type: Type): string {
    switch (type.kind) {
      case "tuple":
        return `(${type.items.map((item) => this.of(item)).join(", ")})`;
      case "array":
        return `[${this.of(type.item)}; ${this.of(type.size)}]`;
      case "ref":
        return `ref ${type.isMut ? "mut " : ""}${this.of(type.to)}`;
      case "ptr":
        return `ptr<${this.of(type.to)}>`;
      case "fn":
        return `func<${[...type.params, type.ret].map((part) => this.of(part)).join(", ")}>`;
      case "dyn": {
        const name = `${type.trait.module.path}.${type.trait.name}`;
        this.describe(`dyn ${name}`, () => [...type.trait.methods.values()].map((method) => this.fn(method)));
        return `dyn ${name}${type.args.length === 0 ? "" : `<${type.args.map((arg) => this.of(arg)).join(", ")}>`}`;
      }
      case "adt":
        return this.adt(type);
      // Its number is another one every time.
      case "param":
        return type.param.name;
      default:
        return type.key;
    }
  }

  private adt(type: Extract<Type, { kind: "adt" }>): string {
    const { def, args } = type;
    const name = `${def.module.path}.${def.name}${args.length > 0 ? `<${args.map((arg) => this.of(arg)).join(", ")}>` : ""}`;
    // The library is the same on both sides: the number of the build says so.
    if (def.module.isStd) return name;
    const subst = substOf(def.params, args);
    this.describe(name, () => [
      [...def.markers].sort().join(":"),
      `${def.align ?? ""}`,
      ...def.variants.map((variant) => {
        const fields = variant.fields.map((field) => `${field.name} ${showParam(this.of(substitute(field.type, subst)), field.limit)}`);
        return `${variant.name}(${fields.join(", ")})`;
      }),
    ]);
    return name;
  }

  private describe(name: string, make: () => string[]): void {
    if (this.known.has(name)) return;
    this.known.add(name);
    const at = this.parts.push("") - 1;
    this.parts[at] = `${name} = ${make().join("; ")}`;
  }

  fn({ name, params, ret, retLimit, origins }: Fn): string {
    const shown = params.map((param) => showParam(this.of(param.passed), param.limit));
    // The callers have been checked against what the result looks at.
    const from = origins ? ` from ${origins.join(", ")}` : "";
    return `${name}(${shown.join(", ")}) ${showParam(this.of(ret), retLimit)}${from}`;
  }
}

// Everything about a function that its callers rely on.
export function hotShape(fn: Fn): string {
  const shapes = new Shapes();
  return [shapes.fn(fn), ...shapes.parts].join("\n");
}

export function hash64(text: string): bigint {
  return createHash("sha256").update(text).digest().readBigInt64LE(0);
}

// Splits the text of the runtime into its top-level pieces: a line, or a function to its closing brace.
function piecesOf(runtime: string): string[] {
  const pieces: string[] = [];
  let open: string[] | undefined;
  for (const line of runtime.split("\n")) {
    if (open) {
      open.push(line);
      if (line === "}") {
        pieces.push(open.join("\n"));
        open = undefined;
      }
    } else if (line.startsWith("define ")) open = [line];
    else pieces.push(line);
  }
  return pieces;
}

const internalFn = /^define internal (?=.*@([\w.]+)\()/;
const internalGlobal = /^@([\w.]+) = internal global /;

// What a module takes from the program: all functions and variables of the runtime.
export function sharedNames(runtime: string): { fns: string[]; globals: string[] } {
  const pieces = piecesOf(runtime);
  const find = (pattern: RegExp): string[] => pieces.flatMap((piece) => pattern.exec(piece)?.[1] ?? []);
  return { fns: find(internalFn), globals: find(internalGlobal) };
}

export function openRuntime(runtime: string, isDll: boolean): string {
  const mark = isDll ? "dllexport " : "";
  return piecesOf(runtime)
    .map((piece) => piece.replace(internalFn, `define ${mark}`).replace(internalGlobal, `@$1 = ${mark}global `))
    .join("\n");
}

// The runtime as a module sees it. Constants and pieces of assembler are its own.
export function borrowRuntime(runtime: string, isDll: boolean): string {
  const mark = isDll ? "dllimport " : "";
  return piecesOf(runtime)
    .flatMap((piece) => {
      if (piece.includes("@syn_start(") || piece.includes("thread_local")) return [];
      const fn = internalFn.exec(piece);
      if (fn) {
        const [head = ""] = piece.slice(fn[0].length).split("\n");
        return [`declare ${mark}${head.replace(/\s*\{$/, "")}`];
      }
      const global = internalGlobal.exec(piece);
      if (!global) return [piece];
      const [, type = ""] = /^(\[[^\]]*\]|\S+?),? /.exec(`${piece.slice(global[0].length)} `) ?? [];
      return [`@${global[1]} = external ${mark}global ${type}`];
    })
    .join("\n");
}
