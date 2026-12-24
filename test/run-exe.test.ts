import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { runExe } from "./run-exe.ts";

const cmdExe = process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe";
const timeoutMs = 10_000;
let dir = "";

beforeAll(() => {
  // Spaces and cmd metacharacters in one path.
  dir = join(mkdtempSync(join(tmpdir(), "synd-run-")), "a b & %OS% !x! (1)");
  mkdirSync(dir);
});
afterAll(() => removeFolder(join(dir, "..")));

function script(name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, source);
  return `"${path}"`;
}

for (const [label, argument, status] of [
  ["0", "0", 0],
  ["101", "101", 101],
  ["357 is not confused with 101", "357", 357],
  ["0xC0000005", "-1073741819", 0xc0000005],
] as const) {
  test(`runExe: exit code ${label}`, async () => {
    const run = await runExe(cmdExe, { argsLine: `/d /c exit ${argument}`, timeoutMs });
    expect(run.exit).toBe(status);
  });
}

test("runExe: an exe path with spaces and special characters", async () => {
  const exe = join(dir, "probe file.exe");
  copyFileSync(cmdExe, exe);
  const run = await runExe(exe, { argsLine: "/d /c exit 357", timeoutMs });
  expect(run.exit).toBe(357);
});

test("runExe: stdout and stderr byte for byte", async () => {
  const out = "\uFEFFпривет ✓\r\nбез перевода строки";
  const err = "trap: error at file:1:1\n";
  const argsLine = script("io.js", `process.stdout.write(${JSON.stringify(out)}); process.stderr.write(${JSON.stringify(err)});`);
  const run = await runExe(process.execPath, { argsLine, timeoutMs });
  expect(run.stdout).toEqual(Buffer.from(out));
  expect(run.stderr).toEqual(Buffer.from(err));
  expect(run.exit).toBe(0);
});

test("runExe: a hung program is killed, and the error has its output", async () => {
  const pidFile = join(dir, "pid");
  const argsLine = script(
    "hang.js",
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdout.write("before the hang"); setInterval(() => {}, 1000);`,
  );
  await expect(runExe(process.execPath, { argsLine, timeoutMs: 3000 })).rejects.toThrow(/did not finish within 3000 ms[\s\S]*before the hang/);
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
}, 30_000);

for (const [label, argsLine] of [
  ["not set", undefined],
  ["empty", ""],
] as const) {
  test(`runExe: argsLine ${label}, the program gets no arguments`, async () => {
    const exe = join(dir, "argv.exe");
    if (!existsSync(exe)) {
      script("argv.js", "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
      const built = Bun.spawnSync([process.execPath, "build", "--compile", "--outfile", exe, join(dir, "argv.js")]);
      expect(built.exitCode).toBe(0);
    }
    const run = await runExe(exe, { ...(argsLine === undefined ? {} : { argsLine }), timeoutMs });
    expect(run.stdout.toString()).toBe("[]");
  }, 60_000);
}

test("runExe: no exe is an error, not an exit code of cmd", async () => {
  await expect(runExe(join(dir, "missing.exe"), { timeoutMs })).rejects.toThrow("missing.exe");
});
