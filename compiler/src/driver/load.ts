import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { absentFrom, rulesFiles, stdFiles, type FileSet } from "../../../std/index.ts";
import { DiagError, type Diag, type Span } from "../diag.ts";
import { lexFile } from "../lex/lexer.ts";
import type { Token } from "../lex/token.ts";
import { homeOf, readyAdvice } from "../habits.ts";
import type { FnHead, Marker, Program, UseDecl } from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { parseProgram } from "../parse/parser.ts";
import { isConstDecl } from "../sema/collect.ts";
import type { LibraryName } from "../check/library.ts";
import type { Guest } from "../check/needs.ts";
import { gameBefore, type Locales, type Module } from "../sema/defs.ts";
import { readSource } from "../source.ts";
import { hostSystem, type System } from "../system.ts";

export const corePrefix = "std/core/";
const localesFolder = "locales";

// Where the paths of `use` start, where the packages of the project lie and what it is built for. A file alone has only
// its own folder.
// `isHot`: functions `:hot` may be replaced while the program runs. `onFile` hears of every file of the program that is
// looked for, whether it is there or not: whoever waits for a mistake to be corrected has to know them all.
// `lib`: a library for programs in other languages is built. `guests`: what project.synx allows the packages. `isRules`: these are the rules of a game, also where they
// are built for this machine to be tested.
export type Site = { root?: string; packages?: Packages; system?: System; isRules?: boolean; isHot?: boolean; lib?: LibraryName; guests?: Guest[]; onFile?: (file: string) => void; opened?: ReadonlyMap<string, string> };
// `entry` is what `use pkg/name` without a longer path means. `name` is that of the registry, empty for a folder on the
// disk.
export type Package = { root: string; entry: string; packages: Packages; name: string };
export type Packages = Map<string, Package>;

// Reads the entry file and everything it uses. A module comes after the ones it uses, the entry is the last.
export function loadModules(entry: string, site: Site = {}): Module[] {
  const system = site.system ?? hostSystem;
  const load = (isRules: boolean): Module[] => new Loader(system, isRules, site.isHot ?? false, site.lib !== undefined, site.onFile, site.opened).load(entry, { root: site.root ?? dirname(entry), packages: site.packages ?? new Map() });
  if (site.isRules || system.files === "rules") return load(true);
  const modules = load(false);
  // Who takes something from a game is its rules, whatever the project says.
  return modules.some(takesFromGame) ? load(true) : modules;
}

const takesFromGame = ({ isStd, ast }: Module): boolean => !isStd && ast.items.some((item) => item.kind === "extern" && item.abi === "host");

// `isClosed`: a package of the registry, whose files may name nothing outside its folder.
type Home = { root: string; packages: Packages; prefix?: string; isClosed?: boolean };

// The library is the same for every program that one process checks; only the calls to the system differ.
const stdAsts: Record<FileSet, Map<string, Program>> = { windows: new Map(), linux: new Map(), macos: new Map(), wasm: new Map(), plugin: new Map(), rules: new Map() };
const rulesAsts = new Map<string, Program>();

function parseText(file: string, source: string, look?: (tokens: Token[]) => void): Program {
  const { tokens, inspects } = lexFile(file, source);
  look?.(tokens);
  return parseProgram(file, tokens, inspects);
}

// A page has one thread, and waiting on it would freeze everything; a library has no threads of its own. A `mutex` alone
// waits for nobody there.
function refuseTasks(tokens: Token[], where: string): void {
  tokens.forEach((token, at) => {
    const next = tokens[at + 1];
    // `select` with something behind it is a part of an interface.
    const isWord = token.kind === "kw" && (["task", "await"].includes(token.text) || (token.text === "select" && next?.kind === "nl"));
    const isType = token.kind === "id" && token.text === "chan" && next?.text === "<";
    const isEvery = token.kind === "id" && token.text === "every" && isStart(tokens[at - 1]) && next?.kind === "int";
    if (isWord || isType || isEvery) fail("E6001", token.span, `${token.text}: tasks do not work in ${where} yet`);
    for (const part of token.parts ?? []) if (part.kind === "expr") refuseTasks(part.tokens, where);
  });
}

const isStart = (before: Token | undefined): boolean => !before || ["nl", "indent", "dedent"].includes(before.kind);

