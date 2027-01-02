import type { Family } from "../../../std/index.ts";
import { boundsOf, isWordOfC, structOf, structsOf, type Bound, type LibraryName } from "../check/library.ts";
import type { Span } from "../diag.ts";
import type { Adt } from "../sema/defs.ts";
import { showLimit, type Limit, type Type } from "../sema/types.ts";
import type { LibFn } from "../sir/lib.ts";
import { readSource } from "../source.ts";

// What lies beside a library: a header for C and C++, and a module for Python. self/driver/c_glue.synd writes the same.

// What the driver needs of a library. `python` is without what is the same for all of them: runtime/clib/glue.py.
export type Library = Omit<LibraryName, "family"> & { names: string[]; header: string; python: string };

const isWhole = (type: Type): type is Type & { kind: "int" } => type.kind === "int";

function numberInC(type: Type): string | undefined {
  if (isWhole(type)) return `${type.isSigned ? "" : "u"}int${type.bits}_t`;
  if (type.kind === "float") return type.bits === 32 ? "float" : "double";
  return type.kind === "bool" ? "bool" : undefined;
}

// How a type stands before a name, with its star.
function typeInC(type: Type): string {
  if (type.kind === "ptr") return `${numberInC(type.to) ?? "void"} *`;
  return `${numberInC(type) ?? (type.kind === "adt" ? type.def.name : "void")} `;
}

const itemOf = (type: Type): Type => (type.kind === "adt" ? (type.args[0] ?? type) : type);

// A name that C has a meaning for gets a sign at its end, and so does one that stands there already.
function namer(isTaken: (name: string) => boolean): (name: string) => string {
  const given = new Set<string>();
  return (name) => {
    let free = name;
    while (given.has(free) || isTaken(free)) free += "_";
    given.add(free);
    return free;
  };
}

// The comment right above a declaration, line by line.
// What goes into a comment may not end it, and for C# not only `\n` ends a line.
export const oneLine = (text: string): string => text.replace(/[\u0000-\u001F\u007F\u0085\u2028\u2029]/g, " ");

export function noteAbove({ file, line }: Span): string[] {
  const lines = readSource(file).split(/\r?\n/);
  let from = line - 1;
  while (from > 0 && /^\s*\/\/(?!\?| lint:)/.test(lines[from - 1] ?? "")) from--;
  return lines.slice(from, line - 1).map((one) => oneLine(one.replace(/^\s*\/\/ ?/, "")).trimEnd());
}

// The strict bounds of a parameter that is called `own` there; the paths have the names that the fields have there.
function boundsThere({ type }: LibFn["params"][number], own: string, limit: Limit | undefined, namesOf: (def: Adt) => string[]): Bound[] {
  const renamed = (path: string[]): string[] => {
    let at = type;
    return path.map((name, depth) => {
      const def = structOf(at);
      if (depth === 0 || !def) return own;
      const index = fieldsOf(def).findIndex((field) => field.name === name);
      at = fieldsOf(def)[index]?.type ?? at;
      return namesOf(def)[index] ?? name;
    });
  };
  return boundsOf(own, type, limit).filter((one) => one.limit.mode === "strict").map((one) => ({ ...one, path: renamed(one.path) }));
}

// The same with what the types of the parameters do not say.
const noteOf = ({ fn }: LibFn, bounds: Bound[]): string[] => [...noteAbove(fn.span), ...bounds.map(({ path, limit }) => `${limit.isLength ? "The length of " : ""}\`${path.join(".")}\` is within ${showLimit(limit)}.`)];

function allStructs(fns: LibFn[]): Adt[] {
  return [...new Set(fns.flatMap(({ fn }) => structsOf(fn)))];
}

const fieldsOf = (def: Adt): { name: string; type: Type }[] => def.variants[0]?.fields ?? [];

// ---- C ----

// A sign at the end of a line would take the next one into the comment.
const commentInC = (lines: string[], indent = ""): string => lines.map((line) => `${indent}//${line === "" ? "" : ` ${line.replace(/\\+$/, "")}`}\n`).join("");

function fieldInC(name: string, type: Type): string {
  let sizes = "";
  let item = type;
  for (; item.kind === "array"; item = item.item) sizes += `[${item.size.kind === "count" ? item.size.value : 0}]`;
  return `    ${typeInC(item)}${name}${sizes};\n`;
}

const namesInC = (def: Adt): string[] => fieldsOf(def).map(({ name }) => name).map(namer(isWordOfC));

