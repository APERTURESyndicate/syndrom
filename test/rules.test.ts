// The rules of a game: `--target wasm-rules`, what a module has in it, and `synd test` without the game. A small host in
// JavaScript plays the game. With SYND_SELF the compiler in `self/` has to do the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";

const root = join(import.meta.dir, "..");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["compiler", ["bun", join(root, "compiler/src/cli.ts")]], ...(self ? [["self", [self]] as [string, string[]]] : [])];
const caseTimeoutMs = 60_000;

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-rules-"));
});
afterAll(() => removeFolder(dir));

function write(name: string, text: string): string {
  const file = join(dir, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return name;
}

type Said = { exit: number | null; stdout: string; stderr: string };
const inLf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8").replaceAll("\r\n", "\n");

// What both compilers say, which has to be the same.
function synd(args: string[], cwd = dir): Said {
  const all = compilers.map(([, command]) => {
    const run = Bun.spawnSync([...command, ...args], { cwd, stdin: "ignore", env: { ...process.env, SYND_HOME: join(dir, "home") } });
    return { exit: run.exitCode, stdout: inLf(run.stdout), stderr: inLf(run.stderr) };
  });
  const [first, second = first] = all;
  const withoutTimes = (said: Said | undefined): string => JSON.stringify(said).replace(/\(\d+ ms\)/g, "");
  expect(withoutTimes(second)).toBe(withoutTimes(first));
  return first as Said;
}

// The module of both compilers, which has to be the same to the last byte.
type BuildOptions = { cwd?: string; out?: string; flags?: string[] };
function buildWith(file: string, { cwd = dir, out = "rules.wasm", flags = ["--target", "wasm-rules"] }: BuildOptions = {}): Buffer {
  const files = compilers.map(([name, command]) => {
    const path = `${name}-${out}`;
    const run = Bun.spawnSync([...command, "build", file, ...flags, "--out", path], { cwd, stdin: "ignore", env: { ...process.env, SYND_HOME: join(dir, "home") } });
    expect(inLf(run.stderr)).toBe("");
    return readFileSync(join(cwd, path));
  });
  for (const made of files) expect(made.equals(files[0] as Buffer)).toBe(true);
  return files[0] as Buffer;
}

type Game = Record<string, (...args: never[]) => unknown>;
type Rules = { memory: WebAssembly.Memory; $take: (size: number) => number; $free: (at: number, size: number) => void; $said: () => bigint } & Record<string, (...args: unknown[]) => unknown>;

function start(bytes: Buffer, game: Game = {}): Rules {
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)), { game } as WebAssembly.Imports);
  return exports as unknown as Rules;
}

const textAt = ({ memory }: Rules, both: bigint): string => Buffer.from(memory.buffer, Number(both & 0xffffffffn), Number(both >> 32n)).toString("utf8");

// What a call that has to fail leaves to read.
function trapOf(rules: Rules, call: () => unknown): string {
  expect(call).toThrow(WebAssembly.RuntimeError);
  return textAt(rules, rules.$said());
}

const head = 'extern host "game"\n';

