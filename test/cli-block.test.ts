import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExe } from "../compiler/src/driver/build.ts";
import { checkSource, script } from "./check-source.ts";
import { removeFolder } from "./remove.ts";

const buildTimeoutMs = 60_000;

// The first one is a complete `cli` block.
const sources = {
  pack: `!script

cli "synd_pack" version "1.0"
	arg input(str) "Path to the input file"
	flag out(str) "out.synxb" "Where to save the result"
	flag compress(bool) false "Turn on compression"

	run
		print "Packing {input} -> {out} (compression: {compress})"
`,
  tool: `use std/cli

enum Mode
	Fast
	Slow

struct Point
	x(int)
	y(int)

impl Parse for Point
	fn:safe parse text(str):ref -> Point
		parts text split ","
		if (parts len) != 2
			fail Error.Convert "two coordinates separated by a comma are needed"
		ret Point (int.parse:pass (parts get 0 or "")) (int.parse:pass (parts get 1 or ""))

main
	cli "tool" version "2.1" about "Files"
		flag verbose(bool) "Verbose" short "-v"
		flag level(int)<1..9> 3 "Level" short "-l" aliases ["--lvl"]

		command "add" "Add files"
			arg mode(Mode) "Mode"
			arg files(list<str>) "Files"
			flag json(bool) "Output as JSON"
			flag xml(bool) "Output as XML"
			flag tag(list<str>) "Tag" short "-t"
			flag kind(str)<enum: big, small> "big" "Size"
			flag size(u8) 8 "Bytes"
			exclusive json xml

			run
				word "slow"
				if mode == Mode.Fast
					word = "fast"
				print "{word} {files} {json} {xml} {tag} {kind} {size} {verbose} {level}"

		command "move" "Move"
			arg to(Point) "Where to"
			arg count(option<int>)<0..5> "How many times"

			run
				print "{to.x} {to.y} {count or -1}"
				if verbose
					ret 7
	print "after"
`,
  card: `!script

cli "card" version "1.0"
	arg name(str)<1..5> "Whose card"
	flag tag(list<str>)<min:2> [] "Tags"

	run
		print name tag
`,
};

let dir = "";
const exeOf = (name: string): string => join(dir, `${name}.exe`);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "synd-cli-block-"));
  for (const [name, text] of Object.entries(sources)) {
    const file = join(dir, `${name}.synd`);
    writeFileSync(file, text);
    await buildExe(file, exeOf(name), { release: false });
  }
}, buildTimeoutMs);
afterAll(() => removeFolder(dir));

function run(name: string, args: string[]): { exit: number | null; stdout: string; stderr: string } {
  const child = Bun.spawnSync([exeOf(name), ...args]);
  const text = (data: Buffer): string => data.toString("utf8").replaceAll("\r\n", "\n");
  return { exit: child.exitCode, stdout: text(child.stdout), stderr: text(child.stderr) };
}

describe("values", () => {
  test.each([
    ["pack", ["a.txt"], "Packing a.txt -> out.synxb (compression: false)\n"],
    ["pack", ["a.txt", "--out=b", "--compress"], "Packing a.txt -> b (compression: true)\n"],
    ["pack", ["--compress=false", "--out", "b=c", "a"], "Packing a -> b=c (compression: false)\n"],
    ["pack", ["--out=", "--", "--help"], "Packing --help ->  (compression: false)\n"],
    ["pack", ["-5", "--out", "-"], "Packing -5 -> - (compression: false)\n"],
    ["pack", ["путь с пробелом"], "Packing путь с пробелом -> out.synxb (compression: false)\n"],
    ["tool", ["add", "Fast", "a", "b"], "fast [a, b] false false [] big 8 false 3\nafter\n"],
    ["tool", ["-v", "--lvl", "9", "add", "Slow", "-t", "1", "a", "-t=2", "--json", "--kind", "small", "--size=255"], "slow [a] true false [1, 2] small 255 true 9\nafter\n"],
    ["tool", ["move", "1,-2"], "1 -2 -1\nafter\n"],
    ["card", ["Алиса", "--tag", "ab"], "Алиса [ab]\n"],
    ["tool", ["move", "1,2", "5", "-l", "2"], "1 2 5\nafter\n"],
  ])("%s %j", (name, args, stdout) => {
    expect(run(name, args)).toEqual({ exit: 0, stdout, stderr: "" });
  });

  test("`ret` inside `run` is the program's exit code", () => {
    expect(run("tool", ["-v", "move", "1,2"])).toEqual({ exit: 7, stdout: "1 2 -1\n", stderr: "" });
  });
});

