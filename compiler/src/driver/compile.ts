import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AnalyzeOptions, Test } from "../check/analyze.ts";
import { checkProgram, type Checked } from "../check/program.ts";
import type { Diag } from "../diag.ts";
import type { Site } from "./load.ts";
import { stdFiles } from "../../../std/index.ts";
import { borrowRuntime, hash64, hotFns, hotName, hotShape, openRuntime, sharedNames } from "../llvm/hot.ts";
import { ModuleEmitter, type HotRole, type Media, type Output } from "../llvm/module.ts";
import type { ProfilePlace, Program } from "../sema/collect.ts";
import { gameBefore, type Fn } from "../sema/defs.ts";
import type { CoverPlace } from "./coverage.ts";
import { exportedFns } from "../sir/export.ts";
import { readSource } from "../source.ts";
import { hostSystem, systems, type System } from "../system.ts";
import { writeRust } from "./game-glue.ts";

export { checkOwners, checkProgram, type Checked } from "../check/program.ts";

// The lines `;profile …` of the runtime are for `synd profile` alone, the lines `;quit…` for programs with `exit`, the lines
// `;tasks…` for programs with tasks, the lines `;guard…` for those with a server, the lines `;path…` for builds without
// --release, the lines `;lib…` for libraries; `;rules…`, `;host…` and `;log…` are explained in runtime/wasm/rt.ll. The lines `;deep…`, `;gen…`, for programs with generators, and `;window…`, for those
// without a terminal, wait until the whole program is written down.
function runtimeOf({ hasTasks, canQuit, hasGuard, isProfiled, isTraced, isDebug, isNamed, modules, gameLog }: Program, { runtime, files }: System, isLib = false): string {
  const hasWindows = modules.some((module) => module.path === "std/gpu");
  const deep = runtime.deep === undefined ? [] : [runtime.deep.replace(/^/gm, ";deep")];
  const isOn: Record<string, boolean> = { quit: canQuit, rules: files === "rules", host: files !== "rules", log: gameLog !== undefined };
  const parts = [runtime.base, ...(hasTasks ? [runtime.tasks ?? ""] : canQuit ? [runtime.quit] : []), ...(hasWindows ? [runtime.windows ?? ""] : []), ...deep];
  const lines = parts
    .join("\n")
    .split("\n")
    .flatMap((line) => chosen(line, isOn))
    .flatMap((line) => (!/^(?:;deep)?;tasks/.test(line) ? [line] : hasTasks ? [line.replace(";tasks", "")] : []))
    .flatMap((line) => (!/^(?:;deep)?;path/.test(line) ? [line] : isTraced ? [line.replace(";path", "")] : []))
    .flatMap((line) => (!line.startsWith(";guard") ? [line] : hasGuard ? [line.slice(";guard".length)] : []))
    .flatMap((line) => (!line.startsWith(";lib") ? [line] : isLib ? [line.slice(";lib".length)] : []));
  const mark = ";profile";
  if (isProfiled && runtime.profile === undefined) throw new Error("`synd profile` does not work on this system yet");
  const text = isProfiled
    ? [...lines.map((line) => (line.startsWith(mark) ? line.slice(mark.length) : line)), runtime.profile].join("\n")
    : lines.filter((line) => !line.startsWith(mark)).join("\n");
  // One thread needs no words of its own.
  const own = hasTasks ? text : text.replaceAll("thread_local(localexec) ", "");
  return isDebug || isNamed ? openForDebugger(own) : own;
}

// A line may have several marks in front, and is there when all of them are on.
function chosen(line: string, isOn: Record<string, boolean>): string[] {
  const mark = /^;(quit|rules|host|log)/.exec(line)?.[1];
  if (mark === undefined) return [line];
  return isOn[mark] ? chosen(line.slice(mark.length + 1), isOn) : [];
}

// A debugger looks for the callers of these functions as well, and shows their names.
const openForDebugger = (runtime: string): string => runtime.replace(/^((?:;deep|;gen)?define )internal /gm, "$1hidden ").replace(/^((?:;deep|;gen)?define .*? nounwind)/gm, "$1 uwtable");

// `warn` gets the warnings as soon as the source is checked, before any tool is started.
export type Warn = (warning: Diag) => void;

export function compileProgram(path: string, warn?: Warn, options: AnalyzeOptions = {}): Output {
  return compileMain(path, warn, options).output;
}

