import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze } from "../compiler/src/check/analyze.ts";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import type { Program } from "../compiler/src/sema/collect.ts";
import { SirStore } from "../compiler/src/sir/store.ts";
import { systems } from "../compiler/src/system.ts";
import { absentFrom, stdFiles } from "../std/index.ts";

// What a system does not have, the parts of the library that only these modules need, and those whose functions are
// there but call nothing on it.
const uiParts = "tree tags hook layout edit hear text paint".split(" ").map((name) => `std/core/_ui_${name}`);
const mediaParts = ["std/core/_mix", "std/core/_vorbis", "std/core/_wav", "std/core/_gpu_window", "std/_shader", "std/_mesh", ...uiParts];
const onPage = {
  modules: "std/fs std/proc std/zip std/db std/net std/plugin std/repl".split(" "),
  parts: ["std/_zstd", "std/_pg", ..."_net _hot _http _sqlite _wasm _wasm_run".split(" ").map((name) => `std/core/${name}`)],
  unused: ["std/core/_task", "std/core/_profile"],
};
const inPlugin = { ...onPage, modules: [...onPage.modules, "std/audio", "std/gpu", "std/ui"], parts: [...onPage.parts, ...mediaParts] };
// Only `synd build --lib` takes it.
const libraryPart = "std/core/_lib";
// Only the rules of a game take it.
const rulesPart = "std/core/_game";
const absent: Record<string, { modules: string[]; parts: string[]; unused?: string[] }> = {
  "macos-arm64": { modules: ["std/audio", "std/gpu", "std/ui"], parts: [...mediaParts, "std/core/_hot"] },
  wasm: onPage,
  "wasm-plugin": inPlugin,
  // What is counted differently there stands in std/rules.
  "wasm-rules": { ...inPlugin, modules: absentFrom.rules, parts: [...inPlugin.parts, ..."core/_os_crypto core/_os_i18n core/_os_export core/_sha core/_aes core/_pool_data _i18n_data _png _jpeg _bmp".split(" ").map((name) => `std/${name}`)] },
};

// A program checks only what it calls, so a mistake in the library could hide until somebody needs that function.
test.each(Object.values(systems).map((system) => [system.name, system] as const))("the whole standard library for %s passes the type, ownership and borrow checks", (_, system) => {
  const folder = mkdtempSync(join(tmpdir(), "syndrom-std-"));
  const file = join(folder, "all.synd");
  // The hidden modules come with those that use them.
  const { modules: lost = [], parts = [], unused = [] } = absent[system.name] ?? {};
  const files = Object.keys(stdFiles[system.files]).filter((path) => ![...lost, ...parts, libraryPart, ...(system.files === "rules" ? [] : [rulesPart])].includes(path));
  const modules = files.filter((path) => !/^std\/(core\/|_)/.test(path));
  writeFileSync(file, [...modules.map((path) => `use ${path}`), "// json synx from_bytes", "", "fn:export nothing", "\tpass", "", 'test "values" n(int)', "\tassert n == n", "", 'bench "adds"', "\trand (1..6)", "", ...(system.files === "rules" ? [] : ["main", "\tpass", ""])].join("\n"));
  const { program } = analyze(file, { system, isHot: system.family === "windows" || system.family === "linux" });
  rmSync(folder, { recursive: true });
  const known = new Set(program.modules.map((module) => module.path));
  expect(files.filter((path) => !known.has(path))).toEqual([]);
  expect(mistakesIn(program, unused)).toEqual([]);
}, 240_000);

test("the part of a library for other languages passes the same checks", () => {
  const folder = mkdtempSync(join(tmpdir(), "syndrom-std-"));
  const file = join(folder, "all.synd");
  writeFileSync(file, "fn:export nothing\n\tpass\n");
  const { program } = analyze(file, { lib: { name: "all", file: "all.dll", family: "windows", isForPython: true } });
  rmSync(folder, { recursive: true });
  expect(program.modules.map((module) => module.path)).toContain(libraryPart);
  expect(mistakesIn(program, [])).toEqual([]);
}, 240_000);

function mistakesIn(program: Program, unused: string[]): string[] {
  const store = new SirStore(program);
  const wrong: string[] = [];
  for (const fn of program.fns) {
    if (!fn.module.isStd || !fn.decl?.body || unused.includes(fn.module.path)) continue;
    try {
      store.of(fn);
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      wrong.push(...error.diags.map((diag) => `${fn.name}: ${renderDiag(diag)}`));
    }
  }
  wrong.push(...program.stdWarnings.map(renderDiag).filter((text) => !unused.some((path) => text.startsWith(path))));
  return wrong;
}