// `use render/mesh` for every other source file in the folder of this one.
function besideOf(file: string, home: Home): string[] {
  const folder = dirname(file);
  const from = relative(home.root, folder).replaceAll("\\", "/");
  if (from.startsWith("..") || isAbsolute(from)) return [];
  const names = readdirSync(folder).filter((name) => name.endsWith(".synd") && name !== basename(file));
  return names.sort().map((name) => `${from === "" ? "" : `${from}/`}${name.replace(/\.synd$/, "")}`);
}

class Loader {
  private readonly loaded: Module[] = [];
  // The files that are being read now, by the order in which one asks for the next.
  private readonly opening: string[] = [];
  // Modules by the file behind them: one file may be named by several paths.
  private readonly known = new Map<string, Module | "busy" | "broken">();
  private readonly diags: Diag[] = [];

  // The project or the package that a module belongs to.
  private readonly homes = new Map<Module, Home>();
  private readonly files: Record<string, string>;

  constructor(
    private readonly system: System,
    private readonly isRules: boolean,
    private readonly isHot: boolean,
    private readonly isLib: boolean,
    private readonly onFile: (file: string) => void = () => {},
    // Texts that stand in for what is on the disk, by their full paths: `synd fix` tries its edits so.
    private readonly opened: ReadonlyMap<string, string> = new Map(),
  ) {
    this.files = isRules ? { ...stdFiles[system.files], ...rulesFiles } : stdFiles[system.files];
  }

