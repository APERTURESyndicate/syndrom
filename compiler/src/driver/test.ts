import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { hostSystem } from "../system.ts";
import { link } from "./build.ts";
import { compileTests, type Warn } from "./compile.ts";
import { Coverage } from "./coverage.ts";
import type { Site } from "./load.ts";

export type TestResult = { title: string; file: string; line: number; isOk: boolean; ms: number; output: string };

// With `isBench` the `bench` blocks are run instead of the tests, and the output of one that has passed is what it has
// measured.
export type TestOptions = Site & { filter?: string; seed?: number; isBench?: boolean; coverage?: Coverage; release: boolean; warn?: Warn; onResult: (result: TestResult) => void; onBenches?: (titles: string[]) => void };

export const isWanted = (title: string, filter: string | undefined): boolean => !filter || title.toLowerCase().includes(filter.toLowerCase());

const hangMs = 60_000;

// Runs the tests of the file and of the modules it uses. Each has a process of its own: a trap ends only that test,
// and what one test does to its memory another never sees. `known` keeps the tests of shared modules from running twice.
export async function runTests(file: string, options: TestOptions, known: Set<string> = new Set()): Promise<TestResult[]> {
  const { output, tests, coverPlaces } = compileTests(file, { ...options, isTraced: !options.release, isCovered: options.coverage !== undefined });
  // A file whose tests have all been run before, or that has none, has lines all the same.
  options.coverage?.add(coverPlaces);
  const wanted = tests.flatMap((test, at) => {
    const place = `${test.span.file}:${test.span.line}`;
    if (test.isBench !== (options.isBench ?? false) || known.has(place) || !isWanted(test.title, options.filter)) return [];
    known.add(place);
    return [{ ...test, at }];
  });
  if (wanted.length === 0) return [];
  options.onBenches?.(wanted.map((test) => test.title));
  const dir = await mkdtemp(join(tmpdir(), "syndrom-test-"));
  try {
    const system = options.system ?? hostSystem;
    const exe = join(dir, `tests${system.exe}`);
    await link(output, exe, { release: options.release, workDir: dir, system });
    const marks = coverPlaces.length > 0 ? join(dir, "coverage") : undefined;
    if (marks) await writeFile(marks, Coverage.marks(coverPlaces));
    const results: TestResult[] = [];
    const queue = wanted.map((test, order) => ({ test, order }));
    const finished: (TestResult | undefined)[] = wanted.map(() => undefined);
    let shown = 0;
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { test, order } = next;
        const cwd = test.isIsolated ? join(dir, `test-${test.at}`) : (options.root ?? process.cwd());
        if (test.isIsolated) await mkdir(cwd);
        const run = await runOne(exe, test.at, cwd, test.isBench, options.seed, marks);
        finished[order] = { title: test.title, file: test.span.file, line: test.span.line, ...run };
        // The results are shown in the order of the file, whichever test ends first.
        for (let result = finished[shown]; result; result = finished[++shown]) {
          results.push(result);
          options.onResult(result);
        }
      }
    };
    // Benches that run beside one another would measure one another.
    const most = options.isBench ? 1 : Math.max(1, Math.min(8, availableParallelism() >> 1));
    await Promise.all(Array.from({ length: most }, worker));
    if (marks) options.coverage?.add(coverPlaces, await readFile(marks));
    return results;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const trySign = "\x1e";
const afterSign = (text: string): string => text.slice(text.lastIndexOf(trySign) + 1);

// A test that makes its own values says each time which ones: only the last matter, with what has been printed since.
function lastTry(stderr: string): [string, string] {
  if (!stderr.includes(trySign)) return ["", stderr];
  const own = afterSign(stderr);
  const end = own.indexOf("\n");
  return [`with ${own.slice(0, end)}`, own.slice(end + 1)];
}

async function runOne(exe: string, at: number, cwd: string, isBench: boolean, seed?: number, marks?: string): Promise<{ isOk: boolean; ms: number; output: string }> {
  const env = { ...process.env, SYNDROM_TEST: `${at}`, ...(seed !== undefined && { SYNDROM_SEED: `${seed}` }), ...(marks !== undefined && { SYNDROM_PROFILE: marks }) };
  const from = performance.now();
  // A bench prints in every pass, millions of times: nobody keeps that.
  const child = Bun.spawn([exe], { cwd, env, stdin: "ignore", stdout: isBench ? "ignore" : "pipe", stderr: "pipe" });
  let isHung = false;
  const timer = setTimeout(() => {
    isHung = true;
    child.kill();
  }, hangMs);
  const [stdout, stderr, code] = await Promise.all([
    child.stdout ? new Response(child.stdout).text() : "",
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  if (isBench && code === 0 && !isHung) return { isOk: true, ms: performance.now() - from, output: afterSign(stderr).trim() };
  const [values, errors] = lastTry(stderr);
  const output = [values, afterSign(stdout), errors, isHung ? `stopped: ran longer than ${hangMs / 1000} s` : ""].map((text) => text.trimEnd()).filter(Boolean);
  return { isOk: code === 0 && !isHung, ms: performance.now() - from, output: output.join("\n") };
}
