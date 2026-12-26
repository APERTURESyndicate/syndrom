// Code goes a thousand levels deep and no more, and going too deep is an ordinary error in both compilers.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSelf, exe } from "../tools/self-check.ts";
import { command } from "./synd.ts";

const root = join(import.meta.dir, "..");
const folder = "out/self/deep";
const tabs = (count: number): string => "\t".repeat(count);

const main = (...lines: string[]): string => ["main", ...lines.map((line) => `\t${line}`), ""].join("\n");
const blocks = (count: number, inside: string): string =>
  ["main", "\tn 1", ...Array.from({ length: count }, (_, at) => `${tabs(at + 1)}if n > 0`), tabs(count + 1) + inside, ""].join("\n");

// What each of them is with so many levels.
const shapes: Record<string, (count: number) => string> = {
  brackets: (count) => main(`x ${"(".repeat(count - 1)}1${")".repeat(count - 1)}`, "print x"),
  "a sum": (count) => main("n 1", `x ${"n + ".repeat(count - 1)}n`, "print x"),
  conditions: (count) => main("n true", `x ${"n and ".repeat(count - 1)}n`, "print x"),
  signs: (count) => main("n true", `x ${"!".repeat(count - 1)}n`, "print x"),
  choices: (count) => main("n 5", `x ${Array.from({ length: count - 1 }, (_, at) => `${at} if n == ${at} else `).join("")}7`, "print x"),
  strings: (count) => main("n 1", `print ${'"{'.repeat(count - 1)}n${'}"'.repeat(count - 1)}`),
  types: (count) => `fn f x(${"list<".repeat(count - 1)}int${">".repeat(count - 1)})\n\tprint 1\n\nmain\n\tprint 2\n`,
  patterns: (count) => main("x(option<int>) some 1", "match x", `\t${"some (".repeat(count - 1)}_${")".repeat(count - 1)} -> pass`, "\t_ -> pass"),
  blocks: (count) => blocks(count - 1, "print n"),
};

const branches = (count: number): string =>
  main("n 1", "if n == 0", "\tpass", ...Array.from({ length: count }, (_, at) => [`elif n == ${at + 1}`, "\tpass"]).flat(), "else", "\tpass");

beforeAll(() => {
  process.chdir(root);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  buildSelf();
}, 180_000);

function check(name: string, text: string): string[] {
  const file = `${folder}/${name.replaceAll(" ", "-")}.synd`;
  writeFileSync(file, text);
  return [command, [exe]].map((compiler) => {
    const run = Bun.spawnSync([...compiler, "check", file], { stdout: "pipe", stderr: "pipe" });
    return `${run.exitCode} ${run.stdout}${run.stderr}`.trim();
  });
}

test("what is deep but not too deep", () => {
  for (const [name, make] of Object.entries(shapes)) {
    if (name === "patterns") continue;
    expect([name, ...check(name, make(990))]).toEqual([name, "0", "0"]);
  }
  // Every level that there may be: blocks, brackets in them, and operators in the brackets.
  const most = `_x ${"(".repeat(400)}n${" + n)".repeat(400)}${" + n".repeat(190)}`;
  expect(check("all at once", blocks(990, most))).toEqual(["0", "0"]);
}, 120_000);

test("one error with its place for code that is too deep", () => {
  for (const [name, make] of [...Object.entries(shapes), ["branches", branches] as const]) {
    for (const count of [1100, 20_000]) {
      if (name === "blocks" && count > 2000) continue;
      const [ts, self] = check(name, make(count));
      expect([name, count, self]).toEqual([name, count, ts]);
      expect(ts).toMatch(/^1 \S+:\d+:\d+: error\[E1101\]: .* no more than 1000 [^\n]*(?:\n  [^\n]*){0,2}$/);
    }
  }
}, 120_000);
