import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Block, counterFile, readProfile, type Share, showProfile, toJson } from "../compiler/src/driver/profile.ts";
import { systems } from "../compiler/src/system.ts";
import { runInHiddenConsole } from "./hidden-console.ts";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { hasLinux, linuxPath, readLines, runScript } from "./wsl.ts";
import { buildExe, buildProfiled, command, compileProgram } from "./synd.ts";

const caseTimeoutMs = 60_000;
const ms = 1e6;

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-profile-"));
});
afterAll(() => removeFolder(dir));

type Report = { program: string; exitCode: number; isWhole: boolean; whole: Share | null; probeNs: number; blocks: Block[] };
type Run = { exit: number; stdout: string; stderr: string };

async function synd(cwd: string, ...args: string[]): Promise<Run> {
  const child = Bun.spawn([...command, ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}

function folderWith(source: string): string {
  const cwd = mkdtempSync(join(dir, "case-"));
  writeFileSync(join(cwd, "main.synd"), source);
  return cwd;
}

type Place = {
  run: (cwd: string) => Promise<Run>;
  // Leaves the report in out.json.
  profile: (cwd: string) => Promise<Run>;
};

const here: Place = {
  run: (cwd) => synd(cwd, "run", "main.synd"),
  profile: (cwd) => synd(cwd, "profile", "--json", "out.json", "main.synd"),
};

// `synd` itself does not run in WSL, so the program is built here and only that goes there. The counters are copied:
// memory cannot be shared with a file on a disk of Windows.
const system = systems["linux-x64"];

async function runInLinux(cwd: string, before = ""): Promise<Run> {
  const script = [
    'work=$(mktemp -d); cp -r "$1"/. "$work"; cd "$work"; chmod +x main.elf',
    "if [ -f profile.bin ]; then export SYNDROM_PROFILE=$work/profile.bin; fi",
    `${before} ./main.elf > "$1/stdout" 2> "$1/stderr" < /dev/null`,
    'echo $? > "$1/exit"',
    'if [ -f profile.bin ]; then cp profile.bin "$1"; fi',
    'cd /; rm -rf "$work"',
    "",
  ];
  writeFileSync(join(cwd, "run.sh"), script.join("\n"));
  await runScript(join(cwd, "run.sh"), linuxPath(cwd));
  return { exit: Number(readLines(join(cwd, "exit"))), stdout: readLines(join(cwd, "stdout")), stderr: readLines(join(cwd, "stderr")) };
}

async function profileInLinux(cwd: string, before?: string): Promise<Run> {
  const places = await buildProfiled(join(cwd, "main.synd"), join(cwd, "main.elf"), { system });
  writeFileSync(join(cwd, "profile.bin"), counterFile(places));
  const run = await runInLinux(cwd, before);
  const found = readProfile(readFileSync(join(cwd, "profile.bin")), places);
  if (!found) throw new Error(`there is no profile, code ${run.exit}: ${run.stderr}`);
  writeFileSync(join(cwd, "out.json"), toJson(found, { program: "main.synd", exitCode: run.exit }));
  return { ...run, stderr: `${run.stderr}\n${showProfile(found)}\n` };
}

const linux: Place = {
  run: async (cwd) => {
    await buildExe(join(cwd, "main.synd"), join(cwd, "main.elf"), { release: false, system });
    return runInLinux(cwd);
  },
  profile: (cwd) => profileInLinux(cwd),
};

const places: [string, Place][] = [["synd profile", here], ...(hasLinux ? [["the profile on Linux", linux] as [string, Place]] : [])];

function reportIn(cwd: string, run: Run): Run & { report: Report; block: (name: string) => Block } {
  if (!existsSync(join(cwd, "out.json"))) throw new Error(`there is no report, code ${run.exit}: ${run.stderr}`);
  const report = JSON.parse(readFileSync(join(cwd, "out.json"), "utf8")) as Report;
  const block = (name: string): Block => {
    const found = report.blocks.find((one) => one.name === name);
    if (!found) throw new Error(`there is no place ${name}`);
    return found;
  };
  return { ...run, report, block };
}

const nested = `fn:profile fib n(int) -> int
	if n < 2
		ret n
	ret (fib (n - 1)) + (fib (n - 2))

fn:profile names n(int) -> list<str>
	all(list<str>) []
	for i in 1..n
		all add "line {i}"
	ret all

fn:safe half n(int) -> int
	profile "halving"
		if n % 2 == 1
			fail "odd"
		ret n / 2

main
	profile "Shadow rendering"
		print (fib 10)
		profile "inside"
			x names 100
			print x.len
			sleep 30
	for i in 1..5
		print (half i or -1)
	for i in 1..9
		profile "lap"
			if i == 3
				break
	if 1 > 2
		profile "never"
			print "no"
	ret 7
`;

describe.each(places)("%s", (_, place) => {
  const profile = async (source: string): Promise<ReturnType<typeof reportIn>> => {
    const cwd = folderWith(source);
    return reportIn(cwd, await place.profile(cwd));
  };

  test(
    "the same program, an exact count, own time separated from nested",
    async () => {
      const { exit, stdout, stderr, report, block } = await profile(nested);
      expect(await place.run(folderWith(nested))).toMatchObject({ exit, stdout });
      expect(exit).toBe(7);
      expect(report).toMatchObject({ program: "main.synd", exitCode: 7, isWhole: true });
      const calls = Object.fromEntries(report.blocks.map((one) => [one.name, one.calls]));
      expect(calls).toEqual({ "Shadow rendering": 1, inside: 1, fib: 177, names: 1, halving: 5, lap: 3, never: 0 });
      expect(report.blocks.every((one) => one.unfinished === 0)).toBe(true);
      expect(block("names")).toMatchObject({ kind: "fn", file: expect.stringMatching(/main\.synd$/), line: 6 });

      const [outer, inner, fib, names] = [block("Shadow rendering"), block("inside"), block("fib"), block("names")];
      expect(inner.total.wallNs).toBeGreaterThan(29 * ms);
      expect(inner.total.cpuNs).toBeLessThan(inner.total.wallNs / 2);
      expect(outer.total.wallNs).toBeGreaterThanOrEqual(inner.total.wallNs + fib.total.wallNs);
      expect(outer.own.wallNs).toBeLessThanOrEqual(outer.total.wallNs - inner.total.wallNs - fib.total.wallNs);
      expect(inner.own.wallNs).toBeLessThanOrEqual(inner.total.wallNs - names.total.wallNs);
      // Calls of itself are counted once.
      expect(fib.total.wallNs).toBeLessThan(report.whole?.wallNs ?? 0);
      // The names, the list that grows, and nothing from the profiler.
      expect(names.total.allocs).toBeGreaterThanOrEqual(100);
      expect(names.total).toMatchObject({ allocs: names.own.allocs, bytes: names.own.bytes });
      expect(fib.total).toMatchObject({ allocs: 0, bytes: 0 });
      expect(outer.total.allocs).toBe(outer.own.allocs + inner.own.allocs + names.own.allocs);

      expect(fib.p50Ns).toBeGreaterThan(0);
      expect(fib.p95Ns).toBeGreaterThanOrEqual(fib.p50Ns ?? 0);
      expect(fib.maxNs).toBeGreaterThanOrEqual(fib.p95Ns ?? 0);
      expect(names).toMatchObject({ p50Ns: null, p95Ns: null });
      expect(block("never")).toMatchObject({ maxNs: null, total: { wallNs: 0, cpuNs: 0, allocs: 0, bytes: 0 } });

      expect(stderr).toMatch(/^\nprofile: \d.*, CPU .*, allocations .*, memory /);
      expect(stderr).toMatch(/^Shadow rendering +\S*main\.synd:19 +1 /m);
      expect(stderr).toMatch(/^never +\S*main\.synd:\d+ +0 +—/m);
    },
    caseTimeoutMs,
  );

  test(
    "a panic in a task: the unfinished is counted to the very end",
    async () => {
      const source = `main
	profile "outside"
		task
			profile "in a task"
				sleep 20
				fail "no disk"
		sleep 5000
`;
      const { exit, stderr, report, block } = await profile(source);
      expect(exit).toBe(101);
      expect(stderr).toStartWith("trap: task failed: no disk");
      expect(stderr).toContain("not finished when the program exited: outside — 1");
      expect(report.isWhole).toBe(true);
      expect(block("outside")).toMatchObject({ calls: 1, unfinished: 1, maxNs: null });
      expect(block("outside").total.wallNs).toBeGreaterThan(19 * ms);
      expect(block("outside").total.wallNs).toBeLessThanOrEqual(report.whole?.wallNs ?? 0);
      // The error had left the block before it became a panic.
      expect(block("in a task")).toMatchObject({ calls: 1, unfinished: 0 });
      expect(block("in a task").total.wallNs).toBeGreaterThan(19 * ms);
    },
    caseTimeoutMs,
  );

  test(
    "a stack overflow also ends with a report",
    async () => {
      const source = `fn:profile deep n(int) -> int
	ret (deep (n + 1)) + 1

main
	print (deep 1)
`;
      const { exit, block } = await profile(source);
      expect(exit).toBe(101);
      expect(block("deep").calls).toBeGreaterThan(1000);
      expect(block("deep").unfinished).toBe(block("deep").calls);
      expect(block("deep").total.wallNs).toBeGreaterThan(0);
    },
    caseTimeoutMs,
  );

  test(
    "threads and cancellation: every task has its own time",
    async () => {
      const source = `fn:profile spin n(int) -> int
	sum 0
	i 0
	while i < n
		sum = (sum + i * 7) % 1000003
		i += 1
	ret sum

fn:profile step -> int
	ret 1

fn many -> int
	sum spin 20000000
	for _i in 1..500
		sum += step
	ret sum

fn wait_long
	profile "waiting"
		sleep 60000

main
	profile "we wait"
		a task:parallel many
		b task:parallel many
		c task:parallel many
		drop (await a)
		drop (await b)
		drop (await c)
	job task wait_long
	print (await job timeout 30).is_err
`;
      const { exit, stdout, block } = await profile(source);
      expect([exit, stdout]).toEqual([0, "true\n"]);
      expect(block("step")).toMatchObject({ calls: 1500, unfinished: 0 });
      expect(block("spin")).toMatchObject({ calls: 3, unfinished: 0 });
      // The waiting task has spent nothing of what the others have.
      expect(block("we wait").total.cpuNs).toBeLessThan(block("spin").total.cpuNs / 3);
      expect(block("spin").total.cpuNs).toBeGreaterThan(5 * ms);
      expect(block("waiting")).toMatchObject({ calls: 1, unfinished: 0 });
      expect(block("waiting").total.wallNs).toBeGreaterThan(29 * ms);
      expect(block("waiting").total.wallNs).toBeLessThan(5000 * ms);
      expect(block("waiting").total.cpuNs).toBeLessThan(5 * ms);
    },
    caseTimeoutMs,
  );

  test(
    "the work on a helper thread goes to whoever waits for it",
    async () => {
      const source = `use std/fs

main
	profile "folders"
		task
			sleep 1
		all fs.walk:safe "tree" or []
		print all.len
`;
      const cwd = folderWith(source);
      for (const name of ["a", "b", "c"]) await Bun.write(join(cwd, "tree", name, "x.txt"), name);
      const { stdout, block } = reportIn(cwd, await place.profile(cwd));
      expect(stdout).toBe("6\n");
      expect(block("folders").total.allocs).toBeGreaterThan(12);
    },
    caseTimeoutMs,
  );
});

test.skipIf(!hasLinux)(
  "a signal on Linux stops the program, and the report remains",
  async () => {
    const source = `fn busy
	loop
		profile "step"
			sleep 10

main
	print (env "SYNDROM_PROFILE").is_none
	profile "forever"
		a task busy
		b task:parallel busy
		drop (await a)
		drop (await b)
`;
    for (const [signal, exit] of [["INT", 130], ["TERM", 143]] as const) {
      const cwd = folderWith(source);
      const run = await profileInLinux(cwd, `timeout --preserve-status -s ${signal} 0.5`);
      const { report, block } = reportIn(cwd, run);
      expect([run.exit, run.stdout, report.isWhole]).toEqual([exit, "true\n", true]);
      expect(block("forever")).toMatchObject({ calls: 1, unfinished: 1 });
      expect(block("forever").total.wallNs).toBeGreaterThan(300 * ms);
      expect(block("step").calls).toBeGreaterThan(20);
      expect(block("step").unfinished).toBe(2);
    }
  },
  caseTimeoutMs,
);

describe("synd profile: the program and the terminal", () => {
  test(
    "arguments after the file go to the program, and --json may come after it too",
    async () => {
      const cwd = folderWith("main\n\tfor one in args\n\t\tprint one\n\tprint (env \"SYNDROM_PROFILE\").is_none\n");
      const run = await synd(cwd, "profile", "main.synd", "--json", "out.json", "a", "--b", "--json", "c");
      expect(run).toMatchObject({ exit: 0, stdout: "a\n--b\n--json\nc\ntrue\n" });
      expect(run.stderr).toContain('the program has neither `profile "name"` blocks nor `fn:profile` functions');
      expect(readdirSync(cwd).sort()).toEqual(["main.synd", "out.json"]);
      expect(await synd(cwd, "profile", "main.synd", "--", "--json", "x")).toMatchObject({ exit: 0, stdout: "--json\nx\ntrue\n" });
    },
    caseTimeoutMs,
  );

  test.skipIf(!isWindows)(
    "Ctrl+C stops the program, and the report remains",
    async () => {
      const cwd = folderWith('main\n\tprint "ready"\n\tprofile "forever"\n\t\tloop\n\t\t\tprofile "step"\n\t\t\t\tsleep 10\n');
      const run = await runInHiddenConsole({ cmd: [...command, "profile", "main.synd"], cwd, ctrlCAt: { text: "ready" } });
      expect(run.stdout).toBe("ready\n");
      expect(run.stderr).toMatch(/^forever +main\.synd:3 +1 +\d/m);
      expect(run.stderr).toContain("forever — 1");
    },
    caseTimeoutMs,
  );

  test("an ordinary build keeps nothing of the profiler", () => {
    const cwd = folderWith(nested);
    const ll = compileProgram(join(cwd, "main.synd"));
    expect(ll).toContain("@syn_main");
    expect(ll).not.toMatch(/syn_note|syn_profile|_profile_|_Probe|QueryThreadCycleTime|pthread_getcpuclockid/);
    expect(compileProgram(join(cwd, "main.synd"), { system })).not.toMatch(/syn_note|syn_profile|_profile_|_Probe|pthread_getcpuclockid/);
  });
});
