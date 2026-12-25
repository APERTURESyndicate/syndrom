import { analyze, type Analysis, type AnalyzeOptions, type Test } from "../check/analyze.ts";
import { DiagError, type Diag } from "../diag.ts";
import type { Site } from "./load.ts";
import { findImpure } from "../interp/purity.ts";
import { stdFiles } from "../../../std/index.ts";
import { borrowRuntime, hash64, hotFns, hotName, hotShape, openRuntime, sharedNames } from "../llvm/hot.ts";
import { ModuleEmitter, type HotRole, type Output } from "../llvm/module.ts";
import type { ProfilePlace, Program } from "../sema/collect.ts";
import { intType, unitType } from "../sema/types.ts";
import { exportedFns } from "../sir/export.ts";
import type { Cancel } from "../sir/lower.ts";
import type { SirFn } from "../sir/sir.ts";
import { hostSystem, type System } from "../system.ts";

export type Checked = Analysis & { mainSir?: SirFn; testSirs: SirFn[] };

// The lines `;profile …` of the runtime are for `synd profile` alone, the lines `;quit…` for programs with `exit`, the lines
// `;tasks…` for programs with tasks, the lines `;guard…` for those with a server. The lines `;deep…` wait until the whole
// program is written down.
function runtimeOf({ hasTasks, canQuit, hasGuard, isProfiled, modules }: Program, { runtime }: System): string {
  const hasWindows = modules.some((module) => module.path === "std/gpu");
  const deep = runtime.deep === undefined ? [] : [runtime.deep.replace(/^/gm, ";deep")];
  const parts = [runtime.base, ...(hasTasks ? [runtime.tasks ?? ""] : canQuit ? [runtime.quit] : []), ...(hasWindows ? [runtime.windows ?? ""] : []), ...deep];
  const lines = parts
    .join("\n")
    .split("\n")
    .flatMap((line) => (!line.startsWith(";quit") ? [line] : canQuit ? [line.slice(";quit".length)] : []))
    .flatMap((line) => (!/^(?:;deep)?;tasks/.test(line) ? [line] : hasTasks ? [line.replace(";tasks", "")] : []))
    .flatMap((line) => (!line.startsWith(";guard") ? [line] : hasGuard ? [line.slice(";guard".length)] : []));
  const mark = ";profile";
  if (isProfiled && runtime.profile === undefined) throw new Error("`synd profile` does not work on this system yet");
  const text = isProfiled
    ? [...lines.map((line) => (line.startsWith(mark) ? line.slice(mark.length) : line)), runtime.profile].join("\n")
    : lines.filter((line) => !line.startsWith(mark)).join("\n");
  // One thread needs no words of its own.
  return hasTasks ? text : text.replaceAll("thread_local(localexec) ", "");
}

// Nobody can cancel the first task of the program, but `exit` ends it in the same way.
const firstTask = ({ canQuit }: Program): Cancel => (canQuit ? "leave" : "never");

// `warn` gets the warnings as soon as the source is checked, before any tool is started.
export type Warn = (warning: Diag) => void;

// All that can be wrong with a program is found here: names and types first, then who owns what.
export function checkProgram(path: string, options: AnalyzeOptions = {}): Checked {
  const { diags, ...checked } = checkOwners(analyze(path, options));
  if (diags.length > 0) throw new DiagError(diags);
  return checked;
}

export function checkOwners(analysis: Analysis): Checked & { diags: Diag[] } {
  const { program, store, entry, main, tests } = analysis;
  for (const fn of program.fns) if (!fn.module.isStd && fn.body) store.of(fn);
  const source = { module: entry, typeParams: [], ret: intType, cancel: firstTask(program) };
  const mainSir = main && store.lower(main, { ...source, name: "main", span: main.value.span, isMain: true });
  const testSirs = tests.map(({ title, module, span, body }) => {
    return store.lower(body, { module, typeParams: [], ret: unitType, name: `test \`${title}\``, span, cancel: firstTask(program) });
  });
  const diags = [...store.diags, ...findImpure(program, store)];
  return { ...analysis, testSirs, ...(mainSir && { mainSir }), diags };
}

export function compileProgram(path: string, warn?: Warn, site: Site = {}): Output {
  return compileMain(path, warn, site).output;
}

// The program with probes in it and the places that they measure.
export function compileProfiled(path: string, warn?: Warn, site: Site = {}): { output: Output; places: ProfilePlace[] } {
  const { output, program } = compileMain(path, warn, { ...site, isProfiled: true });
  return { output, places: program.profilePlaces };
}

