import { basename } from "node:path";
import template from "../../../runtime/wasm/glue.js" with { type: "text" };
import type { Host } from "../llvm/module.ts";
import type { Type } from "../sema/types.ts";
import type { ExportKind } from "../sir/export.ts";

// The module beside a WebAssembly program that loads it, and its types.

export function writeJs(wasm: string, host: Host): string {
  const functions = host.functions.map(({ name, params, ret, isSafe }) => ({
    name,
    params: params.map(({ type: _, ...param }) => param),
    ret,
    isSafe,
  }));
  const program = JSON.stringify({ file: basename(wasm), hasMain: host.hasMain, functions });
  return template.replace("/* program */ null", () => program);
}

export function writeTypes({ functions, hasMain }: Host): string {
  const lines = functions.map(({ name, params, ret, retType }) => {
    const list = params.map((param) => `${safeName(param.name)}: ${taken(param.kind, param.type)}`).join(", ");
    return `  ${name}(${list}): ${given(ret, retType)};`;
  });
  if (hasMain) lines.unshift("  /** Runs the block `main` and returns its exit code. */", "  main(): number;");
  return `${head}\nexport interface Program {\n${lines.join("\n")}\n}\n${tail}`;
}

const reserved = new Set(
  ("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in " +
    "instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface " +
    "package private protected public await arguments eval").split(" "),
);

const safeName = (name: string): string => (reserved.has(name) ? `${name}_` : name);

const isWide = (kind: ExportKind): boolean => kind === "i64" || kind === "u64";

const arrays: Record<string, string> = {
  i8: "Int8Array",
  i16: "Int16Array",
  i32: "Int32Array",
  u8: "Uint8Array",
  u16: "Uint16Array",
  u32: "Uint32Array",
  f32: "Float32Array",
  f64: "Float64Array",
};

function taken(kind: ExportKind, type: Type): string {
  if (kind === "buf") return "ArrayBuffer | ArrayBufferView";
  if (kind === "str") return "string";
  if (kind === "bool") return "boolean";
  if (kind === "json") return shapeOf(type);
  return kind.startsWith("list:") ? "Iterable<number | bigint>" : "number | bigint";
}

// Numbers of 64 bits come as `bigint` when `load` was asked for that.
function given(kind: ExportKind, type: Type): string {
  if (kind === "buf") return "Uint8Array";
  if (kind === "str") return "string";
  if (kind === "bool") return "boolean";
  if (kind === "unit") return "void";
  if (kind === "json") return shapeOf(type);
  if (!kind.startsWith("list:")) return isWide(kind) ? "Int" : "number";
  const item = kind.slice(5);
  return isWide(item) ? "Int[]" : (arrays[item] ?? "number[]");
}

// What a value looks like in JSON.
export function shapeOf(type: Type, open: Type[] = []): string {
  if (type.kind === "int" || type.kind === "float") return "number";
  if (type.kind === "bool") return "boolean";
  if (type.kind === "array") return `${shapeOf(type.item, open)}[]`;
  if (type.kind !== "adt" || open.includes(type)) return "unknown";
  const { def, args } = type;
  const inner = [...open, type];
  const [first, second] = args.map((arg) => shapeOf(arg, inner));
  if (def.module.isStd) {
    if (def.lang === "str") return "string";
    if (def.lang === "list" || def.lang === "set") return `(${first})[]`;
    if (def.lang === "map") return `Record<string, ${second}>`;
    return def.lang === "option" ? `${first} | null` : "unknown";
  }
  const [only] = def.variants;
  if (def.kind === "enum" || !only || args.length > 0) return "unknown";
  return `{ ${only.fields.map((field) => `${field.name}: ${shapeOf(field.type, inner)}`).join("; ")} }`;
}

const head = `// Written by synd.

/** The program has ended by itself: \`exit\`, \`abort\` or a trap. Its functions cannot be called any more. */
export declare class ProgramExit extends Error {
  readonly code: number;
}

/** A number of 64 bits; \`load({ bigint: true })\` gives it as \`bigint\`. */
export type Int = number;
`;

const tail = `
export interface Options {
  /** The program itself, if it does not lie beside this file. */
  wasm?: BufferSource | Response | WebAssembly.Module | Promise<BufferSource | Response | WebAssembly.Module>;
  args?: string[];
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  stdin?: string | ((size: number) => Uint8Array);
  /** What the program sees as files; what it writes gets there as bytes. */
  files?: Record<string, string | Uint8Array>;
  /** Functions for \`extern "c" "module"\`. */
  imports?: Record<string, Record<string, Function>>;
  bigint?: boolean;
}

export declare function load(options?: Options): Promise<Program>;
export default load;
`;
