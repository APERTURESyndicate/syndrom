// `--out game.html` of a program for a page names the page. With SYND_SELF the compiler in `self/` does the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = join(root, "out", "wasm-name");
const self = process.env.SYND_SELF;
const synds = [["bun", join(root, "compiler/src/cli.ts")], ...(self ? [[self]] : [])];

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "game.synd"), '!script\nuse std/gpu\n\nwin gpu.window:pass "Game" 100 100\ngpu.present win\n');
  writeFileSync(join(dir, "plain.synd"), 'main\n\tprint "hi"\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function build(command: string[], ...args: string[]): string[] {
  rmSync(join(dir, "made"), { recursive: true, force: true });
  const { exitCode, stderr } = Bun.spawnSync([...command, "build", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  expect({ exitCode, said: stderr.toString() }).toEqual({ exitCode: 0, said: "" });
  return readdirSync(join(dir, "made")).sort();
}

test.each(synds)("the page gets the name, %s", (...command) => {
  expect(build(command, "game.synd", "--target", "wasm", "--quick", "--out", "made/index.html")).toEqual(["index.d.ts", "index.html", "index.js", "index.wasm"]);
  expect(readFileSync(join(dir, "made/index.html"), "utf8")).toStartWith("<!doctype html>");
  expect(readFileSync(join(dir, "made/index.wasm")).subarray(0, 4)).toEqual(Buffer.from("\0asm"));
}, 60_000);

test.each(synds)("any other name stays as it is, %s", (...command) => {
  expect(build(command, "plain.synd", "--target", "wasm", "--quick", "--out", "made/plain.wasm")).toEqual(["plain.d.ts", "plain.js", "plain.wasm"]);
}, 60_000);
