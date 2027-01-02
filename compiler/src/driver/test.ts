import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { hostSystem } from "../system.ts";
import { link } from "./build.ts";
import { compileTests, type Warn } from "./compile.ts";
import { Passed } from "./changed.ts";
import { Coverage } from "./coverage.ts";
import type { Site } from "./load.ts";
import { aboutFirst, aboutOrder, afterSign, placeOf, Search, trySign, type Ended } from "./smaller.ts";

export type TestResult = { title: string; file: string; line: number; isOk: boolean; ms: number; output: string };

// With `isBench` the `bench` blocks are run instead of the tests, and the output of one that has passed is what it has
// measured.
export type TestOptions = Site & { filter?: string; seed?: number; isBench?: boolean; coverage?: Coverage; isChanged?: boolean; onUnchanged?: (count: number) => void; release: boolean; warn?: Warn; onResult: (result: TestResult) => void; onBenches?: (titles: string[]) => void };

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
  // With `--coverage` the text counts the lines as well, so it is another program.
  const isKept = !options.isBench && options.coverage === undefined;
  const passed = isKept ? new Passed(file, output.ll, tests.map((test) => ({ title: test.title, file: test.span.file, isTried: test.isTried })), options.system ?? hostSystem, options.release, options.seed) : undefined;
  const chosen = options.isChanged ? wanted.filter(({ at }) => !passed?.has(at)) : wanted;
  options.onUnchanged?.(wanted.length - chosen.length);
  if (chosen.length === 0) {
    passed?.save();
    return [];
  }
  options.onBenches?.(chosen.map((test) => test.title));
  const dir = await mkdtemp(join(tmpdir(), "syndrom-test-"));
  try {
    const system = options.system ?? hostSystem;
    const exe = join(dir, `tests${system.exe}`);
    await link(output, exe, { release: options.release, workDir: dir, system });
    const marks = coverPlaces.length > 0 ? join(dir, "coverage") : undefined;
    if (marks) await writeFile(marks, Coverage.marks(coverPlaces));
    const results: TestResult[] = [];
    const queue = chosen.map((test, order) => ({ test, order }));
    const finished: (TestResult | undefined)[] = chosen.map(() => undefined);
    let shown = 0;
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { test, order } = next;
        let folders = 0;
        const fresh = async (): Promise<string> => {
          if (!test.isIsolated) return options.root ?? process.cwd();
          const folder = join(dir, `test-${test.at}-${folders++}`);
          await mkdir(folder);
          return folder;
        };
        const run = await runOne({ exe, at: test.at, cwd: await fresh(), isBench: test.isBench, seed: options.seed, marks }, fresh);
        passed?.hear(test.at, run.isOk);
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
    passed?.save();
    return results;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// A test that makes its own values says each time which ones and in which try: only the last matter, with what has been
// printed since.
function lastTry(stderr: string): { turn?: string; values: string; errors: string } {
  if (!stderr.includes(trySign)) return { values: "", errors: stderr };
  const own = afterSign(stderr);
  const end = own.indexOf("\n");
  const space = own.indexOf(" ");
  return { turn: own.slice(0, space), values: own.slice(space + 1, end), errors: own.slice(end + 1) };
}

type Way = { exe: string; at: number; cwd: string; isBench: boolean; seed?: number; marks?: string };
type Answer = Ended & { stdout: string; ms: number };

async function start({ exe, at, cwd, isBench, seed, marks }: Way, most: number, smaller?: string): Promise<Answer> {
  const env = {
    ...process.env,
    SYNDROM_TEST: `${at}`,
    ...(seed !== undefined && { SYNDROM_SEED: `${seed}` }),
    ...(marks !== undefined && { SYNDROM_PROFILE: marks }),
    ...(smaller !== undefined && { SYNDROM_SMALLER: smaller }),
  };
  const from = performance.now();
  // A bench prints in every pass, millions of times, and a search in every try: nobody keeps that.
  const isQuiet = isBench || (smaller?.includes(":") ?? false);
  const child = Bun.spawn([exe], { cwd, env, stdin: "ignore", stdout: isQuiet ? "ignore" : "pipe", stderr: "pipe" });
  let isHung = false;
  const timer = setTimeout(() => {
    isHung = true;
    child.kill();
  }, most);
  const [stdout, stderr, code] = await Promise.all([
    child.stdout ? new Response(child.stdout).text() : "",
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { code, isHung, stdout, stderr, ms: performance.now() - from };
}

// `fresh` gives the folder for one more process of the test.
async function runOne(way: Way, fresh: () => Promise<string>): Promise<{ isOk: boolean; ms: number; output: string }> {
  const first = await start(way, hangMs);
  const { ms } = first;
  const isOk = first.code === 0 && !first.isHung;
  if (way.isBench && isOk) return { isOk, ms, output: afterSign(first.stderr).trim() };
  const { turn, values } = lastTry(first.stderr);
  const small = isOk || first.isHung || turn === undefined || !values ? undefined : await findSmaller({ ...way, marks: undefined }, first, turn, fresh);
  const shown = small ?? first;
  const last = lastTry(shown.stderr);
  const said = [afterSign(shown.stdout), last.errors, first.isHung ? `stopped: ran longer than ${hangMs / 1000} s` : ""].map((text) => text.trimEnd()).filter(Boolean);
  if (!isOk && !values && Number(turn) > 0) said.unshift(aboutOrder(turn ?? "", way.seed ?? 0));
  if (small) said.unshift(aboutFirst(values, turn ?? "", way.seed ?? 0));
  // The values of a test that has passed and printed nothing interest nobody.
  if (last.values && (!isOk || said.length > 0)) said.unshift(`with ${last.values}`);
  return { isOk, ms, output: said.join("\n") };
}

// The run with the smallest example that fails at the same place as `first`; nothing when that is the smallest, or when
// the test does not fail again with the same values.
async function findSmaller(way: Way, first: Answer, turn: string, fresh: () => Promise<string>): Promise<Answer | undefined> {
  const search = new Search(turn, placeOf(first));
  for (let next = search.next(); next; next = search.next()) search.hear(await start({ ...way, cwd: await fresh() }, search.leftMs, next));
  if (!search.found) return undefined;
  const last = await start({ ...way, cwd: await fresh() }, hangMs, search.found);
  return search.isSame(last) ? last : undefined;
}
