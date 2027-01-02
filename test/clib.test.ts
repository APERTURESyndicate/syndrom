// `synd build --lib`: the libraries of conformance/clib, called from C, C# and Python. With SYND_SELF, or SYNDROM_SELF
// for all the tests of the commands, the compiler in `self/` is asked too and has to say and write the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importLibrary } from "../compiler/src/driver/import-lib.ts";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { exe } from "../tools/self-check.ts";
import { isMac, isWindows } from "./host.ts";
import { readMachO } from "./mach-o.ts";
import { removeFolder } from "./remove.ts";
import { hasLinux, linuxPath, runScript } from "./wsl.ts";

const root = join(import.meta.dir, "..");
const timeoutMs = 120_000;
const samples = ["shapes", "odd", "packed"];
// Python on Linux cannot pass what is in the last one.
const forPython = (name: string, target: string): string[] => (name === "packed" && target === "linux-x64" ? [] : ["--python"]);
const fileOf: Record<string, (name: string) => string> = { "windows-x64": (name) => `${name}.dll`, "linux-x64": (name) => `lib${name}.so`, "macos-arm64": (name) => `lib${name}.dylib` };

const compilers: [string, string[]][] = [["typescript", [process.execPath, join(root, "compiler", "src", "cli.ts")]]];
if (process.env.SYND_SELF !== undefined || process.env.SYNDROM_SELF !== undefined) compilers.push(["syndrom", [exe]]);

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-clib-"));
});
afterAll(() => removeFolder(dir));

type Said = { exit: number | null; stdout: string; stderr: string };

function run(cmd: string[], cwd = root, env: Record<string, string> = {}): Said {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdin: "ignore" });
  const plain = (text: Buffer): string => text.toString().replaceAll("\r\n", "\n");
  return { exit: exitCode, stdout: plain(stdout), stderr: plain(stderr) };
}

const fresh = (): string => mkdtempSync(join(dir, "own-"));
const quiet: Said = { exit: 0, stdout: "", stderr: "" };

// All the libraries in one folder. Built once: the tests only read them.
const built = new Map<string, string>();
function buildSamples(command: string[], target: string): string {
  const key = `${target} ${command.join(" ")}`;
  const known = built.get(key);
  if (known !== undefined) return known;
  const folder = fresh();
  for (const name of samples) {
    const out = join(folder, fileOf[target]?.(name) ?? "");
    expect(run([...command, "build", `conformance/clib/${name}.synd`, "--lib", ...forPython(name, target), "--target", target, "--out", out])).toEqual(quiet);
  }
  built.set(key, folder);
  return folder;
}

// Only one that works: on Windows `python` may be a link to a shop.
const python = ["python", "python3"].find((name) => {
  const path = Bun.which(name);
  return path !== null && Bun.spawnSync([path, "-c", "import ctypes"]).exitCode === 0;
});

// The compiler of C# that every Windows has.
const csc = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

const cFlags = ["-std=c11", "-ffreestanding", "-fno-builtin", "-Wall", "-Wextra", "-Werror"];