// The Rust side of a game for the functions that a file declares under `extern host`.
export function compileGame(path: string, warn?: Warn, site: Site = {}): string {
  const { program, entry, warnings } = checkProgram(path, { ...site, system: systems["wasm-rules"] });
  if (warn) warnings.forEach(warn);
  if (!program.isRules || (program.gameFns.every(({ game }) => game === gameBefore) && !entry.ast.items.some((item) => item.kind === "struct" || item.kind === "enum"))) {
    throw new Error('the file declares nothing for a game: its functions are written under `extern host "game"`');
  }
  return writeRust(program, entry, basename(path));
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

const onlyExports = "the program has no `main` block, and `:export` functions are called by JavaScript: build it with --target wasm, or by other languages: with --lib";

// The functions `:export` that the program gives; without them it needs a beginning.
export function expectStart({ program, mainSir }: Checked, system: System): Fn[] {
  const exported = system.family === "wasm" ? exportedFns(program) : [];
  if (!mainSir && exported.length === 0) throw new Error(exportedFns(program).length > 0 ? onlyExports : "the program has no `main` block");
  return exported;
}

export function expectRules({ gameExports }: Program): void {
  if (gameExports.length === 0) throw new Error("a game calls the functions `:export` of its rules, and there are none");
}

export function emitProgram(checked: Checked, options: Site): Output {
  const { program, store, mainSir } = checked;
  const system = options.system ?? hostSystem;
  if (options.lib) {
    const emitter = new ModuleEmitter(program, store, system, runtimeOf(program, system, true));
    emitter.emitLibrary(options.lib);
    return emitter.finish();
  }
  if (system.files === "rules") {
    expectRules(program);
    const emitter = new ModuleEmitter(program, store, system, runtimeOf(program, system));
    emitter.emitRules();
    return emitter.finish();
  }
  if (program.isRules && !mainSir) throw new Error("these are the rules of a game: build them with --target wasm-rules");
  const exported = expectStart(checked, system);
  const emitter = new ModuleEmitter(program, store, system, runtimeOf(program, system));
  if (mainSir) emitter.emitEntry(mainSir, "@syn_main");
  if (system.family === "wasm") emitter.emitHost(exported, mainSir !== undefined);
  if (program.hasGuard) emitter.emitHook("@syn_guard_note", "_guard_note");
  if (program.isProfiled) {
    emitter.emitHook("@syn_profile_start", "_profile_start");
    emitter.emitHook("@syn_profile_end", "_profile_end");
  }
  if (system.family === "windows" && (program.console === "auto" ? emitter.opensWindow() : !program.console)) emitter.dropConsole();
  const output = emitter.finish();
  if (output.host) output.host.media = mediaOf(program);
  return output;
}

// Pictures, models and sounds that the program names as they are, in its own folder or in the current one. Only what a
// player sees or hears anyway: a page is open to everybody.
const mediaName = /"([^"\\{}\r\n]+\.(?:png|jpe?g|wav|ogg|glb|obj))"/gi;

export function mediaOf({ modules }: Program): Media[] {
  const found = new Map<string, string>();
  for (const { file, isStd } of modules) {
    if (isStd || !existsSync(file)) continue;
    for (const [, name = ""] of readSource(file).matchAll(mediaName)) {
      const path = [name, join(dirname(file), name)].find((place) => existsSync(place));
      if (path !== undefined) found.set(name, path);
    }
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, path]) => ({ name, path }));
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
  return [base, tasks, windows].join("\n").replace(/^;(?:profile|quit|guard|path|lib).*\n|^;(?:tasks|gen)/gm, "");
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
  const embedded = used.flatMap((module) => [...(module.embedded ?? [])]);
  return [...new Set([path, ...used.map((module) => module.file), ...locales, ...embedded])];
}

export type TestProgram = { output: Output; tests: Test[]; coverPlaces: CoverPlace[] };

// All the tests that the entry file and the modules it uses have, as one program.
export function compileTests(path: string, options: AnalyzeOptions & { warn?: Warn } = {}): TestProgram {
  const checked = checkProgram(path, { ...options, isTest: true });
  if (options.warn) checked.warnings.forEach(options.warn);
  return { output: emitTests(checked, options), tests: checked.tests, coverPlaces: checked.program.coverPlaces };
}

// One test of the file as a program, for a debugger. Like all of them it asks for the number of the test, which is 0.
export function compileTest(path: string, title: string, options: AnalyzeOptions & { warn?: Warn } = {}): Output {
  const checked = checkProgram(path, { ...options, isTest: true });
  if (options.warn) checked.warnings.forEach(options.warn);
  const at = checked.tests.findIndex((test) => test.title === title && test.module === checked.entry);
  const [test, sir] = [checked.tests[at], checked.testSirs[at]];
  if (!test || !sir) throw new Error(`there is no test "${title}" in ${path}`);
  return emitTests({ ...checked, tests: [test], testSirs: [sir] }, options);
}

export function emitTests({ program, store, testSirs, tests }: Checked, options: Site): Output {
  const system = options.system ?? hostSystem;
  const emitter = new ModuleEmitter(program, store, system, runtimeOf(program, system));
  if (program.hasGuard) emitter.emitHook("@syn_guard_note", "_guard_note");
  emitter.emitTests(testSirs.map((sir, at) => ({ sir, isTried: tests[at]?.isTried ?? false, isBench: tests[at]?.isBench ?? false })));
  if (system.family === "wasm") emitter.emitHost([], true);
  return emitter.finish();
}
