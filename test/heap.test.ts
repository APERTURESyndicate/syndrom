// The example programs on a heap that watches them: nothing is lost, given back twice, or read after its end.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { link } from "../compiler/src/driver/build.ts";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { hostSystem, systems, type System } from "../compiler/src/system.ts";
import { worksHere } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { watchHeap } from "./watched-heap.ts";
import { hasLinux, linuxPath } from "./wsl.ts";

const root = join(import.meta.dir, "..");
const folder = mkdtempSync(join(tmpdir(), "synd-heap-"));
afterAll(() => removeFolder(folder));

type Run = { exit: number; stdout: string; stderr: string };

async function start(command: string[]): Promise<Run> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout: stdout.replaceAll("\r\n", "\n"), stderr: stderr.replaceAll("\r\n", "\n") };
}

async function build(file: string, exe: string, system: System): Promise<void> {
  const output = compileProgram(file, undefined, { system });
  await link({ ...output, ll: watchHeap(output.ll) }, exe, { release: false, system });
}

async function run(file: string, exe: string): Promise<Run> {
  await build(file, exe, hostSystem);
  try {
    return await start([exe]);
  } catch (error) {
    // An antivirus takes some fresh programs for a virus: it refuses to start them and removes them a little later. The
    // same check then goes on Linux.
    if (existsSync(exe) && (error as NodeJS.ErrnoException).code !== "EUNKNOWN") throw error;
    console.warn(`${file}: the antivirus removed the program${hasLinux ? ", it has been checked on Linux" : ""}`);
    if (!hasLinux) throw error;
    const other = exe.replace(/\.exe$/, "");
    await build(file, other, systems["linux-x64"]);
    return await start(["wsl.exe", "--", linuxPath(other)]);
  }
}

const leftOf = (stderr: string): number => Number(/^blocks left (\d+)$/m.exec(stderr)?.[1] ?? 0);

// The threads of the tasks, the read translations and the tree of a window live as long as the program.
const keeps = /\b(task|every|mutex|chan|atomic|select|i18n|ui|sql)\b/;

test("the examples lose nothing and do not touch foreign memory", async () => {
  const files = readdirSync(join(root, "conformance/run")).filter((name) => name.endsWith(".synd") && worksHere(readFileSync(join(root, "conformance/run", name), "utf8")));
  const wrong: string[] = [];
  let next = 0;
  const worker = async (id: number): Promise<void> => {
    for (let name = files[next++]; name; name = files[next++]) {
      const file = `conformance/run/${name}`;
      const [exit = "", ...lines] = readFileSync(join(root, file.replace(/synd$/, "expect")), "utf8").replaceAll("\r\n", "\n").split("\n");
      const got = await run(file, join(folder, `${id}.exe`));
      const isKept = got.exit === 101 && leftOf(got.stderr) > 0 && keeps.test(readFileSync(join(root, file), "utf8"));
      const wanted = lines.filter((line) => !line.startsWith("stderr: ")).join("\n");
      // The number of the blocks takes the place of the program's own exit code.
      if ((!isKept && `exit ${got.exit}` !== exit) || got.stdout !== wanted) wrong.push(`${file}: ${got.exit} ${got.stderr.slice(-200)}\n${got.stdout.slice(-400)}`);
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker));
  expect(wrong).toEqual([]);
}, 300_000);

// What stays with the scheduler does not depend on how many tasks there have been.
test("tasks and channels do not pile up memory", async () => {
  const program = (count: number): string => `fn work number(int) -> str
	ret "{number}"

fn feed line(chan<str>)
	for at in 1..${count}
		line send:safe "x{at}" or unit
	line close

main
	total 0
	for at in 1..${count}
		job task work at
		total += (await job or "").len
		task
			drop at
	line chan<str> 4
	job task feed line
	for one in line
		total += one.len
	await job or unit
	drop total
`;
  const left: number[] = [];
  for (const count of [10, 2000]) {
    const file = join(folder, `tasks${count}.synd`);
    writeFileSync(file, program(count));
    left.push(leftOf((await run(file, join(folder, "tasks.exe"))).stderr));
  }
  expect(left[0]).toBeGreaterThan(0);
  expect(left[1]).toBeLessThanOrEqual((left[0] ?? 0) + 4);
}, 120_000);

// Every function that a trap has cut short has released what it had, in the tasks of the request too.
test("requests that trap do not pile up memory", async () => {
  const program = (count: number): string => `use std/net

fn divide a(int) b(int) -> int
	text "words {a}"
	ret a / b + text.len

fn number req(net.Request) -> int
	ret (req.params get_clone "n" or "0").to_int or 0

fn serve mine(shared<mutex<int>>):own
	server 27851
		route get "/plain/{{n}}" req
			kept(map<str, list<str>>)
			kept set "a" ["b", "c"]
			ret "{kept.len}{divide 1 (number req)}"
		route get "/lock/{{n}}" req
			held mine lock
			held += divide 1 (number req)
			ret "x"
		route get "/task/{{n}}" req
			n number req
			task
				sleep 60000
			broken task divide 1 n
			ret "{await broken or -1}"
		route get "/parallel/{{n}}" req
			n number req
			broken task:parallel divide 1 n
			ret "{await broken or -1}"
		route get "/map/{{n}}" req
			n number req
			names ["a", "bb", "ccc"]
			ret (names | map fn x(str) => "{x}{10 / (x.len - 2 + n)}") join ","
		route get "/filter/{{n}}" req
			n number req
			names ["a", "xx", "bb", "ccc"]
			kept names:own filter fn x(str):ref => x != "xx" and 10 / (x.len - 3 + n) < 0
			ret kept join ","
		route get "/sort/{{n}}" req
			n number req
			names ["ccc", "a", "bb"]
			names sort_by fn x(str):ref => 10 / (x.len - 2 + n)
			ret names join ","

main
	total shared (mutex 0)
	mine total clone
	job task serve mine:own
	sleep 100
	bad 0
	for _ in 1..${count}
		for path in ["plain", "lock", "task", "parallel", "map", "filter", "sort"]
			match net.get:safe "http://127.0.0.1:27851/{path}/0"
				ok got
					if got.status == 500
						bad += 1
				err wrong -> print "{path}: {wrong}"
	print bad
	drop job
`;
  const left: number[] = [];
  for (const count of [3, 240]) {
    const file = join(folder, `traps${count}.synd`);
    writeFileSync(file, program(count));
    const got = await run(file, join(folder, "traps.exe"));
    expect(got.stdout).toBe(`${count * 7}\n`);
    left.push(leftOf(got.stderr));
  }
  expect(left[0]).toBeGreaterThan(0);
  // Every thread more in the pool has a few blocks, and a busy computer starts more of them: up to forty blocks. One block
  // lost by one kind of these requests would make 237.
  expect(left[1]).toBeLessThanOrEqual((left[0] ?? 0) + 120);
}, 120_000);
