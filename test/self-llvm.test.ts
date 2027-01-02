// The compiler in `self/` has to write the same code as the one in TypeScript, byte by byte.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiagError } from "../compiler/src/diag.ts";
import { buildSelf } from "../tools/self-check.ts";
import { checkAll, checkCode, checkParts, programsOf, testsOf, writeCode, type Way } from "../tools/self-llvm.ts";
import { worldOf } from "../tools/self-world.ts";
import { findSystem } from "../compiler/src/system.ts";

const root = join(import.meta.dir, "..");
const folder = join(root, "out", "llvm");

beforeAll(() => {
  process.chdir(root);
  mkdirSync(folder, { recursive: true });
  buildSelf();
}, 120_000);

const everyNth = (paths: string[], step: number, from = 0): string[] => paths.filter((_, at) => at % step === from);

// Each program goes one of the ways, or the first one if it is not for that system.
function checkInTurn(paths: string[], ways: Way[]): string[] {
  let at = 0;
  const { wrong, skipped } = checkAll(paths, (path) => {
    try {
      return checkCode(path, ways[at++ % ways.length]);
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      return checkCode(path, ways[0]);
    }
  });
  return [...wrong, ...skipped];
}

test("the layout of values, the meaning of calls and the operations of types", () => {
  const { wrong, skipped } = checkAll(everyNth(programsOf(), 11), checkParts);
  expect([...wrong, ...skipped]).toEqual([]);
}, 240_000);

test("the code of programs for all systems, with the profiler and hot reloading", () => {
  const ways: Way[] = [
    { target: "windows-x64" },
    { target: "wasm" },
    { target: "linux-x64" },
    { target: "windows-x64", mode: "hot" },
    { target: "macos-arm64" },
    { target: "linux-x64", isProfiled: true },
    { target: "windows-x64", isProfiled: true },
  ];
  expect(checkInTurn(programsOf(), ways)).toEqual([]);
}, 240_000);

test("the code of tests", () => {
  const ways: Way[] = ["windows-x64", "linux-x64", "wasm", "macos-arm64"].map((target) => ({ target, mode: "tests" }));
  expect(checkInTurn(everyNth(testsOf(), 5, 1), ways)).toEqual([]);
}, 240_000);

test("`:hot` and `:export` functions, a module for std/plugin", () => {
  expect(checkCode("test/self/hot.synd", { target: "windows-x64", mode: "hot" })).toEqual([]);
  expect(checkCode("test/self/hot.synd", { target: "linux-x64", mode: "hot" })).toEqual([]);
  expect(checkCode("conformance/wasm/export.synd", { target: "wasm" })).toEqual([]);
  expect(checkCode("conformance/plugin/kit/src/main.synd", { target: "wasm-plugin" })).toEqual([]);
  expect(checkCode("hosts/rust/tests/small/rules.synd", { target: "wasm-rules" })).toEqual([]);
}, 240_000);

test("a plugin has no external functions", () => {
  const [source, world] = [join(folder, "foreign.synd"), join(folder, "foreign.json")];
  writeFileSync(source, ["!unsafe", 'extern "c" "env"', "\tfn beep n(int)", "fn:export one -> int", "\tunsafe", "\t\tbeep 1", "\tret 1", ""].join("\n"));
  writeFileSync(world, worldOf(source, { system: findSystem("wasm") }).world);
  const { code, text } = writeCode(world, join(folder, "foreign.self"), "wasm-plugin", "program");
  expect(code).toBe(1);
  expect(text).toContain("foreign.synd:3:5: error[E1101]: a plugin has no external functions, but this is `beep`");
});
