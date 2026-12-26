// `synd test --coverage`. With SYND_SELF the compiler in `self/` has to say and do the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 120_000;
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", command], ...(self === undefined ? [] : [["syndrom", [self]] as [string, string[]]])];

let dir = "";

const price = `fn:pub total count(int) -> int
	if count < 0
		print "bad"
		ret 0
	sum 0
	for at in 0..(count - 1)
		sum += at
	ret sum

fn never
	print "never"

fn twice x(int) -> int
	if x > 0
		ret x * 2
	ret 0

test "total"
	assert (total 4) == 6
	assert (twice 1) == 2

test "falls"
	x total 1
	assert x == 9
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-cover-"));
  mkdirSync(join(dir, "project", "src"), { recursive: true });
  mkdirSync(join(dir, "other", "src"), { recursive: true });
  writeFileSync(join(dir, "project", "project.synx"), 'project\n  name shop\n  version 1.0.0\n  language "1.0"\ndeps\n  other path:../other\n');
  writeFileSync(join(dir, "other", "project.synx"), 'project\n  name other\n  version 1.0.0\n  language "1.0"\n');
  writeFileSync(join(dir, "other", "src", "main.synd"), "fn:pub one -> int\n\tret 1\n");
  writeFileSync(join(dir, "project", "src", "main.synd"), "use src/price\nuse pkg/other\n\nmain\n\tprint (price.total (other.one))\n");
  writeFileSync(join(dir, "project", "src", "price.synd"), price);
  writeFileSync(join(dir, "full.synd"), 'fn one -> int\n\tret 1\n\ntest "one"\n\tassert (one) == 1\n');
});
afterAll(() => removeFolder(dir));

function synd(compiler: string[], args: string[], cwd: string): { exit: number | null; stdout: string; stderr: string } {
  const run = Bun.spawnSync([...compiler, ...args], { cwd });
  return { exit: run.exitCode, stdout: run.stdout.toString("utf8").replaceAll("\r\n", "\n"), stderr: run.stderr.toString("utf8").replaceAll("\r\n", "\n") };
}

// The library and the package are not counted, nor the lines of the tests themselves.
const report = `coverage:
  src/main.synd     0.0%  0 of 1 lines, not run: 5
  src/price.synd   63.6%  7 of 11 lines, not run: 3-4, 11, 16
`;


for (const [name, compiler] of compilers) {
  test(
    `${name}: the share of every file and the lines that have not run`,
    () => {
      const project = join(dir, "project");
      const plain = synd(compiler, ["test"], project);
      const run = synd(compiler, ["test", "--coverage"], project);
      expect(plain.stdout).not.toContain("coverage");
      expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 1, stderr: "" });
      expect(run.stdout).toContain("passed: 1, failed: 1\n\n");
      expect(run.stdout.slice(run.stdout.indexOf("coverage:"))).toBe(report);
      expect(existsSync(join(project, "out", "coverage.lcov"))).toBe(false);
    },
    caseTimeoutMs,
  );

  test(
    `${name}: --coverage=lcov writes the lines, and every line run is 100.0%`,
    () => {
      const run = synd(compiler, ["test", "--coverage=lcov", "full.synd"], dir);
      expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(run.stdout).toEndWith("coverage:\n  full.synd  100.0%  1 of 1 lines\nwritten to out/coverage.lcov\n");
      expect(readFileSync(join(dir, "out", "coverage.lcov"), "utf8")).toBe("SF:full.synd\nDA:2,1\nLF:1\nLH:1\nend_of_record\n");
      expect(synd(compiler, ["test", "--coverage=html", "full.synd"], dir).stderr).toContain("`synd test` has no flag `--coverage=html`");
    },
    caseTimeoutMs,
  );
}
