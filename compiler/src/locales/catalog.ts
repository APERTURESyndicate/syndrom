import type { Diag, Span } from "../diag.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Locales } from "../sema/defs.ts";
import { LocaleReader, type LocaleFile, type Message } from "./file.ts";
import type { Languages } from "./rules.ts";
import { piecesIn, type ParamType, type Piece } from "./text.ts";

export type Param = { name: string; type: ParamType };

// A folder `locales` with everything checked: the same messages with the same parameters in every language.
export type Catalog = {
  folder: string;
  isPackage: boolean;
  main: LocaleFile;
  files: Map<string, LocaleFile>;
  params: Map<string, Param[]>;
};

// The first few names of a long list.
function some(names: string[]): string {
  const shown = names.slice(0, 5).join(", ");
  return names.length > 5 ? `${shown} and ${names.length - 5} more` : shown;
}

type Use = Extract<Piece, { kind: "param" | "choice" }>;

const usesOf = (message: Message): Use[] => [...piecesIn(message.pieces)].filter((piece) => piece.kind !== "text");

function typeOf(use: Use): ParamType {
  if (use.kind === "param") return use.type;
  if (use.mode !== "select") return "number";
  return use.branches.some(({ key }) => key === "*") ? "word" : "bool";
}

const typeNames: Record<ParamType, string> = { any: "any value", number: "a number", date: "a date", bool: "bool", word: "a word" };

class Checker {
  readonly diags: Diag[] = [];
  readonly warnings: Diag[] = [];

  constructor(private readonly main: LocaleFile, private readonly files: Map<string, LocaleFile>) {}

  private report(span: Span, message: string): void {
    this.diags.push({ code: "E5001", span, message });
  }

  // Follows `{fallback}` to a file that has none: that one has to have every message.
  checkFallbacks(): void {
    for (const file of this.files.values()) {
      const seen = [file.tag];
      for (let at = file.fallback; at; at = this.files.get(at.tag)?.fallback) {
        const { tag, span } = at;
        if (!this.files.has(tag)) {
          const near = closestName(tag, [...this.files.keys()]);
          this.report(span, `there is no fallback language \`${tag}\` next to it${near ? `; did you mean \`${near}\`?` : `, there are: ${[...this.files.keys()].join(", ")}`}`);
          break;
        }
        if (seen.includes(tag)) {
          this.report(span, `fallback languages form a cycle: ${[...seen, tag].join(" → ")}`);
          file.fallback = undefined;
          break;
        }
        seen.push(tag);
      }
    }
  }

  checkFile(file: LocaleFile): void {
    const { main } = this;
    if (file === main || file.isRefused || main.isRefused) return;
    const missing: string[] = [];
    for (const [key, message] of main.messages) {
      const own = file.messages.get(key);
      if (file.broken.has(key)) continue;
      if (!own || (own.isEmpty && !message.isEmpty)) missing.push(key);
      else this.checkParams(key, message, own, file);
    }
    if (missing.length > 0) this.reportMissing(file, missing);
    for (const [key, { span }] of file.messages) {
      if (main.messages.has(key) || main.broken.has(key)) continue;
      const near = closestName(key, missing);
      this.report(span, `there is no key \`${key}\` in ${main.name}${near ? `; did you mean \`${near}\`?` : ": add it there or remove it here"}`);
    }
  }

  private reportMissing(file: LocaleFile, missing: string[]): void {
    const { fallback, top } = file;
    const what = missing.length === 1 ? "missing translation" : `missing translations (${missing.length})`;
    if (!fallback) {
      this.report(top, `${file.name}: ${what}: ${some(missing)}; add them, or allow taking them from another language with a \`{fallback} ${this.main.tag}\` line at the top of the file`);
      return;
    }
    this.warnings.push({ code: "W5001", span: fallback.span, message: `${file.name}: ${what}, taken from ${fallback.tag}: ${some(missing)}` });
  }

