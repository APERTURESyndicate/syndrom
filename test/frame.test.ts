// The line of the code under a message. With SYND_SELF the compiler in `self/` has to show the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = join(root, "out", "frame");
const self = process.env.SYND_SELF;

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const check = (command: string[], file: string): string =>
  Bun.spawnSync([...command, "check", file], { cwd: dir, stdout: "pipe", stderr: "pipe" }).stderr.toString().replaceAll("\r\n", "\n");

// What stands under the first message.
function frame(name: string, text: string | Uint8Array): string {
  writeFileSync(join(dir, name), text);
  const said = check(["bun", join(root, "compiler/src/cli.ts")], name);
  if (self) expect(check([self], name)).toBe(said);
  return said.split("\n").slice(1, 3).join("\n");
}

test("the place is marked, and the space before the line is left out", () => {
  expect(frame("chain.synd", "main\n\tx 5\n\tif 0 < x < 10\n\t\tprint x\n")).toBe("  3 | if 0 < x < 10\n    |          ^");
  expect(frame("name.synd", "main\n\tprint wrong\n")).toBe("  2 | print wrong\n    |       ^^^^^");
});

test("a tab and a space before a line are drawn when they are the mistake", () => {
  expect(frame("space.synd", 'main\n    print "hi"\n')).toBe('  2 | ····print "hi"\n    | ^');
  expect(frame("mixed.synd", 'main\n\t  print "hi"\n')).toStartWith('  2 | →   ··print "hi"\n    | ');
});

test("a tab inside of a line, wide signs and ends of lines from Windows keep the mark in its place", () => {
  expect(frame("wide.synd", 'main\n\tprint "日本 ё" wrong\n')).toBe('  2 | print "日本 ё" wrong\n    |                ^^^^^');
  expect(frame("ends.synd", "main\r\n\tprint wrong\r\n")).toBe("  2 | print wrong\n    |       ^^^^^");
});

test("a long line is cut around the place", () => {
  const long = `main\n\tprint "${"a".repeat(200)}" wrong "${"b".repeat(200)}"\n`;
  const [shown = "", mark = ""] = frame("long.synd", long).split("\n");
  expect(shown).toMatch(/^ {2}2 \| …a+" wrong "b+…$/);
  expect(mark.indexOf("^")).toBe(shown.indexOf("wrong"));
  expect(shown.length).toBeLessThan(110);
});

test("what could repaint the terminal is not shown", () => {
  expect(frame("odd.synd", 'main\n\tprint wrong // \u001b[31m\u202e\n')).not.toMatch(/[\u001b\u202e]/);
});
