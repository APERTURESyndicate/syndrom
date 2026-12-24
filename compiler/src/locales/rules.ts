import type { Module } from "../sema/defs.ts";

// What the library knows about languages: the rows of std/_i18n_data, the same that a program reads when it runs.
export type Languages = Map<string, { cardinal: string; ordinal: string }>;

export const rowsName = "_I18N_ROWS";

const categoryNames: Record<string, string> = { z: "zero", o: "one", t: "two", f: "few", m: "many" };
export const categories = [...Object.values(categoryNames), "other"];
export const letterOf = (category: string): string => Object.keys(categoryNames).find((letter) => categoryNames[letter] === category) ?? "x";

export function rowsOf(data: Module): string[] {
  const def = data.scope.get(rowsName);
  const init = def?.kind === "const" && def.const.decl.kind === "decl" ? def.const.decl.init : undefined;
  if (init?.kind !== "str") throw new Error("std/_i18n_data: no rows");
  return init.parts.map((part) => ("text" in part ? part.text : "")).join("").split("\n");
}

export function readLanguages(rows: string[]): Languages {
  const all: Languages = new Map();
  for (const row of rows) {
    const [tag = "", parent = "", , cardinal = "", ordinal = ""] = row.split("|");
    const above = all.get(parent);
    if (tag !== "root") all.set(tag, { cardinal: cardinal || (above?.cardinal ?? ""), ordinal: ordinal || (above?.ordinal ?? "") });
  }
  return all;
}

export const languageOf = (tag: string): string => tag.replace(/-.*$/, "");

export type Categories = { known: string[]; required: string[] };

// The categories a language has. Those that no count of things falls into may be left out: they are for fractions
// and for whole millions, and `other` stands in for them.
export function categoriesOf(languages: Languages, tag: string, isOrdinal: boolean): Categories | undefined {
  const row = languages.get(tag) ?? languages.get(languageOf(tag));
  if (!row) return undefined;
  const known: string[] = [];
  const required: string[] = [];
  for (const rule of (isOrdinal ? row.ordinal : row.cardinal).split(";").filter((one) => one !== "")) {
    const name = categoryNames[rule.charAt(0)] ?? "other";
    known.push(name);
    if (rule.slice(2).split("/").some((part) => !/[vf]!0|1000000/.test(part))) required.push(name);
  }
  return { known: [...known, "other"], required: [...required, "other"] };
}
