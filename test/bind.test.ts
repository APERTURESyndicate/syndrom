// `synd bind`: the module of test/bind/demo.h is compared with test/bind/demo.synd, and the library that the same clang
// builds from demo.c is called through it. With SYND_SELF, or SYNDROM_SELF for all the tests of the commands, the
// compiler in `self/` is asked too and has to say and write the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { exe } from "../tools/self-check.ts";
import { isMac, isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";

const root = join(import.meta.dir, "..");
const samples = join(root, "test", "bind");
const timeoutMs = 120_000;

const compilers: [string, string[]][] = [["typescript", [process.execPath, join(root, "compiler", "src", "cli.ts")]]];
if (process.env.SYND_SELF !== undefined || process.env.SYNDROM_SELF !== undefined) compilers.push(["syndrom", [exe]]);

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-bind-"));
});
afterAll(() => removeFolder(dir));

type Said = { exit: number | null; stdout: string; stderr: string };

const plain = (text: Buffer | string): string => text.toString().replaceAll("\r\n", "\n");

function run(cmd: string[], cwd: string): Said {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd, env: { ...process.env }, stdin: "ignore" });
  return { exit: exitCode, stdout: plain(stdout), stderr: plain(stderr) };
}

const fresh = (): string => mkdtempSync(join(dir, "own-"));
const quiet: Said = { exit: 0, stdout: "", stderr: "" };

const leftOut = `left out: demo_printf: it takes any number of arguments
left out: demo_twice: it is static: the library has no such function
left out: demo_bits_read: it takes a structure by value that cannot be written: it has bit fields
left out: match: its name is a word of Syndrom
left out: demo_counter: it is a variable, and only functions can be declared
left out: demo_odd: its layout cannot be written in Syndrom
left out: demo_any: it is a union
left out: demo_bits: it has bit fields
left out: DEMO_SQUARE: it is a macro with arguments
left out: DEMO_CAST: its value is not a plain number or text
functions: 13, structs: 4, enums: 1, constants: 12, left out: 10
wrote demo.synd
`;

const called = `40
0
0 8
demo_point(x: 2, y: 3) 5
117
4
[7, 7, 7, 7]
9 4 held 12 true
125
42 -1
demo "one" {two} 18446744073709551615 -5 1.5 259
`;

const exported = "open get close open_into sum point_at length fill wide holder_fill apply packed_value any_read".split(" ");

// Builds demo.dll in the folder. A Mac finds a library by any name, and its own compiler knows where the one of the system is.
function buildDemo(folder: string): void {
  const source = join(samples, "demo.c");
  if (isMac) {
    expect(run(["/usr/bin/cc", "-dynamiclib", "-w", "-O1", source, "-o", "demo.dll"], folder)).toEqual(quiet);
    return;
  }
  const { clang, linker } = findToolchain("windows");
  const flags = ["--target=x86_64-pc-windows-msvc", "-ffreestanding", "-fno-builtin", "-w", "-O1"];
  expect(run([clang, ...flags, "-c", source, "-o", "demo.obj"], folder)).toEqual(quiet);
  const names = exported.map((name) => `/export:demo_${name}`);
  expect(run([linker, "/dll", "/noentry", "/nodefaultlib", "/out:demo.dll", "demo.obj", ...names], folder).exit).toBe(0);
}

// `long` has 32 bits on Windows and 64 elsewhere.
const wanted = (): string => {
  const text = plain(readFileSync(join(samples, "demo.synd")));
  return isMac ? text.replace("size(i32)\n", "size(i64)\n").replace("demo_wide a(i32)", "demo_wide a(i64)") : text;
};

