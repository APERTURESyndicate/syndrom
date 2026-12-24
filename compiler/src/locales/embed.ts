import type { Diag } from "../diag.ts";
import type { Module } from "../sema/defs.ts";
import { messageFor, openCatalog, type Catalog, type Param } from "./catalog.ts";
import { languageOf, readLanguages, rowsName, rowsOf } from "./rules.ts";
import { encode, pack, sizeOf } from "./text.ts";

// The messages of a program: what `i18n.t` may name and what lies in the program for it.
export type Messages = {
  catalogs: Catalog[];
  // The number of a message by its folder and key.
  numbers: Map<string, number>;
};

export const i18nPath = "std/i18n";
const dataPath = "std/_i18n_data";

type Entry = { catalog: Catalog; key: string; params: Param[] };

const kindLetters: Record<Param["type"], string> = { any: "a", number: "n", date: "d", bool: "b", word: "s" };

export const numberKey = (catalog: Catalog, key: string): string => `${catalog.folder}\n${key}`;

// Reads the folders that the program uses and puts their texts into the constants of std/i18n. Nothing happens in a
// program without std/i18n: there a `.synx` file is only what it says.
export function embedMessages(modules: Module[], report: (diags: Diag[], warnings: Diag[]) => void): Messages {
  const messages: Messages = { catalogs: [], numbers: new Map() };
  const library = modules.find((module) => module.path === i18nPath);
  const data = modules.find((module) => module.path === dataPath);
  if (!library || !data) return messages;
  const languages = readLanguages(rowsOf(data));
  const folders = new Set<string>();
  for (const module of modules) {
    const locales = module.data?.locales;
    if (!locales || folders.has(locales.folder)) continue;
    folders.add(locales.folder);
    const { catalog, diags, warnings } = openCatalog(locales, tagOf(module), languages);
    report(diags, warnings);
    if (catalog) messages.catalogs.push(catalog);
  }
  if (messages.catalogs.length === 0) return messages;
  // Those of the program itself go first: the languages are theirs, and so is a key that a package has as well.
  messages.catalogs.sort((a, b) => Number(a.isPackage) - Number(b.isPackage));
  report(unevenFolders(messages.catalogs), []);
  const locales = localesOf(messages.catalogs);
  const book = write(messages, locales);
  for (const [name, text] of Object.entries(book.texts)) replace(library, name, stringOf(text));
  replace(library, "_I18N_COUNT", { kind: "int", value: BigInt(locales.length) });
  replace(data, rowsName, stringOf(rowsFor(rowsOf(data), book.sources)));
  return messages;
}

const tagOf = (module: Module): string => module.file.replace(/^.*\//, "").replace(/\.synx$/, "");

// Two folders of one program speak the same languages: otherwise a part of it would stay in another one.
function unevenFolders(catalogs: Catalog[]): Diag[] {
  const own = catalogs.filter((catalog) => !catalog.isPackage);
  const all = new Set(own.flatMap(({ files }) => [...files.keys()]));
  return own.flatMap(({ files, folder, main }) => {
    const missing = [...all].filter((tag) => !files.has(tag));
    return missing.length === 0 ? [] : [{ code: "E5001", span: main.top, message: `the folder ${folder} lacks ${missing.map((tag) => `${tag}.synx`).join(", ")}, while another locales folder has these languages` }];
  });
}

// The languages a program can be switched to, the main one first.
function localesOf(catalogs: Catalog[]): string[] {
  const own = catalogs.filter((catalog) => !catalog.isPackage);
  const from = own.length > 0 ? own : catalogs;
  return [...new Set(from.flatMap(({ main, files }) => [main.tag, ...files.keys()]))];
}

type Book = { texts: Record<string, string>; sources: string[] };

const compareBytes = (a: Entry, b: Entry): number => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key));

// Texts lie one after another, equal ones once. The keys are in order so that a program finds one by halves.
function write({ catalogs, numbers }: Messages, locales: string[]): Book {
  const entries = catalogs.flatMap((catalog) => [...catalog.params].map(([key, params]): Entry => ({ catalog, key, params })));
  const first = new Map<string, Entry>();
  for (const entry of entries) if (!first.has(entry.key)) first.set(entry.key, entry);
  const named = [...first.values()].sort(compareBytes);
  const ordered = [...named, ...entries.filter((entry) => first.get(entry.key) !== entry)];
  const sources = [...locales];
  const texts = new Pool();
  const index: string[] = [];
  ordered.forEach(({ catalog, key, params }, number) => {
    numbers.set(numberKey(catalog, key), number);
    for (const locale of locales) {
      const found = messageFor(catalog, locale, key);
      if (!found) throw new Error(`write: ${key} has no text`);
      if (!sources.includes(found.tag)) sources.push(found.tag);
      const text = pack(found.message.pieces, params.map((param) => param.name));
      index.push(encode(texts.add(text), 4) + encode(sizeOf(text), 3) + encode(sources.indexOf(found.tag), 2));
    }
  });
  const keys = new Pool();
  const starts = named.map(({ key, params }) => keys.append([key, ...params.map(({ name, type }) => kindLetters[type] + name)].join("\u{1}")));
  return {
    sources,
    texts: {
      _I18N_LOCALES: locales.join("\n"),
      _I18N_SOURCES: sources.join("\n"),
      _I18N_TEXTS: texts.text,
      _I18N_INDEX: index.join(""),
      _I18N_KEYS: keys.text,
      _I18N_KEYS_AT: [...starts, keys.size].map((start) => encode(start, 4)).join(""),
    },
  };
}

// Many texts in one.
class Pool {
  private readonly parts: string[] = [];
  private readonly known = new Map<string, number>();
  size = 0;

  get text(): string {
    return this.parts.join("");
  }

  append(text: string): number {
    const at = this.size;
    this.parts.push(text);
    this.size += sizeOf(text);
    return at;
  }

  add(text: string): number {
    const at = this.known.get(text) ?? this.append(text);
    this.known.set(text, at);
    return at;
  }
}

// Only the languages of the messages stay in the program: it cannot be switched to another one.
function rowsFor(rows: string[], tags: string[]): string {
  const languages = new Set(["root", ...tags.map(languageOf)]);
  return rows.filter((row) => languages.has(languageOf(row.replace(/\|.*$/s, "")))).join("\n");
}

type Value = { kind: "str"; parts: { text: string }[]; isRaw: boolean } | { kind: "int"; value: bigint };

const stringOf = (text: string): Value => ({ kind: "str", parts: [{ text }], isRaw: false });

function replace(module: Module, name: string, value: Value): void {
  const def = module.scope.get(name);
  if (def?.kind !== "const" || def.const.decl.kind !== "decl") throw new Error(`${module.path}: no constant ${name}`);
  const { decl } = def.const;
  // The tree of the library is shared by all programs, so the declaration is copied and not changed.
  def.const.decl = { ...decl, init: { ...value, span: decl.span } };
}