describe.each([
  ["the module", []],
  ["the module made without LLVM", ["--quick"]],
])("%s", (_, mode) => {
  const isQuick = mode.length > 0;
  const build = (file: string, options: BuildOptions = {}): Buffer => buildWith(file, { ...options, flags: ["--target", "wasm-rules", ...mode] });
  const small = `use std/math

// What a day is like.
enum Day
	Calm
	Storm wind(Fx)

extern host "game"
	fn weather day(int) -> Fx
	fn log text(str)
	fn unused x(int) -> int

// Strength of an attack.
// It is less in bad weather.
fn:export power attack(int)<0..1000> day(int) -> Fx
	print "day {day}"
	ret attack * 0.5 * (weather day)

fn:export half x(int) by(int) -> int
	ret x / by

fn:export tell day(Day) -> bool
	ret day == Day.Calm
`;

  test(
    "asks for nothing but what the game gives and the rules use",
    () => {
      const module = new WebAssembly.Module(new Uint8Array(build(write("small.synd", small))));
      const taken = WebAssembly.Module.imports(module).map(({ module: from, name }) => `${from}.${name}`);
      expect(taken.sort()).toEqual(["game.log", "game.weather"]);
      // The linker gives out a pointer of its own, as from every module.
      const given = WebAssembly.Module.exports(module).flatMap(({ name }) => (name.startsWith("__") ? [] : [name]));
      expect(given.sort()).toEqual(["$free", "$said", "$take", "half", "memory", "power", "tell"]);
    },
    caseTimeoutMs,
  );

  test(
    "counts in exact fractions, prints through the game and says where it has stopped",
    () => {
      const lines: string[] = [];
      const made = build("small.synd");
      const rules: Rules = start(made, {
        weather: ((day: bigint) => day * 32768n) as never,
        log: ((at: number, size: number) => lines.push(Buffer.from(rules.memory.buffer, at, size).toString("utf8").slice(4))) as never,
      });
      expect(rules.power?.(10n, 3n)).toBe(15n * 32768n);
      expect(lines).toEqual(["day 3"]);
      expect(rules.half?.(7n, 2n)).toBe(3n);
      expect(trapOf(rules, () => rules.half?.(7n, 0n))).toBe("trap: division by zero at small.synd:20:6\n");
    },
    caseTimeoutMs,
  );

  test(
    "tells of itself",
    () => {
      const module = new WebAssembly.Module(new Uint8Array(build("small.synd")));
      const [section] = WebAssembly.Module.customSections(module, "syndrom.rules");
      const about = JSON.parse(Buffer.from(section as ArrayBuffer).toString("utf8"));
      const shape = expect.stringMatching(/^[0-9a-f]{16}$/);
      const ofGame = { from: "game", about: "", shape, fails: false };
      expect(about).toEqual({
        layout: 1,
        syndrom: expect.stringMatching(/^\d+\.\d+\.\d+$/),
        takes: [
          { ...ofGame, name: "log", params: [{ name: "text", type: "str", shape }], returns: "unit" },
          { ...ofGame, name: "weather", params: [{ name: "day", type: "int", shape }], returns: "Fx" },
        ],
        gives: [
          {
            name: "power",
            about: "Strength of an attack.\nIt is less in bad weather.",
            params: [
              { name: "attack", type: "int", min: "0", max: "1000", shape },
              { name: "day", type: "int", shape },
            ],
            returns: "Fx",
            shape,
            fails: false,
          },
          { name: "half", about: "", params: [{ name: "x", type: "int", shape }, { name: "by", type: "int", shape }], returns: "int", shape, fails: false },
          { name: "tell", about: "", params: [{ name: "day", type: "Day", shape }], returns: "bool", shape, fails: false },
        ],
        types: [
          {
            name: "Day",
            about: "What a day is like.",
            variants: [
              { name: "Calm", fields: [] },
              { name: "Storm", fields: [{ name: "wind", type: "Fx" }] },
            ],
          },
        ],
      });
    },
    caseTimeoutMs,
  );

  test(
    "takes from `before` what its functions have replaced",
    () => {
      const mod = `use before\n\n${head}\tfn weather day(int) -> Fx\n\n// Less in winter.\nfn:export power attack(int)<0..1000> day(int) -> Fx\n\tret (before.power attack day) - (weather day)\n\nfn:export half x(int) by(int) -> int\n\tret x - by\n`;
      const module = new WebAssembly.Module(new Uint8Array(build(write("winter.synd", mod))));
      expect(WebAssembly.Module.imports(module).map(({ module: from, name }) => `${from}.${name}`).sort()).toEqual(["before.power", "game.weather"]);
      const [section] = WebAssembly.Module.customSections(module, "syndrom.rules");
      const { takes } = JSON.parse(Buffer.from(section as ArrayBuffer).toString("utf8"));
      expect(takes.map(({ from, name }: { from: string; name: string }) => `${from}.${name}`)).toEqual(["before.power", "game.weather"]);
      const imports = { before: { power: (attack: bigint, day: bigint) => attack * day }, game: { weather: () => 5n } };
      const { exports } = new WebAssembly.Instance(module, imports as unknown as WebAssembly.Imports);
      expect((exports as unknown as Rules).power?.(10n, 3n)).toBe(25n);
    },
    caseTimeoutMs,
  );

  test(
    "is the same wherever its source lies and whatever it is called",
    () => {
      write("there/deep/small.synd", small);
      const made = build("small.synd");
      expect(build("there/deep/small.synd", { out: "other.wasm" }).equals(made)).toBe(true);
      expect(build("small.synd", { cwd: join(dir, "there/deep") }).equals(made)).toBe(true);
      // Comments are in the description, but where they stand does not matter to the code.
      const release = { flags: ["--target", "wasm-rules", "--release"] };
      if (!isQuick) expect(buildWith("small.synd", release).equals(buildWith("there/deep/small.synd", release))).toBe(true);
    },
    caseTimeoutMs,
  );

  // WebAssembly does not tell that a product has gone over the edge, so the compiler finds it out in several ways: by the
  // range of the other factor when one is known, and by 32 bits when none is.
  test(
    "finds every product that does not fit, and no other",
    () => {
      const known = [1000n, -1000n, 1n, -1n, 2n, -2n, 3n, -7n, 65536n, 4294967296n, (1n << 63n) - 1n, -(1n << 63n)];
      const lines = known.map((times, at) => `fn:export by${at} x(int) -> int\n\tret ${at % 2 === 0 ? `x * ${times}` : `${times} * x`}\n`);
      const source = `${head}\tfn hour -> int\n\n${lines.join("\n")}\nfn:export both x(int) by(int) -> int\n\tret x * by\n\nfn:export whole x(u64) by(u64) -> u64\n\tret x * by\n`;
      const rules = start(build(write("edges.synd", source), { flags: ["--target", "wasm-rules", "--release"] }));
      const made = (call: () => unknown): unknown => {
        try {
          return call();
        } catch (error) {
          expect(error).toBeInstanceOf(WebAssembly.RuntimeError);
          return "over";
        }
      };
      const fits = (value: bigint): bigint | "over" => (BigInt.asIntN(64, value) === value ? value : "over");
      const edges = [0n, 1n << 31n, 1n << 32n, 1n << 62n, 1n << 63n, 3037000499n, ...known.map((times) => (1n << 63n) / times)];
      const xs = [...new Set(edges.flatMap((edge) => [edge, -edge].flatMap((one) => [one - 1n, one, one + 1n])))].filter((x) => fits(x) === x);
      const wrong: string[] = [];
      const compare = (what: string, got: unknown, wanted: unknown): void => {
        if (got !== wanted) wrong.push(`${what}: ${got}, not ${wanted}`);
      };
      for (const x of xs) {
        known.forEach((times, at) => compare(`${x} * ${times}`, made(() => rules[`by${at}`]?.(x)), fits(x * times)));
        for (const by of xs) {
          compare(`${x} * ${by}`, made(() => rules.both?.(x, by)), fits(x * by));
          const [a, b] = [BigInt.asUintN(64, x), BigInt.asUintN(64, by)];
          const got = made(() => rules.whole?.(a, b));
          compare(`${a} * ${b} without a sign`, typeof got === "bigint" ? BigInt.asUintN(64, got) : got, BigInt.asUintN(64, a * b) === a * b ? a * b : "over");
        }
      }
      expect(wrong).toEqual([]);
      expect(xs.length).toBeGreaterThan(40);
    },
    caseTimeoutMs,
  );

  test(
    "prints line by line, as a terminal does",
    () => {
      const text = `${head}\tfn log text(str)\n\nfn:export say times(int)\n\tprint "one"\n\tprint "two\\nthree"\n\tline "ab" repeat times\n\tprint line\n\tprint line.len\n`;
      const made = build(write("say.synd", text));
      const lines: string[] = [];
      const rules: Rules = start(made, { log: ((at: number, size: number) => lines.push(Buffer.from(rules.memory.buffer, at, size).toString("utf8").slice(4))) as never });
      rules.say?.(3n);
      expect(lines).toEqual(["one", "two\nthree", "ababab", "6"]);
      // More than waits at once.
      lines.length = 0;
      rules.say?.(50_000n);
      expect(lines.slice(0, 2)).toEqual(["one", "two\nthree"]);
      expect(lines.slice(2).join("").replaceAll("\n", "")).toBe(`${"ab".repeat(50_000)}100000`);
    },
    caseTimeoutMs,
  );

  test(
    "stops in order when memory or the stack is over",
    () => {
      const rules = start(build(write("fall.synd", `${head}\tfn hour -> int\n\nfn deep x(int) -> int\n\tret (deep (x + 1)) + 1\n\nfn:export fall -> int\n\tret deep hour\n\nfn:export at place(int) -> int\n\tall [1, 2]\n\tret all.(place)\n`)), { hour: (() => 2n) as never });
      expect(trapOf(rules, () => rules.at?.(7n))).toBe("trap: no element 7: there are 2, from 0 to 1 at fall.synd:12:6\n");
      expect(() => rules.fall?.()).toThrow();
    },
    caseTimeoutMs,
  );

  test.skipIf(isQuick)(
    "uses no vectors, whatever the optimizer would like",
    () => {
      const made = buildWith(write("row.synd", `${head}\tfn hour -> int\n\nfn:export total size(int) -> int\n\tall(list<int>) []\n\tfor at in 1..size\n\t\tall add (at * hour)\n\tsum 0\n\tfor one in all\n\t\tsum += one\n\tret sum\n`), { flags: ["--target", "wasm-rules", "--release"] });
      // The features that the compiler of LLVM writes down: `+simd128` stands there when it was allowed.
      const [features] = WebAssembly.Module.customSections(new WebAssembly.Module(new Uint8Array(made)), "target_features");
      expect(features === undefined ? "" : Buffer.from(features).toString("latin1")).not.toContain("simd");
      expect(start(made, { hour: (() => 2n) as never }).total?.(4n)).toBe(20n);
    },
    caseTimeoutMs,
  );
});

