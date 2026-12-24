import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { link } from "../compiler/src/driver/build.ts";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { moreParts } from "../compiler/src/driver/load.ts";
import { zip } from "../compiler/src/driver/package.ts";
import { hostSystem, systems } from "../compiler/src/system.ts";
import { stdFiles } from "../std/index.ts";
import { parseExpect } from "./expect.ts";
import { assemble, constant, f64, i32, i64, type ModuleParts, unsigned } from "./wasm-asm.ts";
import { hasLinux, isLinux, linuxPath, readLines, runScript } from "./wsl.ts";
import { buildExe, buildTests, command, testFile } from "./synd.ts";

// Plugins: what a program can do with them, what they cannot do to it, and packages that somebody has spoiled.
const root = join(import.meta.dir, "..");
const work = join(root, "out", "plugin-test");
const home = join(work, "out", "plugin");
const host = join(root, "conformance", "plugin", "host.synd");
const system = systems["wasm-plugin"];
const only = process.env.SYNDROM_TEST_ONLY;

const explain = (error: unknown): string => (error instanceof DiagError ? error.diags.map(renderDiag).join("\n") : String(error));

async function run(cmd: string[], cwd: string): Promise<{ exit: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}

const previousCwd = process.cwd();
const library = stdFiles[hostSystem.family];
const probes = { debug: join(work, "probe-debug.exe"), release: join(work, "probe-release.exe") };

beforeAll(async () => {
  rmSync(work, { recursive: true, force: true });
  for (const folder of ["room/deep", "room/written", "room2", "outside"]) mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(join(home, "room", "note.txt"), "заметка");
  writeFileSync(join(home, "secret.txt"), "a secret");
  writeFileSync(join(home, "room2", "note.txt"), "a secret");
  writeFileSync(join(home, "outside", "secret.txt"), "a secret");
  symlinkSync(join(home, "outside"), join(home, "room", "link"), "junction");
  const built = await run([...command, "build", "--out", join(home, "kit.syndp")], join(root, "conformance/plugin/kit"));
  if (built.exit !== 0) throw new Error(built.stderr);
  process.chdir(work);
  library["std/plugin_probe"] = readFileSync(join(import.meta.dir, "plugin-probe.synd"), "utf8");
  moreParts["std/plugin_probe"] = [];
  const main = join(work, "probe.synd");
  writeFileSync(
    main,
    `use std/io
use std/plugin_probe
main
	given args
	path (given.get 0) or ""
	most ((given.get 1) or "").to_int or 50000
	memory ((given.get 2) or "").to_int or 256
	plugin_probe.start:safe path most (memory * 1048576) (given.len < 4)
		on_fail err
			exit_code (err.message split " with code ") get 1
			match exit_code
				some code -> exit (code.to_int or 1)
				none -> pass
			main_code (err.message split "\`main\` returned ") get 1
			match main_code
				some code -> exit (code.to_int or 1)
				none -> pass
			// The program itself did not have the room to say this.
			if err.message has "is stopped: trap: stack overflow"
				io.print_err "trap: stack overflow"
				exit 101
			print "no: {err.code}: {err}"
			exit 1
`,
  );
  const output = compileProgram(main);
  await Promise.all([link(output, probes.debug, { release: false }), link(output, probes.release, { release: true })]);
}, 120_000);
afterAll(() => {
  delete library["std/plugin_probe"];
  process.chdir(previousCwd);
});

