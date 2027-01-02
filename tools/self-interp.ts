// Compares what expressions give while a program is being built, in the compiler in `self/` and in the one in
// TypeScript:
//   bun tools/self-interp.ts [--whole] [--nests] [parts of paths]
// With `--whole` the tests and the main code are run by both machines too, until they ask for something of the system.
import { Glob } from "bun";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exactValueOf } from "../compiler/src/check/limits.ts";
import { checkProgram, type Checked } from "../compiler/src/driver/compile.ts";
import { DiagError, type Span } from "../compiler/src/diag.ts";
import { Evaluator } from "../compiler/src/interp/evaluate.ts";
import { Halt, type Machine } from "../compiler/src/interp/machine.ts";
import type { StaticData } from "../compiler/src/interp/static.ts";
import type { Fn, Module } from "../compiler/src/sema/defs.ts";
import { showExact } from "../compiler/src/sema/exact.ts";
import type { Hir } from "../compiler/src/sema/hir.ts";
import { boolType } from "../compiler/src/sema/types.ts";
import { SirStore } from "../compiler/src/sir/store.ts";
import { exe } from "./self-check.ts";
import { replaceOdd, toJson, World } from "./self-world.ts";

const root = join(import.meta.dir, "..");
const folder = join(root, "out", "interp");

type Computed = { hir: Hir; module: Module; busy: Fn[]; micros: number; gave: Hir | DiagError };
// A whole test or the main code, run as if it were computed at build time.
type Outcome = { what: "done" | "halt" | "wrong"; text: string; span?: Span; micros: number };
type Watched = { checked: Checked; computed: Computed[]; outcomes: Outcome[] };

// Checks a program and keeps everything that was computed for it.
function watch(path: string, isTest: boolean, runsWhole: boolean): Watched | undefined {
  const computed: Computed[] = [];
  let store: SirStore | undefined;
  let machine: Machine | undefined;
  const { evaluate } = Evaluator.prototype;
  const { lower } = SirStore.prototype;
  Evaluator.prototype.evaluate = function (hir, module) {
    machine = this["machine"];
    const busy = this["store"].program.fns.filter((fn) => fn.state === "busy");
    const start = performance.now();
    const add = (gave: Hir | DiagError): void => void computed.push({ hir, module, busy, micros: (performance.now() - start) * 1000, gave });
    try {
      const gave = evaluate.call(this, hir, module);
      add(gave);
      return gave;
    } catch (error) {
      if (error instanceof DiagError) add(error);
      throw error;
    }
  };
  SirStore.prototype.lower = function (body, source) {
    store = this;
    const sir = lower.call(this, body, source);
    replaceOdd(sir);
    return sir;
  };
  try {
    const checked = checkProgram(path, { isTest });
    // The machine comes with the first question.
    if (runsWhole && !machine) checked.program.evaluate({ kind: "bool", value: true, type: boolType, span: { file: checked.entry.file, line: 1, col: 1, len: 1 } }, checked.entry);
    return { checked, computed, outcomes: runsWhole && machine ? runWhole(checked, machine) : [] };
  } catch (error) {
    if (!(error instanceof DiagError)) throw error;
    if (!store || computed.length === 0) return undefined;
    const { program } = store;
    const entry = program.modules.at(-1) as Module;
    return { checked: { program, store, entry, tests: [], testSirs: [], warnings: [] }, computed, outcomes: [] };
  } finally {
    Evaluator.prototype.evaluate = evaluate;
    SirStore.prototype.lower = lower;
  }
}

// Values that lie in the program are in the memory of the machine that has computed them.
function runWhole({ mainSir, testSirs }: Checked, machine: Machine): Outcome[] {
  return [...testSirs, ...(mainSir ? [mainSir] : [])].map((sir) => {
    const start = performance.now();
    const said = (what: Outcome["what"], text = "", span?: Span): Outcome => ({ what, text, ...(span && { span }), micros: (performance.now() - start) * 1000 });
    try {
      machine.run(sir);
      return said("done");
    } catch (error) {
      if (error instanceof Halt) return said("halt", error.reason, error.span);
      if (error instanceof DiagError) return said("wrong", error.diags[0]?.message, error.diags[0]?.span);
      throw error;
    }
  });
}

