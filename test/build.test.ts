import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { linkLl } from "./link-ll.ts";
import { removeFolder } from "./remove.ts";
import { runExe, type ExeRun } from "./run-exe.ts";

const caseTimeoutMs = 60_000;
const runTimeoutMs = 10_000;
const modes = [
  { mode: "debug", release: false },
  { mode: "release", release: true },
];

let dir = "";

beforeAll(() => {
  // The tools and the linked program must cope with spaces and Cyrillic in paths.
  dir = join(mkdtempSync(join(tmpdir(), "synd-build-")), "building a b");
  mkdirSync(dir);
});
afterAll(() => removeFolder(dirname(dir)));

function freshDir(name: string): string {
  return mkdtempSync(join(dir, `${name}-`));
}

async function buildAndRun(userLl: string, release: boolean, redirect = ""): Promise<ExeRun> {
  const exe = join(freshDir("run"), "program.exe");
  await linkLl(userLl, exe, { release });
  if (redirect === "") return runExe(exe, { timeoutMs: runTimeoutMs });
  return runExe(process.env.ComSpec ?? "cmd.exe", { argsLine: `/d /s /c ""${exe}" ${redirect}"`, timeoutMs: runTimeoutMs });
}

function text(run: ExeRun): { exit: number; stdout: string; stderr: string } {
  return { exit: run.exit, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") };
}

function undefinedSymbols(obj: string): string[] {
  const nm = Bun.spawnSync([join(dirname(findToolchain("windows").clang), "llvm-nm.exe"), "--undefined-only", obj]);
  if (nm.exitCode !== 0) throw new Error(nm.stderr.toString());
  return [...nm.stdout.toString().matchAll(/^\s*U (\S+)\s*$/gm)].map((match) => match[1] ?? "").sort();
}

async function withEnv<T>(vars: Record<string, string>, action: () => T | Promise<T>): Promise<T> {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, vars);
  try {
    return await action();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test(
  "a handwritten syn_main prints and returns the code",
  async () => {
    const run = await buildAndRun(
      `@ok = private constant [5 x i8] c"\\D0\\BE\\D0\\BA\\0A"
define i64 @syn_main() {
  call void @syn_put(ptr @ok, i64 5)
  ret i64 7
}`,
      false,
    );
    expect(text(run)).toEqual({ exit: 7, stdout: "ок\n", stderr: "" });
  },
  caseTimeoutMs,
);

test(
  "without the CRT: __chkstk and memset",
  async () => {
    const workDir = freshDir("chkstk");
    const exe = join(workDir, "program.exe");
    await linkLl(
      `declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)
define void @big(i64 %n) noinline {
  %buf = alloca [16384 x i8]
  call void @llvm.memset.p0.i64(ptr %buf, i8 65, i64 %n, i1 false)
  call void @syn_put(ptr %buf, i64 2)
  ret void
}
define i64 @syn_main() {
  call void @big(i64 16000)
  ret i64 0
}`,
      exe,
      { release: true, workDir },
    );
    expect(undefinedSymbols(join(workDir, "program.obj"))).toContain("memset");
    expect(text(await runExe(exe, { timeoutMs: runTimeoutMs }))).toEqual({ exit: 0, stdout: "AA", stderr: "" });
  },
  caseTimeoutMs,
);

describe("a stack overflow is a trap, not a silent exit code", () => {
  test(
    "small frames",
    async () => {
      const run = await buildAndRun(
        `define i64 @down(i64 %n) {
  %next = add i64 %n, 1
  %below = call i64 @down(i64 %next)
  %result = add i64 %below, 1
  ret i64 %result
}
define i64 @syn_main() {
  %result = call i64 @down(i64 0)
  ret i64 %result
}`,
        false,
      );
      expect(text(run)).toEqual({ exit: 101, stdout: "", stderr: "trap: stack overflow\n" });
    },
    caseTimeoutMs,
  );

  // The guard page is hit inside __chkstk: skipping a page there would turn the trap into an access violation.
  // The empty asm uses the buffer, otherwise LLVM drops it and the frame is small again.
  test(
    "frames larger than the guard area",
    async () => {
      const run = await buildAndRun(
        `define i64 @down(i64 %n) noinline {
  %buf = alloca [200000 x i8]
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
}`,
        true,
      );
      expect(text(run)).toEqual({ exit: 101, stdout: "", stderr: "trap: stack overflow\n" });
    },
    caseTimeoutMs,
  );
});

describe("syn_trap_at", () => {
  for (const { mode, release } of modes) {
    test(
      mode,
      async () => {
        const run = await buildAndRun(
          `@before = private constant [6 x i8] c"before"
@reason = private constant [8 x i8] c"\\D1\\82\\D0\\B5\\D1\\81\\D1\\82"
define i64 @syn_main() {
  call void @syn_put(ptr @before, i64 6)
  call void @syn_trap_at(ptr @reason, i64 8, ptr null)
  unreachable
}`,
          release,
        );
        expect(text(run)).toEqual({ exit: 101, stdout: "before", stderr: "trap: тест\n" });
      },
      caseTimeoutMs,
    );
  }
});

describe("lost output is a trap", () => {
  const printOk = `@ok = private constant [2 x i8] c"ok"
define i64 @syn_main() {
  call void @syn_put(ptr @ok, i64 2)
  ret i64 0
}`;

  for (const { mode, release } of modes) {
    // `1<NUL` hands the program a stdout opened for reading only.
    test(
      `stdout is read-only (${mode})`,
      async () => {
        const run = await buildAndRun(printOk, release, "1<NUL");
        expect(text(run)).toEqual({ exit: 101, stdout: "", stderr: "trap: cannot write to stdout\n" });
      },
      caseTimeoutMs,
    );
  }

  test(
    "stderr is unavailable too, and the code is still 101",
    async () => {
      const run = await buildAndRun(printOk, true, "1<NUL 2<NUL");
      expect(text(run)).toEqual({ exit: 101, stdout: "", stderr: "" });
    },
    caseTimeoutMs,
  );

  // A WriteFile defined by the program takes the place of the one from kernel32.lib.
  test(
    "a write of 0 bytes is a trap, not an endless loop",
    async () => {
      const run = await buildAndRun(
        `${printOk}
define i32 @WriteFile(ptr %handle, ptr %from, i32 %len, ptr %written, ptr %overlapped) {
  store i32 0, ptr %written
  ret i32 1
}`,
        true,
      );
      expect(text(run)).toEqual({ exit: 101, stdout: "", stderr: "" });
    },
    caseTimeoutMs,
  );

  test(
    "writing one byte at a time gives the whole output",
    async () => {
      const run = await buildAndRun(
        `@abc = private constant [3 x i8] c"abc"
@seen = global [3 x i8] zeroinitializer
@count = global i64 0
define i32 @WriteFile(ptr %handle, ptr %from, i32 %len, ptr %written, ptr %overlapped) {
  %count = load i64, ptr @count
  %slot = getelementptr i8, ptr @seen, i64 %count
  %byte = load i8, ptr %from
  store i8 %byte, ptr %slot
  %count.next = add i64 %count, 1
  store i64 %count.next, ptr @count
  store i32 1, ptr %written
  ret i32 1
}
define i64 @syn_main() {
  call void @syn_put(ptr @abc, i64 3)
  call void @syn_flush()
  %count = load i64, ptr @count
  %differ = call i32 @memcmp(ptr @seen, ptr @abc, i64 %count)
  %all = icmp eq i64 %count, 3
  %code = select i1 %all, i64 5, i64 6
  %failed = icmp ne i32 %differ, 0
  %worse = select i1 %failed, i64 7, i64 %code
  ret i64 %worse
}`,
        true,
      );
      expect(text(run)).toEqual({ exit: 5, stdout: "", stderr: "" });
    },
    caseTimeoutMs,
  );

  // The program replaces its own stdout handle in the PEB, which is where GetStdHandle reads it.
  for (const handle of [0, -1]) {
    test(
      `the process has no stdout (${handle}), so the output is dropped`,
      async () => {
        const run = await buildAndRun(
          `@ok = private constant [2 x i8] c"ok"
define i64 @syn_main() {
  %peb = load ptr, ptr addrspace(256) inttoptr (i64 96 to ptr addrspace(256))
  %params.slot = getelementptr i8, ptr %peb, i64 32
  %params = load ptr, ptr %params.slot
  %stdout.slot = getelementptr i8, ptr %params, i64 40
  store volatile i64 ${handle}, ptr %stdout.slot
  call void @syn_put(ptr @ok, i64 2)
  ret i64 5
}`,
          true,
        );
        expect(text(run)).toEqual({ exit: 5, stdout: "", stderr: "" });
      },
      caseTimeoutMs,
    );
  }
});

test(
  "parallel builds",
  async () => {
    const temp = freshDir("temp");
    const exes = [1, 2, 3, 4].map((code) => ({ code, exe: join(dir, `parallel-${code}.exe`) }));
    await withEnv({ TEMP: temp, TMP: temp }, () =>
      Promise.all(
        exes.map(({ code, exe }) => linkLl(`define i64 @syn_main() {\n  ret i64 ${code}\n}`, exe, { release: false })),
      ),
    );
    for (const { code, exe } of exes) {
      expect(text(await runExe(exe, { timeoutMs: runTimeoutMs }))).toEqual({ exit: code, stdout: "", stderr: "" });
    }
    expect(readdirSync(temp)).toEqual([]);
  },
  caseTimeoutMs,
);

describe("the temporary folder is taken, and the build result is the same as before", () => {
  // Windows does not remove the current folder of a process, so this one moves into the build's folder.
  async function buildInHeldFolder(userLl: string, exe: string): Promise<void> {
    const temp = freshDir("held");
    const previousCwd = process.cwd();
    try {
      await withEnv({ TEMP: temp, TMP: temp }, async () => {
        let finished = false;
        const build = linkLl(userLl, exe, { release: false }).finally(() => {
          finished = true;
        });
        const settled = Promise.allSettled([build]);
        while (!finished && readdirSync(temp).length === 0) await Bun.sleep(1);
        process.chdir(join(temp, readdirSync(temp)[0] ?? ""));
        await settled;
        expect(readdirSync(temp)).toHaveLength(1);
        await build;
      });
    } finally {
      process.chdir(previousCwd);
    }
  }

  test(
    "a correct .ll",
    async () => {
      const exe = join(freshDir("good"), "program.exe");
      await buildInHeldFolder("define i64 @syn_main() {\n  ret i64 5\n}", exe);
      expect((await runExe(exe, { timeoutMs: runTimeoutMs })).exit).toBe(5);
    },
    caseTimeoutMs,
  );

  test(
    "an incorrect .ll",
    async () => {
      const exe = join(freshDir("bad"), "program.exe");
      await expect(buildInHeldFolder("define i64 @syn_main() {\n  ret i64 %missing\n}", exe)).rejects.toThrow(
        /use of undefined value '%missing'/,
      );
    },
    caseTimeoutMs,
  );
});

test(
  "the LINK and _LINK_ variables do not get into the build",
  async () => {
    const exe = join(freshDir("link-env"), "program.exe");
    await withEnv({ Link: "/bogus:1 nofile.obj", _LINK_: "/bogus:2 nofile.obj" }, () =>
      linkLl("define i64 @syn_main() {\n  ret i64 5\n}", exe, { release: false }),
    );
    expect((await runExe(exe, { timeoutMs: runTimeoutMs })).exit).toBe(5);
  },
  caseTimeoutMs,
);

describe("errors are understandable", () => {
  test("no LLVM: the error has the path", async () => {
    const empty = freshDir("no-llvm");
    await withEnv({ SYNDROM_LLVM: empty }, () => expect(() => findToolchain("windows")).toThrow(join(empty, "clang.exe")));
  });

  test(
    "incorrect .ll: the error has the text of clang",
    async () => {
      const exe = join(freshDir("bad"), "program.exe");
      const broken = "define i64 @syn_main() {\n  ret i64 %missing\n}";
      await expect(linkLl(broken, exe, { release: false })).rejects.toThrow(/program\.ll:\d+:11: error: use of undefined value '%missing'/);
    },
    caseTimeoutMs,
  );

  test(
    "no syn_main: the error has the text of lld-link",
    async () => {
      const exe = join(freshDir("no-main"), "program.exe");
      await expect(linkLl("declare i64 @syn_main()", exe, { release: false })).rejects.toThrow(/undefined symbol: syn_main/);
    },
    caseTimeoutMs,
  );
});