  load(entry: string, home: Home): Module[] {
    for (const path of Object.keys(this.files)) if (path.startsWith(corePrefix) && !dataFiles.has(path) && !packFiles.has(path) && !isSystemPart(path)) this.std(path);
    if (this.isHot) for (const part of ["_os_hot", "_hot"]) this.std(corePrefix + part);
    if (this.isLib) this.std(`${corePrefix}_lib`);
    if (this.isRules) for (const part of ["_decimal", "_fx", "_pack", "_game"]) this.std(corePrefix + part);
    const file = entry.replaceAll("\\", "/");
    this.known.set(keyOf(entry), "busy");
    this.onFile(entry);
    const source = this.read(entry);
    const module = this.parse(file.replace(/^.*\//, "").replace(/\.synd$/, ""), file, source, false);
    if (module) this.homes.set(module, home);
    if (module) module.home = { root: home.root, onFile: this.onFile };
    if (module) module.beside = besideOf(entry, home);
    this.opening.push(entry);
    if (module) this.follow(module);
    if (module) this.addLog(module, source);
    if (this.known.has("std/i18n")) this.addLocales();
    if (this.known.has("std/mem") && this.known.has(`${corePrefix}_derive`)) this.std(`${corePrefix}_pool_data`);
    for (const [one, other, both] of sharedParts) if (this.known.has(corePrefix + one) && this.known.has(corePrefix + other)) this.std(corePrefix + both);
    // The block is known without `use std/cli`.
    if (module && [...module.ast.main, ...module.ast.consts].some((stmt) => stmt.kind === "cli")) this.std("std/cli");
    if (this.diags.length > 0) throw new DiagError(this.diags);
    if (module) this.loaded.push(module);
    return this.loaded;
  }

  private read(file: string): string {
    return this.opened.get(resolve(file)) ?? readSource(file);
  }

  private attempt<T>(run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      this.diags.push(...error.diags);
      return undefined;
    }
  }

  private parse(path: string, file: string, source: string, isStd: boolean): Module | undefined {
    return this.attempt(() => {
      const asts = this.isRules && rulesFiles[path] !== undefined ? rulesAsts : stdAsts[this.system.files];
      const isWasm = this.system.family === "wasm";
      const alone = this.isRules ? "rules" : isWasm ? (this.system.title ?? "WebAssembly") : this.isLib ? "a library" : undefined;
      const ast = (isStd ? asts.get(path) : undefined) ?? parseText(file, source, alone !== undefined && !isStd ? (tokens) => refuseTasks(tokens, alone) : undefined);
      if (isStd) asts.set(path, ast);
      if (isStd) for (const part of this.partsOf(path)) this.std(part);
      if (isStd ? ["std/json", "std/synx", "std/db", "std/net"].includes(path) : dataWords.test(source)) for (const file of dataFiles) this.std(file);
      if (!isStd) for (const [marker, file] of markerModules) if (marker.test(source) && !(this.isRules && absentFrom.rules.includes(file))) this.std(file);
      if (!isStd && isWasm && !this.isRules && /:export\b/.test(source)) this.std(`${corePrefix}_os_export`);
      const usesTasks = alone === undefined && (isStd ? taskModules.includes(path) : taskWords.test(source));
      const rows = new Set(isStd ? [] : Array.from(source.matchAll(rowTypes), ([, name = ""]) => name));
      return { path, file, isStd, ...(this.isRules && !isStd && { isRules: true }), ast, scope: new Map(), allowsUnsafe: ast.directives.has("unsafe"), usesTasks, usesExit: !isStd && !this.isLib && /\bexit\b/.test(source), usesServer: !isStd && serverWord.test(source) && partWord.test(source), rows };
    });
  }

  private std(path: string): Module | undefined {
    // One of the parts that std/json needs uses std/json itself. It has to begin, or it would find the module half read.
    if (path === "std/json" && !this.known.has(path)) for (const file of dataFiles) this.std(file);
    const known = this.known.get(path);
    if (known) return typeof known === "string" ? undefined : known;
    const source = this.files[path];
    if (source === undefined) return undefined;
    this.known.set(path, "busy");
    const isOfRules = this.isRules && rulesFiles[path] !== undefined;
    const module = this.parse(path, isOfRules ? `${path.replace("std/", "std/rules/")}.synd` : `${path}.synd`, source, true);
    if (!module) return undefined;
    this.follow(module);
    this.known.set(path, module);
    this.loaded.push(module);
    return module;
  }

  // Puts the modules a file uses into its scope.
  private follow(module: Module): void {
    for (const item of module.ast.items) {
      if (item.kind !== "use") continue;
      this.attempt(() => {
        const used = this.find(item, module);
        if (!used) return;
        const name = item.alias?.name ?? item.path.replace(/^.*\//, "").replace(/\.\w+$/, "");
        const span = item.alias?.span ?? item.span;
        const other = module.scope.get(name);
        if (other) fail("E2001", span, `the name \`${name}\` is already taken by line ${other.span.line}: give another one with \`as\``);
        module.scope.set(name, { kind: "module", module: used, span, isPub: false, isUsed: false });
      });
    }
  }

  // `log` is known without `use`; it is read only by files that mention it. No line has brought the name in, so any
  // declaration of the file may take it.
  private addLog(module: Module, source: string): void {
    if (module.isStd || !/\blog\./.test(source) || module.scope.has("log")) return;
    const log = this.std("std/log");
    if (log) module.scope.set("log", { kind: "module", module: log, span: { file: module.file, line: 0, col: 0, len: 0 }, isPub: false, isUsed: true });
  }

  private find(use: UseDecl, from: Module): Module | undefined {
    const { path, span } = use;
    if (path.startsWith("std/")) return this.findStd(path, span, from.isStd);
    const home = this.homes.get(from);
    if (!home) throw new Error(`load: ${from.path} belongs to nothing`);
    if (path.startsWith("pkg/")) return this.findPackage(path, home, span);
    if (path === gameBefore && !existsSync(join(home.root, `${path}.synd`))) return this.before(from, home, span) ?? this.open(path, home, span);
    return path.endsWith(".synx") ? this.openData(path, home, span) : this.open(path, home, span);
  }

  // `use before` without such a file: the functions `:export` of this one, each as it was before this file took its place.
  private before(from: Module, home: Home, span: Span): Module | undefined {
    const fns = from.ast.items.flatMap((item): FnHead[] => {
      if (item.kind !== "fn" || item.generics.length > 0 || !item.markers.some(({ name }) => name === "export")) return [];
      const { body: _, ...head } = item;
      const pub: Marker = { name: "pub", args: [], span: item.name.span };
      return [{ ...head, markers: [pub, ...item.markers.filter(({ name }) => name === "safe")] }];
    });
    if (fns.length === 0) return undefined;
    this.onFile(join(home.root, `${gameBefore}.synd`).replaceAll("\\", "/"));
    const tree: Program = { file: from.file, directives: new Set(), isScript: false, items: [{ kind: "extern", abi: "host", library: gameBefore, fns, span }], main: [], consts: [], inspects: [] };
    const module: Module = { path: gameBefore, file: from.file, isStd: false, ...(this.isRules && { isRules: true }), ast: tree, scope: new Map(), allowsUnsafe: false, usesTasks: false, usesExit: false, writtenFor: from };
    this.loaded.push(module);
    return module;
  }

  // `use config/app.synx`: the text is read later, by the library itself.
  private openData(path: string, home: Home, span: Span): Module | undefined {
    const file = join(home.root, path);
    expectInside(path, file, home, span);
    this.onFile(file.replaceAll("\\", "/"));
    if (!existsSync(file)) this.failMissing(path, home, span);
    expectSameLetters(path, file, home, span);
    const known = this.known.get(keyOf(file));
    if (known) return typeof known === "string" ? undefined : known;
    const text = this.attempt(() => this.read(file));
    if (text === undefined) return undefined;
    const shown = file.replaceAll("\\", "/");
    const tree: Program = { file: shown, directives: new Set(), isScript: false, items: [], main: [], consts: [], inspects: [] };
    const module: Module = { path: home.isClosed ? `${home.prefix}${path}` : path, file: shown, isStd: false, ast: tree, scope: new Map(), allowsUnsafe: false, usesTasks: false, usesExit: false, data: { text, keys: [], state: "waiting" } };
    this.known.set(keyOf(file), module);
    this.homes.set(module, home);
    this.loaded.push(module);
    return module;
  }

  // Next to `use locales/ru.synx` lie the same messages in other languages.
  private addLocales(): void {
    for (const module of this.loaded) {
      const folder = dirname(module.file);
      if (!module.data || basename(folder) !== localesFolder) continue;
      const tags = readdirSync(folder).filter((name) => name.endsWith(".synx")).map((name) => name.replace(/\.synx$/, ""));
      const files = tags.sort().flatMap((tag): Locales["files"] => {
        const file = `${folder}/${tag}.synx`;
        const text = this.attempt(() => this.read(file));
        return text === undefined ? [] : [{ tag, file, text }];
      });
      module.data.locales = { folder, isPackage: this.homes.get(module)?.prefix !== undefined, files };
    }
  }

  private failMissing(path: string, home: Home, span: Span): never {
    if (path === gameBefore) fail("E2001", span, "there is no file before: without it these are the functions `:export` of the file as they were before, and the file has none");
    const plain = path.replaceAll('"', "").replace(/::|\./g, "/");
    if (plain !== path && plain.startsWith("std/")) fail("E2001", span, `a path is written with \`/\` and without quotes: \`use ${plain}\``);
    // `use shapes` for a package and `use math` for a module of the library.
    const [first = ""] = path.split("/");
    if (home.packages.has(first)) fail("E2001", span, `there is no file ${path}: a package is brought in with \`pkg/\`, as in \`use pkg/${path}\``);
    const isLibrary = !path.startsWith("_") && this.files[`std/${path}`] !== undefined;
    if (isLibrary) fail("E2001", span, `there is no file ${path}: a library module is brought in with \`std/\`, as in \`use std/${path}\``);
    fail("E2001", span, `there is no file ${path}: the path starts at the folder ${home.root.replaceAll("\\", "/") || "."}`);
  }

  private findPackage(path: string, home: Home, span: Span): Module | undefined {
    const [, name = "", ...rest] = path.split("/");
    const found = home.packages.get(name);
    if (!found) {
      const known = [...home.packages.keys()];
      const has = known.length > 0 ? `it has: ${known.join(", ")}` : "there are none";
      fail("E2001", span, `package \`${name}\` is not in the \`deps\` of project.synx; ${readyAdvice(name) ?? has}`);
    }
    const isClosed = found.name !== "";
    const inner = { root: found.root, packages: found.packages, prefix: `${isClosed ? found.name : `pkg/${name}`}/`, isClosed };
    return this.open(rest.length > 0 ? rest.join("/") : found.entry, inner, span);
  }

  private open(path: string, home: Home, span: Span): Module | undefined {
    const file = join(home.root, path.endsWith(".synd") ? path : `${path}.synd`);
    expectInside(path, file, home, span);
    this.onFile(file.replaceAll("\\", "/"));
    if (!existsSync(file)) this.failMissing(path, home, span);
    expectSameLetters(path, file, home, span);
    const key = keyOf(file);
    const known = this.known.get(key);
    if (known === "busy") {
      const circle = this.opening.slice(this.opening.findIndex((one) => keyOf(one) === key));
      const shownPath = (one: string): string => relative(home.root, one).replaceAll("\\", "/").replace(/\.synd$/, "");
      fail("E2001", span, `modules use each other in a cycle: ${[...circle, file].map(shownPath).join(" -> ")}`);
    }
    if (known) return known === "broken" ? undefined : known;
    this.known.set(key, "busy");
    const shown = file.replaceAll("\\", "/");
    const source = this.attempt(() => this.read(file));
    const name = `${home.prefix ?? ""}${relative(home.root, file).replaceAll("\\", "/").replace(/\.synd$/, "")}`;
    const module = source === undefined ? undefined : this.parse(name, shown, source, false);
    // Its mistakes are named once, for the first who uses it.
    if (!module) this.known.set(key, "broken");
    if (!module) return undefined;
    this.homes.set(module, home);
    module.home = { root: home.root, onFile: this.onFile };
    module.beside = besideOf(file, home);
    if (module.ast.mainSpan) this.attempt(() => fail("E1101", module.ast.mainSpan ?? span, "`main` is only allowed in the main file"));
    // The statements of a script that another file uses would never run, and nobody would learn of it.
    const idle = module.ast.isScript ? module.ast.main.find((stmt) => !isConstDecl(stmt))?.span : module.ast.loose;
    if (idle) this.attempt(() => fail("E1101", idle, "code outside of functions only runs in the main file: move it into a function"));
    this.opening.push(file);
    this.follow(module);
    this.opening.pop();
    this.addLog(module, source ?? "");
    this.known.set(key, module);
    this.loaded.push(module);
    return module;
  }

  private findStd(path: string, span: Span, isInside: boolean): Module | undefined {
    const plain = path.replace(/\.synd$/, "");
    const isElsewhere = Object.values(stdFiles).some((files) => files[plain] !== undefined);
    if (!isElsewhere || plain.startsWith(corePrefix) || (plain.startsWith("std/_") && !isInside)) {
      const all = Object.keys(this.files).filter((name) => !name.startsWith(corePrefix) && !name.startsWith("std/_"));
      const isPlanned = plannedModules.has(plain);
      if (isPlanned) fail("E6001", span, `the module ${plain} is planned but not implemented yet; there are: ${all.join(", ")}`);
      const name = plain.slice("std/".length);
      const home = readyAdvice(name) ?? homeOf(name);
      fail("E2001", span, `the standard library has no ${plain}${home ? `: ${home}` : `; there are: ${all.join(", ")}`}`);
    }
    const lacks = this.partsOf(plain).some((part) => this.files[part] === undefined);
    if (this.isRules && !isInside && absentFrom.rules.includes(plain)) {
      fail("E6001", span, `the module ${plain} does not work in rules: a game gives its rules what they need, and nothing else comes from outside`);
    }
    if (lacks || absentFrom[this.system.files].includes(plain)) fail("E6001", span, `the module ${plain} does not work ${this.system.title ? `in ${this.system.title}` : `on ${this.system.name} yet`}`);
    if (this.isLib && !isInside && taskModules.includes(plain)) fail("E6001", span, `the module ${plain} needs tasks, and they do not work in a library yet`);
    return this.std(plain);
  }

  // The calls to the system that a module needs. They are named by any system that has them: one that does not cannot
  // run the module.
  private partsOf(path: string): string[] {
    const own = path.replace(/^std\//, `${corePrefix}_os_`);
    const more = (moreParts[path] ?? []).map((name) => corePrefix + name);
    const hasOwn = !path.startsWith(corePrefix) && Object.values(stdFiles).some((files) => files[own] !== undefined);
    return hasOwn ? [own, ...more] : more;
  }
}

// The part of the core that knows JSON and SYNX: it is big, and most programs do without it.
const dataFiles = new Set(
  "_os_fs _os_io data _pattern _synx _synx_active _synx_write _deflate _synxb _synxl synx _decimal _fx _fx_decimal _derive _synx_static".split(" ").map((name) => corePrefix + name),
);
// What two parts of the core have for each other: read when a program needs both.
const sharedParts = [["_decimal", "_fx", "_fx_decimal"], ["_fx", "_tries", "_fx_tried"], ["_decimal", "_tries", "_decimal_tried"]] as const;
// Read only by who needs them: how values become bytes, and what stands between rules and a game.
const packFiles = new Set([`${corePrefix}_pack`, `${corePrefix}_game`]);
// The calls to the system that one module needs are read together with it.
const isSystemPart = (path: string): boolean =>
  /^std\/core\/(_http$|_hot$|_lib$|_net$|_sha$|_aes$|_mix$|_vorbis$|_wav$|_gpu_window$|_sqlite$|_tries$|_fx_tried$|_decimal_tried$|_bench$|_pool_data$|_ui_|_wasm(?:_run)?$|_os_(?!time$|task$|port$|profile$))/.test(path);
export const moreParts: Record<string, string[]> = {
  "std/fs": ["_os_watch"],
  "std/net": ["_net", "_os_tls", "_http"],
  "std/io": ["_os_fs"],
  "std/log": ["_os_fs", "_os_io"],
  "std/proc": ["_os_fs"],
  "std/db": ["_os_fs", "_sqlite"],
  "std/crypto": ["_sha", "_aes"],
  "std/zip": ["_os_fs", "_os_plugin"],
  "std/audio": ["_os_fs", "_mix", "_vorbis", "_wav"],
  "std/gpu": ["_gpu_window", "_os_window", "_os_wic", "_os_glyphs"],
  "std/plugin": ["_os_fs", "_os_io", "_wasm", "_wasm_run"],
  "std/ui": ["_ui_tree", "_ui_tags", "_ui_hook", "_ui_layout", "_ui_edit", "_ui_hear", "_ui_text", "_ui_paint"],
};
const dataWords = /json|synx|:export\b/i;
// The structures that a program reads rows of a database into.
const rowTypes = /\b(?:query|one)<(?:\w+\.)*(\w+)>/g;
// `num_re:regex raw "…"`, `q:sql "…"` `format_float ms 3`, `{ms:.3}` and `x pow 0.5` work without `use`.
const markerModules: [RegExp, string][] = [[/:regex\b/, "std/regex"], [/:sql\b/, "std/db"], [/\bformat_float\b|:[^\s"{}]*\.\d/, "std/text"], [/\bpow\b/, "std/math"], [/\b(?:to_)?decimal\b/, `${corePrefix}_decimal`], [/\b(?:Fx|to_fx)\b/, `${corePrefix}_fx`], ...["_decimal", "_fx", "_pack"].map((part): [RegExp, string] => [/\b(?:to|from)_bytes\b/, corePrefix + part]), [/^test\b(?:.*\(|[^"\n]*:instant\b)/m, `${corePrefix}_tries`], [/^bench[ \t]+"/m, `${corePrefix}_bench`]];
// A line that begins like `server 8080`, and one that begins like a part of it.
const serverWord = /(?:^|->)[ \t]*server\b/m;
const partWord = /(?:^|->)[ \t]*(?:route|before|static)\b/m;
// They have tasks of their own.
const taskModules = ["std/net", "std/audio", "std/db"];
const taskWords = /\b(task|await|select|every|chan|mutex|map_parallel|each_parallel)\b|\.watch\b/;

const plannedModules = new Set(
  "io fs net math time text regex sync ui gpu audio crypto db i18n proc zip plugin cli log json"
    .split(" ")
    .map((name) => `std/${name}`),
);

function expectInside(path: string, file: string, home: Home, span: Span): void {
  const way = relative(home.root, file);
  if (home.isClosed && (isAbsolute(way) || way.split(/[\\/]/)[0] === "..")) fail("E2001", span, `a package of the registry cannot use what lies outside its folder: ${path}`);
}

// `use lib/Math` for `math.synd`: Windows finds the file, and Linux would not.
function expectSameLetters(path: string, file: string, home: Home, span: Span): void {
  const parts = path.split("/");
  const last = basename(file);
  let folder = home.root;
  for (const [at, part] of parts.entries()) {
    const written = at === parts.length - 1 ? last : part;
    const names = readdirSync(folder);
    const real = names.includes(written) ? undefined : names.find((name) => name.toLowerCase() === written.toLowerCase());
    if (real) {
      const right = [...parts.slice(0, at), at === parts.length - 1 && !part.toLowerCase().endsWith(extname(real).toLowerCase()) ? real.slice(0, -extname(real).length) : real, ...parts.slice(at + 1)];
      fail("E2001", span, `upper and lower case matter in a path: \`use ${right.join("/")}\``);
    }
    folder = join(folder, written);
  }
}

// The same for every way that leads to the file, through a link or in other letters.
export function keyOf(file: string): string {
  const real = existsSync(file) ? realpathSync.native(file) : resolve(file);
  return process.platform === "win32" ? real.toLowerCase() : real;
}