describe("usage errors: stderr, a hint, code 2", () => {
  test.each([
    ["pack", [], "synd_pack: missing argument <input>"],
    ["pack", ["a", "b"], "synd_pack: unexpected argument `b`"],
    ["pack", ["a", "--ou=x"], "synd_pack: unknown option --ou; did you mean --out?"],
    ["pack", ["a", "-z"], "synd_pack: unknown option -z"],
    ["pack", ["a", "--out"], "synd_pack: option --out needs a value"],
    ["pack", ["a", "--out", "--compress"], "synd_pack: option --out needs a value; if it starts with `-`, write --out=…"],
    ["pack", ["a", "--out", "x", "--out", "y"], "synd_pack: option --out is given twice"],
    ["pack", ["a", "--compress", "--compress"], "synd_pack: option --compress is given twice"],
    ["pack", ["a", "--compress=maybe"], "synd_pack: --compress: expected true or false, not `maybe`"],
    ["pack", ["--help=1"], "synd_pack: option --help takes no value"],
    ["card", ["Anastasia"], "card: <name>: expected a text from 1 to 5 characters long, not `Anastasia`"],
    ["card", ["Ann", "--tag", "a"], "card: --tag: expected a text at least 2 characters long, not `a`"],
    ["tool", [], "tool: a command is needed: add, move"],
    ["tool", ["ad"], "tool: unknown command `ad`; did you mean add?"],
    ["tool", ["--json", "add"], "tool: unknown option --json"],
    ["tool", ["add"], "tool add: missing arguments: <mode>, <files>"],
    ["tool", ["add", "slow", "a"], "tool add: <mode>: expected one of: Fast, Slow, not `slow`; did you mean Slow?"],
    ["tool", ["add", "Fast", "a", "--json", "--xml"], "tool add: options cannot be used together: --json, --xml"],
    ["tool", ["add", "Fast", "a", "--lvl", "10"], "tool add: --level: expected an integer from 1 to 9, not `10`"],
    ["tool", ["add", "Fast", "a", "-l", "abc"], "tool add: --level: expected an integer from 1 to 9, not `abc`"],
    ["tool", ["add", "Fast", "a", "--size", "256"], "tool add: --size: expected an integer from 0 to 255, not `256`"],
    ["tool", ["add", "Fast", "a", "--kind", "bog"], "tool add: --kind: expected one of: big, small, not `bog`; did you mean big?"],
    ["tool", ["move", "1"], "tool move: <to>: two coordinates separated by a comma are needed"],
    ["tool", ["move", "1,2", "6"], "tool move: <count>: expected an integer from 0 to 5, not `6`"],
  ])("%s %j", (name, args, message) => {
    const path = message.slice(0, message.indexOf(":"));
    expect(run(name, args)).toEqual({ exit: 2, stdout: "", stderr: `${message}\nHelp: ${path} --help\n` });
  });
});

describe("help and version: stdout, code 0, `run` is not executed", () => {
  test("the help of a program", () => {
    const stdout = `synd_pack 1.0

Usage: synd_pack [options] <input>

Arguments:
  <input>  Path to the input file

Options:
      --out <str>  Where to save the result (default: "out.synxb")
      --compress   Turn on compression
  -h, --help       Show this help
      --version    Show the version
`;
    for (const args of [["--help"], ["-h"], ["a", "--compress", "--help"]]) expect(run("pack", args)).toEqual({ exit: 0, stdout, stderr: "" });
  });

  test("the help of a program with commands", () => {
    expect(run("tool", ["--help"])).toEqual({
      exit: 0,
      stderr: "",
      stdout: `tool 2.1 — Files

Usage: tool [options] <command>

Commands:
  add   Add files
  move  Move

Options:
  -v, --verbose             Verbose
  -l, --level, --lvl <int>  Level (from 1 to 9; default: 3)
  -h, --help                Show this help
      --version             Show the version
`,
    });
  });

  test("the help of a command", () => {
    expect(run("tool", ["move", "-h"])).toEqual({
      exit: 0,
      stderr: "",
      stdout: `tool move — Move

Usage: tool move [options] <to> [count]

Arguments:
  <to>     Where to
  [count]  How many times (an integer from 0 to 5)

Options:
  -v, --verbose             Verbose
  -l, --level, --lvl <int>  Level (from 1 to 9; default: 3)
  -h, --help                Show this help
      --version             Show the version
`,
    });
  });

  test("version", () => {
    expect(run("pack", ["--version"])).toEqual({ exit: 0, stdout: "synd_pack 1.0\n", stderr: "" });
  });
});