function structInC(def: Adt): string {
  const names = namesInC(def);
  const fields = fieldsOf(def).map(({ name, type }, at) => fieldInC(names[at] ?? name, type)).join("");
  const text = `${commentInC(noteAbove(def.span))}typedef struct ${def.name} {\n${fields}} ${def.name};\n`;
  return def.markers.has("packed") ? `#pragma pack(push, 1)\n${text}#pragma pack(pop)\n` : text;
}

function functionInC(shape: LibFn, library: string): string {
  const { fn, params, ret, retType, isSafe } = shape;
  const free = namer(isWordOfC);
  const bounds: Bound[] = [];
  const list = params.flatMap((param, at) => {
    const { name, kind, type } = param;
    const own = free(name);
    bounds.push(...boundsThere(param, own, fn.params[at]?.limit, namesInC));
    if (kind === "str") return [`const char *${own}`, `size_t ${free(`${own}_len`)}`];
    if (kind === "buf" || kind === "list") return [`const ${typeInC(itemOf(type))}*${own}`, `size_t ${free(`${own}_len`)}`];
    return [`${typeInC(type)}${own}`];
  });
  const isRow = ret === "str" || ret === "buf" || ret === "list";
  const given = isRow ? `${ret === "str" ? "char " : typeInC(itemOf(retType))}*` : typeInC(retType);
  if (isSafe && ret !== "unit") list.push(`${given}*${free("result")}`);
  if (isRow) list.push(`size_t *${free("result_len")}`);
  const note = [...noteOf(shape, bounds), ...(isSafe ? [`Returns false after an error: ${library}_last_error says which.`] : [])];
  return `${commentInC(note)}${isSafe ? "bool " : given}${fn.name}(${list.join(", ") || "void"});\n`;
}

export function writeHeader(library: string, fns: LibFn[]): string {
  const guard = `SYND_${library.toUpperCase()}_H`;
  const parts = [
    `// Written by synd. The next build writes it anew.\n#ifndef ${guard}\n#define ${guard}\n`,
    "#include <stdbool.h>\n#include <stddef.h>\n#include <stdint.h>\n",
    '#ifdef __cplusplus\nextern "C" {\n#endif\n',
    ...allStructs(fns).map(structInC),
    ...fns.map((shape) => functionInC(shape, library)),
    `// Gives back a text, bytes or a list that a function has returned. NULL is nothing to give back.\nvoid ${library}_free(void *block);\n`,
    `// What the last function that has failed on this thread has to say. The text stays until another one fails there.\nconst char *${library}_last_error(void);\n`,
    "#ifdef __cplusplus\n}\n#endif\n",
    "#endif\n",
  ];
  return parts.join("\n");
}

// ---- Python ----

const wordsOfPython = new Set(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(" "),
);

// The names of the module itself begin with `_`.
const freeOfPython = (free: (name: string) => string) => (name: string): string => free(name.replace(/^(_+)(.*)$/, (_, signs: string, rest: string) => `${rest}${signs}`));
const isWordOfPython = (name: string): boolean => wordsOfPython.has(name);

const nameInPython = (name: string): string => (isWordOfPython(name) ? `${name}_` : name);
const classOf = (type: Type): string => (type.kind === "adt" ? nameInPython(type.def.name) : "");

const quoted = (text: string): string => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const docOf = (lines: string[], indent: string): string => {
  const text = lines.map((line) => line.replaceAll("\\", "\\\\").replaceAll('"', '\\"')).join(`\n${indent}`).replace(/^ +$/gm, "");
  return lines.length > 1 ? `${indent}"""${text}\n${indent}"""\n` : `${indent}"""${text}"""\n`;
};

const codeOf = (type: Type): string => (isWhole(type) ? `${type.isSigned ? "I" : "U"}${type.bits}` : type.kind === "float" ? `F${type.bits}` : type.kind === "bool" ? "BOOL" : "PTR");

function kindInPython(kind: LibFn["ret"], type: Type): string {
  if (kind === "unit") return "None";
  if (kind === "str" || kind === "buf") return `_${kind.toUpperCase()}`;
  if (kind === "list") return `_List(_${codeOf(itemOf(type))})`;
  return kind === "struct" ? `_Plain(${classOf(type)})` : `_${codeOf(type)}`;
}

function hintOf(kind: LibFn["ret"], type: Type): string {
  if (kind === "unit") return "None";
  if (kind === "str") return "str";
  if (kind === "buf") return "bytes";
  if (kind === "list") return `list[${hintOf("number", itemOf(type))}]`;
  if (kind === "struct") return classOf(type);
  return type.kind === "ptr" ? "int | None" : type.kind === "bool" ? "bool" : type.kind === "float" ? "float" : "int";
}