describe.each(compilers)("%s", (_, command) => {
  test.skipIf(!isWindows)(
    "C calls a library on Windows, and C++ reads its header",
    () => {
      const made = buildSamples(command, "windows-x64");
      const files = samples.flatMap((name) => ["dll", "h", "lib", "py"].map((ending) => `${name}.${ending}`));
      expect(readdirSync(made).sort()).toEqual(files.sort());
      const folder = fresh();
      for (const name of files) copyFileSync(join(made, name), join(folder, name));
      writeFileSync(join(folder, "kernel32.lib"), importLibrary("kernel32.dll", new Set(["ExitProcess"])));
      writeFileSync(join(folder, "ntdll.lib"), importLibrary("ntdll.dll", new Set(["memcpy", "memset"])));
      const { clang, linker } = findToolchain("windows");
      for (const level of ["-O0", "-O2"]) {
        expect(run([clang, "--target=x86_64-pc-windows-msvc", ...cFlags, level, "-c", join(root, "test", "clib-use.c"), `-I${folder}`, "-o", join(folder, "use.obj")])).toEqual(quiet);
        const libraries = [...samples, "kernel32", "ntdll"].map((name) => `${name}.lib`);
        expect(run([linker, "/entry:start", "/subsystem:console", "/nodefaultlib", "/out:use.exe", "use.obj", ...libraries], folder)).toEqual(quiet);
        expect(run([join(folder, "use.exe")], folder)).toEqual({ ...quiet, stdout: "from C\n" });
      }
      for (const name of samples) expect(run([clang, "-x", "c++", "-std=c++17", "-fsyntax-only", "-Wall", "-Wextra", "-Werror", "-ffreestanding", `${name}.h`], folder)).toEqual(quiet);
    },
    timeoutMs,
  );

  test.skipIf(!isWindows || python === undefined)(
    "Python calls a library on Windows, and a trap ends it",
    () => {
      const folder = buildSamples(command, "windows-x64");
      const call = (...args: string[]): Said => run([python ?? "", join(root, "test", "clib-use.py"), folder, ...args], folder, { PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" });
      expect(call()).toEqual({ ...quiet, stdout: "from Python: 日本\n" });
      const trap = (why: string): Said => ({ exit: 101, stdout: "before\n", stderr: `trap: ${why} at conformance/clib/shapes.synd\n` });
      const placeless = (said: Said): Said => ({ ...said, stderr: said.stderr.replace(/:\d+:\d+$/m, "") });
      expect(placeless(call("bound"))).toEqual(trap("`x` is out of <1..10>"));
      expect(placeless(call("length"))).toEqual(trap("the length of `name` is out of <1..5>"));
      expect(placeless(call("text"))).toEqual(trap("`text` is not UTF-8"));
      expect(placeless(call("null"))).toEqual(trap("`text` is NULL"));
    },
    timeoutMs,
  );

  test.skipIf(!isWindows || !existsSync(csc))(
    "C# calls a library on Windows",
    () => {
      const folder = fresh();
      copyFileSync(join(buildSamples(command, "windows-x64"), "shapes.dll"), join(folder, "shapes.dll"));
      expect(run([csc, "/nologo", "/platform:x64", "/codepage:65001", "/out:use.exe", join(root, "test", "clib-use.cs")], folder)).toEqual(quiet);
      expect(run([join(folder, "use.exe")], folder)).toEqual({ ...quiet, stdout: "from C#: `x` is not int\n" });
    },
    timeoutMs,
  );

  test.skipIf(!hasLinux)(
    "C and Python call a library on Linux",
    async () => {
      const made = buildSamples(command, "linux-x64");
      const folder = fresh();
      for (const name of readdirSync(made)) copyFileSync(join(made, name), join(folder, name));
      const { clang, linker } = findToolchain("linux");
      const flags = ["--target=x86_64-unknown-linux-gnu", ...cFlags, "-O1", "-shared", "-fPIC", "-nostdlib", `--ld-path=${linker}`, "-Wl,-rpath,$ORIGIN"];
      expect(run([clang, ...flags, join(root, "test", "clib-use.c"), `-I${folder}`, `-L${folder}`, ...samples.map((name) => `-l${name}`), "-o", join(folder, "libuse.so")])).toEqual(quiet);
      copyFileSync(join(root, "test", "clib-use.py"), join(folder, "clib-use.py"));
      // Everything in one start of WSL.
      const script = [
        "set -e",
        `work=$(mktemp -d); trap 'rm -rf "$work"' EXIT; cp "${linuxPath(folder)}"/* "$work"; cd "$work"`,
        `[ "$(python3 clib-use.py "$work")" = "$(printf 'from C\\nfrom Python: 日本')" ]`,
        `code=0; python3 clib-use.py "$work" bound > out 2> err || code=$?`,
        `[ "$code $(cat out)" = "101 before" ]`,
        `grep -q '^trap: .x. is out of <1..10> at conformance/clib/shapes.synd:' err`,
        "",
      ].join("\n");
      writeFileSync(join(folder, "all.sh"), script);
      await runScript(join(folder, "all.sh"));
    },
    timeoutMs,
  );

  test.skipIf(!isMac || python === undefined)(
    "C and Python call a library on a Mac",
    () => {
      const made = buildSamples(command, "macos-arm64");
      const folder = fresh();
      for (const name of readdirSync(made)) copyFileSync(join(made, name), join(folder, name));
      // The compiler of Apple: it knows where the library of the system is.
      const flags = ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O1", "-dynamiclib", "-Wl,-rpath,@loader_path"];
      expect(run(["/usr/bin/cc", ...flags, join(root, "test", "clib-use.c"), `-I${folder}`, `-L${folder}`, ...samples.map((name) => `-l${name}`), "-o", join(folder, "libuse.dylib")])).toEqual(quiet);
      const call = (...args: string[]): Said => run([python ?? "", join(root, "test", "clib-use.py"), folder, ...args], folder, { PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" });
      expect(call()).toEqual({ ...quiet, stdout: "from C\nfrom Python: 日本\n" });
      expect(call("bound")).toMatchObject({ exit: 101, stdout: "before\n", stderr: expect.stringContaining("trap: `x` is out of <1..10> at conformance/clib/shapes.synd:") });
    },
    timeoutMs,
  );

  test(
    "a library for another system has its format and shows only its own names",
    () => {
      const mac = buildSamples(command, "macos-arm64");
      const { cpu, kind, isSigned, startsAtMain, libraries } = readMachO(readFileSync(join(mac, "libshapes.dylib")));
      // MH_DYLIB for arm64.
      expect({ cpu, kind, isSigned, startsAtMain, libraries }).toEqual({ cpu: 0x0100000c, kind: 6, isSigned: true, startsAtMain: false, libraries: ["/usr/lib/libSystem.B.dylib"] });
      const linux = readFileSync(join(buildSamples(command, "linux-x64"), "libshapes.so"));
      // ET_DYN for x86-64, without a program to start it with.
      expect([linux.toString("latin1", 1, 4), linux.readUInt16LE(16), linux.readUInt16LE(18), linux.includes("ld-linux-x86-64")]).toEqual(["ELF", 3, 62, false]);
      expect([linux.includes("\0libshapes.so\0"), linux.includes("\0shapes_last_error\0"), linux.includes("\0move_by\0"), linux.includes("move_by.export")]).toEqual([true, true, true, false]);
    },
    timeoutMs,
  );

  test(
    "a project gives its name, and the file in --out another one",
    () => {
      const folder = fresh();
      writeFileSync(join(folder, "project.synx"), 'project\n  name "my-lib"\n  version "0.1.0"\n  entry "main.synd"\n');
      writeFileSync(join(folder, "main.synd"), "fn:export one -> int\n\tret 1\n");
      expect(run([...command, "build", "--lib", "--target", "windows-x64"], folder)).toEqual(quiet);
      expect(readdirSync(join(folder, "out")).sort()).toEqual(["my_lib.dll", "my_lib.h", "my_lib.lib"]);
      expect(run([...command, "build", "--lib", "--target", "linux-x64", "--out", "made/libother.so"], folder)).toEqual(quiet);
      expect(readdirSync(join(folder, "made")).sort()).toEqual(["libother.so", "other.h"]);
      expect(readFileSync(join(folder, "made", "other.h"), "utf8")).toContain("void other_free(void *block);");
    },
    timeoutMs,
  );
});

// ---- What is refused ----

const works = "numbers, bool, str, buf<u8>, lists of numbers, ptr<…> and `:repr_c` structures of numbers work";
const inside = "only numbers, bool, ptr<…>, arrays and other such structures in it, without bounds inside of an array";
const badName = (name: string): string => `the function \`${name}\` cannot have this name in a library`;

const refused: [string, string, string][] = [
  ["a choice", "enum Way\n\tUp\n\tDown\n\nfn:export go way(Way)\n\tpass\n", `5:14: error[E2101]: the parameter \`way\` of type \`Way\` cannot be passed to C: ${works}`],
  ["a plain structure", "struct Plain\n\tx(int)\n\nfn:export go -> Plain\n\tret Plain 1\n", "4:11: error[E2101]: the result of type `Plain` cannot be passed to C: mark the structure with `:repr_c`"],
  [
    "a structure with a text",
    "struct:repr_c Named\n\tname(str)\n\nfn:export go one(Named)\n\tpass\n",
    `4:14: error[E2101]: the parameter \`one\` of type \`Named\` cannot be passed to C: a \`:repr_c\` structure for C has fields, neither \`:align\` nor type parameters, and ${inside}`,
  ],
  ["a list of texts", "fn:export go names(list<str>)\n\tpass\n", `1:14: error[E2101]: the parameter \`names\` of type \`list<str>\` cannot be passed to C: ${works}`],
  ["a value that may be absent", "fn:export go -> option<int>\n\tret none\n", `1:11: error[E2101]: the result of type \`option<int>\` cannot be passed to C: ${works}`],
  ["a changed parameter", "fn:export go xs(list<int>):mut\n\txs add 1\n", "1:14: error[E1101]: whoever calls from outside gives copies of values and has nothing to change: return the new value instead of `:mut`"],
  ["type parameters", "fn:export go<T> x(T)\n\tpass\n", "1:11: error[E1101]: only an ordinary function can be exported: without `<T>` and not from an `impl`"],
  ["a word of C", "fn:export double x(int) -> int\n\tret x\n", `1:11: error[E1101]: ${badName("double")}: it is a word of C or belongs to the system there`],
  ["a name that is not Latin", "fn:export größe x(int) -> int\n\tret x\n", `1:11: error[E1101]: ${badName("größe")}: C knows only Latin letters, digits and \`_\``],
  ["the name of a helper", "fn:export main_free x(int) -> int\n\tret x\n", "1:11: error[E2001]: every library has a function `main_free` already: name this one differently"],
  ["a function of the system", "fn:export ExitProcess x(int) -> int\n\tret x\n", "1:11: error[E1101]: the library itself calls a function `ExitProcess` of the system: name this one differently"],
  ["the end of the program", "fn:export go\n\texit 1\n", "2:2: error[E6001]: `exit` would end the program that uses the library: return a `result` with an error instead"],
  ["a task", "fn:export go\n\tone task\n\t\tpass\n\tawait one\n", "2:6: error[E6001]: task: tasks do not work in a library yet"],
  ["a module with tasks", "use std/net\n\nfn:export go\n\tpass\n", "1:1: error[E6001]: the module std/net needs tasks, and they do not work in a library yet"],
  ["nothing to give", "fn go\n\tpass\n", "1:1: error[E2001]: a library needs functions `:export`, and there are none"],
];

// What the first compiler says, when the other one says the same.
function askAll(folder: string, args: string[]): Said {
  const [said = quiet, ...others] = compilers.map(([, command]) => run([...command, ...args], folder));
  for (const other of others) expect(other).toEqual(said);
  return said;
}

test.each(refused)(
  "refused: %s",
  (_, text, message) => {
    const folder = fresh();
    writeFileSync(join(folder, "main.synd"), text);
    const { exit, stdout, stderr } = askAll(folder, ["build", "main.synd", "--lib", "--target", "windows-x64"]);
    expect({ exit, stdout, first: stderr.split("\n")[0] }).toEqual({ exit: 1, stdout: "", first: `main.synd:${message}` });
    expect(readdirSync(folder)).toEqual(["main.synd"]);
  },
  timeoutMs,
);

test("structures of one name from two files", () => {
  const folder = fresh();
  writeFileSync(join(folder, "other.synd"), "struct:pub:repr_c Point\n\tx(int)\n");
  writeFileSync(join(folder, "main.synd"), "use other\n\nstruct:repr_c Point\n\ty(int)\n\nfn:export go one(Point) two(other.Point)\n\tpass\n");
  expect(askAll(folder, ["build", "main.synd", "--lib"]).stderr).toContain("main.synd:6:11: error[E2001]: two structures would be called `Point` in C: main.synd:3 and other.synd:1");
  writeFileSync(join(folder, "main.synd"), "use other\n\nfn:export Point one(other.Point)\n\tpass\n");
  expect(askAll(folder, ["build", "main.synd", "--lib"]).stderr).toContain("main.synd:3:11: error[E2001]: a function and a structure would both be called `Point` in C");
}, timeoutMs);

test("Python on Linux does not take a packed structure", () => {
  const ask = (...args: string[]): Said => askAll(root, ["build", "conformance/clib/packed.synd", "--lib", "--python", "--out", join(fresh(), "packed.so"), ...args]);
  expect(ask("--target", "linux-x64").stderr).toStartWith("conformance/clib/packed.synd:6:17: error[E2101]: the parameter `t` has the `:packed` structure `Tight` in it, which Python on Linux cannot pass: take a `ptr<…>` or the fields one by one, or build without --python\n");
}, timeoutMs);

test("flags that do not go together", () => {
  const folder = fresh();
  writeFileSync(join(folder, "main.synd"), "fn:export one -> int\n\tret 1\n");
  const why = (...args: string[]): string => askAll(folder, ["build", "main.synd", ...args]).stderr.split("\n")[0] ?? "";
  expect(why("--python")).toContain("--python writes a module beside a library: it goes with --lib");
  expect(why("--lib", "--hot")).toContain("--hot, --plugin and --emit do not work with it");
  expect(why("--lib", "--target", "wasm")).toContain("--lib works with windows-x64, linux-x64 and macos-arm64, not with wasm");
  expect(why("--lib", "--out", "1st.dll")).toContain("a name in C begins with a letter");
  expect(askAll(folder, ["build", "--help"]).stdout).toContain("synd build --lib [--python] [file]");
}, timeoutMs);

test.skipIf(compilers.length < 2)("both compilers write the same files", () => {
  for (const target of Object.keys(fileOf)) {
    const [first = "", second = ""] = compilers.map(([, command]) => buildSamples(command, target));
    expect(readdirSync(second)).toEqual(readdirSync(first));
    const differing = readdirSync(first).filter((name) => !readFileSync(join(first, name)).equals(readFileSync(join(second, name))));
    expect(differing.map((name) => `${target} ${name}`)).toEqual([]);
  }
}, timeoutMs);

test("a program with a main block becomes a library without it", () => {
  const folder = fresh();
  writeFileSync(join(folder, "main.synd"), 'fn:export one -> int\n\tret 1\n\nmain\n\tprint "started {one}"\n');
  expect(askAll(folder, ["build", "main.synd", "--lib", "--target", "windows-x64"])).toEqual(quiet);
  expect(readFileSync(join(folder, "out", "main.dll")).includes("started")).toBe(false);
}, timeoutMs);
