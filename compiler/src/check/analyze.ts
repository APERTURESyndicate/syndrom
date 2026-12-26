import { DiagError, distinct, type Diag, type Span } from "../diag.ts";
import { loadModules, type Site } from "../driver/load.ts";
import { fail } from "../parse/cursor.ts";
import { Program } from "../sema/collect.ts";
import { readConstExpr } from "../sema/const-expr.ts";
import { isFromRegistry, type Const, type Module } from "../sema/defs.ts";
import type { Body } from "../sema/hir.ts";
import { openDataFiles } from "./data-file.ts";
import { checkExterns } from "./externs.ts";
import { Evaluator } from "../interp/evaluate.ts";
import { embedMessages } from "../locales/embed.ts";
import { checkExports } from "../sir/export.ts";
import { checkLibrary } from "../sir/lib.ts";
import { ShaderMaker } from "../shader/program.ts";
import { SirStore } from "../sir/store.ts";
import { hostSystem } from "../system.ts";
import { checkerOf, checkFields, checkFn, checkMain, checkTest } from "./stmt.ts";

// `isTried`: the test is run many times, each time with other values.
export type Test = { title: string; isIsolated: boolean; isTried: boolean; isBench: boolean; module: Module; span: Span; body: Body };

export type Analysis = { program: Program; store: SirStore; entry: Module; main?: Body; tests: Test[]; warnings: Diag[] };

export type AnalyzeOptions = Site & { isTest?: boolean; isProfiled?: boolean; isTraced?: boolean; isDebug?: boolean; isCovered?: boolean };

// Checks a program whole: its own functions always, those of the standard library when something calls them.
export function analyze(path: string, options: AnalyzeOptions = {}): Analysis {
  return analyzeModules(loadModules(path, options), options);
}

export function analyzeModules(modules: Module[], options: AnalyzeOptions): Analysis {
  const { diags, ...analysis } = inspectModules(modules, options);
  if (diags.length > 0) throw new DiagError(inOrder(diags, modules));
  return analysis;
}

// The same for a program with mistakes: what could be made of it and the mistakes themselves.
export function inspectModules(modules: Module[], { isTest = false, isProfiled = false, isHot = false, isTraced = false, isDebug = false, isCovered = false, lib, system = hostSystem }: AnalyzeOptions): Analysis & { diags: Diag[] } {
  const entry = modules.at(-1);
  if (!entry) throw new Error("analyze: no modules");
  const program = makeProgram(modules, isProfiled, isHot, isTraced, isDebug);
  program.isCovered = isCovered;
  const store = new SirStore(program);
  let evaluator: Evaluator | undefined;
  program.evaluate = (hir, module) => {
    const wrong = program.names.sizes.wrong();
    if (wrong.length > 0) throw new DiagError(wrong);
    return (evaluator ??= new Evaluator(program, store)).evaluate(hir, module);
  };
  const shaders = new ShaderMaker((fn) => checkFn(program, fn), system.family === "windows" ? "hlsl" : "glsl");
  program.shaderOf = (fn, span) => shaders.of(fn, span);
  openDataFiles(program, modules);
  program.messages = embedMessages(modules, (diags, warnings) => {
    program.diags.push(...diags);
    program.warnings.push(...warnings);
  });
  const tests: Test[] = [];
  for (const module of modules) {
    if (module.isStd || module.data) continue;
    for (const def of module.scope.values()) {
      if (def.kind === "fn") for (const fn of def.fns) checkFn(program, fn);
      if (def.kind === "adt" && def.adt.module === module) checkFields(program, def.adt);
      // A constant is computed whether or not anything uses it. In a script it is a line of the program like the others.
      if (def.kind === "const" && def.const.module === module && !module.ast.isScript) {
        program.attempt(() => checkerOf(program, module, `the constant \`${def.const.name}\``).constValue(def.const));
      }
    }
  }
  for (const fn of program.fns) if (!fn.module.isStd && fn.owner) checkFn(program, fn);
  for (const module of modules) {
    if (module.isStd || isFromRegistry(module)) continue;
    for (const item of module.ast.items) {
      if (item.kind !== "test") continue;
      const { title, isIsolated, isBench, params, span } = item;
      const body = checkTest(program, module, item);
      if (body) tests.push({ title, isIsolated, isBench, isTried: params.length > 0, module, span, body });
    }
  }
  const hasMain = entry.ast.mainSpan !== undefined || entry.ast.main.length > 0 || entry.ast.isScript;
  checkExterns(program);
  if (lib) checkLibrary(program, lib);
  else checkExports(program, system.family === "wasm");
  const lack = isTest || modules.some(hasExport) ? undefined : lib ? "a library needs functions `:export`, and there are none" : hasMain || tests.length > 0 ? undefined : "the program has no `main` block";
  if (lack !== undefined) program.attempt(() => fail("E2001", { file: entry.file, line: 1, col: 1, len: 1 }, lack));
  const main = hasMain ? checkMain(program, entry) : undefined;
  for (const fn of program.fns) if (fn.shader && !fn.module.isStd) shaders.inspect(fn, program.diags);
  program.diags.push(...program.names.sizes.wrong());
  const foreign = new Set(modules.filter(isFromRegistry).map((module) => module.file));
  const warnings = inOrder(program.warnings.filter(({ span }) => !foreign.has(span.file)), modules);
  // Computing at build time looks for mistakes of ownership too: some may be known already here.
  const diags = program.diags.length > 0 ? program.diags : store.diags;
  // Without this the program would be built with the statement left out.
  if (diags.length === 0 && program.silent) {
    throw new Error("the compiler gave up a line and cannot say why; this is a mistake of the compiler, not of the program", { cause: program.silent });
  }
  return { program, store, entry, ...(main && { main }), tests, warnings, diags };
}