type Answer = { what: string; text: string; span?: Span | null; data?: number | null };
type Kept = { bytes: number[]; align: number; links: { at: number; to: number }[] };
type Answers = { all: Answer[]; runs: Answer[]; statics: Kept[]; micros: number[] };

const show = (value: unknown): string => JSON.stringify(value, (_, one: unknown) => (typeof one === "bigint" ? `${one}` : one))?.slice(0, 200) ?? "no";

// Values that lie in the program are the same when their bytes are and when their addresses lead to the same values.
function differenceOf(a: StaticData, number: number, statics: Kept[], seen = new Map<StaticData, number>()): string | undefined {
  if (seen.get(a) === number) return undefined;
  seen.set(a, number);
  const b = statics[number];
  if (!b) return `there is no value ${number}`;
  if (a.align !== b.align || a.bytes.length !== b.bytes.length) return `${a.bytes.length} bytes by ${a.align} | ${b.bytes.length} by ${b.align}`;
  const at = a.bytes.findIndex((byte, index) => byte !== b.bytes[index]);
  if (at >= 0) return `byte ${at} of ${a.bytes.length}: ${a.bytes[at]} | ${b.bytes[at]}`;
  if (a.links.map((link) => link.at).join() !== b.links.map((link) => link.at).join()) return `addresses: ${a.links.map((link) => link.at)} | ${b.links.map((link) => link.at)}`;
  for (const [index, link] of a.links.entries()) {
    const found = differenceOf(link.to, b.links[index]?.to ?? -1, statics, seen);
    if (found) return `[${link.at}] → ${found}`;
  }
  return undefined;
}

const placeOf = (span: Span | null | undefined): string => (span ? `${span.file}:${span.line}:${span.col}:${span.len}` : "nowhere");
const isSame = (a: Span | null | undefined, b: Span | null | undefined): boolean => placeOf(a) === placeOf(b);
const floatOf = (bits: string): number => new Float64Array(new BigInt64Array([BigInt(bits)]).buffer)[0] ?? 0;

function compareAnswer({ hir, gave }: Computed, answer: Answer | undefined, { statics }: Answers): string | undefined {
  if (!answer) return "there is no answer";
  const { what, text } = answer;
  const differs = (wanted: unknown): string => `${show(wanted)} | ${what} ${show(text)}`;
  if (gave instanceof DiagError) {
    const [diag] = gave.diags;
    // The mistakes of a function are reported with it.
    if (!diag) return what === "wrong" && text === "" ? undefined : differs("an error in the function");
    const { message, span } = diag;
    return what === "wrong" && text === message && isSame(span, answer.span) ? undefined : `${differs(message)} (${placeOf(span)} | ${placeOf(answer.span)})`;
  }
  // Nothing was computed.
  if (gave === hir) return what === "wrong" ? differs("the expression itself") : undefined;
  switch (gave.kind) {
    case "unit":
      return what === "unit" ? undefined : differs("unit");
    case "int":
      return what === "int" && text === `${gave.value}` ? undefined : differs(gave.value);
    case "float":
      return what === "float" && Object.is(floatOf(text), gave.value) ? undefined : differs(gave.value);
    case "bool":
      return what === "bool" && text === `${gave.value}` ? undefined : differs(gave.value);
    case "str":
      return what === "str" && text === gave.text ? undefined : differs(gave.text);
    case "make": {
      const number = exactValueOf(gave);
      if (!number) break;
      return what === "exact" && text === `${number.units} ${number.places}` ? undefined : differs(showExact(number));
    }
    case "static":
      return what === "static" ? differenceOf(gave.data, answer.data ?? -1, statics) : differs("static");
    case "deref":
      if (gave.base.kind !== "static") break;
      return what === "place" ? differenceOf(gave.base.data, answer.data ?? -1, statics) : differs("place");
  }
  return differs(gave.kind);
}

export type Checking = { path: string; count: number; stops: number; micros: { theirs: number; ours: number }; wrong: string[] };

// `runsWhole`: the tests and the main code are run by both machines too. `nests`: the machine of `self/` computes something
// else whenever it meets a function for the first time.
export type How = { isTest?: boolean; runsWhole?: boolean; nests?: boolean };

