import { ownVersion } from "../packages/version.ts";
import type { Program } from "../sema/collect.ts";
import { gameBefore, type Adt, type FieldDef, type Fn } from "../sema/defs.ts";
import { layoutNumber, leadsTo, shapeOf, unpackable, type GameFn } from "../sema/pack.ts";
import { adtOf, paramOf, showBorder, showLimit, showType, type Limit, type Type } from "../sema/types.ts";
import { noteAbove, oneLine } from "./c-glue.ts";

// The two sides of a game and its rules, as the compiler tells of them: what the module says about itself, and the Rust
// code for the game. self/driver/game_glue.synd writes the same.

const hex = (value: bigint): string => value.toString(16).padStart(16, "0");
const noteOf = ({ span }: { span: Adt["span"] }): string => noteAbove(span).join("\n");
const byName = (a: Fn, b: Fn): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// The types of the program that a value of this type may have in it, each once, in the order of the first meeting.
function typesIn(type: Type, found: Set<Adt>): void {
  if (type.kind === "array") return typesIn(type.item, found);
  if (type.kind !== "adt") return;
  for (const arg of type.args) typesIn(arg, found);
  if (type.def.module.isStd || found.has(type.def)) return;
  found.add(type.def);
  for (const { fields } of type.def.variants) for (const field of fields) typesIn(field.type, found);
}

const typesOf = (fns: Fn[]): Adt[] => {
  const found = new Set<Adt>();
  for (const { params, ok } of fns) for (const type of [...params.map((param) => param.type), ok]) typesIn(type, found);
  return [...found];
};

// ---- What a module says about itself: the section `syndrom.rules`, and about a game the same,
// so that the two can be compared and a difference can be named. ----

function limitsIn(limit: Limit | undefined): Record<string, unknown> {
  if (!limit) return {};
  if (limit.values) return { values: limit.values };
  // Numbers come as texts, as `print` shows them: so nothing of an `Fx` or a `decimal` is lost.
  return { ...(limit.min !== undefined && { min: showBorder(limit.min) }), ...(limit.max !== undefined && { max: showBorder(limit.max) }) };
}

const fieldIn = ({ name, type, limit }: Pick<FieldDef, "name" | "type" | "limit">): Record<string, unknown> => ({ name, type: showType(type), ...limitsIn(limit) });

function typeIn(adt: Adt): Record<string, unknown> {
  const head = { name: adt.name, about: noteOf(adt), ...(adt.params.length > 0 && { params: adt.params.map(({ name }) => name) }) };
  if (adt.kind === "struct") return { ...head, fields: (adt.variants[0]?.fields ?? []).map(fieldIn) };
  return { ...head, variants: adt.variants.map(({ name, fields }) => ({ name, fields: fields.map(fieldIn) })) };
}

const functionIn = (fn: Fn): Record<string, unknown> => ({
  name: fn.name,
  about: noteOf(fn),
  params: fn.params.map((param) => ({ ...fieldIn(param), shape: hex(shapeOf(param.type)) })),
  returns: showType(fn.ok),
  shape: hex(shapeOf(fn.ok)),
  fails: fn.isSafe,
});

const takenIn = (all: GameFn[]): Record<string, unknown>[] => all.toSorted((a, b) => byName(a.fn, b.fn)).map(({ fn, game }) => ({ from: game, ...functionIn(fn) }));

// `isUsed`: whether the module calls the function of the game at all.
export function describeRules({ gameFns, gameExports }: Program, isUsed: (fn: Fn) => boolean): string {
  const taken = gameFns.filter(({ fn }) => isUsed(fn));
  const given = gameExports.map(({ fn }) => fn);
  const types = typesOf([...given, ...taken.map(({ fn }) => fn)]);
  return JSON.stringify({ layout: layoutNumber, syndrom: ownVersion, takes: takenIn(taken), gives: given.map(functionIn), types: types.map(typeIn) });
}

// As rules would tell of themselves that take everything. Without the version of the compiler: the file stays the same.
const describeGame = (given: GameFn[]): string => JSON.stringify({ layout: layoutNumber, takes: takenIn(given), gives: [], types: typesOf(given.map(({ fn }) => fn)).map(typeIn) });

// ---- Rust ----

const wordsOfRust = new Set(
  "as async await break const continue dyn else enum extern false fn for gen if impl in let loop match mod move mut pub ref return static struct trait true type unsafe use where while abstract become box do final macro override priv try typeof unsized virtual yield".split(" "),
);
// These cannot be written with `r#`.
const closedInRust = new Set(["self", "Self", "super", "crate", "_"]);
const nameInRust = (name: string): string => (closedInRust.has(name) ? `${name}_` : wordsOfRust.has(name) ? `r#${name}` : name);

const textInRust = (text: string): string => `"${text.replace(/["\\]/g, "\\$&").replace(/[\u0000-\u001F\u007F]/g, (sign) => `\\u{${sign.charCodeAt(0).toString(16)}}`)}"`;