describe("the command", () => {
  const project = "project\n  name my-rules\n  entry src/main.synd\n  target wasm-rules\n";
  const source = `${head}	fn hour -> int

fn:export late -> bool
	ret hour > 20

test "late"
	fake hour fn => 22
	assert late

test "nobody has said the hour"
	assert late
`;

  test(
    "a project names the target",
    () => {
      write("game/project.synx", project);
      write("game/src/main.synd", source);
      const cwd = join(dir, "game");
      expect(synd(["build"], cwd)).toEqual({ exit: 0, stdout: "", stderr: "" });
      const rules = start(readFileSync(join(cwd, "out/my-rules.wasm")), { hour: (() => 21n) as never });
      expect(rules.late?.()).toBe(1);
      expect(synd(["run"], cwd)).toEqual({ exit: 1, stdout: "", stderr: "synd: rules are run by their game: `synd test` tries them here, and `synd build` makes the file for the game\n" });
    },
    caseTimeoutMs,
  );

  test(
    "tests have no game, and say which function is missing",
    () => {
      const { exit, stdout } = synd(["test"], join(dir, "game"));
      expect(exit).toBe(1);
      expect(stdout).toContain("ok   late");
      expect(stdout).toContain("FAIL nobody has said the hour");
      expect(stdout).toContain("trap: the game gives `hour`, and there is no game here: put another function in its place first, as in `fake hour my_hour`");
      expect(stdout).toContain("passed: 1, failed: 1");
    },
    caseTimeoutMs,
  );

  test(
    "what cannot be built says what to do",
    () => {
      const errorOf = (name: string, text: string, ...args: string[]): string => {
        const said = synd(["build", write(name, text), ...args]);
        expect(said.exit).not.toBe(0);
        return said.stderr.split("\n")[0] ?? "";
      };
      const target = ["--target", "wasm-rules"];
      expect(errorOf("main.synd", `${head}\tfn hour -> int\n\nfn:export x -> int\n\tret hour\n\nmain\n\tprint 1\n`, ...target)).toBe("main.synd:7:1: error[E6001]: rules have no `main` block: their game calls the functions `:export`");
      expect(errorOf("none.synd", `${head}\tfn hour -> int\n`, ...target)).toBe("synd: a game calls the functions `:export` of its rules, and there are none");
      expect(errorOf("nothing.synd", "fn one -> int\n\tret 1\n", ...target)).toBe("synd: a game calls the functions `:export` of its rules, and there are none");
      expect(errorOf("native.synd", `${head}\tfn hour -> int\n\nfn:export x -> int\n\tret hour\n`)).toBe("synd: these are the rules of a game: build them with --target wasm-rules");
      expect(errorOf("fake.synd", `${head}\tfn hour -> int\n\nfn:export x -> int\n\tfake hour fn => 5\n\tret hour\n`, ...target)).toBe(
        "synd: `fake` is for `test` alone: here it can be reached from a function `:export`, and the game gives its own functions",
      );
      expect(errorOf("memory.synd", `${head}\tfn hour -> int\n\nfn:export memory -> int\n\tret hour\n`, ...target)).toBe("memory.synd:4:11: error[E1101]: the name `memory` is taken by the memory of the rules: name the function differently");
      expect(errorOf("bare.synd", "fn one -> int\n\tret 1\n", "--emit", "rust")).toBe('synd: the file declares nothing for a game: its functions are written under `extern host "game"`');
      expect(errorOf("bare.synd", "fn one -> int\n\tret 1\n", "--emit", "rust", "--release")).toBe("synd: --emit rust writes the side of a game for its rules: only --out goes with it");
      expect(errorOf("bare.synd", "fn one -> int\n\tret 1\n", "--emit", "c")).toBe("synd: --emit can only be ir or rust, not c");
    },
    caseTimeoutMs,
  );

  test(
    "a mod is tested without the rules that it changes",
    () => {
      const mod = `use before

struct:pub Town
	name(str)

fn:export best towns(list<Town>) -> option<Town>
	ret before.best towns

fn:safe:export ask id(int) -> int
	ret (before.ask:pass id) + 1

fn:safe twice id(int) -> int
	ret id * 2

test "what was before is put in place"
	fake before.best fn towns => none
	fake before.ask twice
	assert (best [Town "Ash"]).is_none
	assert (ask:safe 5 or 0) == 11

test "there is nothing before"
	assert (ask:safe 5 or 0) == 11
`;
      const { exit, stdout } = synd(["test", write("mod.synd", mod)]);
      expect(exit).toBe(1);
      expect(stdout).toContain("ok   what was before is put in place");
      expect(stdout).toContain("trap: `before.ask` is what other rules have under this name, and there are no others here: put another function in its place first, as in `fake before.ask fn … => …`");
      expect(synd(["lint", "mod.synd"])).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(synd(["doc", "mod.synd"]).stdout).not.toContain("before");
    },
    caseTimeoutMs,
  );

  test(
    "a mistake in a mod says how to call what was before",
    () => {
      const errorsOf = (text: string): string[] => synd(["check", write("mistake.synd", text)]).stderr.split("\n").filter((line) => line.includes(": error"));
      const own = "fn:export growth country(int) -> Fx\n\tret";
      expect(errorsOf(`use before\n\n${own} before.tax country\n`)).toEqual([
        'mistake.synd:4:13: error[E2001]: `before` has only the functions `:export` of this file, and `tax` is not one of them: declare it under `extern host "before"` and call it `tax`',
      ]);
      expect(errorsOf("use before\n\nfn growth -> int\n\tret 1\n")).toEqual(["mistake.synd:1:1: error[E2001]: there is no file before: without it these are the functions `:export` of the file as they were before, and the file has none"]);
      expect(errorsOf(`extern host "before"\n\tfn growth country(int) -> Fx\n\n${own} growth country\n`)).toEqual([
        "mistake.synd:4:11: error[E2001]: the name `growth` is already taken: function `growth` (line 2); `use before` alone brings in the function that yours takes the place of, `before.growth`",
      ]);
      // What is wrong with the function is said once.
      expect(errorsOf("use before\n\nfn:export growth country(Nobody) -> Fx\n\tret before.growth country\n")).toEqual(["mistake.synd:3:26: error[E2001]: unknown type `Nobody`"]);
      // A game may send a file with everything that its rules have.
      write("game-rules/before.synd", 'extern host "before"\n\tfn:pub growth country(int) rate(Fx) -> Fx\n');
      const cwd = join(dir, "game-rules");
      write("game-rules/mod.synd", `use before\n\n${own} before.growth country 1\n`);
      expect(synd(["check", "mod.synd"], cwd).stderr).toStartWith("mod.synd:3:11: error[E2101]: `growth` takes the place of `before.growth`, so it has the same types: `fn growth country(int) rate(Fx) -> Fx`\n");
    },
    caseTimeoutMs,
  );

  test(
    "without a game there is no `fake`, and the word is free",
    () => {
      const file = write("free.synd", "!script\nfn fake x(int) -> int\n\tret x + 1\n\nhost 3\nprint (fake host)\n");
      expect(synd(["run", file])).toEqual({ exit: 0, stdout: "4\n", stderr: "" });
    },
    caseTimeoutMs,
  );
});

// The two must not go apart: whoever mends one of them has to mend the other.
test("what `math` says of whole numbers is the same text in rules", () => {
  const blocks = (file: string): Map<string, string> => {
    const text = readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
    const found = new Map<string, string>();
    for (const block of text.split(/\n(?=(?:fn|struct|impl)\b)/).slice(1)) {
      const [first = "", ...rest] = block.split("\n");
      const own = rest.findIndex((line) => line !== "" && !line.startsWith("\t"));
      found.set(first, [first, ...(own < 0 ? rest : rest.slice(0, own))].join("\n").trim());
    }
    return found;
  };
  const usual = blocks("std/math.synd");
  const exact = blocks("std/rules/math.synd");
  const shared = [...exact].filter(([name]) => !/\b(?:Fx|float)\b/.test(name) && usual.has(name));
  expect(shared.length).toBeGreaterThan(15);
  for (const [name, text] of shared) if (name !== "impl Rng") expect(text).toBe(usual.get(name) as string);
});
