// The compiler of self/ on a Mac: it checks, builds and runs programs by itself, and tests the library. What it does is
// the same as in test/self-linux.test.ts.
import { beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSelf, exe } from "../tools/self-check.ts";
import { parseExpect } from "./expect.ts";
import { isMac, worksHere } from "./host.ts";
import { readLines } from "./wsl.ts";

const root = join(import.meta.dir, "..");
const out = join(root, "out", "self-macos");
const namesIn = (folder: string): string[] =>
  readdirSync(join(root, folder))
    .filter((name) => name.endsWith(".synd") && worksHere(readLines(join(root, folder, name))))
    .map((name) => name.slice(0, -".synd".length))
    .sort();
const programs = namesIn("conformance/run");
const read = (name: string): string => readLines(join(out, name));

beforeAll(async () => {
  if (!isMac) return;
  buildSelf();
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(exe, join(out, "synd"));
  for (const list of ["all", "built"]) writeFileSync(join(out, list), programs.map((name) => `${name}\n`).join(""));
  const child = Bun.spawn(["/bin/bash", join(import.meta.dir, "self-linux.sh"), root, out], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const said = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (said[2] !== 0) throw new Error(said.join("\n"));
}, 600_000);

test.skipIf(!isMac)("programs built on a Mac work", () => {
  const wrong = programs.flatMap((name) => {
    const [want, exit, stdout, stderr] = [parseExpect(readLines(join(root, "conformance/run", `${name}.expect`))), Number(read(`${name}.code`)), read(`${name}.out`), read(`${name}.err`)];
    const isSaid = want.stderr === undefined ? stderr === "" : stderr.startsWith(want.stderr);
    return exit === want.exit && stdout === want.stdout && isSaid ? [] : [`${name}: exit ${exit}\n${read(`${name}.said`)}${stdout.slice(-500)}\n${stderr.slice(0, 500)}`];
  });
  expect(wrong).toEqual([]);
});

test.skipIf(!isMac)("commands", () => {
  const onLinux = "== run --hot\nexit 130\nhot: updated in N ms\n";
  const wanted = readLines(join(import.meta.dir, "self-linux.expect"));
  expect(wanted).toContain(onLinux);
  expect(read("commands")).toBe(wanted.replace(onLinux, "== run --hot\nsynd: hot reloading does not work on macos-arm64 yet\nexit 1\n"));
});

const tests = isMac ? namesIn("conformance/std") : [];
test.skipIf(!isMac).each([[], ["--release"]])("the tests of the library %p", async (...flags: string[]) => {
  const wrong: string[] = [];
  const queue = [...tests];
  const work = async (): Promise<void> => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const child = Bun.spawn([exe, "test", `conformance/std/${name}.synd`, ...flags], { cwd: root, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) wrong.push(`${name}: exit ${code}\n${(stdout.match(/^FAIL .*\n(?: {5}.*\n)*/gm) ?? [stdout]).join("")}${stderr}`);
    }
  };
  await Promise.all([1, 2, 3].map(work));
  expect(wrong).toEqual([]);
}, 600_000);