// One with a mistake in its head counts too: the program does not have it, but it is what the file is for.
function hasExport({ isStd, ast }: Module): boolean {
  return !isStd && ast.items.some((item) => item.kind === "fn" && item.markers.some((marker) => marker.name === "export"));
}

// A bound may name a constant that has to be computed. That works once all functions are known, not while they are read.
function makeProgram(modules: Module[], isProfiled: boolean, isHot: boolean, isTraced: boolean, isDebug: boolean): Program {
  let ready: Program | undefined;
  const compute = (value: Const): bigint | number | undefined => {
    if (!ready) return undefined;
    const hir = checkerOf(ready, value.module, `the constant \`${value.name}\``).constValue(value);
    return hir.kind === "int" || hir.kind === "float" ? hir.value : undefined;
  };
  ready = new Program(modules, (expr, type, module) => readConstExpr(expr, type, module, compute), isProfiled, isHot, isTraced, isDebug);
  return ready;
}

// Functions are checked before main, but people read from the top of a file to its end.
export function inOrder(diags: Diag[], modules: Module[]): Diag[] {
  const files = new Map(modules.map((module, at) => [module.file, at]));
  const fileOf = (diag: Diag): number => files.get(diag.span.file) ?? -1;
  return oncePerFile(distinct(diags).sort((a, b) => fileOf(a) - fileOf(b) || a.span.line - b.span.line || a.span.col - b.span.col));
}

// One line `use` at the top answers for the whole file: only the first place that needs it is shown.
function oncePerFile(diags: Diag[]): Diag[] {
  const seen = new Set<string>();
  return diags.filter(({ code, span, message }) => {
    if (code !== "E2002") return true;
    const key = `${span.file} ${message.split("` comes ")[1]}`;
    const isFirst = !seen.has(key);
    seen.add(key);
    return isFirst;
  });
}

// The bodies of the library are checked when a program calls them; its own test wants all of them.
export function checkAllStd(path: string): Analysis {
  const analysis = analyze(path);
  const { program } = analysis;
  for (const fn of program.fns) if (fn.module.isStd && fn.decl) checkFn(program, fn);
  if (program.diags.length > 0) throw new DiagError(program.diags);
  return analysis;
}