const simpleInRust: Record<string, string> = { bool: "bool", str: "String", fx: "Fx", decimal: "Decimal" };
const wrapsInRust: Record<string, string> = { option: "Option", list: "Vec", buf: "Vec", map: "Map", set: "Set", box: "Box" };

function typeInRust(type: Type): string {
  if (type.kind === "int") return `${type.isSigned ? "i" : "u"}${type.bits}`;
  if (type.kind === "float") return `f${type.bits}`;
  if (type.kind === "unit") return "()";
  if (type.kind === "param") return type.param.name;
  if (type.kind === "array") return `[${typeInRust(type.item)}; ${type.size.kind === "count" ? type.size.value : typeInRust(type.size)}]`;
  if (type.kind !== "adt") return showType(type);
  const { def, args } = type;
  const own = def.module.isStd ? (simpleInRust[def.lang ?? ""] ?? wrapsInRust[def.lang ?? ""] ?? def.name) : nameInRust(def.name);
  return args.length > 0 ? `${own}<${args.map(typeInRust).join(", ")}>` : own;
}

const commentInRust = (lines: string[], indent = ""): string => lines.map((line) => `${indent}///${line === "" ? "" : ` ${line}`}\n`).join("");

function fieldNote({ span, limit }: FieldDef, isApart: boolean): string[] {
  return [...(isApart ? noteAbove(span) : []), ...(limit ? [`The rules take ${showLimit(limit)}.`] : [])];
}

function definitionInRust(adt: Adt): string {
  const head = `${commentInRust(noteAbove(adt.span))}#[derive(Clone, Debug, PartialEq)]\npub ${adt.kind} ${nameInRust(adt.name)}${paramsInRust(adt, "")} {\n`;
  if (adt.kind === "struct") {
    const fields = (adt.variants[0]?.fields ?? []).map((field) => `${commentInRust(fieldNote(field, true), "    ")}    pub ${nameInRust(field.name)}: ${typeInRust(field.type)},\n`);
    return `${head}${fields.join("")}}\n`;
  }
  const variants = adt.variants.map(({ name, span, fields }) => {
    const list = fields.map((field) => `${nameInRust(field.name)}: ${typeInRust(field.type)}`).join(", ");
    return `${commentInRust([...noteAbove(span), ...fields.flatMap((field) => fieldNote(field, false).map((line) => `\`${field.name}\`: ${line}`))], "    ")}    ${nameInRust(name)}${fields.length > 0 ? ` { ${list} }` : ""},\n`;
  });
  return `${head}${variants.join("")}}\n`;
}

const paramsInRust = ({ params }: Adt, bound: string): string => (params.length > 0 ? `<${params.map(({ name, role }) => (role === "size" ? `const ${name}: usize` : `${name}${bound}`)).join(", ")}>` : "");

// A type that leads back to itself is known there by its name: see `shapeOf` in sema/pack.ts.
function shapeInRust(adt: Adt, type: Type): string {
  return leadsTo(adt, type) ? `name_shape(${textInRust(showType(type))})` : `<${typeInRust(type)}>::shape()`;
}

function packingInRust(adt: Adt): string {
  const isEnum = adt.kind === "enum";
  const own = nameInRust(adt.name);
  const args = adt.params.length > 0 ? `<${adt.params.map(({ name }) => name).join(", ")}>` : "";
  const shape = [`        let shape = name_shape(${textInRust(`${adt.kind} ${adt.name}`)});\n`];
  const packs: string[] = [];
  const reads: string[] = [];
  adt.variants.forEach(({ name, fields }, at) => {
    if (isEnum) shape.push(`        let shape = with_shape(shape, name_shape(${textInRust(name)}));\n`);
    for (const field of fields) shape.push(`        let shape = with_shape(with_shape(shape, name_shape(${textInRust(field.name)})), ${shapeInRust(adt, field.type)});\n`);
    const names = fields.map((field) => nameInRust(field.name));
    if (!isEnum) {
      packs.push(...names.map((one) => `        self.${one}.pack(out);\n`));
      reads.push(`        Ok(Self {\n${names.map((one) => `            ${one}: Pack::unpack(from)?,\n`).join("")}        })\n`);
      return;
    }
    const pattern = `${own}::${nameInRust(name)}${names.length > 0 ? ` { ${names.join(", ")} }` : ""}`;
    packs.push(`            ${pattern} => {\n                ${at}u8.pack(out);\n${names.map((one) => `                ${one}.pack(out);\n`).join("")}            }\n`);
    const fill = names.length > 0 ? ` {\n${names.map((one) => `                ${one}: Pack::unpack(from)?,\n`).join("")}            }` : "";
    reads.push(`            ${at} => ${own}::${nameInRust(name)}${fill},\n`);
  });
  const body = isEnum ? `        match self {\n${packs.join("")}        }\n` : packs.join("");
  const read = isEnum ? `        Ok(match u8::unpack(from)? {\n${reads.join("")}            number => return Err(Wrong::variant(${textInRust(adt.name)}, number)),\n        })\n` : reads.join("");
  return [
    `impl${paramsInRust(adt, ": Pack")} Pack for ${own}${args} {\n`,
    `    fn shape() -> u64 {\n${shape.join("")}        shape\n    }\n\n`,
    `    fn pack(&self, out: &mut Out) {\n${body}    }\n\n`,
    `    fn unpack(from: &mut Bytes<'_>) -> Result<Self, Wrong> {\n${read}    }\n}\n`,
  ].join("");
}