describe("checks at build time", () => {
  const block = (...lines: string[]): string[] => script('cli "t" version "1"', ...lines.map((line) => `\t${line}`));
  const run = ["run", "\tpass"];
  const command = (name: string, ...lines: string[]): string[] => [`command "${name}" "x"`, ...lines.map((line) => `\t${line}`), "\trun", "\t\tpass"];

  // The first line of a block is the third one of the file.
  test.each([
    ["a name is repeated", ['arg a(int) "x"', 'flag a(int) 1 "x"', ...run], "E2001:4"],
    ["a short name is repeated", ['flag a(int) 1 "x" short "-o"', 'flag b(int) 1 "x" short "-o"', ...run], "E2001:4"],
    ["another name clashes with an option", ['flag a(int) 1 "x"', 'flag b(int) 1 "x" aliases ["--a"]', ...run], "E2001:4"],
    ["an option of a command clashes with a common one", ['flag a(bool) "x"', ...command("c", 'flag a(bool) "x"')], "E2001:5"],
    ["a command is repeated", [...command("c"), ...command("c")], "E2001:6"],
    ["--help is taken", ['flag help(bool) "x"', ...run], "E2001:3"],
    ["-h is taken", ['flag a(bool) "x" short "-h"', ...run], "E2001:3"],
    ["--version is taken", ['flag a(bool) "x" aliases ["--version"]', ...run], "E2001:3"],
    ["a required argument after an optional one", ['arg a(int) 1 "x"', 'arg b(int) "x"', ...run], "E7001:4"],
    ["an argument after a list", ['arg a(list<int>) "x"', 'arg b(int) "x"', ...run], "E7001:4"],
    ["an argument next to commands", ['arg a(int) "x"', ...command("c")], "E7001:3"],
    ["a value of the wrong type", ['flag a(int) "z" "x"', ...run], "E2101:3"],
    ["a value outside the bound", ['flag a(int)<1..5> 9 "x"', ...run], "E2201:3"],
    ["a list element outside the bound", ['flag a(list<int>)<1..5> [1, 9] "x"', ...run], "E2201:3"],
    ["no default value", ['flag a(int) "x"', ...run], "E7001:3"],
    ["no description", ["flag a(int) 5", ...run], "E7001:3"],
    ["a type cannot be read from a string", ['arg a(map<str, int>) "x"', ...run], "E2101:3"],
    ["a marker on an option", ['flag a(int)<1..5>:clamp 1 "x"', ...run], "E7001:3"],
    ["a short name without a dash", ['flag a(bool) "x" short "a"', ...run], "E7001:3"],
    ["an unknown option is excluded", ['flag a(bool) "x"', "exclusive a b", ...run], "E2001:4"],
    ["an argument is excluded", ['arg a(int) "x"', 'flag b(bool) "x"', "exclusive a b", ...run], "E7001:5"],
    ["a command without `run`", ['command "c" "x"', '\tflag b(bool) "x"'], "E7001:3"],
    ["a command inside a command", [...command("c", 'command "d" "x"')], "E7001:4"],
    ["no `run`", ['flag a(bool) "x"'], "E7001:2"],
    ["a foreign line", ["print 5", ...run], "E7001:3"],
  ])("%s", (_, lines, expected) => {
    expect(block(...lines)).toEqual([expected]);
  });

  test("the place of the block", () => {
    const cli = ['cli "t" version "1"', "\trun", "\t\tpass"];
    const inside = cli.map((line) => `\t${line}`);
    expect(script("x 5", ...cli)).toEqual(["E7001:2"]);
    expect(script("X:const 5", ...cli)).toEqual([]);
    expect(checkSource(["main", ...inside, ...inside, ""].join("\n")).diags.map(({ code, span }) => `${code}:${span.line}`)).toEqual(["E7001:5"]);
    expect(script("if true", ...inside)[0]).toBe("E7001:3");
  });

  test("an error in a block line does not hide errors in `run`", () => {
    expect(block('arg a(int) "x"', 'arg b(zzz) "x"', "run", "\tprint a.c", "\tprint b", "\tprint zz")).toEqual(["E2001:4", "E2001:6", "E2001:8"]);
  });

  test("an unread variable is a warning, once per block", () => {
    const warned = (...lines: string[]): string[] =>
      checkSource(["!script", 'cli "t" version "1"', ...lines.map((line) => `\t${line}`), ""].join("\n")).warnings.map(({ code, span }) => `${code}:${span.line}`);
    expect(warned('flag a(bool) "x"', ...command("c"), ...command("d"))).toEqual(["W2001:3"]);
    expect(warned('flag a(bool) "x"', ...command("c"), 'command "d" "x"', "\trun", "\t\tprint a")).toEqual([]);
  });
});
