// Runs the test files side by side, each in a process of its own: `bun run test [part of a name …]`.
// SYNDROM_TEST_SHARD=2/8 runs one share of eight, SYNDROM_TEST_TIMEOUT is the limit in ms of a test that names none.
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const wanted = process.argv.slice(2);
// These are about Windows itself: its console, its sound, its linker.
const onlyWindows = new Set(["audio.test.ts", "build.test.ts", "console.test.ts", "interpreter.test.ts", "run-exe.test.ts"]);
// In one order on every machine: Linux gives the names in any, and then the shares overlap and some files are in none.
const files = readdirSync(join(root, "test"))
  .toSorted()
  .filter((file) => file.endsWith(".test.ts") && (process.platform === "win32" || !onlyWindows.has(file)))
  .filter((file) => wanted.length === 0 || wanted.some((part) => file.includes(part)));
if (files.length === 0) {
  console.error(`there are no tests named ${wanted.join(", ")}`);
  process.exit(1);
}

// Every file starts compilers of its own, so half of the processors is enough to keep the machine usable.
const workers = Number(process.env.SYNDROM_TEST_WORKERS) || Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
let passed = 0;
let failed = 0;

// The longest files go first, in several processes that share the programs in them.
const partsOf: Record<string, number> = { "conformance.test.ts": 4, "std-modules.test.ts": 2 };
type Job = { file: string; part: string };

// The compiler in self/, which several files of tests need: built once, while the other files are at work.
const self = join(root, "out", "self", "test", process.platform === "win32" ? "synd.exe" : "synd");
let selfBuilt: Promise<Record<string, string>> | undefined;

async function buildSelf(): Promise<Record<string, string>> {
  const child = Bun.spawn([process.execPath, "compiler/src/cli.ts", "build", "self/main.synd", "--release", "--out", self], { cwd: root, stdout: "inherit", stderr: "inherit" });
  if ((await child.exited) !== 0) throw new Error("self/main.synd did not build");
  return { SYND_SELF: self };
}

async function run(job: Job): Promise<void> {
  const { file, part } = job;
  const isSelf = file.startsWith("self") || process.env.SYNDROM_SELF !== undefined;
  const more = isSelf ? await (selfBuilt ??= buildSelf()) : {};
  const from = performance.now();
  const child = Bun.spawn([process.execPath, "test", "--max-concurrency", "4", "--timeout", process.env.SYNDROM_TEST_TIMEOUT ?? "5000", `./test/${file}`], {
    cwd: root,
    env: { ...process.env, SYND_HOME: join(root, "out", "home"), ...more, SYNDROM_TEST_PART: part, SYNDROM_GPU: "warp" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const text = `${stdout}\n${stderr}`;
  const count = (what: string): number => Number(new RegExp(`^ *(\\d+) ${what}$`, "m").exec(text)?.[1] ?? 0);
  passed += count("pass");
  const lost = Math.max(count("fail"), code === 0 ? 0 : 1);
  failed += lost;
  console.log(`${lost === 0 ? "ok  " : "FAIL"} ${file} ${count("pass")} (${((performance.now() - from) / 1000).toFixed(1)} s)`);
  if (lost > 0) console.log(text.replace(/^\(pass\).*\n/gm, "").trim());
}

const jobs = files.map((file) => ({ file, count: partsOf[file] ?? 1 })).toSorted((a, b) => b.count - a.count);
const all = jobs.flatMap(({ file, count }): Job[] => Array.from({ length: count }, (_, at) => ({ file, part: `${at}/${count}` })));

// Only the last two shares get the tests that need the compiler in self/, so only they build it.
function shareOf([number = 1, count = 1]: number[]): Job[] {
  if (count < 4) return all.filter((_, at) => at % count === number - 1);
  const isSelf = ({ file }: Job): boolean => file.startsWith("self");
  const own = number > count - 2;
  const [step, turn] = own ? [2, number - (count - 1)] : [count - 2, number - 1];
  return all.filter((job) => isSelf(job) === own).filter((_, at) => at % step === turn);
}

const queue = shareOf((process.env.SYNDROM_TEST_SHARD ?? "1/1").split("/").map(Number));
const worker = async (): Promise<void> => {
  for (let job = queue.shift(); job; job = queue.shift()) await run(job);
};
await Promise.all(Array.from({ length: workers }, worker));
console.log(`${passed} pass, ${failed} fail`);
process.exit(failed > 0 ? 1 : 0);
