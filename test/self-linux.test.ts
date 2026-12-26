// The compiler of self/ in Linux: built here and run in WSL, where it checks, builds and runs programs by itself.
import { beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSelf, exe } from "../tools/self-check.ts";
import { parseExpect } from "./expect.ts";
import { hasLinux, hasLinuxScreen, linuxPath, readLines, runScript } from "./wsl.ts";

const root = join(import.meta.dir, "..");
const out = join(root, "out", "self-linux");
const programs = readdirSync(join(root, "conformance/run"))
  .filter((name) => name.endsWith(".synd"))
  .map((name) => name.slice(0, -".synd".length))
  .sort();
const textOf = (name: string): string => readLines(join(root, "conformance/run", name));
// The same as in linux.test.ts.
const isDrawn = (name: string): boolean => /^use std\/gpu$/m.test(textOf(`${name}.synd`));
const built = programs.filter((name) => !textOf(`${name}.synd`).startsWith("// only windows") && (hasLinuxScreen || !isDrawn(name)));
const read = (name: string): string => readLines(join(out, name));

beforeAll(async () => {
  if (!hasLinux) return;
  buildSelf();
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const child = Bun.spawnSync([exe, "build", "self/main.synd", "--release", "--target", "linux-x64", "--out", join(out, "synd")], { cwd: root, env: process.env });
  expect(child.stderr.toString()).toBe("");
  writeFileSync(join(out, "all"), programs.map((name) => `${name}\n`).join(""));
  writeFileSync(join(out, "built"), built.map((name) => `${name}\n`).join(""));
  const script = join(out, "run.sh");
  writeFileSync(script, readLines(join(import.meta.dir, "self-linux.sh")));
  await runScript(script, linuxPath(root), linuxPath(out));
}, 400_000);

test.skipIf(!hasLinux)(
  "the code of programs is the same as on Windows",
  async () => {
    const wrong: string[] = [];
    const queue = programs.flatMap((name) => ["linux-x64", "windows-x64"].map((system) => ({ name, system })));
    const work = async (): Promise<void> => {
      for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
        const child = Bun.spawn([exe, "build", "--emit", "ir", "--target", job.system, `conformance/run/${job.name}.synd`], { cwd: root, stdout: "pipe", stderr: "ignore" });
        const hash = createHash("sha256").update(Buffer.from(await new Response(child.stdout).arrayBuffer())).digest("hex");
        if (read(`${job.name}.${job.system}`).trim() !== hash) wrong.push(`${job.name} ${job.system}`);
      }
    };
    await Promise.all([1, 2, 3, 4].map(work));
    expect(wrong).toEqual([]);
  },
  120_000,
);

test.skipIf(!hasLinux)("programs built on Linux work", () => {
  const wrong = built.flatMap((name) => {
    const [want, exit, stdout, stderr] = [parseExpect(textOf(`${name}.expect`)), Number(read(`${name}.code`)), read(`${name}.out`), read(`${name}.err`)];
    const isSaid = want.stderr === undefined ? stderr === "" : stderr.startsWith(want.stderr);
    return exit === want.exit && stdout === want.stdout && isSaid ? [] : [`${name}: exit ${exit}\n${stdout.slice(-500)}\n${stderr.slice(0, 500)}`];
  });
  expect(wrong).toEqual([]);
});

test.skipIf(!hasLinux)("commands", () => {
  expect(read("commands")).toBe(readLines(join(import.meta.dir, "self-linux.expect")));
});
