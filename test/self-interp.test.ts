// The compiler in `self/` has to compute at build time what the one in TypeScript does, and both what a program does.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { link } from "../compiler/src/driver/build.ts";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { buildSelf } from "../tools/self-check.ts";
import { check, programsOf, type How } from "../tools/self-interp.ts";
import { numbersProgram } from "../tools/self-numbers.ts";

const root = join(import.meta.dir, "..");
const folder = join(root, "out", "interp");
const numbers = "out/interp/numbers.synd";

beforeAll(() => {
  process.chdir(root);
  mkdirSync(folder, { recursive: true });
  writeFileSync(numbers, numbersProgram());
  buildSelf();
}, 120_000);

function checkAll(paths: string[], how: How = {}): { count: number; stops: number; wrong: string[] } {
  const all = paths.map((path) => check(path, how));
  const sum = (of: (one: (typeof all)[number]) => number): number => all.reduce((total, one) => total + of(one), 0);
  return { count: sum(({ count }) => count), stops: sum(({ stops }) => stops), wrong: all.flatMap(({ wrong }) => wrong) };
}

const pathsOf = (...parts: string[]): string[] => programsOf(parts).map(({ path }) => path);

test("values, data in the program and stops", () => {
  const computes = /:const|:comptime|:regex|:sql|<min|<max|^use (std\/i18n|.*\.synx)/m;
  const paths = pathsOf("conformance/run", "conformance/fail", "bench/src", "test/self").filter((path) => computes.test(readFileSync(path, "utf8")));
  const { count, stops, wrong } = checkAll(paths);
  expect(wrong).toEqual([]);
  expect(count).toBeGreaterThan(100);
  expect(stops).toBeGreaterThan(25);
}, 240_000);

test("the library tests on both machines", () => {
  // std/zip alone takes the machine in TypeScript as long as all the others.
  const paths = pathsOf("conformance/std").filter((path, at) => at % 5 === 2 && !path.includes("zip"));
  const { count, wrong } = checkAll(paths, { isTest: true, runsWhole: true });
  expect(wrong).toEqual([]);
  expect(count).toBeGreaterThan(50);
}, 240_000);

test("an evaluation in the middle of an evaluation", () => {
  const paths = ["comptime", "comptime-nested", "regex-marker"].map((name) => `conformance/run/${name}.synd`);
  expect(checkAll(paths, { runsWhole: true, nests: true }).wrong).toEqual([]);
  expect(checkAll(["conformance/std/synx.synd"], { isTest: true, runsWhole: true, nests: true }).wrong).toEqual([]);
}, 240_000);

test("numbers at build time are the same as in the program", async () => {
  expect(check(numbers).wrong).toEqual([]);
  const output = compileProgram(numbers);
  await Promise.all(
    [false, true].map(async (release) => {
      const exe = join(folder, release ? "numbers-release.exe" : "numbers.exe");
      await link(output, exe, { release });
      const { exitCode, stdout, stderr } = Bun.spawnSync([exe]);
      expect(`${stdout}${stderr}`.replaceAll("\r", "")).toBe("done\n");
      expect(exitCode).toBe(0);
    }),
  );
}, 240_000);