  private checkParams(key: string, wanted: Message, own: Message, file: LocaleFile): void {
    const [known, used] = [usesOf(wanted), usesOf(own)];
    const has = (uses: Use[], name: string): boolean => uses.some((use) => use.name === name);
    const extra = used.find((use) => !has(known, use.name));
    if (extra) {
      const near = closestName(extra.name, known.map((use) => use.name));
      this.report(extra.span, `\`${key}\`: there is no parameter {${extra.name}} in ${this.main.name}${near ? `; did you mean \`{${near}}\`?` : ""}`);
      return;
    }
    const lost = known.find((use) => use.kind === "param" && !has(used, use.name));
    if (lost) {
      this.report(own.span, `\`${key}\`: the translation has lost the parameter {${lost.name}}, which ${this.main.name} has`);
      return;
    }
    for (const name of new Set(used.map((use) => use.name))) this.checkUnits(key, name, known, used, file);
  }

  // `{price:currency EUR}` in one language and `{price:currency USD}` in another is a mistake, not a translation.
  private checkUnits(key: string, name: string, known: Use[], used: Use[], file: LocaleFile): void {
    const unitsOf = (uses: Use[]): string[] => [...new Set(uses.flatMap((use) => (use.kind === "param" && use.name === name ? use.units : [])))].sort();
    const [wanted, own] = [unitsOf(known), unitsOf(used)];
    if (wanted.join() === own.join()) return;
    const span = used.find((use) => use.kind === "param" && use.name === name)?.span ?? file.top;
    const show = (units: string[]): string => units.join(" + ") || "without a mode";
    this.report(span, `\`${key}\`: the parameter {${name}} is ${show(own)} here, but ${show(wanted)} in ${this.main.name}`);
  }

  // The narrowest type that every language asks for, in the order of the main one.
  paramsOf(key: string, message: Message): Param[] {
    const uses = [message, ...[...this.files.values()].filter((file) => file !== this.main).flatMap((file) => file.messages.get(key) ?? [])].flatMap(usesOf);
    const params = new Map(usesOf(message).map((use): [string, Param] => [use.name, { name: use.name, type: "any" }]));
    for (const use of uses) {
      const param = params.get(use.name);
      const type = typeOf(use);
      if (!param || type === "any" || type === param.type) continue;
      if (param.type !== "any") this.report(use.span, `\`${key}\`: the parameter {${use.name}} is ${typeNames[type]} here, but ${typeNames[param.type]} elsewhere`);
      else param.type = type;
    }
    if (params.size > maxParams) this.report(message.span, `\`${key}\`: more than ${maxParams} parameters`);
    return [...params.values()];
  }
}

const maxParams = 60;

function mainOf(used: LocaleFile, files: Map<string, LocaleFile>): LocaleFile {
  let main = used;
  for (let left = files.size; left > 0 && main.fallback; left--) main = files.get(main.fallback.tag) ?? main;
  return main;
}

export type Opened = { catalog?: Catalog; diags: Diag[]; warnings: Diag[] };

// `used` is the file that the program names in `use`: it leads to the main language.
export function openCatalog({ folder, isPackage, files }: Locales, used: string, languages: Languages): Opened {
  const reader = new LocaleReader(languages);
  const all = new Map(files.map((source): [string, LocaleFile] => [source.tag, reader.read(source)]));
  const own = all.get(used);
  if (!own) return { diags: reader.diags, warnings: [] };
  const main = mainOf(own, all);
  const checker = new Checker(main, all);
  checker.checkFallbacks();
  for (const file of all.values()) checker.checkFile(file);
  const params = new Map([...main.messages].map(([key, message]): [string, Param[]] => [key, checker.paramsOf(key, message)]));
  return { catalog: { folder, isPackage, main, files: all, params }, diags: [...reader.diags, ...checker.diags], warnings: checker.warnings };
}

// The text of a message for a language: its own, or that of the nearest language that has one.
export function messageFor(catalog: Catalog, tag: string, key: string): { message: Message; tag: string } | undefined {
  const { files, main } = catalog;
  const wanted = main.messages.get(key);
  if (!wanted) return undefined;
  const nearest = files.get(tag) ?? files.get(tag.replace(/-[^-]*$/, "")) ?? main;
  for (let file: LocaleFile | undefined = nearest, left = files.size; file && left > 0; left--) {
    const message = file.messages.get(key);
    if (message && (!message.isEmpty || wanted.isEmpty)) return { message, tag: file.tag };
    file = file.fallback && files.get(file.fallback.tag);
  }
  return { message: wanted, tag: main.tag };
}