describe.skipIf(only !== undefined)("a program and its plugins", () => {
  test.each([false, true])(
    "Windows, release: %p",
    async (release) => {
      const { count, failed } = await testFile(host, release);
      expect(failed).toEqual([]);
      expect(count).toBeGreaterThan(20);
    },
    240_000,
  );

  test.skipIf(!hasLinux)(
    "Linux",
    async () => {
      const linux = systems["linux-x64"];
      const [tests] = await Promise.all([
        buildTests(host, join(work, "host-debug.elf"), { release: false, system: linux }),
        buildTests(host, join(work, "host-release.elf"), { release: true, system: linux }),
      ]);
      const script = [
        "work=$(mktemp -d)",
        `cp "${linuxPath(work)}"/host-*.elf "$work" && chmod +x "$work"/*.elf`,
        "for exe in host-debug host-release; do",
        '  mkdir -p "$work/$exe/out/plugin/room/deep" "$work/$exe/out/plugin/room/written" "$work/$exe/out/plugin/room2" "$work/$exe/out/plugin/outside"',
        '  cd "$work/$exe"',
        `  cp "${linuxPath(home)}/kit.syndp" out/plugin/`,
        "  printf заметка > out/plugin/room/note.txt",
        "  printf 'a secret' | tee out/plugin/secret.txt out/plugin/room2/note.txt > out/plugin/outside/secret.txt",
        "  ln -s ../outside out/plugin/room/link",
        `  for at in $(seq 0 ${tests.length - 1}); do`,
        '    said=$(SYNDROM_TEST=$at timeout -k 2 60 "$work/$exe.elf" 2>&1 < /dev/null) || printf "%s %s: %s\\n%s\\n" "$exe" "$at" "$?" "$said"',
        "  done",
        `done > "${linuxPath(work)}/linux.txt"`,
        'rm -rf "$work"',
        "",
      ].join("\n");
      writeFileSync(join(work, "run.sh"), script);
      await runScript(join(work, "run.sh"));
      const said = readLines(join(work, "linux.txt")).replace(/^(host-\w+) (\d+):/gm, (_, exe, at) => `${exe} \`${tests[Number(at)]?.title}\`:`);
      expect(said).toBe("");
    },
    240_000,
  );
});

// The same programs as in wasm.test.ts, now inside of the machine of std/plugin.
test(
  "the programs from conformance/run work as plugins",
  async () => {
    const folder = join(root, "conformance/run");
    const names = readdirSync(folder).filter((name) => name.endsWith(".synd")).map((name) => name.slice(0, -".synd".length)).sort();
    const queue = names.filter((name) => only === undefined || name === only);
    const wrong: string[] = [];
    const missing: string[] = [];
    process.chdir(root);
    const worker = async (): Promise<void> => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const release = !readLines(join(folder, `${name}.synd`)).startsWith("// only debug");
        const made = join(work, `${name}.syndp`);
        try {
          await buildExe(`conformance/run/${name}.synd`, made, { release, system });
        } catch (error) {
          if (error instanceof DiagError && error.diags.every((diag) => diag.code === "E6001")) missing.push(name);
          else wrong.push(`${name}: ${explain(error)}`);
          continue;
        }
        const wanted = parseExpect(readLines(join(folder, `${name}.expect`)));
        const said = await run([probes.release, made], root);
        const isSaid = wanted.stderr === undefined ? said.stderr === "" : said.stderr.replaceAll("\r\n", "\n").startsWith(wanted.stderr);
        if (said.exit === wanted.exit && said.stdout === wanted.stdout && isSaid) continue;
        wrong.push(`${name}: exit ${said.exit}\n${said.stdout.slice(-1000)}\n${said.stderr.slice(0, 1000)}`);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    process.chdir(work);
    expect(wrong).toEqual([]);
    if (only === undefined) {
      expect(missing.sort()).toEqual(
        "any-format atomic atomic-assign audio-limit blocks-between-threads chan-send-recv closure-again-task every every-task exit-tasks fs-watch-gone guard-cut json-after-zip limit-cut limit-text-cut mutex select-fair sql-marker task-arguments task-await task-cancel-defer task-deadlock task-failed task-give task-parallel tasks-in-task temporary-task ui-covered ui-same-key ui-spec".split(" "),
      );
    }
  },
  600_000,
);