function fieldInPython(type: Type): { code: string; hint: string } {
  if (type.kind === "array") {
    const { code } = fieldInPython(type.item);
    return { code: `${type.item.kind === "array" ? `(${code})` : code} * ${type.size.kind === "count" ? type.size.value : 0}`, hint: "_c.Array" };
  }
  if (type.kind === "adt") return { code: classOf(type), hint: classOf(type) };
  return { code: `_${codeOf(type)}.kind`, hint: hintOf("number", type) };
}

const namesInPython = (names: string[]): string[] => names.map(freeOfPython(namer(isWordOfPython)));
const fieldNames = (def: Adt): string[] => namesInPython(fieldsOf(def).map(({ name }) => name));

function structInPython(def: Adt): string {
  const own = fieldNames(def);
  const fields = fieldsOf(def).map(({ name, type }, at) => ({ name: own[at] ?? name, ...fieldInPython(type) }));
  const note = noteAbove(def.span);
  // The first line says how fields are packed; from 3.14 on Python wants to know whose rules these are.
  const packed = def.markers.has("packed") ? '    _layout_ = "ms"\n    _pack_ = 1\n' : "";
  const list = fields.map(({ name, code }) => `(${quoted(name)}, ${code})`).join(", ");
  const hints = fields.map(({ name, hint }) => `    ${name}: ${hint}\n`).join("");
  return `class ${nameInPython(def.name)}(_Struct):\n${note.length > 0 ? `${docOf(note, "    ")}\n` : ""}${packed}    _fields_ = [${list}]\n${hints}`;
}

const borderOf = (value: Limit["min"]): string => (value === undefined ? "None" : String(value));

function limitInPython({ path, limit }: Bound): string {
  const shown = quoted(showLimit(limit));
  if (limit.values) return `_Among([${limit.values.map(quoted).join(", ")}], ${shown})`;
  return `_L${limit.isLength ? "ength" : "imit"}([${path.slice(1).map(quoted).join(", ")}], ${borderOf(limit.min)}, ${borderOf(limit.max)}, ${shown})`;
}

function functionInPython(shape: LibFn): string {
  const { fn, params, ret, retType, isSafe } = shape;
  const names = namesInPython(params.map(({ name }) => name));
  const bounds = params.map((param, at) => boundsThere(param, names[at] ?? "", fn.params[at]?.limit, fieldNames));
  const specs = params.map(({ kind, type }, at) => `(${[quoted(names[at] ?? ""), kindInPython(kind, type), ...(bounds[at] ?? []).map(limitInPython)].join(", ")})`);
  const list = params.map(({ kind, type }, at) => `${names[at]}: ${hintOf(kind, type)}`).join(", ");
  const note = noteOf(shape, bounds.flat());
  const call = `_call_${fn.name}`;
  return (
    `${call} = _bind(${quoted(fn.name)}, [${specs.join(", ")}], ${kindInPython(ret, retType)}${isSafe ? ", may_fail=True" : ""})\n\n\n` +
    `def ${nameInPython(fn.name)}(${list}) -> ${hintOf(ret, retType)}:\n${note.length > 0 ? docOf(note, "    ") : ""}    return ${call}(${names.join(", ")})\n`
  );
}

export function writeBindings(fns: LibFn[]): string {
  const structs = allStructs(fns);
  const names = [...structs.map(({ name }) => name), ...fns.map(({ fn }) => fn.name)].map(nameInPython);
  return [`__all__ = [${names.map(quoted).join(", ")}]\n`, ...structs.map(structInPython), ...fns.map(functionInPython)].join("\n\n");
}

// The files by the names that Python has for systems. The one that is being built may have a name of its own.
const usualFiles = (name: string): Record<string, string> => ({ win32: `${name}.dll`, darwin: `lib${name}.dylib`, linux: `lib${name}.so` });

export function writePython(template: string, { name, file, python }: Library, family: Family): string {
  const platform = { windows: "win32", macos: "darwin", linux: "linux", wasm: "" }[family];
  const files = Object.entries({ ...usualFiles(name), [platform]: file }).map(([system, one]) => `${quoted(system)}: ${quoted(one)}`);
  return template
    .replace("/* about */", () => `The library ${name}.`)
    .replace("/* files */", () => `{${files.join(", ")}}`)
    .replaceAll("/* name */", name)
    .replace("/* functions */\n", () => python);
}
