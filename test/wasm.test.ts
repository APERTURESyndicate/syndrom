import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { systems } from "../compiler/src/system.ts";
import { parseExpect, saidByHost } from "./expect.ts";
import { missingRun } from "./wasm-missing.ts";
import { buildExe, buildQuick, buildTests, checkProgram } from "./synd.ts";
import type { WasmRun } from "./wasm-run.ts";

// The same programs as in conformance.test.ts and std-modules.test.ts, built for WebAssembly and run in Bun.
const root = join(import.meta.dir, "..");
const system = systems.wasm;
const [part = 0, parts = 1] = (process.env.SYNDROM_TEST_PART ?? "0/1").split("/").map(Number);
const only = process.env.SYNDROM_TEST_ONLY;
const out = join(root, "out", `wasm-${part}`);
const runTimeoutMs = 180_000;

const read = (path: string): string => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");

function sources(folder: string): string[] {
  const names = readdirSync(join(root, folder)).filter((name) => name.endsWith(".synd")).sort();
  return names.map((name) => name.slice(0, -".synd".length)).filter((name, at) => (only ? name === only : at % parts === part));
}

async function eachOf<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

async function run(js: string, tests: number[] = []): Promise<WasmRun[]> {
  const child = Bun.spawn([process.execPath, join(root, "test/wasm-run.ts"), js, ...tests.map(String)], { stdout: "pipe", stderr: "pipe", timeout: runTimeoutMs });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`exit ${code}\n${stderr}`);
  return JSON.parse(stdout);
}

// As `synd build` does it: in its usual way, with --release and with --quick.
type Way = "debug" | "release" | "quick";
const ways: Way[] = ["debug", "release", "quick"];
const build = (source: string, to: string, way: Way): Promise<void> => (way === "quick" ? buildQuick(source, to, { system }) : buildExe(source, to, { release: way === "release", system }));

const explain = (error: unknown): string => (error instanceof DiagError ? error.diags.map(renderDiag).join("\n") : String(error));
const isNotHere = (error: unknown): boolean => error instanceof DiagError && error.diags.every((diag) => diag.code === "E6001");

const isForPage = (id: string): boolean => readFileSync(join(out, `${id}.js`), "utf8").includes('"isPage":true');

const previousCwd = process.cwd();
beforeAll(() => {
  process.chdir(root);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
});
afterAll(() => process.chdir(previousCwd));

// Folders, tasks, the network, processes: a page has none of them. Whatever is missing here must not get lost unseen. What
// draws and sounds needs a real page: page.test.ts.
const without = {
  std: "append-file audio db db-fake db-pool derive exact-tries file-bytes fs fs-tasks fs-watch gpu gpu-3d gpu-buffer gpu-button gpu-capture gpu-errors gpu-fit gpu-loop gpu-polygon gpu-shader gpu-wait gpu-write heap http https i18n-locale instant io lengths log net proc proc-tasks save server server-files server-forms server-trap synx ui ui-draw ui-edge ui-keys ui-look ui-text websocket zip",
};
// A test that makes its values is asked by the clock of the tasks whether it goes round again.
const goesRound = (name: string): boolean => name === "exact-tries";

test(
  "the programs from conformance/run work in WebAssembly",
  async () => {
    const wrong: string[] = [];
    const missing = new Set<string>();
    const builds = sources("conformance/run").flatMap((name) => ways.map((way) => ({ name, way })));
    await eachOf(builds, async ({ name, way }) => {
      const id = `${name}-${way}`;
      const source = `conformance/run/${name}.synd`;
      if (way === "release" && read(source).startsWith("// only debug")) return;
      try {
        await build(source, join(out, `${id}.wasm`), way);
        if (isForPage(id)) return void missing.add(name);
        const wanted = parseExpect(read(`conformance/run/${name}.expect`));
        const [said] = await run(join(out, `${id}.js`));
        const reason = saidByHost(wanted.stderr);
        const isSaid = reason === undefined ? said?.stderr === "" : said?.stderr.startsWith(reason);
        if (said?.exit === wanted.exit && said.stdout === wanted.stdout && isSaid) return;
        wrong.push(`${id}: exit ${said?.exit}\n${said?.stdout.slice(-1000)}\n${said?.stderr.slice(0, 1000)}`);
      } catch (error) {
        if (isNotHere(error)) missing.add(name);
        else wrong.push(`${id}: ${explain(error)}`);
      }
    });
    expect(wrong).toEqual([]);
    expect([...missing].sort()).toEqual(sources("conformance/run").filter((name) => missingRun.includes(name)).sort());
  },
  600_000,
);

