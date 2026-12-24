// A value that only goes through a variable of the compiler gets no place of its own in the frame: deep recursion without
// optimizations depends on it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { compileProgram } from "./synd.ts";

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "synd-passing-"));
});
afterAll(() => removeFolder(folder));

function linesOf(name: string, source: string): string[] {
  const file = join(folder, `${name}.synd`);
  writeFileSync(file, source);
  const lines = compileProgram(file).split("\n");
  const from = lines.findIndex((line) => line.startsWith("define") && line.includes(`@"${name}#`));
  return lines.slice(from, lines.indexOf("}", from));
}

test("a result is taken apart where it lies", () => {
  const lines = linesOf(
    "big",
    "struct Item\n\tname(str)\n\tparts(list<int>)\n\tweight(float)\n\tnote(str)\n\nfn:safe big n(int) -> Item\n\tif n == 0\n\t\tret Item \"leaf\" [] 0.0 \"\"\n\tinner big:pass (n - 1)\n\tother big:pass 0\n\tinner.parts add (other.parts clone)\n\tret inner\n\nmain\n\tmatch big:safe 3\n\t\tok it -> print it.name\n\t\terr e -> print e\n",
  );
  const sizes = lines.flatMap((line) => /= alloca \[(\d+) x i8\]/.exec(line)?.[1] ?? []).map(Number);
  // Two results, `inner` and `other` taken out of them, and the leaf: nothing between a result and its variable.
  expect(sizes.filter((size) => size >= 80).toSorted((a, b) => a - b)).toEqual([80, 80, 80, 88, 88]);
});

test("a number that is read once stays out of memory", () => {
  const lines = linesOf("sum", "fn sum a(int) b(int) -> int\n\tret (a + b) * (a - b)\n\nmain\n\tprint (sum 5 3)\n");
  // The two parameters and what is returned; the sum and the difference have no place.
  expect(lines.filter((line) => line.includes("= alloca i64"))).toHaveLength(3);
});
