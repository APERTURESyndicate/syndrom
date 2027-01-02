// A program that opens a window has no terminal beside it on Windows, and writes to the one that it was started from. With
// SYND_SELF the compiler in `self/` has to write the same program.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInHiddenConsole } from "./hidden-console.ts";
import { removeFolder } from "./remove.ts";

const root = join(import.meta.dir, "..");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", ["bun", join(root, "compiler/src/cli.ts")]]];
if (self) compilers.push(["syndrom", [self]]);
const caseTimeoutMs = 120_000;

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-terminal-"));
});
afterAll(() => removeFolder(dir));

const put = (name: string, text: string): void => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
};

const plain = ["use std/io", "main", '\tprint "said"', '\tio.print_err "wrong"', "\tret 7", ""].join("\n");
const windowed = [
  "use std/gpu",
  "use std/io",
  "fn:safe work",
  '\twin gpu.window:pass "Hidden" 100 100 hidden true',
  '\tprint "said {win.width}"',
  '\tio.print_err "wrong"',
  "main",
  "\twork:safe",
  "\t\ton_fail e",
  "\t\t\tprint e",
  "\tret 7",
  "",
].join("\n");
// The library is there, and nothing of it opens a window.
const unopened = ["use std/gpu", "main", "\tprint (vec2 1.0 2.0)", ""].join("\n");

const [withWindows, withTerminal] = [2, 3];
const subsystemOf = (exe: Buffer): number => exe.readUInt16LE(exe.readUInt32LE(0x3c) + 24 + 68);

describe.each(compilers)("terminal: %s", (kind, command) => {
  const build = (source: string, { project, args = [] }: { project?: string; args?: string[] } = {}): { exe: string; subsystem: number } => {
    const name = Bun.hash(`${source}${project}${args}`).toString(36);
    put(`${name}/src/main.synd`, source);
    if (project !== undefined) put(`${name}/project.synx`, `project\n  name demo\n${project}`);
    const exe = join(dir, name, "demo.exe");
    const file = project === undefined ? ["src/main.synd"] : [];
    const run = Bun.spawnSync([...command, "build", ...file, ...args, "--target", "windows-x64", "--out", exe], { cwd: join(dir, name), stdout: "pipe", stderr: "pipe" });
    expect(run.stderr.toString()).toBe("");
    const bytes = readFileSync(exe);
    // Both compilers write the same program; one for a debugger has the folder of its parts in it.
    const first = join(dir, `${name}.first`);
    if (kind === "typescript") writeFileSync(first, bytes);
    else if (!args.includes("--debug")) expect(bytes.equals(readFileSync(first))).toBe(true);
    return { exe, subsystem: subsystemOf(bytes) };
  };

  test(
    "a window takes the terminal away, and the project decides otherwise",
    () => {
      expect(build(plain).subsystem).toBe(withTerminal);
      expect(build(unopened).subsystem).toBe(withTerminal);
      expect(build(windowed).subsystem).toBe(withWindows);
      expect(build(windowed, { args: ["--release"] }).subsystem).toBe(withWindows);
      expect(build(windowed, { project: "" }).subsystem).toBe(withWindows);
      expect(build(windowed, { project: "build\n  console true\n" }).subsystem).toBe(withTerminal);
      expect(build(plain, { project: "build\n  console false\n" }).subsystem).toBe(withWindows);
    },
    caseTimeoutMs,
  );

  test(
    "a program for a debugger keeps it",
    () => {
      expect(build(windowed, { args: ["--debug"] }).subsystem).toBe(withTerminal);
      expect(build(plain, { project: "build\n  console false\n", args: ["--debug"] }).subsystem).toBe(withWindows);
    },
    caseTimeoutMs,
  );

  test("build.console is true or false", () => {
    put(`${kind}-odd/project.synx`, 'project\n  name demo\nbuild\n  console "no"\n');
    put(`${kind}-odd/src/main.synd`, plain);
    const run = Bun.spawnSync([...command, "build"], { cwd: join(dir, `${kind}-odd`), stdout: "pipe", stderr: "pipe" });
    expect([run.exitCode, run.stderr.toString()]).toEqual([1, "synd: project.synx: build.console is true or false\n"]);
  });

  describe.if(process.platform === "win32")("what it writes", () => {
    const hidden = { project: "build\n  console false\n" };

    test.each([
      ["with a window", windowed, {}, "said 100"],
      ["without a window", plain, hidden, "said"],
    ])(
      "%s",
      async (_, source, options, said) => {
        const { exe } = build(source, options);
        const job = { cmd: [exe], cwd: dir, env: { SYNDROM_GPU: "warp" } };
        // Started by a shell: on its screen.
        expect(await runInHiddenConsole({ ...job, bareFrom: "shell" })).toMatchObject({ exit: 7, screen: `${said}\nwrong`, codePage: 866 });
        // Streams that somebody has given stay.
        expect(await runInHiddenConsole(job)).toEqual({ exit: 7, stdout: `${said}\n`, stderr: "wrong\n", codePage: 866 });
        // Nobody reads it: the program goes on.
        expect(await runInHiddenConsole({ ...job, bareFrom: "explorer" })).toMatchObject({ exit: 7 });
      },
      caseTimeoutMs,
    );

    test(
      "a trap",
      async () => {
        const { exe } = build('main\n\tprint "before"\n\tx 0\n\tprint (1 / x)\n', hidden);
        const run = await runInHiddenConsole({ cmd: [exe], cwd: dir, bareFrom: "shell" });
        expect(run).toMatchObject({ exit: 101, codePage: 866 });
        expect(run.screen).toBe("before\ntrap: division by zero at src/main.synd:4:9");
      },
      caseTimeoutMs,
    );

    test(
      "no terminal opens for a program that it starts",
      async () => {
        const asked = [
          "!unsafe",
          'extern "c" "kernel32.dll"',
          "\tfn GetConsoleOutputCP -> u32",
          "\tfn GetConsoleWindow -> ptr<u8>",
          'extern "c" "user32.dll"',
          "\tfn IsWindowVisible window(ptr<u8>) -> i32",
          "main",
          "\tunsafe",
          "\t\tprint (GetConsoleOutputCP > 0) (IsWindowVisible GetConsoleWindow)",
          "",
        ].join("\n");
        const { exe: child } = build(asked);
        const text = ["use std/proc", "fn:safe work", "\tgiven args", "\tgot proc.run:pass:safe (given get_clone 0 or \"\") []", "\twrite_file:pass:safe (given get_clone 1 or \"\") got.out", "main", "\twork:safe", "\t\ton_fail e", "\t\t\tret 1", ""].join("\n");
        const { exe } = build(text, hidden);
        const answer = `${exe}.txt`;
        const run = await runInHiddenConsole({ cmd: [exe, child, answer], cwd: dir, bareFrom: "explorer" });
        expect(run.exit).toBe(0);
        expect(readFileSync(answer, "utf8")).toBe("true 0\n");
      },
      caseTimeoutMs,
    );
  });
});
