// The bounds of `Fx` and `decimal` where a command shows or reads them: `cli`, `input`, `synd test`, `synd doc`, and the
// rules of a game. What they do inside a program is in conformance. With SYND_SELF the compiler in `self/` has to do the
// same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";

const root = join(import.meta.dir, "..");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["compiler", ["bun", join(root, "compiler/src/cli.ts")]], ...(self ? [["self", [self]] as [string, string[]]] : [])];
const caseTimeoutMs = 60_000;

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-exact-"));
});
afterAll(() => removeFolder(dir));

type Said = { exit: number | null; stdout: string; stderr: string };
const inLf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8").replaceAll("\r\n", "\n");

// What both compilers say, which has to be the same.
function synd(args: string[], input = ""): Said {
  const [first, second = first] = compilers.map(([, command]) => {
    const run = Bun.spawnSync([...command, ...args], { cwd: dir, stdin: Buffer.from(input), env: { ...process.env, SYND_HOME: join(dir, "home") } });
    return { exit: run.exitCode, stdout: inLf(run.stdout).replace(/ \(\d+ ms\)/g, ""), stderr: inLf(run.stderr) };
  });
  expect(second).toEqual(first as Said);
  return first as Said;
}

function write(name: string, text: string): string {
  writeFileSync(join(dir, name), text);
  return name;
}

const shop = `!script

cli "shop" version "1.0"
	arg share(Fx)<0..1> "Part of the price"
	flag price(decimal)<0..99.99> 9.90 "Price of one"
	flag tips(list<decimal>)<min:0.01> "Tips"
	flag floor(option<Fx>)<max:-0.5> "The lowest one"

	run
		print share price tips (floor or 0)
`;

test(
  "the command line: help names the ends as they are written, and what is outside is refused",
  () => {
    const file = write("shop.synd", shop);
    const { stdout } = synd(["run", file, "--", "--help"]);
    for (const line of ["(a number from 0.0 to 1.0)", "(from 0 to 99.99; default: 9.90)", "(at least 0.01; can be repeated)", "(at most -0.5)"]) expect(stdout).toContain(line);
    expect(synd(["run", file, "--", "0.1", "--price", "99.99", "--tips", "0.01", "--floor", "-0.5"])).toEqual({ exit: 0, stdout: "0.1 99.99 [0.01] -0.5\n", stderr: "" });
    const refused = (...args: string[]): string => {
      const { exit, stderr } = synd(["run", file, "--", ...args]);
      expect(exit).toBe(2);
      return stderr;
    };
    expect(refused("1.00002")).toContain("expected a number from 0.0 to 1.0, not `1.00002`");
    expect(refused("1", "--price", "99.991")).toContain("expected a number from 0 to 99.99, not `99.991`");
    expect(refused("1", "--price", "many")).toContain("expected a number from 0 to 99.99, not `many`");
    expect(refused("1", "--tips", "0.009")).toContain("expected a number at least 0.01, not `0.009`");
    expect(refused("1", "--floor", "-0.4")).toContain("expected a number at most -0.5, not `-0.4`");
  },
  caseTimeoutMs,
);

test(
  "`input` asks until the number is within the bounds",
  () => {
    const file = write("ask.synd", 'main\n\tprice(decimal)<0..9.99> input "price: "\n\tshare(Fx)<0..1> input "share: "\n\tprint price share\n');
    const { exit, stdout } = synd(["run", file], "ten\n9.991\n9.99\n-0.1\n0.25\n");
    expect(exit).toBe(0);
    expect(stdout.match(/price: /g)).toHaveLength(3);
    expect(stdout.match(/share: /g)).toHaveLength(2);
    expect(stdout).toEndWith("9.99 0.25\n");
  },
  caseTimeoutMs,
);

// The name of a test, its parameters, what has to hold, and the simplest values that break it.
const broken: [string, string, string, string][] = [
  ["a whole number before a fraction", "x(Fx)<0..1>", "x < 0.3", "x: 1.0"],
  ["one digit", "x(Fx)<0..0.75>", "x < 0.7", "x: 0.7"],
  ["two digits when one is not enough", "x(Fx)<0..0.75>", "x < 0.745", "x: 0.75"],
  ["the next whole number", "x(decimal)<0..100>", "x < 12.345", "x: 13"],
  ["below zero", "x(decimal)<-10..-1.5>", "x > -3.5", "x: -4"],
  ["no bounds", "x(Fx)", "x < 1000", "x: 1000.0"],
  ["no bounds for money", "x(decimal)", "x < 1000", "x: 1000"],
  ["zero", "x(decimal)<-5..5>", "x != 0", "x: 0"],
  ["an Fx within a structure", "town(Town)", "town.share > 0.5", "town: Town(share: 0.0, tax: 0)"],
  ["an item of a list", "xs(list<decimal>)", "!(xs any fn x(decimal) => x > 5)", "xs: [6]"],
  ["a key", "xs(map<Fx, decimal>)", "xs.len < 1", "xs: {0.0 -> 0}"],
  ["a variant", "deal(Deal)", "(is_low deal)", "deal: Deal.Price(of_: 21)"],
];