describe.skipIf(!isWindows && !isMac).each(compilers)("%s", (_, command) => {
  const bind = (folder: string, ...args: string[]): Said => run([...command, "bind", ...args], folder);

  test(
    "writes a module that passes the checks and calls the library",
    () => {
      const folder = fresh();
      expect(bind(folder, join(samples, "demo.h"), "--lib", "demo.dll")).toEqual({ ...quiet, stdout: leftOut });
      expect(plain(readFileSync(join(folder, "demo.synd")))).toBe(wanted());
      expect(run([...command, "check", "demo.synd"], folder)).toEqual(quiet);
      expect(run([...command, "fmt", "--check", "demo.synd"], folder)).toEqual(quiet);

      buildDemo(folder);
      copyFileSync(join(samples, "main.synd"), join(folder, "main.synd"));
      expect(run([...command, "run", "main.synd"], folder)).toEqual({ ...quiet, stdout: called });
    },
    timeoutMs,
  );

  test(
    "goes into src of a project and does not replace a file without --force",
    () => {
      const folder = fresh();
      writeFileSync(join(folder, "project.synx"), "project\n  name kit\n  version 0.1.0\n");
      writeFileSync(join(folder, "one-2.h"), "int one(void);\n");
      const args = ["one-2.h", "--lib", "one.dll"];
      const said = bind(folder, ...args);
      expect(said.stdout).toBe("functions: 1, structs: 0, enums: 0, constants: 0, left out: 0\nwrote src/one_2.synd\n");
      expect(bind(folder, ...args)).toEqual({ exit: 1, stdout: "", stderr: "synd: src/one_2.synd is there already: --force writes it anew\n" });
      expect(bind(folder, ...args, "--force").exit).toBe(0);
    },
    timeoutMs,
  );

  test(
    "takes folders, names to define, a start of names and another system",
    () => {
      const folder = fresh();
      writeFileSync(
        join(folder, "kit.h"),
        "#define want_most __LONG_MAX__\n#ifdef WANT\nlong want_it(long n);\n#endif\n#include \"more.h\"\nint other(void);\nint want_more(void (*on[2])(void), char const *const *names);\nlong (*want_getter(int))(void);\n",
      );
      const inc = fresh();
      writeFileSync(join(inc, "more.h"), "int want_not_mine(void);\n");
      const args = ["kit.h", "--lib", 'a "b".so', "--include", inc, "--define", "WANT", "--define", "OTHER=2", "--prefix", "want_", "--target", "linux-x64", "--out", "kit.synd"];
      expect(bind(folder, ...args).exit).toBe(0);
      expect(plain(readFileSync(join(folder, "kit.synd")))).toBe(
        `// Written by synd bind from kit.h.
!unsafe
use std/mem

// A pointer to a function is a ptr<unit> here: only mem.null can be given for one.

want_most:const:pub 9223372036854775807

extern "c" "a \\"b\\".so"
\tfn:pub want_it n(i64) -> i64
\tfn:pub want_more on_(ptr<ptr<unit>>) names(ptr<ptr<u8>>) -> i32
\tfn:pub want_getter p1(i32) -> ptr<unit>
`,
      );
      expect(run([...command, "check", "kit.synd"], folder)).toEqual(quiet);
    },
    timeoutMs,
  );

  test(
    "a packed structure may hold another one",
    () => {
      const folder = fresh();
      writeFileSync(join(folder, "lies.h"), "struct pair { short a, b; };\n#pragma pack(push, 1)\nstruct outer { char tag; struct pair two[2]; };\n#pragma pack(pop)\nvoid fill(struct outer *it);\n");
      expect(bind(folder, "lies.h", "--lib", "in.dll").exit).toBe(0);
      expect(plain(readFileSync(join(folder, "lies.synd")))).toContain("struct:pub:copy:repr_c pair\n");
      expect(run([...command, "check", "lies.synd"], folder)).toEqual(quiet);
      expect(run([...command, "fmt", "--check", "lies.synd"], folder)).toEqual(quiet);
    },
    timeoutMs,
  );

  test("says what is missing", { timeout: timeoutMs }, () => {
    const folder = fresh();
    writeFileSync(join(folder, "bad.h"), "int broken(;\n");
    expect(bind(folder, "nope.h", "--lib", "x.dll")).toEqual({ exit: 1, stdout: "", stderr: "synd: there is no file nope.h\n" });
    const without = bind(folder, "bad.h");
    expect(without.exit).toBe(2);
    expect(without.stderr).toStartWith("synd: synd bind needs the file of the library: --lib sqlite3.dll\n");
    const broken = bind(folder, "bad.h", "--lib", "x.dll");
    expect(broken.exit).toBe(1);
    expect(broken.stderr).toStartWith("synd: clang could not read the header:\n");
    expect(run([...command, "bind", "--help"], folder).stdout).toContain("synd bind <header.h> --lib <library>");
  });
});