describe.skipIf(only !== undefined)("foreign and corrupt packages", () => {
  const begin = { name: "$begin", params: [], body: [] };
  const take = { name: "$take", params: [i32], result: i32, body: constant(i32, 1024n) };
  const free = { name: "$free", params: [i32], body: [] };
  const digest = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

  type Spoiled = { module?: ModuleParts; code?: Uint8Array; lines?: string[]; replace?: [string, string]; files?: { path: string; data: Uint8Array }[]; without?: string };

  function pack(name: string, { module, code, lines = [], replace, files = [], without }: Spoiled): string {
    const bytes = code ?? assemble(module ?? { fns: [begin], memory: [1] });
    const text = [`name "${name}"`, 'version "1.0.0"', "api 1", "has_main false", `code "${digest(bytes)}"`, ...lines, ""].join("\n");
    const parts = [
      { path: "manifest.synx", data: Buffer.from(replace ? text.replace(...replace) : text) },
      { path: "plugin.wasm", data: bytes },
      ...files,
    ];
    const path = join(work, `${name}.syndp`);
    writeFileSync(path, zip(parts.filter((part) => part.path !== without)));
    return path;
  }

  const double = (value: number): number[] => [0x44, ...new Uint8Array(new Float64Array([value]).buffer)];
  // A plugin that opens its own file `a`; the number of it is in the first variable.
  const letter = Buffer.from("x");
  const withFile = { lines: ["files", `  - "${digest(letter)} a"`], files: [{ path: "files/a", data: letter }] };
  const reader: Pick<ModuleParts, "imports" | "memory" | "data"> = {
    imports: [
      { module: "syndrom", name: "file_open", params: [i32, i32, i32], result: i32 },
      { module: "syndrom", name: "file_seek", params: [i32, i64, i32], result: i64 },
      { module: "syndrom", name: "file_read", params: [i32, i32, i32], result: i32 },
    ],
    memory: [1],
    data: [{ at: 0, bytes: [...Buffer.from("plugin:a")] }],
  };
  const openFile = [...constant(i32, 0n), ...constant(i32, 8n), ...constant(i32, 0n), 0x10, 0, 0x21, 0];

  // Calls with numbers, and `unreachable` unless the answer is this one.
  const sayNo = [...constant(i32, 0n), ...constant(i32, 8n), 0x10, 3];
  const writer: Pick<ModuleParts, "imports" | "memory" | "data"> = {
    ...reader,
    imports: [
      ...(reader.imports ?? []),
      { module: "syndrom", name: "refuse", params: [i32, i32] },
      { module: "syndrom", name: "file_write", params: [i32, i32, i32], result: i32 },
    ],
    data: [{ at: 0, bytes: [...Buffer.from("plugin:afar.bin../outside")] }],
  };
  const open = (at: bigint, size: bigint, how: bigint): number[] => [...constant(i32, at), ...constant(i32, size), ...constant(i32, how), 0x10, 0];
  const must = (value: bigint): number[] => [...constant(i32, value), 0x47, 0x04, 0x40, 0x00, 0x0b];
  const writeAt = (place: bigint, answer: bigint): number[] => [
    ...[0x20, 0, ...constant(i64, place), ...constant(i32, 0n), 0x10, 1, 0x1a],
    ...[0x20, 0, ...constant(i32, 0n), ...constant(i32, 1n), 0x10, 4, ...must(answer)],
  ];

  const callee = (text: string): string[] => ["exports", `  f "${text}"`];
  const cases: [string, Spoiled, string][] = [
    ["intact", {}, ""],
    ["without code", { without: "plugin.wasm" }, "this is not a plugin package"],
    ["without a manifest", { without: "manifest.synx" }, "this is not a plugin package"],
    ["not a module", { code: new Uint8Array([0, 97, 115, 109]) }, "this is not a WebAssembly module"],
    ["the host version", { replace: ["api 1", "api 2"] }, "the plugin was built for host version 2"],
    ["a permission without a name", { lines: ["needs", '  - "camera"'] }, "asks for the permission camera, which the host does not know"],
    ["the permission is not given", { lines: ["needs", '  - "net"'] }, "needs the permission net, and it is not given"],
    ["the digest of the code", { replace: ['code "', 'code "0'] }, "the digest does not match"],
    ["a different file", { lines: ["files", `  - "${"0".repeat(64)} a.txt"`], files: [{ path: "files/a.txt", data: Buffer.from("x") }] }, "the digest does not match"],
    ["there is no file", { lines: ["files", `  - "${"0".repeat(64)} a.txt"`] }, "files/a.txt"],
    ["a foreign function", { module: { imports: [{ module: "env", name: "system", params: [i32], result: i32 }], fns: [begin] } }, "asks for the function env.system"],
    ["the wrong signature", { module: { imports: [{ module: "syndrom", name: "write", params: [i64], result: i32 }], fns: [begin] } }, "asks for the function syndrom.write"],
    ["no beginning", { module: { fns: [free] } }, "has no function $begin"],
    ["the promised function is missing", { module: { fns: [begin, take, free] }, lines: callee("a:i64 -> i64") }, "has no function f"],
    ["something else is promised", { module: { fns: [begin, take, free, { name: "f", params: [f64], result: i64, body: constant(i64, 1n) }] }, lines: callee("a:i64 -> i64") }, "does not take what"],
    ["the kind is unknown", { module: { fns: [begin, take, free] }, lines: callee("a:pointer -> i64") }, "kind pointer is unknown"],
    ["more memory than allowed", { module: { fns: [begin], memory: [5000] } }, "memory"],
    ["a trap at the start", { module: { fns: [{ ...begin, body: [0x00] }] } }, "trap: unreachable"],
    ["the start asks for all the memory", { module: { fns: [{ ...begin, body: [...constant(i32, 60000n), 0x40, 0, 0x1a, ...constant(i32, -1n), 0x28, 2, 0, 0x1a] }], memory: [1] } }, "out of bounds memory"],
    ["an endless start", { module: { fns: [{ ...begin, body: [0x03, 0x40, 0x0c, 0, 0x0b] }] } }, "out of time"],
    ["a fragment", { code: assemble({ fns: [begin], memory: [1] }).slice(0, -3) }, "byte"],
    ["two manifests", { files: [{ path: "manifest.synx", data: Buffer.from('name "other"\n') }] }, "two records with the same name"],
    ["the environment of the program", { replace: ['name "the environment of the program"', "!active\nname:env:default:none PATH"] }, "it cannot have `!active`"],
    ["a long name", { replace: ['name "a long name"', `name "${"я".repeat(101)}"`] }, "the plugin name is longer than 200 bytes"],
    ["a sleep longer than all times", { module: { imports: [{ module: "syndrom", name: "sleep", params: [f64] }], fns: [{ ...begin, body: [...double(8e12), 0x10, 0] }] } }, "out of time"],
    [
      "a place further than all places",
      { ...withFile, module: { ...reader, fns: [{ ...begin, locals: [i32], body: [...openFile, 0x03, 0x40, 0x20, 0, ...constant(i64, 1n << 40n), ...constant(i32, 1n), 0x10, 1, 0x1a, 0x0c, 0, 0x0b] }] } },
      "out of time",
    ],
    ["a refusal and an endless loop", { module: { ...writer, fns: [{ ...begin, body: [...sayNo, 0x03, 0x40, 0x0c, 0, 0x0b] }] } }, "out of time"],
    ["a refusal and a foreign file", { module: { ...writer, fns: [{ ...begin, body: [...sayNo, ...open(15n, 10n, 0n), 0x1a] }] } }, "../outside"],
    ["a refusal and foreign memory", { module: { ...writer, fns: [{ ...begin, body: [...sayNo, ...constant(i32, -1n), 0x28, 2, 0, 0x1a] }] } }, "out of bounds memory"],
    ["a file in a mode that does not exist", { module: { ...writer, fns: [{ ...begin, body: [3n, -1n, 256n].flatMap((how) => [...open(8n, 7n, how), ...must(0n)]) }] } }, ""],
    [
      "a write far past the end of the file",
      { module: { ...writer, fns: [{ ...begin, locals: [i32], body: [...open(8n, 7n, 1n), 0x21, 0, ...writeAt(8n << 30n, -1n), ...writeAt(10n << 20n, 1n), ...writeAt(20n << 20n, 1n), ...writeAt(64n << 20n, -1n)] }] } },
      "",
    ],
  ];

  test.concurrent.each(cases)(
    "%s",
    async (name, spoiled, wanted) => {
      const path = pack(name, spoiled);
      const said = await run([probes.debug, path, "1500"], work);
      if (wanted === "") return expect(said).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(said.stdout).toStartWith("no: Plugin: ");
      expect(said.stdout).toContain(wanted);
      expect(said.exit).toBe(1);
    },
    120_000,
  );

  // Modules that are small as files and huge as work or memory. They are written as bytes: `assemble` is made for small ones.
  const u32 = (value: number): Buffer => Buffer.from(unsigned(value));
  const bytes = (...values: number[]): Buffer => Buffer.from(values);
  const times = (part: Uint8Array, count: number): Buffer => Buffer.alloc(part.length * count, part);
  const sized = (...parts: Uint8Array[]): Buffer => Buffer.concat([u32(parts.reduce((sum, part) => sum + part.length, 0)), ...parts]);
  const section = (id: number, ...parts: Uint8Array[]): Buffer => Buffer.concat([bytes(id), sized(...parts)]);
  const empty = bytes(0x60, 0, 0);
  type Huge = { types?: Uint8Array[]; memory?: number; names?: Uint8Array[]; body?: Uint8Array[]; more?: { count: number; types: Uint8Array; bodies: Uint8Array } };
  function huge({ types = [empty], memory, names = [], body = [bytes(0)], more }: Huge): Uint8Array {
    const count = 1 + (more?.count ?? 0);
    return Buffer.concat([
      bytes(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0),
      section(1, u32(types.length), Buffer.concat(types)),
      section(3, u32(count), bytes(0), more?.types ?? bytes()),
      ...(memory === undefined ? [] : [section(5, bytes(1, 0), u32(memory))]),
      section(7, u32(1 + names.length), sized(Buffer.from("$begin")), bytes(0, 0), ...names),
      section(10, u32(count), sized(...body, bytes(0x0b)), more?.bodies ?? bytes()),
    ]);
  }
  const wide = Buffer.concat([bytes(0x60), u32(1000), times(bytes(i32), 1000), bytes(0)]);
  const loop = (...body: number[]): Buffer => bytes(0, 0x03, 0x40, ...body, 0x0c, 0, 0x0b);
  // Each of them used to take seconds, minutes or hundreds of megabytes, whatever the limits were.
  const greedy: [string, () => Spoiled, string][] = [
    ["ten thousand long names", () => ({ code: huge({ names: Array.from({ length: 9999 }, (_, at) => Buffer.concat([sized(times(bytes(120), 2495), Buffer.from(`${10000 + at}`)), bytes(0, 0)])) }) }), ""],
    ["millions of identical types", () => ({ code: huge({ types: Array<Buffer>(1_000_000).fill(empty) }) }), "more than 10000 types"],
    [
      "values wait in variables",
      () => ({ code: huge({ body: [bytes(1, 2, i32), times(bytes(0x20, 0), 25000), times(bytes(0x20, 1, 0x41, 0, 0x21, 1, 0x1a), 1_500_000), times(bytes(0x1a), 25000)] }) }),
      "",
    ],
    ["calls that cannot be reached", () => ({ code: huge({ types: [empty, wide], body: [bytes(0, 0x00), times(bytes(0x10, 1), 10_000_000)], more: { count: 1, types: bytes(1), bodies: bytes(2, 0, 0x0b) } }) }), "trap: unreachable"],
    [
      "thousands of variables in every function",
      () => ({ code: huge({ more: { count: 199_999, types: times(bytes(0), 199_999), bodies: times(Buffer.concat([sized(bytes(1), u32(29000), bytes(i32, 0x0b))]), 199_999) } }) }),
      "too many variables",
    ],
    ["a million functions", () => ({ code: huge({ more: { count: 1_000_000, types: times(bytes(0), 1_000_000), bodies: times(bytes(2, 0, 0x0b), 1_000_000) } }) }), "more than 200000 functions"],
    ["a line of code per byte", () => ({ code: huge({ body: [bytes(0, 0x41, 1), times(bytes(0x45), 30_000_000), bytes(0x1a)] }) }), "the module does not fit in the memory"],
    ["a block inside a block", () => ({ code: huge({ body: [bytes(0), times(bytes(0x02, 0x40), 4_000_000), times(bytes(0x0b), 4_000_000)] }) }), "the module does not fit in the memory"],
    ["a jump table", () => ({ code: huge({ body: [bytes(0, 0x41, 0, 0x0e), u32(30_000_000), Buffer.alloc(30_000_001)] }) }), "more than 65520 targets in a jump table"],
    ["copies without a single loop", () => ({ code: huge({ memory: 500, body: [bytes(0), times(bytes(...constant(i32, 0n), ...constant(i32, 65536n), ...constant(i32, 30n << 20n), 0xfc, 10, 0, 0), 300_000)] }) }), "out of time"],
    ["memory grows page by page", () => ({ code: huge({ memory: 1, body: [loop(0x41, 1, 0x40, 0, 0x1a)] }) }), "out of time"],
    ["a function with thousands of variables in a loop", () => ({ code: huge({ body: [loop(0x10, 1)], more: { count: 1, types: bytes(0), bodies: sized(bytes(1), u32(29000), bytes(i64, 0x0b)) } }) }), "out of time"],
    [
      "reading without end",
      () => {
        const file = Buffer.alloc(24 << 20);
        const read = [0x20, 0, ...constant(i64, 0n), ...constant(i32, 0n), 0x10, 1, 0x1a, 0x20, 0, ...constant(i32, 0n), ...constant(i32, 24n << 20n), 0x10, 2, 0x1a];
        const module = { ...reader, memory: [400] as [number], fns: [{ ...begin, locals: [i32], body: [...openFile, 0x03, 0x40, ...read, 0x0c, 0, 0x0b] }] };
        return { module, lines: ["files", `  - "${digest(file)} a"`], files: [{ path: "files/a", data: file }] };
      },
      "out of time",
    ],
  ];

  test.each(greedy)(
    "%s: no time or memory beyond the data",
    async (name, make, wanted) => {
      const path = pack(name, make());
      const from = performance.now();
      const peak = `${path}.peak`;
      const command = [...(isLinux ? ["/usr/bin/time", "-q", "-f", "%M", "-o", peak] : []), probes.release, path, "500", "64"];
      const child = Bun.spawn(command, { cwd: work, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      const ms = performance.now() - from;
      expect({ stderr, exit }).toEqual({ stderr: "", exit: wanted === "" ? 0 : 1 });
      expect(stdout).toContain(wanted);
      expect(ms).toBeLessThan(4000);
      // Linux counts for a program what the process that has started it took before: here that would be the tests.
      const peakKb = isLinux ? Number(readFileSync(peak, "utf8")) : child.resourceUsage()?.maxRSS;
      expect(peakKb).toBeGreaterThan(0);
      expect((peakKb ?? 0) / 1024).toBeLessThan(180);
    },
    60_000,
  );

  test("empty blocks in an archive do not keep the host busy", async () => {
    // Nothing comes out of 48 MB. In five bytes there are four blocks: not the last, with common codes, and only an end.
    const body = Buffer.alloc(48 << 20, bytes(0x02, 0x08, 0x20, 0x80, 0x00));
    const parts = [{ path: "manifest.synx", data: Buffer.from(`name "empty"\nversion "1.0.0"\napi 1\nhas_main false\ncode "${digest(bytes())}"\n`) }, { path: "plugin.wasm", data: bytes() }];
    const archive = zip(parts);
    // The second file is empty and stored: its bytes are put in here, and both of its headers are told of them.
    const [first, second] = [archive.indexOf("PK\x01\x02"), archive.lastIndexOf("PK\x01\x02")];
    const local = archive.readUInt32LE(second + 42);
    for (const [at, method, size] of [[second, 10, 20], [local, 8, 18]] as const) {
      archive.writeUInt16LE(8, at + method);
      archive.writeUInt32LE(body.length, at + size);
    }
    const end = archive.lastIndexOf("PK\x05\x06");
    archive.writeUInt32LE(archive.readUInt32LE(end + 16) + body.length, end + 16);
    const path = join(work, "empty.syndp");
    writeFileSync(path, Buffer.concat([archive.subarray(0, first), body, archive.subarray(first)]));
    const from = performance.now();
    const said = await run([probes.release, path, "500", "64"], work);
    expect(said.stdout).toContain("takes more in the archive than unpacked");
    expect(performance.now() - from).toBeLessThan(4000);
  });

  test("the words of a package do not control the host's terminal", async () => {
    const kinds: Spoiled = { module: { fns: [begin, take, free] }, lines: ["exports", '  f "a:\x1b[31m\u202evid -> i64"'] };
    const needs: Spoiled = { lines: ["needs", '  - "\x1b]0;foreign\x07"'] };
    const files: Spoiled = { lines: ["files", `  - "${"0".repeat(64)} \x1b[2J"`] };
    for (const [at, spoiled] of [kinds, needs, files].entries()) {
      const said = await run([probes.debug, pack(`words ${at}`, spoiled), "1500"], work);
      expect(said.stdout).toStartWith("no: Plugin: ");
      expect(said.stdout.trimEnd()).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e]/);
    }
  });

  test("the name stands before every line and counts in its length", async () => {
    const name = "n".repeat(100);
    const lines = { module: "syndrom", name: "write", params: [i32, i32, i32], result: i32 };
    const module = { imports: [lines], fns: [{ ...begin, body: [...constant(i32, 1n), ...constant(i32, 0n), ...constant(i32, 60000n), 0x10, 0, 0x1a] }], memory: [1] as [number], data: [{ at: 0, bytes: Array<number>(60000).fill(10) }] };
    const said = await run([probes.debug, pack(name, { module }), "5000", "64", "the named one"], work);
    expect(said.exit).toBe(0);
    expect(said.stderr).toContain("the rest of the output is not shown");
    expect(Buffer.byteLength(said.stderr)).toBeLessThan(70_000);
  });

  test("not an archive", async () => {
    const path = join(work, "text.syndp");
    writeFileSync(path, "just text");
    const said = await run([probes.debug, path], work);
    expect(said.stdout).toStartWith("no: Plugin: ");
  });
});
