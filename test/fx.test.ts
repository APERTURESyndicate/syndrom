// `Fx`, the exact number of std/core/_fx.synd. What it answers is checked by conformance/std/fx.synd; here the examples
// themselves are: the file is the one that the tool writes, and the tool is right about sines and angles.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { examples } from "../tools/fx-examples.ts";

const one = 65536;

test("the file of examples is what the tool writes", () => {
  const file = readFileSync(join(import.meta.dir, "../conformance/std/fx-examples.txt"), "utf8").replaceAll("\r\n", "\n");
  expect(file).toBe(examples());
});

test("sines and angles of the examples are the nearest steps", () => {
  const real: Record<string, (a: number, b: number) => number> = { sin: Math.sin, cos: Math.cos, atan2: Math.atan2 };
  let count = 0;
  for (const line of examples().split("\n")) {
    const [name = "", ...words] = line.split(" ");
    const work = real[name];
    const numbers = words.map(Number);
    // What a `float` cannot hold it cannot judge either.
    if (!work || numbers.some((value) => Math.abs(value) > 2 ** 40)) continue;
    const [a = 0, b = 0] = numbers;
    const off = Math.abs(work(a / one, b / one) * one - (numbers.at(-1) ?? 0));
    expect(off, line).toBeLessThan(0.52);
    count += 1;
  }
  expect(count).toBeGreaterThan(150);
});
