import { createHash } from "node:crypto";
import type { Family } from "../../../std/index.ts";
import type { LibraryName } from "../check/library.ts";
import { showPlace, type Span } from "../diag.ts";
import { writeBindings, writeHeader, type Library } from "../driver/c-glue.ts";
import { describeRules } from "../driver/game-glue.ts";
import type { StaticData } from "../interp/static.ts";
import { fail } from "../parse/cursor.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn, Trait } from "../sema/defs.ts";
import { placeIn } from "../sema/place.ts";
import {
  showType,
  substitute,
  substOf,
  type Subst,
  type Type,
  type TypeOf,
} from "../sema/types.ts";
import { findClean } from "../sir/clean.ts";
import { describeExport, exportedFns, makeExport, type Exported } from "../sir/export.ts";
import { makeGlue, makeShim, type Glue } from "../sir/glue.ts";
import { describeLib, makeLib } from "../sir/lib.ts";
import { findQuiet, hollowOf, type Quiet } from "../sir/quiet.ts";
import { resolveCall } from "../sir/resolve.ts";
import type { SirStore } from "../sir/store.ts";
import type { SirFn } from "../sir/sir.ts";
import type { System } from "../system.ts";
import { Cuts } from "./cuts.ts";
import { DebugInfo } from "./debug.ts";
import { Deep } from "./deep.ts";
import { emitFn, returnType } from "./fn.ts";
import { hash64, hotFns, hotName, hotShape } from "./hot.ts";
import { Layouts } from "./layout.ts";
import { libOwn, libThunk } from "./lib.ts";

// A function as it is called: with all types known.
export type Signature = {
  params: Type[];
  ret: Type;
  // Gets the place of the call as a last hidden argument.
  isTracked: boolean;
  // Follows the rules of C for this system instead of our own.
  isForeign: boolean;
};

export type Callee =
  | { kind: "symbol"; symbol: string; signature: Signature }
  // An operation of a `dyn`: its number in the table.
  | { kind: "virtual"; index: number; key: string; signature: Signature }
  // An operation of a COM object, which is its first argument.
  | { kind: "com"; slot: number; signature: Signature }
  | { kind: "intrinsic"; name: string; typeArgs: Type[]; signature: Signature };

// `home` is the module that the code belongs to: its own, or that of whoever has asked for this version of it first.
type Instance = { sir: SirFn; typeArgs: Type[]; symbol: string; signature: Signature; isSoft: boolean; isQuiet: boolean; home: string };

// What JavaScript sees of a WebAssembly program. `media` are the pictures and sounds that its page has to bring along.
export type Host = { functions: Exported[]; hasMain: boolean; media?: Media[] };
export type Media = { name: string; path: string };
// `blobs`: large data that is not written into the text: the assembler reads each from a file that the linking writes.
// `isWindowed`: a program for Windows without a terminal of its own.
export type Output = { ll: string; imports: Map<string, Set<string>>; blobs: Map<string, Uint8Array>; host?: Host; hot?: Hot; lib?: Library; debug?: Debugging; isWindowed?: boolean };
// Only of a program for a debugger: what the linker of Windows puts into the .pdb.
export type Debugging = { natvis: string };
// For `--hot`: whether this is the program or a module of it, and what stands in the program besides its functions
// `:hot`, to see whether that has changed.
export type HotRole = "program" | "module";
export type Hot = { role: HotRole; rest: string };

// Everything in one LLVM module: each function once for every set of types it is used with.
export class ModuleEmitter {
  readonly layouts = new Layouts();
  // Nothing in a program without tasks.
  readonly cuts: Cuts | undefined;
  hasGens = false;
  readonly deep = new Deep();
  // Only with `--debug`.
  readonly debug: DebugInfo | undefined;
  // Names of foreign functions by library.
  readonly imports = new Map<string, Set<string>>();
  private readonly symbols = new Map<string, string>();
  private readonly queue: Instance[] = [];
  private readonly constants: string[] = [];
  private readonly constantNames = new Set<string>();
  private readonly texts = new Map<string, string>();
  private readonly strs = new Map<string, string>();
  private readonly tables = new Map<string, string>();
  private readonly statics = new Map<StaticData, string>();
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly declarations = new Map<string, string>();
  private readonly closureIds = new Map<SirFn, number>();
  private readonly parts: string[] = [];
  // Whose code a part is, and what the end of the program calls it when the stack is over.
  private readonly owners = new Map<number, { symbol: string; title: string }>();
  private readonly titles = new Map<string, string>();
  // Libraries that need not be there, by the functions that are taken from them.
  private readonly late = new Map<string, string>();
  private readonly known: Set<string>;
  private host: Host | undefined;
  // The functions `:hot` by their number in the table, as long as calls go through it.
  private readonly slots = new Map<Fn, number>();
  // How many functions have each name. The number of a function does not depend on what the rest of the program is.
  private readonly given = new Map<string, number>();
  // Of the function that is being written.
  private home = "";
  private hot: Hot | undefined;
  private isLib = false;
  private isWindowed = false;
  private lib: Library | undefined;