export function check(path: string, { isTest = false, runsWhole = false, nests = false }: How = {}): Checking {
  const found: Checking = { path, count: 0, stops: 0, micros: { theirs: 0, ours: 0 }, wrong: [] };
  const watched = watch(path, isTest, runsWhole);
  if (!watched) return found;
  const { checked, computed, outcomes } = watched;
  found.count = computed.length + outcomes.length;
  if (found.count === 0) return found;
  mkdirSync(folder, { recursive: true });
  const name = join(folder, path.replace(/\W+/g, "-"));
  const world = new World(checked.program, checked);
  writeFileSync(`${name}.questions.json`, toJson({ ...(world.questions(computed) as object), runsWhole, nests }));
  const everything = world.all() as { files: string[] };
  writeFileSync(`${name}.json`, toJson(everything));
  const child = Bun.spawnSync([exe, "debug", "evals", `${name}.json`, `${name}.questions.json`, `${name}.self.json`], { cwd: root });
  if (child.exitCode !== 0) return { ...found, wrong: [`${path}: exit ${child.exitCode}: ${`${child.stdout}${child.stderr}`.slice(0, 1000)}`] };
  const answers = JSON.parse(readFileSync(`${name}.self.json`, "utf8")) as Answers;
  for (const { span } of [...answers.all, ...answers.runs]) if (span) span.file = everything.files[Number(span.file)] ?? "";
  for (const [at, one] of computed.entries()) {
    if (one.gave instanceof DiagError) found.stops++;
    found.micros.theirs += one.micros;
    found.micros.ours += answers.micros[at] ?? 0;
    const difference = compareAnswer(one, answers.all[at], answers);
    const { file, line, col } = one.hir.span;
    if (difference) found.wrong.push(`${file}:${line}:${col}: ${difference}`);
  }
  for (const [at, one] of outcomes.entries()) {
    if (one.what !== "done") found.stops++;
    found.micros.theirs += one.micros;
    found.micros.ours += answers.micros[computed.length + at] ?? 0;
    const answer = answers.runs[at];
    if (answer?.what === one.what && answer.text === one.text && isSame(one.span, answer.span)) continue;
    found.wrong.push(`${checked.tests[at]?.title ?? "main"}: ${one.what} ${show(one.text)} ${placeOf(one.span)} | ${answer?.what} ${show(answer?.text)} ${placeOf(answer?.span)}`);
  }
  return found;
}

export function programsOf(parts: string[] = []): { path: string; isTest: boolean }[] {
  if (parts.length > 0 && parts.every((part) => part.endsWith(".synd"))) return parts.map((path) => ({ path, isTest: path.includes("conformance/std/") }));
  const all = ["conformance/run", "conformance/std", "conformance/fail", "bench/src", "test/self"].flatMap((at) =>
    [...new Glob("*.synd").scanSync({ cwd: join(root, at) })].map((name) => ({ path: `${at}/${name}`, isTest: at === "conformance/std" })),
  );
  return all.filter(({ path }) => parts.length === 0 || parts.some((part) => path.includes(part))).sort((a, b) => (a.path < b.path ? -1 : 1));
}

if (import.meta.main) {
  process.chdir(root);
  const runsWhole = process.argv.includes("--whole");
  const nests = process.argv.includes("--nests");
  const parts = process.argv.slice(2).filter((one) => !one.startsWith("--"));
  const start = performance.now();
  const totals = { programs: 0, count: 0, stops: 0, wrong: 0, theirs: 0, ours: 0 };
  for (const { path, isTest } of programsOf(parts)) {
    const { count, stops, micros, wrong } = check(path, { isTest, runsWhole, nests });
    if (count > 0) totals.programs++;
    totals.count += count;
    totals.stops += stops;
    totals.wrong += wrong.length;
    totals.theirs += micros.theirs;
    totals.ours += micros.ours;
    for (const line of wrong.slice(0, 5)) console.log(`${path}: ${line}`);
  }
  const { programs, count, stops, wrong, theirs, ours } = totals;
  console.log(`programs ${programs}, evaluations ${count}, stops ${stops}, mismatches ${wrong} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  console.log(`the evaluations themselves: TypeScript ${(theirs / 1000).toFixed(1)} ms, self ${(ours / 1000).toFixed(1)} ms`);
  process.exit(wrong === 0 ? 0 : 1);
}
