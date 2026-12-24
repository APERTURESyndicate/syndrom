import { readFileSync } from "node:fs";
import { stdFiles } from "../../../std/index.ts";
import { lexFile } from "../lex/lexer.ts";
import { parseProgram } from "../parse/parser.ts";
import type { Module } from "../sema/defs.ts";
import type { System } from "../system.ts";
import { documentModule, type DocItem, type ModuleDoc } from "./collect.ts";

const corePrefix = "std/core/";

function parsed(path: string, source: string): ModuleDoc {
  return documentModule(path, source, parseProgram(path, lexFile(path, source).tokens), true);
}

export function documentFile(file: string): ModuleDoc {
  const source = readFileSync(file, "utf8");
  return documentModule(file.replaceAll("\\", "/"), source, parseProgram(file, lexFile(file, source).tokens));
}

// What a program is made of, without the library and without files of data.
export function documentProgram(modules: Module[]): ModuleDoc[] {
  const own = modules.filter((module) => !module.isStd && module.data === undefined && module.writtenFor === undefined);
  const docs = own.map((module) => documentModule(module.path, readFileSync(module.file, "utf8"), module.ast));
  return docs.filter(({ about, items }) => about !== "" || items.length > 0);
}

// Every module that a program can `use` on this system.
export function documentStd({ files }: System): ModuleDoc[] {
  const open = Object.entries(stdFiles[files]).filter(([path]) => !path.startsWith(corePrefix) && !path.startsWith("std/_"));
  return open.map(([path, source]) => parsed(path, source)).sort((a, b) => (a.path < b.path ? -1 : 1));
}

const wholeNumbers = ["int", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64"];

// The names that the core tells about this type under: numbers have most of their methods together.
function namesOf(name: string): string[] {
  if (wholeNumbers.includes(name)) return [name, "_Num", "_Int"];
  return name === "float" || name === "f32" ? [name, "_Num", "_Float"] : [name];
}

const joined = (items: DocItem[]): Map<string, DocItem> => {
  const all = new Map<string, DocItem>();
  for (const item of items) {
    const { heads, members, does } = all.get(item.name) ?? { heads: [], members: [], does: [] };
    all.set(item.name, { ...item, heads: [...heads, ...item.heads], members: [...members, ...item.members], does: [...does, ...item.does] });
  }
  return all;
};

const coreAbout =
  "What every program knows without `use`: the functions, then the types and contracts. `synd doc list` tells what a type can do, and so for the others; the numbers are `synd doc int` and `synd doc float`.";

// All that is visible in every program: functions whole, types by their first lines.
function documentCore(core: [string, string][]): ModuleDoc {
  const items = [...joined(core.flatMap(([path, text]) => parsed(path, text).items)).values()].filter(({ name, heads }) => heads.length > 0 && !name.startsWith("_"));
  const byName = items.sort((a, b) => (a.name < b.name ? -1 : 1));
  const types = byName.filter(({ kind }) => kind !== "fn").map((item) => ({ ...item, members: [], does: [] }));
  return { path: "core", about: coreAbout, items: [...byName.filter(({ kind }) => kind === "fn"), ...types] };
}

// A module of the library by its path, a type that every program knows (`list`, `str`, `option`), or all of `core`.
export function documentLibrary(name: string, { files }: System): ModuleDoc | undefined {
  const all = stdFiles[files];
  const source = name.startsWith("std/") ? all[name] : undefined;
  if (source !== undefined && !name.startsWith(corePrefix)) return parsed(name, source);
  const core = Object.entries(all).filter(([path]) => path.startsWith(corePrefix));
  if (name === "core") return documentCore(core);
  const names = namesOf(name);
  // Reading the whole core takes a while; most of it does not have the name at all.
  const word = new RegExp(`\\b(?:${names.map((one) => one.replace(/[^\p{L}\p{N}_]/gu, "")).join("|")})\\b`, "u");
  const found = core.filter(([, text]) => word.test(text)).flatMap(([path, text]) => parsed(path, text).items.filter((item) => names.includes(item.name)));
  const item = joined(found.map((one) => ({ ...one, name }))).get(name);
  return item && { path: name, about: "", items: [item] };
}
