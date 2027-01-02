// The driver of the compiler in `self/`: it has to find, read and build the same as the one in TypeScript.
import { beforeAll, expect, test } from "bun:test";
import { Glob } from "bun";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { absentFrom, stdFiles } from "../std/index.ts";
import { compileHot, compileProgram, compileTests } from "../compiler/src/driver/compile.ts";
import { readProject } from "../compiler/src/driver/project.ts";
import { readStaticSynx } from "../compiler/src/driver/synx.ts";
import { findSystem, systems } from "../compiler/src/system.ts";
import { commandLines, compareArgs, compareInspect, compareModules, compareOutputs, compareShapes, exe, linkBySelf, linkByTs, root, type Job } from "../tools/self-driver.ts";
import { buildSelf } from "../tools/self-check.ts";
import { isWindows } from "./host.ts";
import { parseExpect } from "./expect.ts";
import { hasLinux, linuxPath, linuxShell } from "./wsl.ts";

const folder = "out/self-driver/projects";
const caseTimeoutMs = 240_000;

function put(path: string, ...lines: string[]): void {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`);
}

beforeAll(() => {
  process.chdir(root);
  rmSync(folder, { recursive: true, force: true });
  buildSelf();
}, 120_000);

test("std/files.synx agrees with std/index.ts and system.ts", { timeout: 240_000 }, async () => {
  const table = readStaticSynx(await Bun.file("std/files.synx").text(), (message) => {
    throw new Error(message);
  }) as {
    modules: Record<string, Record<string, string>>;
    sets: Record<string, string[]>;
    absent: Record<string, string[]>;
    runtime: Record<string, Record<string, string[]>>;
  };
  const read = async (files: string[]): Promise<string> => (await Promise.all(files.map((file) => Bun.file(file).text()))).join("\n");
  expect(Object.keys(table.sets).sort()).toEqual(Object.keys(stdFiles).sort());
  for (const [name, groups] of Object.entries(table.sets)) {
    const want = stdFiles[name as keyof typeof stdFiles];
    const files = groups.reduce<Record<string, string>>((all, group) => ({ ...all, ...table.modules[group] }), {});
    // The order as well: the core is loaded in it.
    expect(Object.keys(files)).toEqual(Object.keys(want));
    for (const [module, file] of Object.entries(files)) if ((await read([file])) !== want[module]) throw new Error(`${name}: ${module} is a different file, not ${file}`);
    expect(table.absent[name] ?? []).toEqual(absentFrom[name as keyof typeof absentFrom]);
  }
  expect(Object.keys(table.runtime).sort()).toEqual(Object.keys(systems).sort());
  for (const [name, parts] of Object.entries(table.runtime)) {
    const { runtime } = systems[name as keyof typeof systems];
    expect(Object.keys(parts).sort()).toEqual(Object.keys(runtime).sort());
    for (const [part, files] of Object.entries(parts)) expect((await read(files)) === runtime[part as keyof typeof runtime]).toBe(true);
  }
});

test("parsing of commands, help and errors", () => {
  const known = [
    ["build", "a.synd", "--emit", "asm"],
    ["build", "a.synd", "--emit", "ir", "--release"],
    ["build", "a.synd", "--emit", "ir", "--target", "wasm"],
    ["build", "a.synd", "--emit", "rust", "--out", "a.rs"],
    ["build", "a.synd", "--emit", "rust", "--release"],
    ["build", "a.synd", "--target", "wasm-rules"],
    ["build", "--hot", "--plugin"],
    ["build", "--plugin", "a.synd", "--out", "b.dll"],
    ["build", "a.synd", "--target", "amiga"],
    ["run", "a.synd", "--hot", "--", "--release", "two words", ""],
    ["profile", "a.synd", "x", "--json", "y"],
    ["profile", "--json", "p.json", "a.synd", "x", "--json"],
    ["check", "balance", "main.synd"],
    ["check", "--var", "x", "--watch"],
    ["check", "a", "b", "c"],
    ["test", "--seed", "007"],
    ["test", "--seed", "12a"],
    ["test", "--filter", "--release"],
    ["test", "a.synd", "--output"],
    ["doc", "std/fs"],
    ["lock", "a"],
    ["allow"],
    ["allow", "geo"],
    ["allow", "geo", "net,files", "native"],
    ["allow", "@ann/geo", "none"],
    ["allow", "geo", "none", "net"],
    ["allow", "geo", "fils"],
    ["add", "@ann/geo", "--allow", "net,files", "--as", "x"],
    ["add", "@ann/geo", "--allow", "disk"],
    ["lsp"],
    ["lsp", "--stdio"],
    ["lsp", "a.synd"],
    ["new", "hello"],
    ["new", ".", "--template", "library"],
    ["new", "a", "--template", "gmae"],
    ["new", "a", "b"],
    ["new"],
    ["update"],
    ["update", "a", "--dry-run"],
    ["update", "a", "b"],
    ["packages"],
    ["packages", "open"],
    ["packages", "clean", "--dry-run"],
    ["packages", "open", "--dry-run"],
    ["packages", "list"],
    [],
    ["there is no such"],
  ];
  expect(compareArgs([...known, ...commandLines(4000, 7)])).toEqual([]);
});

const sources = (place: string): string[] => [...new Glob(`${place}/**/*.synd`).scanSync(".")].map((path) => path.replaceAll("\\", "/")).filter((path) => !path.includes("/out/")).sort();

test("the modules of programs: the table, the order, the files and the errors", () => {
  const all = [...sources("conformance"), "self/main.synd"];
  const some = all.filter((path) => !path.startsWith("conformance/fail/"));
  const lines = [
    ...all.map((path) => `windows-x64 ${path}`),
    ...["linux-x64", "macos-arm64", "wasm", "wasm-plugin", "windows-x64+hot", "wasm-rules"].flatMap((system, at) => some.filter((_, index) => index % 6 === at || system === "wasm").map((path) => `${system} ${path}`)),
  ];
  expect(compareModules(lines, "programs")).toEqual([]);
}, caseTimeoutMs);

test("projects and packages: the module table and the errors", () => {
  const manifest = (name: string, ...more: string[]): string[] => ["project", `  name "${name}"`, '  entry "src/main.synd"', ...more];
  put("geo/project.synx", "project", '  name "geo"', '  entry "src/lib.synd"', "deps", '  deep "path:../deep"');
  put("geo/src/lib.synd", "use src/inner", "use pkg/deep/more/far", "use src/locales/en.synx as lang", "fn:pub one -> int", "\tret 1");
  put("geo/src/inner.synd", "fn:pub times a(int) b(int) -> int", "\tret a * b");
  put("geo/src/locales/en.synx", 'title "Shop"');
  put("geo/src/locales/de.synx", 'title "Laden"');
  put("deep/project.synx", "project", '  name "deep"', '  entry "lib.synd"');
  put("deep/lib.synd", "use more/far", "fn:pub two -> int", "\tret 2");
  put("deep/more/far.synd", "fn:pub far -> int", "\tret 3");
  put("app/project.synx", ...manifest("app"), "deps", '  geo "path:../geo"', '  deep "path: ../deep"');
  put("app/src/main.synd", "use pkg/geo", "use pkg/deep", "use pkg/geo/src/inner as second", "use src/tax", "use src/locales/ru.synx as lang", "use src/data.synx", "use std/i18n", "use std/fs as disk", "main", "\tlog.info \"x\"");
  put("app/src/tax.synd", "use ../geo/src/inner", "use src/tax2.synd", "fn:pub of sum(int) -> int", "\tlog.warn \"x\"", "\tret sum");
  put("app/src/tax2.synd", "use std/net", "struct:json A", "\tx(int)", "num:regex raw \"a\"", "fn:pub f", "\ttask", "\t\tpass", "\tdb.query<tax.Row> \"x\"", "\tdb.one<Row> \"x\"", "\tdb.one<Other> \"x\"");
  put("app/src/locales/ru.synx", 'title "Program"');
  put("app/src/locales/en.synx", 'title "Program"');
  put("app/src/data.synx", "a 1");
  // Every one is a project with something wrong in it.
  const wrong: [string, string[], Record<string, string[]>][] = [
    ["active", ["!active", "project", "  name:env USERNAME"], {}],
    ["active-data", ["# about the project", "", "!active", ...manifest("x"), "!active"], {}],
    ["features", [...manifest("x"), "build", "  features [gpu]"], {}],
    ["include", ["!include ../app/project.synx", "project", '  name "x"'], {}],
    ["empty", ["# nothing"], {}],
    ["key", ["project", '  nam "x"'], {}],
    ["section", [...manifest("x"), "other", "  a 1"], {}],
    ["described", [...manifest("x"), "  description |", "    The one", "    The other", "###", "project", "project", "###"], {}],
    ["described-twice", [...manifest("x"), "  description |", "    The one", '  name "y"'], {}],
    ["flat", ["project x"], {}],
    ["nameless", ["project", '  entry "src/main.synd"'], {}],
    ["numbered", ["project", "  name 5", "  version 0.7"], {}],
    ["bool", ["project", "  name true"], {}],
    ["language", [...manifest("x"), '  language "0.4"'], {}],
    ["old", [...manifest("x"), "  language 0.2"], {}],
    ["target", [...manifest("x"), "  target amiga"], {}],
    ["optimize", [...manifest("x"), "build", "  optimize fast"], {}],
    ["build", [...manifest("x"), "build", "  speed fast"], {}],
    ["registry", [...manifest("x"), "deps", '  gpu "1.4.2"'], {}],
    ["away", [...manifest("x"), "deps", '  gpu "path:../nowhere"'], {}],
    ["hot", [...manifest("x"), "  hot_reload often"], {}],
    ["needs", [...manifest("x"), "plugin", "  needs", "    - net", "    - camera"], {}],
    ["files", [...manifest("x"), "plugin", "  files assets"], {}],
    ["round", [...manifest("x"), "deps", '  back "path:../round2"'], {}],
    ["round2", [...manifest("x"), "deps", '  round "path:../round"'], {}],
    ["allowed", [...manifest("x"), "deps", '  geo "path:../geo"', "allow", '  geo "native, files files"'], {}],
    ["allowed-none", [...manifest("x"), "deps", '  geo "path:../geo"', "allow", "  geo none"], {}],
    ["allowed-nobody", [...manifest("x"), "allow", '  geo "files"'], {}],
    ["allowed-odd", [...manifest("x"), "deps", '  geo "path:../geo"', "allow", '  geo "files disk"'], {}],
    ["allowed-empty", [...manifest("x"), "deps", '  geo "path:../geo"', "allow", '  geo ""'], {}],
    ["allowed-both", [...manifest("x"), "deps", '  geo "path:../geo"', "allow", '  geo "none net"'], {}],
    ["allowed-list", [...manifest("x"), "deps", '  geo "path:../geo"', "allow", "  geo", "    - files"], {}],
    ["lacks", manifest("x"), { "src/main.synd": ["use pkg/geo", "use src/none", "use none.synx", "use std/nope", "use std/core/list", "use std/_zstd", "use src/one.synd", "use src/Two as one", "main", "\tpass"], "src/one.synd": ["use src/two", "main", "\tpass"], "src/two.synd": ["use src/one"] }],
    ["known", [...manifest("x"), "deps", '  geo "path:../geo"', '  deep "path:../deep"'], { "src/main.synd": ["use pkg/geo/src/none", "use pkg/other/a", "use src/broken", "use src/broken as again", "main", "\tpass"], "src/broken.synd": ["fn (", "\tif", "x 5 5"] }],
    ["waits", manifest("x"), { "src/main.synd": ["use std/fs", "use std/net", "use src/one", "main", "\tpass"], "src/one.synd": ["fn:export f c(chan<int>)", "\tevery 5", "\t\tprint \"{(await x)}\"", "\tselect", "\t\tpass"] }],
    ["bare", manifest("x"), { "src/main.synd": ["use locales/ru.synx", "use std/i18n", "main", "\tcli", "\t\trun", "\t\t\tpass"], "locales/ru.synx": ["a 1"], "locales/нет.txt": ["x"] }],
  ];
  for (const [name, lines, files] of wrong) {
    put(`${name}/project.synx`, ...lines);
    put(`${name}/src/main.synd`, "main", "\tpass");
    for (const [path, text] of Object.entries(files)) put(`${name}/${path}`, ...text);
  }
  put("circle/project.synx", ...manifest("circle"));
  put("circle/src/main.synd", "use src/shop", "main", "\tpass");
  for (const [name, next] of [["shop", "price"], ["price", "limits"], ["limits", "shop"]]) put(`circle/src/${name}.synd`, `use src/${next}`);
  put("alone/a.synd", "use b", "use sub/c", "main", "\tpass");
  put("alone/b.synd", "use sub/c.synd", "use ./b2", "use B2 as big");
  put("alone/b2.synd", "a 1");
  put("alone/sub/c.synd", "a 1");
  writeFileSync(join(folder, "alone/bom.synd"), "\ufeffuse b\r\nmain\r\n\tpass\r\n");
  writeFileSync(join(folder, "alone/bytes.synd"), Buffer.from([0x61, 0xff, 0x0a]));
  writeFileSync(join(folder, "alone/uses.synd"), "use bytes\nuse bytes as c\n");
  const paths = [...["app", "geo", "circle", ...wrong.map(([name]) => name)].map((name) => (name === "geo" ? "geo/src/lib.synd" : `${name}/src/main.synd`)), ...["a", "b", "bom", "bytes", "uses", "none"].map((name) => `alone/${name}.synd`)];
  const lines = ["windows-x64", "linux-x64", "wasm", "wasm-plugin", "wasm-rules"].flatMap((system) => paths.map((path) => `${system} ${folder}/${path}`));
  lines.push(`windows-x64 ${folder}/alone`);
  expect(compareModules(lines, "projects")).toEqual([]);
}, caseTimeoutMs);

// The minute of the build stands in an object for Windows, at its fourth byte.
function timeless(name: string, bytes: Buffer): Buffer {
  return name.endsWith(".obj") && bytes.readUInt16LE(0) === 0x8664 ? Buffer.from(bytes).fill(0, 4, 8) : bytes;
}

// Both link the same text into the same place, one after the other: a program for a Mac has its own path in it.
async function linkBoth(id: string, job: Omit<Job, "out" | "dir">, answer = "ok\n"): Promise<Map<string, Buffer>> {
  const dir = join("out", "self-driver", `link-${id}`);
  const all = ["ts", "self"].map(() => new Map<string, Buffer>());
  const said: string[] = [];
  for (const [at, files] of all.entries()) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "made"), { recursive: true });
    const whole = { ...job, dir, out: `${dir}/made/prog${findSystem(job.system).exe}` };
    said.push(at === 0 ? await linkByTs(whole) : linkBySelf(whole, id));
    for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) if (name !== "made") files.set(name.replaceAll("\\", "/"), timeless(name, readFileSync(join(dir, name))));
  }
  expect(said).toEqual([answer, answer]);
  const [ts, self] = all as [Map<string, Buffer>, Map<string, Buffer>];
  expect([...self.keys()].sort()).toEqual([...ts.keys()].sort());
  for (const [name, bytes] of ts) if (!name.endsWith(".syndp") && !self.get(name)?.equals(bytes)) throw new Error(`${id}: ${name} has different bytes`);
  return new Map([["ts", ts], ["self", self]].flatMap(([who, files]) => [...(files as Map<string, Buffer>)].map(([name, bytes]) => [`${who}/${name}`, bytes])));
}

const outputOf = (file: string, system: string) => compileProgram(file, undefined, { system: findSystem(system) });
const floats = "conformance/run/floats.synd";
const expectedOf = (file: string): string => parseExpect(readFileSync(file.replace(/\.synd$/, ".expect"), "utf8")).stdout;

test("a build for Windows: the libraries and the program are the same byte for byte", async () => {
  const files = await linkBoth("windows", { system: "windows-x64", isRelease: true, output: outputOf(floats, "windows-x64") });
  expect([...files.keys()]).toContain("self/ucrtbase.dll.lib");
  if (process.platform === "win32") {
    const child = Bun.spawnSync(["out/self-driver/link-windows/made/prog.exe"]);
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString().replaceAll("\r\n", "\n")).toBe(expectedOf(floats));
  }
  // Many libraries, and names that repeat those of the runtime.
  for (const name of ["net", "proc"]) {
    const { output } = compileTests(`conformance/std/${name}.synd`, { system: findSystem("windows-x64") });
    await linkBoth(`windows-${name}`, { system: "windows-x64", isRelease: false, output });
  }
}, caseTimeoutMs);

test("a build for Linux: the stubs and the program are the same byte for byte", async () => {
  await linkBoth("linux", { system: "linux-x64", isRelease: true, output: outputOf(floats, "linux-x64") });
  if (hasLinux) {
    const path = linuxPath(join(root, "out/self-driver/link-linux/made/prog"));
    const child = Bun.spawnSync([...linuxShell, "-c", `trap 'rm -f /tmp/synd-self-driver' EXIT; cp '${path}' /tmp/synd-self-driver && chmod +x /tmp/synd-self-driver && /tmp/synd-self-driver`]);
    expect([child.exitCode, child.stdout.toString()]).toEqual([0, expectedOf(floats)]);
  }
  const { output } = compileTests("conformance/std/net.synd", { system: findSystem("linux-x64") });
  await linkBoth("linux-net", { system: "linux-x64", isRelease: false, output });
}, caseTimeoutMs);

test("a build for macOS: the library descriptions and the program are the same byte for byte", async () => {
  await linkBoth("macos", { system: "macos-arm64", isRelease: true, output: outputOf(floats, "macos-arm64") });
  const { output } = compileTests("conformance/std/proc.synd", { system: findSystem("macos-arm64") });
  await linkBoth("macos-proc", { system: "macos-arm64", isRelease: false, output });
}, caseTimeoutMs);

test("a build into WebAssembly: the program, JavaScript and types are the same byte for byte", async () => {
  const files = await linkBoth("wasm", { system: "wasm", isRelease: false, output: outputOf("conformance/wasm/export.synd", "wasm") });
  expect([...files.keys()]).toContain("self/made/prog.d.ts");
  const limits = "out/self-driver/limits.synd";
  writeFileSync(limits, [
    "fn:export a x(int)<0..100> y(float)<0.5..1e21> z(int)<-9223372036854775808..9223372036854775807> new(u8)<1..200> -> int",
    "\tret x",
    "fn:export:safe b text(str) raws(list<u64>) -> list<i32>",
    "\tret []",
  ].join("\n"));
  await linkBoth("wasm-limits", { system: "wasm", isRelease: false, output: outputOf(limits, "wasm") });
  // A game is a page as well, with the files that it names inside.
  const game = "out/self-driver/game.synd";
  writeFileSync("out/self-driver/hero.png", new Uint8Array(1000).map((_, at) => at * 7));
  writeFileSync(game, 'use std/gpu\n\nmain\n\twin gpu.window:pass "A \\"<game>\\" & more" 64 64\n\t_ gpu.load_texture:pass "hero.png"\n\tframe _dt\n\t\tgpu.present win\n');
  const page = await linkBoth("wasm-game", { system: "wasm", isRelease: false, output: outputOf(game, "wasm") });
  expect([...page.keys()]).toContain("self/made/prog.html");
  expect(page.get("self/made/prog.html")?.toString()).toContain("hero.png");
}, caseTimeoutMs);

// The parts of an archive; the two compress them with their own code, so only what comes out of it is the same.
function unzip(bytes: Buffer): [string, string][] {
  const parts: [string, string][] = [];
  for (let at = 0; bytes.readUInt32LE(at) === 0x04034b50; ) {
    const [method, crc, packed, size, name] = [bytes.readUInt16LE(at + 8), bytes.readUInt32LE(at + 14), bytes.readUInt32LE(at + 18), bytes.readUInt32LE(at + 22), bytes.readUInt16LE(at + 26)];
    const body = bytes.subarray(at + 30 + name, at + 30 + name + packed);
    const data = method === 8 ? inflateRawSync(body) : body;
    expect([data.length, Bun.hash.crc32(data)]).toEqual([size, crc]);
    parts.push([bytes.toString("utf8", at + 30, at + 30 + name), data.toString("latin1")]);
    at += 30 + name + packed;
  }
  return parts;
}

test("a plugin package: the same contents, the same errors", async () => {
  const kit = "out/self-driver/kit";
  rmSync(kit, { recursive: true, force: true });
  cpSync("conformance/plugin/kit", kit, { recursive: true });
  const project = readProject(kit);
  const system = "wasm-plugin";
  const output = compileProgram(join(kit, project.entry), undefined, { root: kit, packages: project.packages, system: project.system });
  const plugin = { ...project.plugin, name: project.name, version: project.version, root: kit };
  const files = await linkBoth("plugin", { system, isRelease: true, output, plugin });
  const [ts, self] = ["ts", "self"].map((who) => unzip(files.get(`${who}/made/prog.syndp`) ?? Buffer.alloc(4)));
  expect(self).toEqual(ts as [string, string][]);
  expect(ts?.length).toBeGreaterThan(2);
  const plain = await linkBoth("plugin-plain", { system, isRelease: false, output });
  expect(unzip(plain.get("self/made/prog.syndp") as Buffer)).toEqual(unzip(plain.get("ts/made/prog.syndp") as Buffer));
  const wrong = [
    { ...plugin, files: ["../secret"] },
    { ...plugin, files: ["a/../.."] },
    { ...plugin, files: ["."] },
    { ...plugin, files: ["C:/Windows"] },
    { ...plugin, files: ["nothing/x"] },
    { ...plugin, files: ["project.synx", "./PROJECT.synx"] },
    { ...plugin, name: "and".repeat(101) },
  ];
  for (const [at, one] of wrong.entries()) {
    const job = { system, isRelease: false, output, plugin: one, out: "out/self-driver/wrong.syndp", dir: join("out", "self-driver", "wrong") };
    expect(linkBySelf(job, `wrong-${at}`)).toBe(await linkByTs(job));
  }
}, caseTimeoutMs);

test("a large program: the same parts, objects and programs byte for byte", async () => {
  for (const system of ["windows-x64", "linux-x64", "macos-arm64"]) {
    const output = outputOf("conformance/run/task-parallel.synd", system);
    for (const isRelease of [false, true]) {
      const files = await linkBoth(`parts-${system}`, { system, isRelease, output, partBytes: 20_000 });
      expect([...files.keys()].filter((name) => /^self\/part\d+\.ll$/.test(name)).length).toBeGreaterThan(4);
    }
  }
}, caseTimeoutMs);

test("a build for a debugger: the same program, and on Windows the same .pdb", async () => {
  // For a Mac there is one more step, whose tool LLVM for Windows does not have. All before it is done by then.
  const refusal = "synd: there is no dsymutil here, and a debugger on macOS needs what it makes: build with --debug on a Mac\n[1]\n";
  for (const system of isWindows ? ["windows-x64", "linux-x64", "macos-arm64"] : ["windows-x64", "linux-x64"]) {
    const output = compileProgram("conformance/run/task-parallel.synd", undefined, { system: findSystem(system), isTraced: true, isDebug: true });
    const files = await linkBoth(`debug-${system}`, { system, isRelease: false, output, partBytes: 60_000 }, system === "macos-arm64" ? refusal : undefined);
    expect([...files.keys()].filter((name) => /^self\/part\d+\.ll$/.test(name)).length).toBeGreaterThan(2);
    if (system === "windows-x64") expect([...files.keys()]).toContain("self/made/prog.pdb");
  }
}, caseTimeoutMs);

test("a build in parts: a program with `:hot` replacements and the replacement itself", async () => {
  const file = "out/self-driver/hot.synd";
  writeFileSync(file, "struct P\n\tx(int)\nfn:hot step p(P) -> int\n\tret p.x % 7\nfn:hot name -> str\n\tret \"a\"\nmain\n\tprint (step (P 5))\n\tprint (name)\n");
  for (const system of ["windows-x64", "linux-x64"]) {
    const { program, module, shared } = compileHot(file, undefined, { system: findSystem(system) });
    await linkBoth(`hot-${system}`, { system, isRelease: false, output: program });
    await linkBoth(`hot-module-${system}`, { system, isRelease: false, output: module, borrowed: { from: "Prog.exe", names: shared } });
  }
}, caseTimeoutMs);

test("what is missing and what is broken is named the same way", async () => {
  const output = { ll: "target triple = \"x86_64-pc-windows-msvc\"\ndefine i32 @x() {\n", imports: new Map<string, Set<string>>(), blobs: new Map<string, Uint8Array>() };
  const job = { system: "windows-x64", isRelease: false, output, out: "out/self-driver/wrong.exe", dir: join("out", "self-driver", "wrong") };
  expect(linkBySelf(job, "broken")).toBe(await linkByTs(job));
  const folder = process.env.SYNDROM_LLVM;
  process.env.SYNDROM_LLVM = "Z:/no such folder";
  expect(linkBySelf(job, "toolless")).toBe(await linkByTs(job));
  if (folder === undefined) delete process.env.SYNDROM_LLVM;
  else process.env.SYNDROM_LLVM = folder;
}, caseTimeoutMs);

test("code for the driver, types for .d.ts and data about variables", () => {
  const hot = "out/self-driver/hot-all.synd";
  writeFileSync(hot, "struct P\n\tx(int)\nfn:hot step p(P) -> int\n\tret p.x % 7\nmain\n\tprint (step (P 5))\n");
  const exports = "conformance/wasm/export.synd";
  expect(
    compareOutputs([
      { file: exports, system: "wasm", what: "program" },
      { file: "conformance/std/json.synd", system: "linux-x64", what: "tests" },
      { file: hot, system: "windows-x64", what: "hot" },
      { file: hot, system: "linux-x64", what: "hot" },
    ]),
  ).toEqual([]);
  expect(compareShapes(exports)).toEqual([]);
  // Windows and sound are not there on other systems.
  const isHere = (file: string): boolean => isWindows || !/^use std\/(?:gpu|ui|audio)$/m.test(readFileSync(file, "utf8"));
  const programs = sources("conformance/run").filter((file, at) => at % 5 === 0 && isHere(file));
  expect(compareInspect([...programs, "conformance/std/regex.synd"])).toEqual([]);
}, caseTimeoutMs);

test("a chain of 600 branches is as deep as it is long, and the compiler gets through it", () => {
  const branches = Array.from({ length: 600 }, (_, at) => `\telif asked == ${at}\n\t\tprint ${at * 2}`);
  put("long-elif.synd", "main", "\tasked args.len + 450", "\tif asked == -1", "\t\tprint 0", ...branches, "\telse", "\t\tprint -1");
  const { exitCode, stdout, stderr } = Bun.spawnSync([exe, "run", `${folder}/long-elif.synd`], { cwd: root, env: process.env });
  expect([exitCode, `${stdout}`.trim(), `${stderr}`]).toEqual([0, "900", ""]);
}, caseTimeoutMs);

test("the whole command line: the same output, errors and exit codes", async () => {
  const dir = "out/self-driver/commands";
  rmSync(dir, { recursive: true, force: true });
  const files: Record<string, string[]> = {
    "a.synd": ["!script", "balance(int)<0..100> 40", "for i in 1..10", "\tbalance -= i / 5", "\t//? check i", "//? check balance", 'print "{balance}"', "unread 5"],
    "exit.synd": ["use std/io", "main", '\tprint "{args.len} {args get 0 or ""}"', '\tio.print_err "past"', "\tret 7"],
    "wrong.synd": ["main", '\tx(int) "a"', "\tprint y"],
    "moved.synd": ["fn eat xs(list<int>):own", "\tprint xs.len", "main", "\txs [1]", "\teat xs:own", "\tprint xs"],
    "tests.synd": ['test "right"', '\tprint "a\\nb"', "\tassert 1 + 1 == 2", 'test "tried" n(int)<1..3>', '\tprint "{n}"', "\tassert n > 0", 'test "tried in silence" n(int)<1..3>', "\tassert n > 0", 'test "wrong"', "\tassert 1 == 2", 'test:isolated "in its own folder"', "\tpass"],
    "nothing.synd": ["fn f", "\tpass"],
    "beside.synd": ["main", "\tprint parts.empty"],
    "parts.synd": ["fn:pub empty -> int", "\tret 0"],
  };
  mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
  const commands = [
    ["check", "a.synd"],
    ["check", "--var", "balance", "a.synd", "--diagnostic-format", "json"],
    ["check", "--var", "no", "a.synd"],
    ["check", "a.synd", "--deny-warnings"],
    ["check", "wrong.synd"],
    ["check", "wrong.synd", "--diagnostic-format", "json"],
    ["check", "moved.synd"],
    ["check", "none.synd"],
    ["check", "beside.synd"],
    ["check", `${root}/${dir}/beside.synd`],
    ["check"],
    ["run", "exit.synd", "--", "two words", ""],
    ["run", "nothing.synd"],
    ["build", "--emit", "ir", "exit.synd"],
    ["build", "exit.synd", "--out", "exit.synd"],
    ["test", "tests.synd", "--seed", "5"],
    ["test", "tests.synd", "--output"],
    ["test", "tests.synd", "--filter", "right"],
    ["there is no such"],
  ];
  const start = async (program: string[], words: string[]): Promise<object> => {
    const child = Bun.spawn([...program, ...words], { cwd: dir, env: process.env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { words, code, out: out.replace(/\(\d+ ms\)/g, "(ms)"), err };
  };
  const queue = [...commands];
  const worker = async (): Promise<void> => {
    for (let words = queue.shift(); words; words = queue.shift()) {
      const want = await start([process.execPath, join(root, "compiler/src/cli.ts")], words);
      expect(await start([exe], words)).toEqual(want);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}, caseTimeoutMs);
