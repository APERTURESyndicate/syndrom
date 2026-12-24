// LLVM takes far longer for a long function than for the same lines in short ones when it copies others into it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { compileProgram } from "./synd.ts";

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "synd-long-"));
});
afterAll(() => removeFolder(folder));

function mainOf(count: number): string[] {
  const lines = Array.from({ length: count }, (_, at) => `\tv${at} "item {total}"\n\ttotal += size v${at}\n`);
  const file = join(folder, `calls-${count}.synd`);
  writeFileSync(file, `fn size text(str) -> int\n\tret text.len\n\nmain\n\ttotal 0\n${lines.join("")}\tfor _ in 1..3\n\t\ttotal += size "in a loop"\n\tprint total\n`);
  const ll = compileProgram(file).split("\n");
  const from = ll.findIndex((line) => line.startsWith("define") && line.includes("@syn_main("));
  return ll.slice(from, ll.indexOf("}", from));
}

test("a long function calls the others outside of its loops instead of taking them in", () => {
  const calls = mainOf(60).filter((line) => line.includes('@"size#'));
  expect(calls.length).toBe(61);
  expect(calls.filter((line) => line.endsWith(" noinline")).length).toBe(60);
  const drops = mainOf(60).filter((line) => line.includes('@"drop<str>'));
  expect(drops.length).toBeGreaterThanOrEqual(60);
  expect(drops.every((line) => line.endsWith(" noinline"))).toBe(true);
});

test("a short function leaves that to LLVM", () => {
  expect(mainOf(10).some((line) => line.includes("noinline"))).toBe(false);
});
