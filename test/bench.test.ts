// `bench` blocks and `synd bench`. With SYND_SELF the compiler in `self/` has to say and do the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 120_000;
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", command], ...(self === undefined ? [] : [["syndrom", [self]] as [string, string[]]])];

let dir = "";

const program = `fn fib n(int) -> int
	if n < 2
		ret n
	ret (fib (n - 1)) + (fib (n - 2))

main
	bench 5
	print (fib 10)

fn bench n(int)
	print "a function named bench {n}"

bench "fib 20"
	fib 20

bench "gives a text"
	("ab").repeat 100

bench "prints"
	print "noise"

test "fib"
	assert (fib 10) == 55
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-bench-"));
  writeFileSync(join(dir, "main.synd"), program);
  mkdirSync(join(dir, "project", "src"), { recursive: true });
  writeFileSync(join(dir, "project", "project.synx"), "project\n  name shop\n  version 1.0.0\n  language \"1.0\"\n");
  writeFileSync(join(dir, "project", "src", "main.synd"), "main\n\tpass\n");
  writeFileSync(join(dir, "project", "src", "apart.synd"), 'bench "nobody uses this file"\n\tsleep 20\n');
});
afterAll(() => removeFolder(dir));

function synd(compiler: string[], args: string[], cwd = dir): { exit: number | null; stdout: string; stderr: string } {
  const run = Bun.spawnSync([...compiler, ...args], { cwd });
  return { exit: run.exitCode, stdout: run.stdout.toString("utf8").replaceAll("\r\n", "\n"), stderr: run.stderr.toString("utf8").replaceAll("\r\n", "\n") };
}

// The name, the time of a pass, how far the samples lie from it and the passes in a second.
const line = (name: string): string => `${name} +\\d+(\\.\\d+)? (ns|µs|ms|s)  ±\\d+\\.\\d%  \\d[\\d ]*/s`;

for (const [name, compiler] of compilers) {
  test(
    `${name}: a line for every bench, in the order of the file`,
    () => {
      const run = synd(compiler, ["bench", "main.synd"]);
      expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(run.stdout).toMatch(new RegExp(`^${line("fib 20")}\\n${line("gives a text")}\\n${line("prints")}\\n$`));
      // The names are lined up: the times begin in one column.
      const columns = run.stdout.trimEnd().split("\n").map((one) => one.search(/\d+(\.\d+)? (ns|µs|ms|s) /));
      expect(new Set(columns)).toEqual(new Set(["gives a text".length + 2]));
      // Twenty thousand calls cannot take less: the work of the body has not been taken away.
      expect(run.stdout.split("\n")[0]).toMatch(/ (µs|ms) /);
    },
    caseTimeoutMs,
  );

  test(
    `${name}: --filter, and benches stay out of tests and of the program`,
    () => {
      expect(synd(compiler, ["bench", "main.synd", "--filter", "FIB"]).stdout).toMatch(new RegExp(`^${line("fib 20")}\\n$`));
      expect(synd(compiler, ["bench", "main.synd", "--filter", "zzz"])).toEqual({ exit: 1, stdout: "there are no benches with `zzz` in their name\n", stderr: "" });
      expect(synd(compiler, ["test", "main.synd"]).stdout).toMatch(/^ok {3}fib \(\d+ ms\)\n\npassed: 1, failed: 0\n$/);
      expect(synd(compiler, ["run", "main.synd"])).toEqual({ exit: 0, stdout: "a function named bench 5\n55\n", stderr: "" });
    },
    caseTimeoutMs,
  );

  test(
    `${name}: the files of a project that nothing uses have benches too`,
    () => {
      const run = synd(compiler, ["bench"], join(dir, "project"));
      expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(run.stdout).toMatch(new RegExp(`^${line("nobody uses this file")}\\n$`));
    },
    caseTimeoutMs,
  );

  test(
    `${name}: a bench that falls, one with values, and one with a mistake`,
    () => {
      writeFileSync(join(dir, "falls.synd"), 'bench "falls"\n\tassert 1 + 1 == 3\n\nbench "goes on"\n\tsleep 20\n');
      const falls = synd(compiler, ["bench", "falls.synd"]);
      expect(falls.exit).toBe(1);
      expect(falls.stdout).toMatch(new RegExp(`^FAIL falls\\n {5}falls\\.synd:1\\n {5}trap: assertion failed: 2 == 3[^]*\\n${line("goes on")}\\n$`));
      writeFileSync(join(dir, "values.synd"), 'bench "values" n(int)\n\tpass\n');
      expect(synd(compiler, ["check", "values.synd"]).stderr).toContain("a `bench` takes no values: write them in its body");
      writeFileSync(join(dir, "wrong.synd"), 'main\n\tpass\n\nbench "wrong"\n\tprint nothing_here\n');
      for (const kind of ["check", "run", "build", "bench"]) expect(synd(compiler, [kind, "wrong.synd"]).stderr).toStartWith("wrong.synd:5:8: error[");
    },
    caseTimeoutMs,
  );

  test(
    `${name}: fmt keeps a blank line around a bench`,
    () => {
      writeFileSync(join(dir, "tight.synd"), 'main\n\tpass\nbench "a"\n\tpass\n');
      expect(synd(compiler, ["fmt", "tight.synd"]).exit).toBe(0);
      expect(synd(compiler, ["fmt", "--check", "tight.synd"]).exit).toBe(0);
      expect(readFileSync(join(dir, "tight.synd"), "utf8")).toBe('main\n\tpass\n\nbench "a"\n\tpass\n');
    },
    caseTimeoutMs,
  );
}
