// A copy that takes the filling at the end of a value along keeps LLVM from holding the value in registers.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { compileProgram } from "./synd.ts";

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "synd-copy-"));
});
afterAll(() => removeFolder(folder));

function sizesIn(name: string, struct: string, made: string): Set<number> {
  const file = join(folder, `${name}.synd`);
  writeFileSync(file, `${struct}\n\nfn other all(list<Item>) or_(Item) -> Item\n\tfound or_\n\tfound = all.get_clone 0 or found\n\tret found\n\nmain\n\tprint (other [(${made})] (${made})).a\n`);
  const lines = compileProgram(file).split("\n");
  const from = lines.findIndex((line) => line.startsWith("define") && line.includes('@"other#'));
  const copies = lines.slice(from, lines.indexOf("}", from)).flatMap((line) => /@llvm\.memcpy.*, i64 (\d+), i1 false/.exec(line)?.[1] ?? []);
  return new Set(copies.map(Number));
}

test("a copy ends where the last field does", () => {
  expect(sizesIn("tail", "struct:copy Item\n\tsmall(u8)\n\ta(int)\n\tb(int)", "Item 1 2 3")).toEqual(new Set([17]));
  expect(sizesIn("inner", "struct:copy Inner\n\ta(int)\n\tsmall(u8)\n\nstruct:copy Item\n\ta(int)\n\tinner(Inner)", "Item 1 (Inner 2 3)")).toEqual(new Set([17]));
  expect(sizesIn("full", "struct:copy Item\n\ta(int)\n\tb(int)\n\tc(int)", "Item 1 2 3")).toEqual(new Set([24]));
});
