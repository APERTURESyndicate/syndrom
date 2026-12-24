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

// A module of the library by its path, or a type that every program knows: `list`, `str`, `option`.
export function documentLibrary(name: string, { files }: System): ModuleDoc | undefined {
  const all = stdFiles[files];
  const source = name.startsWith("std/") ? all[name] : undefined;
  if (source !== undefined && !name.startsWith(corePrefix)) return parsed(name, source);
  const core = Object.entries(all).filter(([path]) => path.startsWith(corePrefix));
  // Reading the whole core takes a while; most of it does not have the name at all.
  const word = new RegExp(`\\b${name.replace(/[^\p{L}\p{N}_]/gu, "")}\\b`, "u");
  const found = core.filter(([, text]) => word.test(text)).flatMap(([path, text]) => parsed(path, text).items.filter((item) => item.name === name));
  const [first, ...more] = found;
  if (!first) return undefined;
  const item = more.reduce<DocItem>(
    (whole, { heads, members, does }) => ({ ...whole, heads: [...whole.heads, ...heads], members: [...whole.members, ...members], does: [...whole.does, ...does] }),
    first,
  );
  return { path: name, about: "", items: [item] };
}
