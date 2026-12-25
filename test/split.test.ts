// A program that is compiled in parts does the same as a whole one, and a small change of the source changes few parts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExe } from "../compiler/src/driver/build.ts";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { split } from "../compiler/src/llvm/split.ts";
import { findSystem } from "../compiler/src/system.ts";
import { runPrograms, writeProgram } from "../tools/random-programs.ts";
import { parseExpect } from "./expect.ts";
import { worksHere } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { runExe } from "./run-exe.ts";
import { hasLinux, isLinux, linuxPath, linuxShell } from "./wsl.ts";

const dir = mkdtempSync(join(tmpdir(), "synd-split-"));
afterAll(() => removeFolder(dir));

// So small that even the runtime is cut.
const partBytes = 12_000;
const caseTimeoutMs = 120_000;
const read = (path: string): string => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

// Tasks and their stacks, the name of the function that was too deep, tables of `dyn`, traps with places, constants, numbers that call the library of C.
const programs = ["chan-send-recv", "task-parallel", "task-deadlock", "task-failed", "dyn-beside-refs", "top-constants", "floats", "strings", "print-trap", "exit-in-drop", "stack-overflow", "stack-thread"].filter((name) =>
  worksHere(read(`conformance/run/${name}.synd`)),
);

for (const name of programs) {
  test(`${name} in parts, in debug and in release`, async () => {
    const wanted = parseExpect(read(`conformance/run/${name}.expect`));
    for (const release of [false, true]) {
      const exe = join(dir, `${name}-${release}.exe`);
      await buildExe(`conformance/run/${name}.synd`, exe, { release, partBytes });
      const run = await runExe(exe, { timeoutMs: 20_000 });
      expect([run.exit, run.stdout.toString().replaceAll("\r\n", "\n")]).toEqual([wanted.exit, wanted.stdout]);
      expect(run.stderr.toString().replaceAll("\r\n", "\n")).toStartWith(wanted.stderr ?? "");
    }
  }, caseTimeoutMs);
}

test.skipIf(!hasLinux || isLinux)("programs in parts for Linux", async () => {
  const system = findSystem("linux-x64");
  for (const name of ["task-parallel", "floats", "stack-overflow"]) {
    for (const release of [false, true]) {
      const exe = join(dir, `${name}-${release}`);
      await buildExe(`conformance/run/${name}.synd`, exe, { release, partBytes, system });
      const near = `/tmp/synd-split-${name}`;
      // wsl.exe puts its own values in the place of every `$`, so the script has none.
      const child = Bun.spawnSync([...linuxShell, "-c", `trap 'rm -f ${near}' EXIT; cp '${linuxPath(exe)}' ${near} && chmod +x ${near} && ${near}`]);
      const wanted = parseExpect(read(`conformance/run/${name}.expect`));
      expect([child.exitCode, child.stdout.toString()]).toEqual([wanted.exit, wanted.stdout]);
    }
  }
}, caseTimeoutMs);

test("random programs in parts, on a heap that watches over them", async () => {
  const { path, cases } = writeProgram(join(dir, "random"), 900, 40);
  const { answers, stops, wrong } = await runPrograms(join(dir, "random"), path, cases, partBytes);
  expect(wrong).toEqual([]);
  expect(answers).toBeGreaterThan(40);
  expect(stops).toBeGreaterThan(10);
}, caseTimeoutMs);

test("a small program stays whole, and every function lies in one part of a large one", () => {
  const { ll } = compileProgram("conformance/run/task-parallel.synd");
  expect(split(ll, true)).toEqual([ll]);
  const defined = (text: string): string[] => (text.match(/^define (?!available_externally ).*$/gm) ?? []).map((line) => /@(?:"[^"]*"|[\w.$]+)/.exec(line)?.[0] ?? "");
  for (const isRelease of [false, true]) {
    const parts = split(ll, isRelease, partBytes);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.flatMap(defined).sort()).toEqual(defined(ll).sort());
    expect(split(ll, isRelease, partBytes)).toEqual(parts);
  }
}, caseTimeoutMs);

test("a change of one function changes one part, a new function a few", () => {
  const file = join(dir, "edited.synd");
  const functions = Array.from({ length: 60 }, (_, at) => `fn:pub step${at} names(list<str>) -> int\n\tsum names.len\n\tfor name:ref in names\n\t\tsum += name.bytes * ${at}\n\tret sum\n`);
  const calls = functions.map((_, at) => `\tprint (step${at} names)`);
  const source = [...functions, "main", '\tnames ["one", "two"]', ...calls, ""].join("\n");
  const textOf = (text: string): string => {
    writeFileSync(file, text);
    return compileProgram(file).ll;
  };
  const before = textOf(source);
  const edits: [string, number][] = [
    [source.replace("name.bytes * 7\n", "name.bytes * 77\n"), 1],
    [source.replace("main\n", "fn:pub other n(int) -> int\n\tret n * 7\n\nmain\n\tprint (other 5)\n"), 4],
  ];
  for (const [text, most] of edits) {
    const after = textOf(text);
    for (const isRelease of [false, true]) {
      const old = new Set(split(before, isRelease, partBytes));
      const parts = split(after, isRelease, partBytes);
      expect(parts.length).toBeGreaterThan(8);
      const changed = parts.filter((part) => !old.has(part)).length;
      expect(changed).toBeGreaterThan(0);
      expect(changed).toBeLessThanOrEqual(most);
    }
  }
}, caseTimeoutMs);
