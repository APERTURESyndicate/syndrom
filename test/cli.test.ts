import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSystem } from "../compiler/src/system.ts";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";
import manifest from "../package.json";

const caseTimeoutMs = 60_000;
const ending = isWindows ? ".exe" : "";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-cli-"));
});
afterAll(() => removeFolder(dir));

function source(name: string, text: string): string {
  writeFileSync(join(dir, name), text);
  return name;
}

function synd(args: string[], env: Record<string, string> = {}): { exit: number | null; stdout: string; stderr: string } {
  const run = Bun.spawnSync([...command, ...args], { cwd: dir, env: { ...process.env, ...env } });
  return { exit: run.exitCode, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") };
}

const stackFrame = /^\s+at .*\.ts:\d+/m;

test(
  "check: silent without errors",
  () => {
    const file = source("good.synd", "!script\nprint 1\n");
    expect(synd(["check", file])).toEqual({ exit: 0, stdout: "", stderr: "" });
  },
  caseTimeoutMs,
);

test(
  "check: an error is a diagnostic line and code 1",
  () => {
    const file = source("bad.synd", "!script\nx 9223372036854775808\n");
    const run = synd(["check", file]);
    expect({ exit: run.exit, stdout: run.stdout }).toEqual({ exit: 1, stdout: "" });
    expect(run.stderr).toMatch(/^bad\.synd:2:3: error\[E2101\]: [^\n]+\n {2}2 \| x 9223372036854775808\n {4}\| {3}\^+\n$/);
  },
  caseTimeoutMs,
);

test(
  "build and run: the same diagnostic",
  () => {
    const file = source("bad-build.synd", "!script\nx 9223372036854775808\n");
    for (const command of ["build", "run"]) {
      const run = synd([command, file]);
      expect(run.exit).toBe(1);
      expect(run.stderr).toStartWith("bad-build.synd:2:3: error[E2101]: ");
    }
  },
  caseTimeoutMs,
);

test(
  "warnings go to stderr in order, the output and the code are unchanged",
  () => {
    const file = source("warn.synd", 'main\n\tpritn 5\n\tprint "ok"\n\tret 3\nfn f\n\tx 1\n');
    const lines = /^warn\.synd:2:2: warning\[W2001\]: [^\n]*`print`[^\n]*\n {2}2 \| pritn 5\n {4}\| \^+\nwarn\.synd:6:2: warning\[W2001\]: [^\n]+\n {2}6 \| x 1\n {4}\| \^\n$/;
    for (const [args, exit, stdout] of [
      [["check", file], 0, ""],
      [["build", file], 0, ""],
      [["run", file], 3, "ok\n"],
    ] as const) {
      const run = synd([...args]);
      expect({ args, exit: run.exit, stdout: run.stdout }).toEqual({ args, exit, stdout });
      expect(run.stderr).toMatch(lines);
    }
    const ir = synd(["build", "--emit", "ir", file]);
    expect(ir.exit).toBe(0);
    expect(ir.stdout).toStartWith("target triple");
    expect(ir.stderr).toMatch(lines);
  },
  caseTimeoutMs,
);

test(
  "no file: one line without a stack trace",
  () => {
    for (const command of ["check", "build", "run"]) {
      const run = synd([command, "absent.synd"]);
      expect(run.exit).toBe(1);
      expect(run.stderr).toBe("synd: there is no file absent.synd\n");
    }
  },
  caseTimeoutMs,
);

test(
  "a folder instead of a file",
  () => {
    mkdirSync(join(dir, "folder.synd"));
    for (const command of ["check", "build", "run"]) {
      for (const path of [".", "folder.synd"]) {
        expect(synd([command, path])).toEqual({ exit: 1, stdout: "", stderr: `synd: ${path} is a folder, not a file\n` });
      }
    }
  },
  caseTimeoutMs,
);

test(
  "no LLVM: a message without a stack trace",
  () => {
    const file = source("no-llvm.synd", "!script\nprint 1\n");
    const run = synd(["build", file], { SYNDROM_LLVM: join(dir, "nowhere") });
    expect(run.exit).toBe(1);
    expect(run.stderr).toContain("SYNDROM_LLVM");
    expect(run.stderr).not.toMatch(stackFrame);
  },
  caseTimeoutMs,
);

test(
  "linking failed: the message of the tool without a stack trace",
  () => {
    const file = source("no-link.synd", "!script\nprint 1\n");
    // A folder where the .exe has to go is something the linker cannot write to.
    const run = synd(["build", file, "--out", "."]);
    expect(run.exit).toBe(1);
    expect(run.stderr).toMatch(/\n  (lld-link|ld\.lld|ld64\.lld|lld): error: (cannot open output file|failed to open) /);
    expect(run.stderr).not.toMatch(stackFrame);
  },
  caseTimeoutMs,
);

test(
  "help and --version are not errors",
  () => {
    const [help, version] = [synd(["help"]), synd(["--version"])];
    expect(help).toMatchObject({ exit: 0, stderr: "" });
    expect(help.stdout).toStartWith("usage:\n");
    for (const command of ["new", "run", "publish", "completions"]) expect(help.stdout).toContain(`\n  synd ${command} `);
    expect(synd(["help", "bind"]).stdout.trimEnd().split("\n")).toHaveLength(4);
    expect(version).toMatchObject({ exit: 0, stdout: `synd ${manifest.version}\n`, stderr: "" });
  },
  caseTimeoutMs,
);

test(
  "an unknown command or flag, or no argument: the usage and code 2",
  () => {
    const file = source("usage.synd", "!script\nprint 1\n");
    const lines = [
      [],
      ["compile", file],
      ["check"],
      ["build"],
      ["build", file, "--fast"],
      ["build", file, "--out"],
      ["build", file, "--emit"],
      ["build", file, "--emit", "asm"],
      ["build", file, "--emit", "ir", "--out", "a.exe"],
      ["check", file, "--release"],
      ["run", file, "--out", "a.exe"],
      ["run", file, file],
    ];
    for (const args of lines) {
      const run = synd(args);
      expect({ args, exit: run.exit, stdout: run.stdout }).toEqual({ args, exit: 2, stdout: "" });
      expect(run.stderr).toContain(args.length === 0 ? "synd build" : "synd help");
    }
  },
  caseTimeoutMs,
);

test(
  "the first line says what exactly was not understood",
  () => {
    const file = source("mistakes.synd", "!script\nprint 1\n");
    const lines: [string[], string][] = [
      [["updat"], "there is no command `updat`; did you mean `update`?"],
      [[file], `\`${file}\` is a file, but the command comes first: synd run ${file}`],
      [["check", file, "--fast"], "`synd check` has no flag `--fast`; it has: --watch, --var, --deny-warnings, --diagnostic-format"],
      [["run", file, "a"], "unexpected `a`: `synd run` works with one file, and program arguments go after `--`"],
      [["test", file, "--seed", "x"], "--seed is an integer of up to 15 digits, not x"],
      [["build", file, "--out"], "a value is expected after `--out`"],
      [["compile"], "there is no command `compile`"],
      [["test", "--", "b"], "program arguments go after `--`, but `synd test` does not run the program"],
    ];
    for (const [args, message] of lines) {
      const said = synd(args).stderr;
      expect(said).toStartWith(`synd: ${message}\n`);
      expect(said).toEndWith("run synd help to see all commands\n");
    }
    // Only what concerns the command itself.
    expect(synd(["run", file, "a"]).stderr).not.toContain("synd build");
    expect(synd(["profile", "--help"]).stdout.split("\n")).toHaveLength(4);
    const help = synd(["--help"]);
    expect([help.exit, help.stderr]).toEqual([0, ""]);
    expect(help.stdout).toStartWith("usage:");
    expect(synd(["lint", "--help"]).stdout).toStartWith("usage:\n  synd lint ");
  },
  caseTimeoutMs,
);

test(
  "run passes on the exit code and output of the program",
  () => {
    const file = source("code.synd", 'main\n\tprint "done"\n\tret 3\n');
    expect(synd(["run", file])).toEqual({ exit: 3, stdout: "done\n", stderr: "" });
  },
  caseTimeoutMs,
);

test(
  "run --release",
  () => {
    const file = source("fast.synd", "!script\nprint 2\n");
    expect(synd(["run", file, "--release"])).toEqual({ exit: 0, stdout: "2\n", stderr: "" });
  },
  caseTimeoutMs,
);

test(
  "test: a test that reads its input finds the end at once",
  () => {
    const file = source("reads.synd", 'use std/io\n\ntest "input"\n\tassert (io.read_line:pass).is_none\n');
    const run = synd(["test", file]);
    expect(run.stderr + run.stdout).toContain("passed: 1, failed: 0");
    expect(run.exit).toBe(0);
  },
  caseTimeoutMs,
);

test(
  "build --emit ir prints LLVM IR and builds nothing",
  () => {
    const file = source("ir.synd", "!script\nprint 1\n");
    const run = synd(["build", "--emit", "ir", file]);
    expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(run.stdout).toContain(`target triple = "${hostSystem.triple}"`);
    expect(run.stdout).toContain("define i64 @syn_main()");
    expect(existsSync(join(dir, "out", `ir${ending}`))).toBe(false);
  },
  caseTimeoutMs,
);

test(
  "build: a result over the source is refused with code 2 before building",
  () => {
    const text = "!script\nprint 1\n";
    const file = source("w.synd", text);
    mkdirSync(join(dir, "sub"));
    linkSync(join(dir, file), join(dir, "hard.exe"));
    mkdirSync(join(dir, "out"), { recursive: true });
    linkSync(join(dir, file), join(dir, "out", `w${ending}`));
    // Without LLVM an attempt to build would end with the code 1.
    const env = { SYNDROM_LLVM: join(dir, "nowhere") };
    const outs = [["w.synd"], ["sub/../w.synd"], [join(dir, "w.synd")], ["hard.exe"], [], ...(isWindows ? [["W.SYND"], [".\\sub\\..\\w.synd"]] : [])];
    for (const [out] of outs) {
      const run = synd(["build", file, ...(out === undefined ? [] : ["--out", out])], env);
      expect({ out, exit: run.exit, stdout: run.stdout }).toEqual({ out, exit: 2, stdout: "" });
      expect(run.stderr).toMatch(/^synd: [^\n]*the source itself[^\n]*--out[^\n]*\n$/);
      expect(readFileSync(join(dir, file), "utf8")).toBe(text);
    }
    rmSync(join(dir, "out", `w${ending}`));
    const copy = source("copy.synd", text);
    expect(synd(["build", file, "--out", copy]).exit).toBe(0);
  },
  caseTimeoutMs,
);

test(
  "build --out creates the folder",
  () => {
    const file = source("deep.synd", "!script\nprint 1\n");
    expect(synd(["build", file, "--out", "a/b/deep.exe"])).toEqual({ exit: 0, stdout: "", stderr: "" });
    expect(existsSync(join(dir, "a", "b", "deep.exe"))).toBe(true);
  },
  caseTimeoutMs,
);