test(
  "a test that fails shows the simplest number",
  () => {
    const types = `struct:debug Town
	share(Fx)<0..1>
	tax(decimal)<0..0.1>

enum:debug Deal
	Part of_(Fx)<0..1>
	Price of_(decimal)<0..99.99>

fn is_low deal(Deal) -> bool
	match deal
		Deal.Part _ -> ret true
		Deal.Price of_ -> ret of_ < 20.5

`;
    const file = write("broken.synd", types + broken.map(([name, params, holds]) => `test "${name}" ${params}\n\tassert ${holds}\n`).join("\n"));
    const { exit, stdout } = synd(["test", file, "--seed", "5"]);
    expect(exit).toBe(1);
    const found = [...stdout.matchAll(/^FAIL (.*)\n.*\n {5}with (.*)$/gm)].map(([, name, values]) => [name, values]);
    expect(found).toEqual(broken.map(([name, , , values]) => [name, values] as [string, string]));
  },
  caseTimeoutMs,
);

test(
  "`synd doc` shows the bounds as they are written",
  () => {
    const file = write("town.synd", "// A town.\nstruct:pub Town\n\tshare(Fx)<0..1> 0.5\n\ttax(decimal)<0..0.1>\n\nfn:pub grow by(Fx)<min:0> -> decimal<max:9.99>\n\tret 1\n");
    const { stdout } = synd(["doc", file]);
    for (const text of ["share(Fx)<0..1>", "tax(decimal)<0..0.1>", "by(Fx)<min:0>", "decimal<max:9.99>"]) expect(stdout).toContain(text);
  },
  caseTimeoutMs,
);

const rules = `struct:json Town
	share(Fx)<0..1> 0.5
	gold(decimal)<0..999.99> 0.10

fn:export tax rate(Fx)<0.25..0.75> -> Fx<0..1>
	ret rate * 2

fn:export kept rate(Fx)<0..1>:clamp -> Fx
	ret rate

fn:export pay town(Town) price(decimal)<min:-5.50> -> Town
	made town clone
	made.gold += price
	ret made
`;

describe.each([
  ["the rules of a game", []],
  ["the rules made without LLVM", ["--quick"]],
])("%s", (_, mode) => {
  test(
    "keep the bounds without a float, and name them",
    () => {
      const file = write("rules.synd", rules);
      const [made, ...others] = compilers.map(([name]) => {
        const out = `${name}.wasm`;
        const command = compilers.find(([one]) => one === name)?.[1] ?? [];
        const run = Bun.spawnSync([...command, "build", file, "--target", "wasm-rules", ...mode, "--out", out], { cwd: dir, stdin: "ignore", env: { ...process.env, SYND_HOME: join(dir, "home") } });
        expect(inLf(run.stderr)).toBe("");
        return readFileSync(join(dir, out));
      }) as [Buffer, ...Buffer[]];
      for (const other of others) expect(other.equals(made)).toBe(true);

      const module = new WebAssembly.Module(new Uint8Array(made));
      type Call = (...args: bigint[]) => bigint;
      const start = (): { tax: Call; kept: Call; said: () => string } => {
        const { tax, kept, $said, memory } = new WebAssembly.Instance(module, {}).exports as unknown as { tax: Call; kept: Call; $said: () => bigint; memory: WebAssembly.Memory };
        const said = (): string => {
          const both = $said();
          return Buffer.from(memory.buffer, Number(both & 0xffffffffn), Number(both >> 32n)).toString("utf8");
        };
        return { tax, kept, said };
      };
      const step = 65536n;
      expect(start().tax(step / 4n)).toBe(step / 2n);
      expect(start().kept(step * 3n)).toBe(step);
      expect(start().kept(-1n)).toBe(0n);
      const trapOf = (rate: bigint): string => {
        const { tax, said } = start();
        expect(() => tax(rate)).toThrow(WebAssembly.RuntimeError);
        return said();
      };
      expect(trapOf(step / 4n - 1n)).toStartWith("trap: value out of <0.25..0.75>");
      expect(trapOf((step * 3n) / 4n)).toStartWith("trap: value out of <0.0..1.0>");

      const [section] = WebAssembly.Module.customSections(module, "syndrom.rules");
      const about = JSON.parse(Buffer.from(section as ArrayBuffer).toString("utf8"));
      expect(about.gives.map(({ params }: { params: object[] }) => params.at(-1))).toMatchObject([
        { name: "rate", min: "0.25", max: "0.75" },
        { name: "rate", min: "0.0", max: "1.0" },
        { name: "price", min: "-5.50" },
      ]);
      expect(about.types[0].fields).toMatchObject([{ name: "share", min: "0.0", max: "1.0" }, { name: "gold", min: "0", max: "999.99" }]);
    },
    caseTimeoutMs,
  );
});

test(
  "the Rust side of a game says what the rules take",
  () => {
    const { stdout } = synd(["build", write("sides.synd", rules), "--emit", "rust"]);
    expect(stdout).toContain("/// The rules take <0.0..1.0>.\n    pub share: Fx,");
    expect(stdout).toContain("/// The rules take <0..999.99>.\n    pub gold: Decimal,");
  },
  caseTimeoutMs,
);