function compileMain(path: string, warn: Warn | undefined, options: AnalyzeOptions): { output: Output; program: Program } {
  const checked = checkProgram(path, options);
  if (warn) checked.warnings.forEach(warn);
  return { output: emitProgram(checked, options), program: checked.program };
}

const onlyExports = "the program has no `main` block, and `:export` functions are called by JavaScript: build it with --target wasm";

export function emitProgram({ program, store, mainSir }: Checked, options: Site): Output {
  const system = options.system ?? hostSystem;
  const exported = system.family === "wasm" ? exportedFns(program) : [];
  if (!mainSir && exported.length === 0) throw new Error(exportedFns(program).length > 0 ? onlyExports : "the program has no `main` block");
  const emitter = new ModuleEmitter(program, store, system, runtimeOf(program, system));
  if (mainSir) emitter.emitEntry(mainSir, "@syn_main");
  if (system.family === "wasm") emitter.emitHost(exported, mainSir !== undefined);
  if (program.hasGuard) emitter.emitHook("@syn_guard_note", "_guard_note");
  if (program.isProfiled) {
    emitter.emitHook("@syn_profile_start", "_profile_start");
    emitter.emitHook("@syn_profile_end", "_profile_end");
  }
  return emitter.finish();
}

export type HotBuild = {
  program: Output;
  module: Output;
  // How each function `:hot` looks from outside.
  shapes: Map<string, string>;
  // The names of the runtime that a module takes from the program.
  shared: string[];
  files: string[];
};

// A program whose functions `:hot` can be replaced while it runs, and a module with the same functions as they are now.
export function compileHot(path: string, warn?: Warn, site: Site = {}): HotBuild {
  const system = site.system ?? hostSystem;
  if (system.family === "wasm" || system.family === "macos") throw new Error(`hot reloading does not work on ${system.name} yet`);
  const checked = checkProgram(path, { ...site, isHot: true });
  if (warn) checked.warnings.forEach(warn);
  return { ...emitHotBuild(checked, system), files: sourceFiles(path, checked.program) };
}

export function hotBuildNumber(system: System): bigint {
  return hash64(JSON.stringify([hotRuntime(system), stdFiles[system.files]]));
}

function hotRuntime({ runtime: { base, tasks = "", windows = "" } }: System): string {
  return [base, tasks, windows].join("\n").replace(/^;(?:profile|quit|guard).*\n|^;tasks/gm, "");
}

export function emitHotBuild({ program, store, mainSir }: Checked, system: System): Omit<HotBuild, "files"> {
  if (!mainSir) throw new Error("the program has no `main` block");
  const fns = hotFns(program.fns);
  const runtime = hotRuntime(system);
  const isDll = system.family === "windows";
  const build = hotBuildNumber(system);
  const emit = (role: HotRole): Output => {
    const emitter = new ModuleEmitter(program, store, system, role === "program" ? openRuntime(runtime, isDll) : borrowRuntime(runtime, isDll));
    if (role === "program") {
      emitter.openSlots();
      emitter.emitEntry(mainSir, "@syn_main");
    }
    emitter.emitHot(role, build);
    return emitter.finish();
  };
  const names = sharedNames(runtime);
  return {
    program: emit("program"),
    module: emit("module"),
    shapes: new Map(fns.map((fn) => [hotName(fn), hotShape(fn)])),
    shared: [...names.fns, ...names.globals],
  };
}

// Everything on the disk that the program is made of.
export function sourceFiles(path: string, { modules }: Program): string[] {
  const used = modules.filter((module) => !module.isStd);
  const locales = used.flatMap((module) => module.data?.locales?.files.map(({ file }) => file) ?? []);
  return [...new Set([path, ...used.map((module) => module.file), ...locales])];
}

export type TestProgram = { output: Output; tests: Test[] };

// All the tests that the entry file and the modules it uses have, as one program.
export function compileTests(path: string, options: Site & { warn?: Warn } = {}): TestProgram {
  const checked = checkProgram(path, { ...options, isTest: true });
  if (options.warn) checked.warnings.forEach(options.warn);
  return { output: emitTests(checked, options), tests: checked.tests };
}

export function emitTests({ program, store, testSirs, tests }: Checked, options: Site): Output {
  const system = options.system ?? hostSystem;
  const emitter = new ModuleEmitter(program, store, system, runtimeOf(program, system));
  if (program.hasGuard) emitter.emitHook("@syn_guard_note", "_guard_note");
  emitter.emitTests(testSirs.map((sir, at) => ({ sir, isTried: tests[at]?.isTried ?? false })));
  if (system.family === "wasm") emitter.emitHost([], true);
  return emitter.finish();
}