type Program = Record<string, (...args: unknown[]) => unknown>;

async function loadFrom(name: string, options: Record<string, unknown>): Promise<{ program: Program; said: string[]; memory: () => number }> {
  const said: string[] = [];
  const keep = (text: string): void => void said.push(text);
  let memory = (): number => 0;
  const { load } = await import(pathToFileURL(join(out, `${name}.js`)).href);
  const wasm = await WebAssembly.compile(await Bun.file(join(out, `${name}.wasm`)).arrayBuffer());
  const real = WebAssembly.instantiate;
  WebAssembly.instantiate = (async (module: WebAssembly.Module, imports: WebAssembly.Imports) => {
    const instance = await real(module, imports);
    memory = () => (instance.exports.memory as WebAssembly.Memory).buffer.byteLength;
    return instance;
  }) as typeof real;
  try {
    const triple = (x: number): number => {
      if (x < 0) throw new RangeError(`${x}: less than zero`);
      return x * 3;
    };
    const program = await load({ wasm, stdout: keep, stderr: keep, imports: { host: { triple } }, ...options });
    return { program, said, memory };
  } finally {
    WebAssembly.instantiate = real;
  }
}

describe.skipIf(part !== 0 || only !== undefined).each(["release", "quick"] as const)("fn:export, %s", (way) => {
  beforeAll(() => build("conformance/wasm/export.synd", join(out, `export-${way}.wasm`), way), 60_000);

  const loadExports = (options: Record<string, unknown> = {}): ReturnType<typeof loadFrom> => loadFrom(`export-${way}`, options);

  test("`exit` inside a function ends the program on the spot, inside `main` after cleanup", async () => {
    await build("conformance/wasm/exit.synd", join(out, `exit-${way}.wasm`), way);
    const { load, ProgramExit } = await import(pathToFileURL(join(out, `exit-${way}.js`)).href);
    let said = "";
    const start = (): Promise<Program> => load({ wasm: readFileSync(join(out, `exit-${way}.wasm`)), stdout: (text: string) => void (said += text) });
    const code = (run: () => unknown): unknown => {
      try {
        return { gives: run() };
      } catch (error) {
        if (!(error instanceof ProgramExit)) throw error;
        return (error as { code: number }).code;
      }
    };
    const first = await start();
    expect(first.leave?.(1)).toBe(1);
    expect(code(() => first.leave?.(2))).toBe(3);
    const second = await start();
    expect(code(() => second.main?.())).toBe(4);
    expect(said).toBe("defer 1\nmain\n");
  });

  const call = (program: Program, name: string, ...args: unknown[]): unknown => program[name]?.(...args);

  test("time goes on for the program while the clock of the browser stands", async () => {
    const file = join(out, `clock-${way}.synd`);
    writeFileSync(file, "use std/time\n\nfn:export stood -> int\n\tstood 0\n\tfor _ in 1..1000\n\t\tsw time.start\n\t\tif sw.elapsed_ms <= 0.0\n\t\t\tstood += 1\n\tret stood\n");
    await build(file, join(out, `clock-${way}.wasm`), way);
    const { program } = await loadFrom(`clock-${way}`, {});
    const real = performance.now;
    try {
      for (const ms of [0, 7, 1234, 98_765, 86_400_000]) {
        performance.now = () => ms;
        expect([ms, call(program, "stood")]).toEqual([ms, 0]);
      }
    } finally {
      performance.now = real;
    }
  });

  test("numbers, bool and type bounds", async () => {
    const { program: p } = await loadExports();
    expect(call(p, "add", 2, 3)).toBe(5);
    expect(call(p, "add", 2n ** 40n, -1)).toBe(2 ** 40 - 1);
    expect(() => call(p, "add", 2n ** 62n, 1)).toThrow("4611686018427387905 is not exact");
    expect(() => call(p, "add", 2n ** 63n, 1)).toThrow("a: 9223372036854775808 is out of");
    expect(() => call(p, "add", 1.5, 1)).toThrow("1.5 is not a whole number");
    expect(() => call(p, "add", "1", 1)).toThrow("a number is needed");
    expect(() => call(p, "add", 1)).toThrow("2 arguments are needed, got 1");
    expect(call(p, "narrow", 1, 200, 300, 60000, 5, 4294967295)).toBe(4294967295 - 60506);
    expect(call(p, "low", -128)).toBe(-128);
    expect(() => call(p, "low", 128)).toThrow("128 is out of -128..127");
    expect(call(p, "half", 5)).toBe(2.5);
    expect(call(p, "half", Infinity)).toBe(Infinity);
    expect(() => call(p, "half", 1e300)).toThrow("half: x: 1e+300 does not fit in f32");
    expect(call(p, "flip", true)).toBe(false);
    expect(() => call(p, "flip", 1)).toThrow("true or false is needed");
    expect(call(p, "percent", 50)).toBe(50);
    expect(() => call(p, "percent", 500)).toThrow("500 is out of 0..100");
    const { program: wide } = await loadExports({ bigint: true });
    expect(call(wide, "big", 2n ** 64n - 1n)).toBe(2n ** 64n - 1n);
    expect(call(wide, "add", 2n ** 62n, 1)).toBe(2n ** 62n + 1n);
    expect(call(wide, "twice", [1n])).toEqual([2n]);
  });

  test("strings, lists, bytes and structs", async () => {
    const { program: p } = await loadExports();
    expect(call(p, "greet", "Мир 🌍")).toBe("Привет, Мир 🌍! 5");
    for (const text of ["", "\0a\uFEFFb", "\uFEFF"]) expect(call(p, "same", text)).toBe(text);
    expect(call(p, "reversed", [1, 2.5, 3])).toEqual(new Float64Array([3, 2.5, 1]));
    expect(call(p, "reversed", [])).toEqual(new Float64Array());
    expect(call(p, "twice", new Set([1, 2]))).toEqual([2, 4]);
    expect(call(p, "sum", new Uint8Array([9, 1, 2, 255]).subarray(1))).toBe(258);
    expect(call(p, "sum", new Uint16Array([257]).buffer)).toBe(2);
    expect(call(p, "moved", { x: 1, y: 2.5, name: "a" }, 5)).toEqual({ x: 6, y: 2.5, name: "a" });
    expect(call(p, "moved", { x: 1, y: 2.5 }, 5)).toEqual({ x: 6, y: 2.5, name: null });
    expect(() => call(p, "moved", { x: "1", y: 2 }, 5)).toThrow("x: expected an integer, found text");
    expect([call(p, "shape_of", 2), call(p, "shape_of", 0)]).toEqual([{ Circle: { radius: 2 } }, "Empty"]);
    expect(call(p, "written")).toBe("name Арт\nhp 5\n");
    expect(call(p, "through_dyn", 3)).toBe(9);
    expect(call(p, "ask_host", 5)).toBe(15);
  });

  test("an error becomes an exception, and the program goes on working", async () => {
    const { program: p, said } = await loadExports();
    expect(call(p, "parsed", "42")).toBe(42);
    expect(() => call(p, "parsed", "4x")).toThrow("`4x` is not int");
    expect(call(p, "expect_even", 2)).toBeUndefined();
    expect(() => call(p, "expect_even", 3)).toThrow("3 is odd");
    call(p, "show_part", "without a line break");
    call(p, "noted");
    expect([call(p, "tone_code", "dark"), call(p, "tone_code", "light")]).toEqual([1, 2]);
    expect(call(p, "main")).toBe(0);
    expect(said.join("")).toMatch(/^without a line break\S+ INFO {2}export: event {2}count=5\nmain\n$/);
  });

  test("the text bound is checked for a call from JavaScript too", async () => {
    const { program: p } = await loadExports();
    expect(() => call(p, "tone_code", "red")).toThrow(/^trap: value out of <enum: dark, light>/);
  });

  test("so is the bound of a length", async () => {
    const { program: p } = await loadExports();
    expect([call(p, "nick_size", "Алиса"), call(p, "few", [1, 2])]).toEqual([5, 2]);
    expect(() => call(p, "nick_size", "")).toThrow(/^trap: length out of <1..5>/);
    const { program: other } = await loadExports();
    expect(() => call(other, "few", [1, 2, 3])).toThrow(/^trap: length out of <max:2>/);
  });

  test("after a stop there is nothing more to call", async () => {
    const { program: p, said } = await loadExports();
    expect(() => call(p, "broken", 0)).toThrow(/^trap: division by zero at conformance\/wasm\/export\.synd:\d+:\d+$/);
    expect(said.join("")).toStartWith("trap: division by zero at ");
    expect(() => call(p, "add", 1, 1)).toThrow("the program has already ended");
    const { program: deep } = await loadExports();
    expect(call(deep, "deep", 1000)).toBe(1000);
    expect(() => call(deep, "deep", 10_000_000)).toThrow("trap: stack overflow");
  });

  test("memory is taken again, it does not only grow", async () => {
    const { program: p, memory } = await loadExports();
    const turn = (round: number): void => {
      call(p, "churn", 2000);
      call(p, "same", "x".repeat(50_000 + round * 777));
      call(p, "reversed", new Float64Array(1000 + round));
    };
    turn(0);
    const before = memory();
    for (let round = 0; round < 20; round++) turn(round);
    expect(memory()).toBeLessThanOrEqual(before + 1024 * 1024);
  });

  test("a refusal and a page exception waste neither stack nor memory", async () => {
    const { program: p, memory } = await loadExports();
    const text = "x".repeat(50_000);
    const refusedOf = (count: number): void => {
      for (let round = 0; round < count; round++) {
        expect(() => call(p, "noted_point", text, { x: 1, y: "no" }, [1, 2])).toThrow("y: expected a number, found text");
        expect(() => call(p, "average", [])).toThrow("JSON has no number NaN");
      }
    };
    refusedOf(10);
    const before = memory();
    refusedOf(3000);
    expect(memory()).toBe(before);
    expect(call(p, "noted_point", "a", { x: 1, y: 2 }, [1, 2])).toBe("a 1 2");
    // It is an error of the page, whatever its class is, and the program has not ended.
    for (let round = 0; round < 3000; round++) expect(() => call(p, "ask_host", -5)).toThrow("-5: less than zero");
    expect(call(p, "ask_host", 5)).toBe(15);
    expect(() => call(p, "far", 9007199254740993n)).toThrow("far: 9007199254740993 is not exact as a number");
    expect(call(p, "far", 9007199254740994n)).toEqual({ id: 9007199254740994 });
  });

  test("without `main`: on wasm the functions remain, and by itself the program does not build", async () => {
    const [file, to] = [join(out, `only-${way}.synd`), join(out, `only-${way}.wasm`)];
    writeFileSync(file, "fn:export one -> int\n\tret 1\n");
    await build(file, to, way);
    const { load } = await import(pathToFileURL(join(out, `only-${way}.js`)).href);
    expect(Object.keys(await load())).toEqual(["one"]);
    expect(readFileSync(join(out, `only-${way}.d.ts`), "utf8")).not.toContain("main()");
    const own = await buildExe(file, join(out, "only.exe"), { release: false }).then(() => "", explain);
    expect(own).toContain("`:export` functions are called by JavaScript: build it with --target wasm");
    writeFileSync(file, "fn:export one x(char)\n\tpass\n");
    expect(await build(file, to, way).then(() => "", explain)).toMatch(/^\S+: error\[E2001\]: unknown type `char`[^\n]*$/);
  });

  test("a page gives the program its files and gets what it writes", async () => {
    const file = join(out, `files-${way}.synd`);
    writeFileSync(
      file,
      `struct:synx Save
	coins(int) 0
	name(str):required

main
	match load_synx<Save>:safe "save.synx"
		ok save -> print "{save.name}: {save.coins}"
		err why -> print why
	write_file:safe "log.txt" "one\\n" or exit 1
	append_file:safe "./log.txt" "two\\n" or exit 2
	print (read_file:safe "log.txt" or "nothing").len (read_file:safe "data/../notes.txt" or "nothing")
	match read_file:safe "none.txt"
		ok text -> print text
		err why -> print why
`,
    );
    await build(file, join(out, `files-${way}.wasm`), way);
    const { load } = await import(pathToFileURL(join(out, `files-${way}.js`)).href);
    const said: string[] = [];
    const files: Record<string, string | Uint8Array> = { "save.synx": "name Ann\ncoins 7\n", "notes.txt": new TextEncoder().encode("notes") };
    (await load({ files, stdout: (text: string) => void said.push(text) })).main();
    expect(said.join("")).toBe("Ann: 7\n8 notes\nnone.txt: there is no such file\n");
    expect(new TextDecoder().decode(files["log.txt"] as Uint8Array)).toBe("one\ntwo\n");
    said.length = 0;
    const program = await load({ stdout: (text: string) => void said.push(text) });
    expect(() => program.main()).toThrow("exit 1");
    expect(said.join("")).toBe("save.synx: there are no files in WebAssembly but those that the page gives: `load({ files })`\n");
  });

  test("tasks and files on wasm are a clear refusal", async () => {
    const codeOf = (source: string): string => {
      const file = join(out, "wrong.synd");
      writeFileSync(file, source);
      try {
        checkProgram(file, { system });
        return "";
      } catch (error) {
        return explain(error).split(": ").slice(1).join(": ");
      }
    };
    expect(codeOf("main\n\ttask\n\t\tprint 1\n")).toContain("task: tasks do not work in WebAssembly yet");
    expect(codeOf("use std/fs\nmain\n\tprint 1\n")).toContain("the module std/fs does not work on wasm yet");
    expect(codeOf("// task, chan<int>\nmain\n\tprint 1\n")).toBe("");
  });
});

test(
  "the tests from conformance/std pass in WebAssembly",
  async () => {
    const wrong: string[] = [];
    const missing = new Set<string>();
    const builds = sources("conformance/std").flatMap((name) => [false, true].map((release) => ({ name, release })));
    await eachOf(builds, async ({ name, release }) => {
      const id = `${name}-${release ? "release" : "debug"}`;
      try {
        const tests = await buildTests(`conformance/std/${name}.synd`, join(out, `${id}.wasm`), { release, system });
        if (isForPage(id) || goesRound(name)) return void missing.add(name);
        const runs = await run(join(out, `${id}.js`), tests.map((_, at) => at));
        runs.forEach((said, at) => {
          if (said.exit !== 0) wrong.push(`${id} \`${tests[at]?.title}\`: exit ${said.exit}\n${said.stdout.slice(-1000)}\n${said.stderr.slice(0, 1000)}`);
        });
      } catch (error) {
        if (isNotHere(error)) missing.add(name);
        else wrong.push(`${id}: ${explain(error)}`);
      }
    });
    expect(wrong).toEqual([]);
    expect([...missing].sort()).toEqual(sources("conformance/std").filter((name) => without.std.split(" ").includes(name)).sort());
  },
  600_000,
);