// How a parameter comes over the border: as a number of WebAssembly, or as the place and the size of a block.
function rawInRust(type: Type): { raw: string; take: (name: string) => string } | undefined {
  if (type.kind === "int") {
    const own = typeInRust(type);
    const raw = type.bits === 64 ? "i64" : "i32";
    return { raw, take: (name) => (own === raw ? name : `${name} as ${own}`) };
  }
  if (type.kind === "bool") return { raw: "i32", take: (name) => `${name} != 0` };
  if (type.kind === "adt" && type.def.lang === "fx") return { raw: "i64", take: (name) => `Fx::from_bits(${name})` };
  return undefined;
}

function methodInRust(fn: Fn): string {
  const params = fn.params.map(({ name, type }) => `, ${nameInRust(name)}: ${typeInRust(type)}`).join("");
  const ok = typeInRust(fn.ok);
  const back = fn.isSafe ? ` -> Result<${ok}, String>` : fn.ok.kind === "unit" ? "" : ` -> ${ok}`;
  return `${commentInRust(noteAbove(fn.span), "    ")}    fn ${nameInRust(fn.name)}(&mut self${params})${back};\n`;
}

function linkInRust(fn: Fn, game: string): string {
  const taken = fn.params.map(({ type }, at) => ({ at, way: rawInRust(type) }));
  const params = taken.map(({ at, way }) => (way ? `, a${at}: ${way.raw}` : `, a${at}: i32, n${at}: i32`)).join("");
  const reads = taken.map(({ at, way }) => `                let v${at} = ${way ? way.take(`a${at}`) : `take(&mut inside, a${at}, n${at})?`};\n`).join("");
  const call = `inside.data_mut().game.${nameInRust(fn.name)}(${taken.map(({ at }) => `v${at}`).join(", ")})`;
  const way = fn.isSafe ? undefined : rawInRust(fn.ok);
  const isVoid = fn.ok.kind === "unit" && !fn.isSafe;
  const raw = isVoid ? "()" : (way?.raw ?? "i64");
  const own = typeInRust(fn.ok);
  const plain = own === "Fx" ? "made.to_bits()" : own === raw ? "made" : `made as ${raw}`;
  const end = isVoid ? `                ${call};\n                Ok(())\n` : `                let made = ${call};\n                ${way ? `Ok(${plain})` : "give(&mut inside, &made)"}\n`;
  return `            linker.func_wrap(${textInRust(game)}, ${textInRust(fn.name)}, |mut inside: Inside<'_, G>${params}| -> Answer<${raw}> {\n${reads}${end}            })?;\n`;
}

// The whole file. `source` is how its first line calls the description.
export function writeRust({ gameFns, adts }: Program, entry: Adt["module"], source: string): string {
  const given = gameFns.filter(({ game }) => game !== gameBefore);
  const fns = given.map(({ fn }) => fn);
  const found = new Set(typesOf(fns));
  // Rules give and take types that no function of the game has: these are in the same file.
  for (const adt of adts) if (adt.module === entry && !unpackable(adtOf(adt, adt.params.map(paramOf)), true)) typesIn(adtOf(adt, adt.params.map(paramOf)), found);
  const types = [...found];
  const parts = [
    `// Written by \`synd build --emit rust ${oneLine(source)}\`: change that file and write this one again.\n#![allow(clippy::all, non_camel_case_types, non_snake_case, unused_imports, unused_mut)]\n\nuse syndrom_rules::glue::*;\n`,
    ...types.flatMap((adt) => [definitionInRust(adt), packingInRust(adt)]),
  ];
  if (fns.length > 0) {
    parts.push(
      `/// What the game gives to its rules.\npub trait Game: Send + 'static {\n${fns.map(methodInRust).join("\n")}}\n`,
      `/// For \`Rules::load\`.\npub fn api<G: Game>() -> Api<G> {\n    Api {\n        about: ${textInRust(describeGame(given))},\n        link: |linker| {\n${given.map(({ fn, game }) => linkInRust(fn, game)).join("")}            Ok(())\n        },\n    }\n}\n`,
    );
  }
  return parts.join("\n");
}
