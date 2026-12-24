import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExe } from "../compiler/src/driver/build.ts";
import { linkLl } from "./link-ll.ts";
import { runInHiddenConsole } from "./hidden-console.ts";
import { removeFolder } from "./remove.ts";

const caseTimeoutMs = 60_000;

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-console-"));
});
afterAll(() => removeFolder(dir));

// The console has the code page 866 before the program starts.
describe("the console code page is restored", () => {
  for (const { mode, release } of [
    { mode: "debug", release: false },
    { mode: "release", release: true },
  ]) {
    async function build(name: string, text: string): Promise<string> {
      const exe = `${name}-${mode}.exe`;
      writeFileSync(join(dir, `${name}.synd`), text);
      await buildExe(join(dir, `${name}.synd`), join(dir, exe), { release });
      return exe;
    }

    test(
      `a normal end, inside the program it is 65001 (${mode})`,
      async () => {
        const exe = `normal-${mode}.exe`;
        const main = `define i64 @syn_main() {
  %cp = call i32 @GetConsoleOutputCP()
  %is_utf8 = icmp eq i32 %cp, 65001
  %code = select i1 %is_utf8, i64 5, i64 6
  ret i64 %code
}`;
        await linkLl(main, join(dir, exe), { release });
        const run = await runInHiddenConsole({ cmd: [join(dir, exe)], cwd: dir });
        expect(run).toEqual({ exit: 5, stdout: "", stderr: "", codePage: 866 });
      },
      caseTimeoutMs,
    );

    test(
      `trap (${mode})`,
      async () => {
        const exe = await build("trap", '!script\nprint "before"\nx 0\nprint (1 / x)\n');
        const run = await runInHiddenConsole({ cmd: [join(dir, exe)], cwd: dir });
        expect(run).toMatchObject({ exit: 101, stdout: "before\n", codePage: 866 });
        expect(run.stderr).toStartWith("trap: division by zero at ");
      },
      caseTimeoutMs,
    );

    test(
      `lost output (${mode})`,
      async () => {
        const exe = await build("lost", '!script\nprint "x"\n');
        const run = await runInHiddenConsole({ cmd: ["cmd.exe", "/d", "/c", `.\\${exe}`, "1<NUL"], cwd: dir });
        expect(run).toEqual({ exit: 101, stdout: "", stderr: "trap: cannot write to stdout\n", codePage: 866 });
      },
      caseTimeoutMs,
    );

    test(
      `stack overflow (${mode})`,
      async () => {
        const exe = `stack-${mode}.exe`;
        // The asm uses the buffer, otherwise LLVM drops it and turns the recursion into a loop.
        const main = `define i64 @down(i64 %n) noinline {
  %buf = alloca [100 x i8]
  call void asm sideeffect "", "r"(ptr %buf)
  %next = add i64 %n, 1
  %below = call i64 @down(i64 %next)
  call void asm sideeffect "", "r"(ptr %buf)
  %result = add i64 %below, 1
  ret i64 %result
}
define i64 @syn_main() {
  %result = call i64 @down(i64 0)
  ret i64 %result
}`;
        await linkLl(main, join(dir, exe), { release });
        const run = await runInHiddenConsole({ cmd: [join(dir, exe)], cwd: dir });
        expect(run).toEqual({ exit: 101, stdout: "", stderr: "trap: stack overflow\n", codePage: 866 });
      },
      caseTimeoutMs,
    );
  }
});

test(
  "Ctrl+C: outlive_break lets the program wait for the one it started",
  async () => {
    const text = [
      "use std/proc",
      "fn:safe work",
      "\tproc.outlive_break true",
      '\tprint "done"',
      '\tchild proc.attach:pass:safe "ping" ["-n", "20", "127.0.0.1"]',
      "\tcode child wait:pass:safe",
      '\tprint "{proc.is_break code} {proc.had_break}"',
      "main",
      "\twork:safe",
      "\t\ton_fail e",
      "\t\t\tprint e",
      "\tret 7",
      "",
    ].join("\n");
    writeFileSync(join(dir, "outlive.synd"), text);
    await buildExe(join(dir, "outlive.synd"), join(dir, "outlive.exe"), { release: false });
    // `ping` prints this once it listens to the console.
    const run = await runInHiddenConsole({ cmd: [join(dir, "outlive.exe")], cwd: dir, ctrlCAt: { text: "127.0.0.1" } });
    expect(run).toMatchObject({ exit: 7, stderr: "", codePage: 866 });
    expect(run.stdout).toStartWith("done\n");
    expect(run.stdout.trimEnd()).toEndWith("true true");
  },
  caseTimeoutMs,
);

test(
  "Ctrl+C: outlive_break holds while programs are being started",
  async () => {
    const text = [
      "use std/io",
      "use std/proc",
      "use std/time",
      "fn:safe work",
      "\tproc.outlive_break true",
      '\tprint "done"',
      "\tio.flush",
      "\tstart time.start",
      "\twhile !proc.had_break and start.elapsed_ms < 20000.0",
      '\t\tdrop (proc.run:pass:safe "whoami" [])',
      '\tprint "{proc.had_break}"',
      "main",
      "\twork:safe",
      "\t\ton_fail e",
      "\t\t\tprint e",
      "\tret 7",
      "",
    ].join("\n");
    writeFileSync(join(dir, "starts.synd"), text);
    await buildExe(join(dir, "starts.synd"), join(dir, "starts.exe"), { release: false });
    for (let time = 0; time < 5; time++) {
      const run = await runInHiddenConsole({ cmd: [join(dir, "starts.exe")], cwd: dir, ctrlCAt: { text: "done" } });
      expect(run).toMatchObject({ exit: 7, stderr: "" });
      expect(run.stdout.trimEnd()).toEndWith("true");
    }
  },
  caseTimeoutMs,
);