  constructor(
    readonly program: Program,
    readonly store: SirStore,
    readonly system: System,
    // The functions that the runtime already defines or declares.
    private runtime: string,
  ) {
    this.cuts = program.hasTasks || program.canQuit ? new Cuts() : undefined;
    this.debug = program.isDebug || program.isNamed ? new DebugInfo(system, this.layouts, program.modules.at(-1)?.file ?? "", program.isNamed) : undefined;
    const heads = runtime.split("\n").filter((line) => line.startsWith("declare ") || line.startsWith("define "));
    this.known = new Set(heads.map((line) => /@([\w.]+)\(/.exec(`${line} `)?.[1] ?? ""));
  }

  emitEntry(sir: SirFn, symbol: string): void {
    this.ask(sir, [], symbol, this.signatureOf(sir, []));
    this.drain();
  }

  private ask(sir: SirFn, typeArgs: Type[], symbol: string, signature: Signature, isSoft = false, isQuiet = false): void {
    const isOwn = this.home === "" || (sir.fn !== undefined && typeArgs.length === 0);
    this.queue.push({ sir, typeArgs, symbol, signature, isSoft, isQuiet, home: isOwn ? sir.module.path : this.home });
  }

  // A function of the library that the runtime calls by a name of its own.
  emitHook(symbol: string, name: string): void {
    this.forward("internal", symbol, this.instance(this.program.langFn(name), []));
    this.drain();
  }

  opensWindow(): boolean {
    return [...this.imports].some(([library, names]) => library.toLowerCase() === "user32.dll" && names.has("CreateWindowExW"));
  }

  // The program gets no terminal from Windows, and looks for the one that it was started from.
  dropConsole(): void {
    this.isWindowed = true;
    this.emitHook("@syn_share_console", "_share_console");
  }

  private forward(linkage: string, symbol: string, to: Callee & { kind: "symbol" }, attributes = "", before = "", after = ""): void {
    const pieces = to.signature.params.flatMap((type) => this.layouts.of(type).pieces ?? []);
    const args = pieces.map(({ ll }, at) => `${ll} %a${at}`).join(", ");
    const ret = returnType(this.layouts.of(to.signature.ret));
    const isVoid = ret === "void";
    const body = `${before}${isVoid ? "" : "%made = "}call ${ret} ${to.symbol}(${args})${after}\n  ret ${isVoid ? "void" : `${ret} %made`}`;
    this.parts.push(`define ${linkage} ${ret} ${symbol}(${args}) nounwind${attributes} {\n  ${body}\n}`);
  }

  // What a WebAssembly program and JavaScript have of each other: the heap, and the functions `:export`.
  emitHost(fns: Fn[], hasMain: boolean): void {
    this.emitHook("@heap_take", "_heap_take");
    this.emitHook("@heap_resize", "_heap_resize");
    this.emitHook("@heap_give", "_heap_give");
    if (!hasMain) this.parts.push("define internal i64 @syn_main() nounwind {\n  ret i64 0\n}");
    // JavaScript goes on after the call, so `exit` ends the program right where it is.
    const shield = (by: number): string => (this.program.canQuit ? `call void @syn_shield(i64 ${by})` : "");
    // What a function has printed is seen when it is over, not when the next line ends.
    const open = (name: string, to: Callee & { kind: "symbol" }): void =>
      this.forward("hidden", `@"export ${escapeText(name)}"`, to, ` "wasm-export-name"="${escapeText(name)}"`, shield(1) && `${shield(1)}\n  `, `${shield(-1) && `\n  ${shield(-1)}`}\n  call void @syn_flush()`);
    if (fns.length > 0) {
      open("$take", this.instance(this.program.langFn("_export_take"), []));
      open("$free", this.instance(this.program.langFn("_export_free"), []));
    }
    for (const fn of fns) {
      const sir = makeExport(this.program, fn);
      const target = { kind: "symbol" as const, symbol: this.newSymbol(`export ${fn.name}`, `${fn.name}.export`, []), signature: this.signatureOf(sir, []) };
      this.ask(sir, [], target.symbol, target.signature);
      open(fn.name, target);
    }
    this.drain();
    // A page asks for sound itself: std/os/audio_page.synd.
    if (this.imports.get("syndrom_page")?.has("sound_listen")) {
      open("$sound", this.instance(this.program.stdFn("std/audio", "_audio_asked"), []));
      this.drain();
    }
    this.host = { functions: fns.map((fn) => describeExport(this.program, fn)), hasMain };
  }

  // What rules and their game have of each other: blocks of memory, the functions `:export` and what is written about them.
  emitRules(): void {
    const { gameExports, gameLog } = this.program;
    this.parts.push("define internal i64 @syn_main() nounwind {\n  ret i64 0\n}");
    this.emitHook("@heap_take", "_heap_take");
    this.emitHook("@heap_resize", "_heap_resize");
    this.emitHook("@heap_give", "_heap_give");
    if (gameLog) this.forward("internal", "@syn_log", this.instance(gameLog, []));
    const open = (name: string, fn: Fn): void =>
      this.forward("hidden", `@"export ${escapeText(name)}"`, this.instance(fn, []), ` "wasm-export-name"="${escapeText(name)}"`, "", gameLog ? "\n  call void @syn_flush()" : "");
    open("$take", this.program.langFn("_game_take"));
    open("$free", this.program.langFn("_game_free"));
    for (const { fn, around } of gameExports) open(fn.name, around);
    this.drain();
    const fake = `${this.program.langFn("_fake_put").id}<`;
    if ([...this.symbols.keys()].some((key) => key.startsWith(fake))) throw new Error("`fake` is for `test` alone: here it can be reached from a function `:export`, and the game gives its own functions");
    const about = describeRules(this.program, (fn) => this.symbols.has(`${fn.id}<>`));
    this.constants.push(`!wasm.custom_sections = !{!0}\n!0 = !{!"syndrom.rules", !"${escapeText(about)}"}`);
  }

  // What a library gives to programs in other languages.
  emitLibrary({ name, file, isForPython }: LibraryName): void {
    this.isLib = true;
    const fns = exportedFns(this.program);
    const shapes = fns.map(describeLib);
    const thunks = shapes.map((shape) => {
      const sir = makeLib(this.program, shape);
      const symbol = this.newSymbol(`library ${shape.fn.name}`, `${shape.fn.name}.export`, []);
      this.ask(sir, [], symbol, this.signatureOf(sir, []));
      return libThunk(shape, symbol, this.system, this.layouts);
    });
    const [free, lastError] = [this.instance(this.program.langFn("_lib_free"), []).symbol, this.instance(this.program.langFn("_lib_last_error"), []).symbol];
    this.drain();
    for (const fn of fns) this.freeName(fn);
    this.parts.push("define internal i64 @syn_main() nounwind {\n  ret i64 0\n}", ...thunks, ...libOwn(name, free, lastError, this.system));
    const names = [...fns.map((fn) => fn.name), `${name}_free`, `${name}_last_error`];
    this.lib = { name, file, isForPython, names, header: writeHeader(name, shapes), python: writeBindings(shapes) };
  }

  // What the runtime calls so gives the name up. What comes from the system cannot.
  private freeName({ name, span }: Fn): void {
    const isForeign = this.runtime.split("\n").some((line) => line.startsWith("declare ") && line.includes(`@${name}(`));
    if (isForeign || this.declarations.has(name) || [...this.imports.values()].some((names) => names.has(name))) {
      fail("E1101", span, `the library itself calls a function \`${name}\` of the system: name this one differently`);
    }
    this.runtime = this.runtime.replace(new RegExp(`@${name}(?![\\w.])`, "g"), `@"own ${name}"`);
  }

  // From here on calls of functions `:hot` go through the table.
  openSlots(): void {
    hotFns(this.program.fns).forEach((fn, at) => this.slots.set(fn, at));
  }

  // The functions `:hot` with all that they call, and the table of them. Inside they call each other directly: whoever
  // has come in from outside stays in one version to the end.
  emitHot(role: HotRole, build: bigint): void {
    // The places in the source move with every line.
    const rest = [...this.parts, ...this.constants.filter((line) => !line.startsWith('@"at '))].join("\n").replace(/@"at [^"]*"/g, "@at");
    this.hot = { role, rest };
    this.slots.clear();
    this.symbols.clear();
    this.tables.clear();
    const fns = hotFns(this.program.fns);
    const rows = fns.map((fn) => {
      const { symbol } = this.instance(fn, []);
      return `i64 ${hash64(hotName(fn))}, i64 ${hash64(hotShape(fn))}, ptr ${symbol}`;
    });
    this.drain();
    const types = ["i64", "i64", ...fns.flatMap(() => ["i64", "i64", "ptr"])].join(", ");
    const linkage = role === "program" ? "internal" : this.system.family === "windows" ? "dllexport" : "";
    this.constants.push(`@syn_hot_table = ${linkage} constant <{ ${types} }> <{ ${[`i64 ${build}`, `i64 ${fns.length}`, ...rows].join(", ")} }>, align 8`);
    if (role === "module") return;
    const now = this.instance(this.program.langFn("_hot_now"), []);
    this.drain();
    this.parts.push(`define internal ptr @syn_hot_now() nounwind {\n  %table = call ptr ${now.symbol}(ptr @syn_hot_table)\n  ret ptr %table\n}`);
  }

  // What the program calls instead of a function `:hot`.
  private slotOf(fn: Fn, slot: number): string {
    const key = `slot${fn.id}`;
    const known = this.symbols.get(key);
    if (known) return known;
    const symbol = this.newSymbol(key, `${fn.name}.hot`, []);
    const { params, ret } = this.signatureOfFn(fn, []);
    const parts = params.map((type) => this.layouts.of(type)).flatMap(({ size, pieces }) => (size === 0 ? [] : (pieces ?? [{ ll: "ptr" }])));
    const result = this.layouts.of(ret);
    const to = result.size > 0 && !result.pieces ? [`ptr sret([${result.size} x i8]) align ${result.align} %to`] : [];
    const all = [...to, ...parts.map(({ ll }, at) => `${ll} %a${at}`)].join(", ");
    const type = returnType(result);
    const at = 8 * (2 + 3 * slot + 2);
    this.parts.push(
      [
        `define internal ${type} ${symbol}(${all}) nounwind noinline {`,
        "  %table = call ptr @syn_hot_now()",
        `  %at = getelementptr inbounds i8, ptr %table, i64 ${at}`,
        "  %code = load ptr, ptr %at",
        `  ${type === "void" ? "" : "%made = "}call ${type} %code(${all})`,
        type === "void" ? "  ret void" : `  ret ${type} %made`,
        "}",
      ].join("\n"),
    );
    // Nobody knows what the next version will wait for.
    this.cuts?.addWait(symbol);
    return symbol;
  }

  // The program of tests: each run of it does the one test whose number the runner gives it.
  emitTests(tests: { sir: SirFn; isTried: boolean; isBench: boolean }[]): void {
    const { symbol } = this.instance(this.program.stdFn("std/core/sys", "_test_start"), []);
    const isTried = tests.some((test) => test.isTried);
    const more = isTried ? this.instance(this.program.stdFn("std/core/_tries", "_try_more"), []).symbol : "";
    const bench = (name: string): string => this.instance(this.program.stdFn("std/core/_bench", name), []).symbol;
    const isBenched = tests.some((test) => test.isBench);
    const [begin, again] = isBenched ? [bench("_bench_begin"), bench("_bench_more")] : ["", ""];
    const cases = tests.map(({ sir, isTried, isBench }, at) => {
      this.ask(sir, [], `@test.${at}`, this.signatureOf(sir, []));
      // The body is not put into the loop, so that what it computes is computed in every pass. What it prints is
      // dropped, as in a program without stdout: millions of passes have no reader.
      if (isBench) {
        return `t${at}:\n  store i32 3, ptr @out_mode\n  call void ${begin}()\n  br label %loop${at}\nloop${at}:\n  call void @test.${at}() noinline\n  %more${at} = call i1 ${again}()\n  br i1 %more${at}, label %loop${at}, label %none`;
      }
      if (!isTried) return `t${at}:\n  call void @test.${at}()\n  ret i64 0`;
      // After `exit` there is no next try.
      const check = this.program.canQuit ? `  %mark${at} = load i64, ptr @syn_quit_mark\n  %left${at} = icmp ne i64 %mark${at}, 0\n  br i1 %left${at}, label %none, label %next${at}\nnext${at}:\n` : "";
      return `t${at}:\n  call void @test.${at}()\n${check}  %more${at} = call i1 ${more}()\n  br i1 %more${at}, label %t${at}, label %none`;
    });
    const table = tests.map((_, at) => `i64 ${at}, label %t${at}`).join(" ");
    const cover = this.program.isCovered ? `  call void ${this.instance(this.program.stdFn("std/core/_profile", "_cover_start"), []).symbol}()\n` : "";
    this.parts.push(
      `define i64 @syn_main() {\n${cover}  %at = call i64 ${symbol}()\n  switch i64 %at, label %none [${table}]\n${cases.join("\n")}\nnone:\n  ret i64 0\n}`,
    );
    this.drain();
  }

  private drain(): void {
    for (let next = this.queue.shift(); next; next = this.queue.shift()) {
      const { sir, symbol } = next;
      const place = sir.span.line > 0 ? ` at ${showPlace(sir.span)}` : "";
      this.owners.set(this.parts.length, { symbol, title: `${this.titles.get(symbol) ?? sir.name}${place}` });
      this.home = next.home;
      this.parts.push(`;home ${escapeText(next.home)}\n${emitFn(this, sir, next.typeArgs, symbol, next.signature, next.isSoft, next.isQuiet)}`);
    }
    this.home = "";
  }

  finish(): Output {
    // Otherwise the object would hold the name of the file with the text, and a part that has got another number would differ.
    const head = `target triple = "${this.system.triple}"\nsource_filename = "program"`;
    const kinds = ["nounwind", "nounwind inlinehint", "nounwind cold noinline"];
    // Endless recursion ends in a trap with --release as well, not in an endless loop.
    // Without the tables for unwinding a debugger on Windows does not find the callers.
    const common = `${this.debug ? "uwtable " : ""}"disable-tail-calls"="true" ${this.system.attributes}`;
    const attributes = kinds.map((kind, at) => `attributes #${at} = { ${kind} ${common} }`).join("\n");
    this.runtime = this.runtime.replace(this.hasGens ? /^;gen/gm : /^;gen.*$\n?/gm, "");
    this.runtime = this.runtime.replace(this.isWindowed ? /^;window/gm : /^;window.*$\n?/gm, "");
    const { runtime, parts } = this.markDeep(this.cuts?.apply(this.parts) ?? this.parts);
    const all = [
      head,
      ...[...this.blobs].map(([name, bytes]) => blobAssembly(this.system.family, name, bytes.length)),
      runtime,
      [...this.declarations.values()].join("\n"),
      this.constants.join("\n"),
      ...parts,
      attributes,
      ...(this.debug ? [this.debug.finish()] : []),
    ];
    return { ll: `${all.join("\n\n")}\n`, imports: this.imports, blobs: this.blobs, ...(this.host && { host: this.host }), ...(this.hot && { hot: this.hot }), ...(this.lib && { lib: this.lib }), ...(this.debug && { debug: { natvis: this.debug.natvis() } }), ...(this.isWindowed && { isWindowed: true }) };
  }

  // Functions that can use up the stack lie together, each behind a mark and the hash of its name in the table: see
  // runtime/deep.ll. A program without them has nothing of that, nor has one that is replaced while it runs, nor a library:
  // the stack there belongs to somebody else.
  private markDeep(parts: string[]): { runtime: string; parts: string[] } {
    const { deepSection } = this.system;
    const isDeep = this.deep.settle();
    const rows = new Map<string, string>();
    const marked = parts.map((part, at) => {
      const owner = this.owners.get(at);
      if (!deepSection || this.hot || this.isLib || !owner || !isDeep(owner.symbol)) return part;
      const { title } = owner;
      const number = hash64(title);
      rows.set(title, `{ i64, ptr } { i64 ${number}, ptr ${this.namedConstant(`@"deep ${escapeText(title)}"`, sizedText(title))} }`);
      return part.replace(/( !dbg !\d+)? \{\n/, (_, info = "") => ` section "${deepSection}" prefix <{ i64, i64 }> <{ i64 ${deepMark}, i64 ${number} }>${info} {\n`);
    });
    if (rows.size === 0) return { runtime: this.runtime.split("\n").filter((line) => !line.startsWith(";deep")).join("\n"), parts };
    this.constants.push(`@syn_deep_names = private constant [${rows.size + 1} x { i64, ptr }] [${[...rows.values(), "{ i64, ptr } zeroinitializer"].join(", ")}]`);
    return { runtime: this.runtime.replace(/^;deep/gm, ""), parts: marked };
  }

  signatureOf(sir: SirFn, typeArgs: Type[]): Signature {
    const subst = substOf(sir.typeParams, typeArgs);
    const types = sir.locals.slice(0, sir.paramCount + 1).map((local) => substitute(local.type, subst));
    const [ret, ...params] = types;
    if (!ret) throw new Error("emit: a function without a place for its result");
    return { params, ret, isTracked: sir.fn?.markers.has("track") ?? false, isForeign: false };
  }

  private signatureOfFn(fn: Fn, typeArgs: Type[]): Signature {
    const subst = substOf(fn.typeParams, typeArgs);
    return {
      params: fn.params.map((param) => substitute(param.passed, subst)),
      ret: substitute(fn.ret, subst),
      isTracked: fn.markers.has("track"),
      isForeign: fn.extern !== undefined,
    };
  }

  // Finds what a call means once the types are known. `isSoft`: the caller may be cut short by a trap in it.
  // `isQuiet`: the caller does not look at the error.
  calleeOf(fn: Fn, typeArgs: Type[], isSoft = false, isQuiet = false): Callee {
    const found = resolveCall(this.program, fn, typeArgs);
    switch (found.kind) {
      case "intrinsic":
        return { kind: "intrinsic", name: found.name, typeArgs, signature: this.signatureOfFn(fn, typeArgs) };
      case "foreign":
        if (fn.extern?.slot !== undefined) return { kind: "com", slot: fn.extern.slot, signature: this.signatureOfFn(fn, typeArgs) };
        this.importFn(fn);
        return { kind: "symbol", symbol: this.foreignSymbol(fn), signature: this.signatureOfFn(fn, typeArgs) };
      case "fn":
        return this.instance(found.fn, found.typeArgs, isSoft, isQuiet);
      case "virtual":
        return { kind: "virtual", index: found.index, key: tableKey(fn), signature: this.signatureOfFn(fn, typeArgs) };
      case "glue":
        return this.glue(found.what, found.type);
    }
  }

  // The program around a library is not ours to end.
  expectNoExit({ name, module }: Fn, span: Span): void {
    if (!this.isLib || name !== "exit" || module.path !== "std/core/sys") return;
    fail("E6001", span, "`exit` would end the program that uses the library: return a `result` with an error instead");
  }

  // Functions that JavaScript gives belong to modules, and two of these may have the same names.
  private foreignSymbol({ name, extern, module, span }: Fn): string {
    if (this.system.files === "plugin" && !module.isStd) {
      fail("E1101", span, `a plugin has no external functions, but this is \`${name}\`: the host only gives it what is in the standard library`);
    }
    const library = extern?.library ?? "";
    return this.system.family === "wasm" && library !== "runtime" ? `@"${escapeText(`${library}.${name}`)}"` : `@${name}`;
  }

  // By blocks, whether a trap may leave the function where they begin; nothing when it may do that anywhere.
  cleanOf(sir: SirFn): boolean[] | undefined {
    if (!this.clean.has(sir)) this.clean.set(sir, findClean(this.program, sir));
    return this.clean.get(sir);
  }

  private readonly clean = new Map<SirFn, boolean[] | undefined>();

  // Whether there is a place in the function that a trap may leave.
  private canBeSoft(sir: SirFn): boolean {
    const clean = this.cleanOf(sir);
    return sir.blocks.some(({ term }, at) => (term.kind === "check" || (term.kind === "trap" && term.unwind !== undefined)) && (clean?.[at] ?? true));
  }

  // A longer function is not copied into its callers, and a second version of it would gain nothing.
  private canBeQuiet(sir: SirFn): boolean {
    const count = (isQuiet: boolean): number => {
      const { calls, errors } = this.quietOf(sir, isQuiet) ?? {};
      return (calls?.size ?? 0) + (errors?.size ?? 0);
    };
    return sir.blocks.reduce((all, { stmts }) => all + stmts.length, 0) <= mostQuiet && count(true) > count(false);
  }

  // The calls in the function whose error nobody looks at. Every line is in the program once for a debugger.
  quietOf(sir: SirFn, isQuiet: boolean): Quiet | undefined {
    if (this.program.isDebug) return undefined;
    const known = isQuiet ? this.quiet : this.loud;
    if (!known.has(sir)) known.set(sir, findQuiet(sir, isQuiet));
    return known.get(sir);
  }

  // The same for a function that is called, `isQuiet` when nobody looks at the error of this call.
  quietIn(sir: SirFn, isQuiet: boolean): Quiet | undefined {
    return this.quietOf(sir, isQuiet && this.canBeQuiet(sir));
  }

  hollowIn(quiet: Quiet, subst: Subst): Set<number> {
    return hollowOf(quiet, ({ fn, typeArgs }) => {
      const found = resolveCall(this.program, fn, typeArgs.map((arg) => substitute(arg, subst)));
      return found.kind === "fn" && this.isHollow(found.fn, found.typeArgs);
    });
  }

  // Whether the function gives nothing but empty errors to those who do not look at them.
  private isHollow(fn: Fn, typeArgs: Type[]): boolean {
    const key = `${fn.id}<${typeArgs.map((type) => type.key).join(",")}>`;
    const known = this.hollow.get(key);
    if (known !== undefined) return known;
    // Until it turns out otherwise, for a function that calls itself.
    this.hollow.set(key, false);
    const sir = this.store.of(fn);
    const quiet = !this.slots.has(fn) && this.canBeQuiet(sir) ? this.quietOf(sir, true) : undefined;
    const answer = quiet !== undefined && this.hollowIn(quiet, substOf(sir.typeParams, typeArgs)).has(0);
    this.hollow.set(key, answer);
    return answer;
  }

  private readonly hollow = new Map<string, boolean>();
  private readonly quiet = new Map<SirFn, Quiet | undefined>();
  private readonly loud = new Map<SirFn, Quiet | undefined>();

  private instance(fn: Fn, typeArgs: Type[], wantsSoft = false, wantsQuiet = false): Callee & { kind: "symbol" } {
    const signature = this.signatureOfFn(fn, typeArgs);
    const slot = this.slots.get(fn);
    if (slot !== undefined) return { kind: "symbol", symbol: this.slotOf(fn, slot), signature };
    // The body of a generator runs later, and nobody knows for whom.
    const isSoft = (wantsSoft || (fn.isGen && this.program.hasGuard)) && this.canBeSoft(this.store.of(fn));
    const isQuiet = wantsQuiet && this.canBeQuiet(this.store.of(fn));
    const key = `${isSoft ? "soft " : ""}${isQuiet ? "quiet " : ""}${fn.id}<${typeArgs.map((type) => type.key).join(",")}>`;
    const known = this.symbols.get(key);
    if (known) return { kind: "symbol", symbol: known, signature };
    const owner = fn.owner?.kind === "impl" ? `${showType(fn.owner.impl.self)}.` : fn.owner ? `${fn.owner.trait.name}.` : "";
    const symbol = this.newSymbol(key, `${owner}${fn.name}`, typeArgs);
    this.ask(this.store.of(fn), typeArgs, symbol, signature, isSoft, isQuiet);
    return { kind: "symbol", symbol, signature };
  }

  private newSymbol(key: string, name: string, typeArgs: Type[]): string {
    const whole = `${name}${typeArgs.length > 0 ? `<${typeArgs.map(showType).join(", ")}>` : ""}`;
    const count = this.given.get(whole) ?? 0;
    this.given.set(whole, count + 1);
    const symbol = `@"${escapeText(`${whole}#${count}`)}"`;
    this.symbols.set(key, symbol);
    this.titles.set(symbol, whole);
    return symbol;
  }

  glue(what: Glue, type: Type): Callee & { kind: "symbol" } {
    const key = `${what}:${type.key}`;
    const known = this.symbols.get(key);
    const sir = known ? undefined : makeGlue(this.program, what, type);
    const symbol = known ?? this.newSymbol(key, what, [type]);
    const signature = sir ? this.signatureOf(sir, []) : this.glueSignatures.get(key);
    if (!signature) throw new Error("emit: a lost signature");
    this.glueSignatures.set(key, signature);
    if (sir) this.ask(sir, [], symbol, signature);
    return { kind: "symbol", symbol, signature };
  }

  private readonly glueSignatures = new Map<string, Signature>();

  // For a value that forgets its type: whoever releases it finds the code by its address.
  releaseOf(type: Type): string {
    const { symbol } = this.glue("release", type);
    this.deep.link(releaseKey, symbol);
    return symbol;
  }

  closure(sir: SirFn, typeArgs: Type[]): string {
    const id = this.closureIds.get(sir) ?? this.closureIds.size;
    this.closureIds.set(sir, id);
    const key = `closure${id}<${typeArgs.map((type) => type.key).join(",")}>`;
    const known = this.symbols.get(key);
    if (known) return known;
    const symbol = this.newSymbol(key, sir.name, typeArgs);
    this.ask(sir, typeArgs, symbol, this.signatureOf(sir, typeArgs), this.program.hasGuard);
    return symbol;
  }

  // The code of a named function in the form of a closure without captures.
  shim(fn: Fn, typeArgs: Type[], type: Type, span: Span): string {
    if (type.kind !== "fn") throw new Error("emit: not a function type");
    const key = `shim${fn.id}<${typeArgs.map((arg) => arg.key).join(",")}>`;
    const known = this.symbols.get(key);
    if (known) return known;
    this.expectNoExit(fn, span);
    const symbol = this.newSymbol(key, `${fn.name}.value`, typeArgs);
    const sir = makeShim(this.program, fn, typeArgs, type.params, type.ret, span);
    this.ask(sir, [], symbol, this.signatureOf(sir, []), this.program.hasGuard);
    return symbol;
  }

  // A constant is named by what it holds: a function is written the same way whatever else is in the program.
  private constant(kind: string, value: string): string {
    const name = `@${kind}.${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
    return this.namedConstant(name, value);
  }

  private namedConstant(name: string, value: string): string {
    if (!this.constantNames.has(name)) this.constants.push(`${name} = private unnamed_addr constant ${value}`);
    this.constantNames.add(name);
    return name;
  }

  // The operations of a type behind `dyn<Trait>`: its release first, then those of the contract.
  table(type: Type, wanted: TypeOf<"dyn">): string {
    const key = `${type.key}:${wanted.key}`;
    const known = this.tables.get(key);
    if (known) return known;
    const entries = [this.releaseOf(type)];
    for (const method of wanted.trait.methods.values()) {
      const callee = this.calleeOf(method, [type, ...wanted.args], this.program.hasGuard);
      entries.push(callee.kind === "symbol" ? callee.symbol : "null");
      if (callee.kind !== "symbol") continue;
      this.deep.link(tableKey(method), callee.symbol);
      this.cuts?.addCall(tableKey(method), callee.symbol);
      this.cuts?.addRisk(tableKey(method), callee.symbol);
    }
    const slots = entries.map((entry) => this.slot(entry));
    const types = slots.map((slot) => slot.type).join(", ");
    const items = slots.map((slot) => `${slot.type} ${slot.value}`).join(", ");
    const name = this.constant("table", `<{ ${types} }> <{ ${items} }>, align 8`);
    this.tables.set(key, name);
    return name;
  }

  // An address takes 8 bytes in a value, even where it has only 4.
  private slot(address: string): { type: string; value: string } {
    if (this.system.pointer === 8) return { type: "ptr", value: address };
    return { type: "<{ ptr, i32 }>", value: `<{ ptr ${address}, i32 0 }>` };
  }

  needsDrop(type: Type): boolean {
    return this.program.solver.needsDrop(type);
  }

  // The bytes of a text; an empty one has an address too.
  text(text: string): string {
    const known = this.texts.get(text);
    if (known) return known;
    const name = this.isLarge(text.length) ? this.blob(Buffer.from(text), 1) : this.constant("text", bytesIn(text.length > 0 ? text : "\0"));
    this.texts.set(text, name);
    return name;
  }

  // A whole `str` that lies in the program.
  str(text: string): string {
    const known = this.strs.get(text);
    if (known) return known;
    const { size } = this.layouts.of(this.program.langType("str"));
    if (size !== 24) throw new Error("emit: str is not a pointer and two numbers");
    const name = this.constant("str", `{ ptr, i64, i64 } { ptr ${this.text(text)}, i64 ${byteLength(text)}, i64 0 }`);
    this.strs.set(text, name);
    return name;
  }

  // LLVM takes long to read megabytes of `\XX`. A module for WebAssembly has no assembler for that, so it gets the text.
  private isLarge(size: number): boolean {
    return size >= largeData && this.system.family !== "wasm";
  }

  // Data that the assembler copies out of a file. The same bytes are in the program once.
  private blob(bytes: Uint8Array, align: number): string {
    const name = `blob.${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}`;
    if (this.blobs.has(name)) return `@${name}`;
    this.blobs.set(name, bytes);
    this.declarations.set(`@${name}`, `@${name} = external hidden constant [${bytes.length} x i8]`);
    return `@${name}`;
  }

  // A value that was computed at build time.
  static(data: StaticData): string {
    const known = this.statics.get(data);
    if (known) return known;
    if (data.links.length === 0 && this.isLarge(data.bytes.length)) return this.blob(data.bytes, data.align);
    const parts: { type: string; value: string }[] = [];
    let from = 0;
    const plain = (to: number): void => {
      if (to === from) return;
      const bytes = data.bytes.subarray(from, to);
      const type = `[${bytes.length} x i8]`;
      parts.push({ type, value: bytes.every((byte) => byte === 0) ? "zeroinitializer" : `c"${escapeBytes(bytes)}"` });
    };
    for (const { at, to } of data.links) {
      plain(at);
      parts.push(this.slot(this.static(to)));
      from = at + 8;
    }
    plain(data.bytes.length);
    const type = `<{ ${parts.map((part) => part.type).join(", ")} }>`;
    const value = `<{ ${parts.map((part) => `${part.type} ${part.value}`).join(", ")} }>`;
    const name = this.constant("static", `${type} ${value}, align ${data.align}`);
    this.statics.set(data, name);
    return name;
  }

  // `file:line:col` with its length in front, for the messages of traps.
  location(span: Span): string {
    const text = showPlace(placeIn(this.program, span));
    return this.namedConstant(`@"at ${escapeText(text)}"`, sizedText(text));
  }

  // How a person calls a function.
  title({ name, isClosure }: SirFn, symbol: string): string {
    return isClosure ? `a function in ${name.replace(/(?:\.fn)+$/, "")}` : (this.titles.get(symbol) ?? name);
  }

  // The same in the path to a trap: nothing for `main` and for a test, where every path begins.
  callName(sir: SirFn, symbol: string): string {
    if (!sir.fn && !sir.isClosure) return "null";
    const text = this.title(sir, symbol);
    return this.namedConstant(`@"in ${escapeText(text)}"`, sizedText(text));
  }

  declare(name: string, line: string): void {
    if (this.declarations.has(name) || this.known.has(name)) return;
    this.declarations.set(name, line);
  }

  declareForeign(symbol: string, ret: string, params: string[]): void {
    const name = symbol.replace(/^@"?|"$/g, "");
    if (this.system.family === "wasm") {
      const [module = "", own = ""] = splitAtLast(name, ".");
      // Nothing reaches these in rules that have passed the check, and a game has nobody behind them.
      if (this.system.files === "rules" && module === "syndrom") {
        return this.declare(name, `define internal ${ret} ${symbol}(${params.join(", ")}) nounwind {\n  call void @llvm.trap()\n  unreachable\n}`);
      }
      const from = `"wasm-import-module"="${module}" "wasm-import-name"="${own}"`;
      return this.declare(name, `declare ${ret} ${symbol}(${params.join(", ")}) nounwind${module === "" ? "" : ` ${from}`}`);
    }
    const library = this.late.get(name);
    if (library !== undefined) return this.declareLate(name, library, ret, params);
    const isDll = this.system.family === "windows";
    this.declare(name, `declare ${isDll ? "dllimport " : ""}${ret} ${symbol}(${params.join(", ")})`);
  }

  // The program starts without the library; the address of the function is looked up at its first call.
  private declareLate(name: string, library: string, ret: string, params: string[]): void {
    if (this.declarations.has(name)) return;
    const args = params.map((param, at) => `${param} %a${at}`).join(", ");
    const names = library.split("|").map((one) => `${one}\0`).join("");
    const result = ret === "void" ? "" : "%made = ";
    this.declare(
      name,
      [
        `@"late ${name}" = internal global ptr null`,
        `@"library ${name}" = private unnamed_addr constant ${bytesIn(`${names}\0`)}`,
        `@"name ${name}" = private unnamed_addr constant ${bytesIn(`${name}\0`)}`,
        `define internal ${ret} @${name}(${args}) nounwind alwaysinline {`,
        `  %known = load atomic ptr, ptr @"late ${name}" monotonic, align 8`,
        "  %is_new = icmp eq ptr %known, null",
        "  br i1 %is_new, label %find, label %go",
        "find:",
        `  %found = call ptr @syn_late(ptr @"library ${name}", ptr @"name ${name}")`,
        `  store atomic ptr %found, ptr @"late ${name}" monotonic, align 8`,
        "  br label %go",
        "go:",
        "  %address = phi ptr [ %known, %0 ], [ %found, %find ]",
        `  ${result}call ${ret} %address(${args})`,
        ret === "void" ? "  ret void" : `  ret ${ret} %made`,
        "}",
      ].join("\n"),
    );
  }

  private importFn(fn: Fn): void {
    const named = fn.extern?.library ?? "";
    if (named === "") fail("E6001", fn.span, `\`${fn.name}\` does not name the library to take it from: extern "c" "library name"`);
    // The runtime is a part of the program itself.
    if (named === "runtime") return;
    const library = this.system.libraries[named] ?? named;
    if (library.startsWith("?")) {
      this.late.set(fn.name, library.slice(1));
      return;
    }
    const names = this.imports.get(library) ?? new Set<string>();
    names.add(fn.name);
    this.imports.set(library, names);
  }
}

const tableKey = (method: Fn): string => `dyn ${method.id}`;
export const releaseKey = "release";

// In front of every function that can use up the stack; no code has these bytes by chance. The same in runtime/deep.ll.
const deepMark = "7381234906521773099";

// From so many bytes on, data is read from a file by the assembler.
const largeData = 1 << 16;
// So many statements at most has a function that is written once more for those who do not look at its error.
const mostQuiet = 40;

// The symbol and the bytes of a blob. The linking writes the file and tells the assembler where to look.
function blobAssembly(family: Family, name: string, size: number): string {
  const symbol = family === "macos" ? `_${name}` : name;
  const section = { windows: `.section .rdata,"dr"`, linux: `.section .rodata.${name},"a",@progbits`, macos: ".section __TEXT,__const", wasm: "" }[family];
  const hidden = family === "linux" ? [`.hidden ${symbol}`, `.type ${symbol},@object`, `.size ${symbol}, ${size}`] : family === "macos" ? [`.private_extern ${symbol}`] : [];
  const lines = [section, `.globl ${symbol}`, ...hidden, ".balign 16", `${symbol}:`, `.incbin "${name}"`];
  return lines.map((line) => `module asm "${line.replaceAll('"', "\\22")}"`).join("\n");
}

const sizedText = (text: string): string => `{ i64, ${arrayType(text)} } { i64 ${byteLength(text)}, ${bytesIn(text)} }`;

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

// Everything but printable ASCII goes as `\XX`, and so do the quote and the backslash.
export function escapeText(text: string): string {
  return escapeBytes(Buffer.from(text, "utf8"));
}

function escapeBytes(bytes: Uint8Array): string {
  let escaped = "";
  for (const byte of bytes) {
    const isPlain = byte >= 0x20 && byte <= 0x7e && byte !== 0x22 && byte !== 0x5c;
    escaped += isPlain ? String.fromCharCode(byte) : `\\${byte.toString(16).padStart(2, "0")}`;
  }
  return escaped;
}

function splitAtLast(text: string, sign: string): [string, string] {
  const at = text.lastIndexOf(sign);
  return [text.slice(0, Math.max(at, 0)), text.slice(at + 1)];
}

const arrayType = (text: string): string => `[${byteLength(text)} x i8]`;
const bytesIn = (text: string): string => `${arrayType(text)} c"${escapeText(text)}"`;
