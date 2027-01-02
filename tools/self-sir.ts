// Compares the middle form that the compiler in `self/` makes with the one of TypeScript, on whole programs:
//   bun tools/self-sir.ts run,bench,std,fail,tests,checks,spoiled,ranges [parts of paths]
import { Glob } from "bun";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkProgram, emitProgram, emitTests } from "../compiler/src/driver/compile.ts";
import { findRanges, type Facts, type Known } from "../compiler/src/sir/ranges.ts";
import type { SirFn } from "../compiler/src/sir/sir.ts";
import { worksHere } from "../test/host.ts";
import { differences, parseJson } from "./json-diff.ts";
import { exe } from "./self-check.ts";
import { spoiledWorldOf } from "./self-spoil.ts";
import { stand, toJson, World, wrongWorldOf, type Shape } from "./self-world.ts";

const root = join(import.meta.dir, "..");
// `run` and `spoiled` go side by side and over the same programs, so each call has files of its own.
const folder = join(root, "out", "self", "sir", (process.argv[2] ?? "run").replaceAll(/\W+/g, "-"));

const inFolder = (name: string): string[] =>
  [...new Glob("*.synd").scanSync({ cwd: join(root, name) })]
    .map((file) => `${name}/${file}`)
    .filter((path) => worksHere(readFileSync(join(root, path), "utf8")))
    .sort();

// The sources inside of the tests of the checker.
function sourcesOfTests(names: string[]): string[] {
  const kept = "out/self/sources";
  rmSync(join(root, kept), { recursive: true, force: true });
  mkdirSync(join(root, kept), { recursive: true });
  const files = names.map((name) => `./test/${name}.test.ts`);
  const child = Bun.spawnSync(["bun", "test", ...files], { cwd: root, env: { ...process.env, SYND_KEEP_SOURCES: join(root, kept) } });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return [...new Glob("*/t.synd").scanSync({ cwd: join(root, kept) })].map((name) => `${kept}/${name.replaceAll("\\", "/")}`).sort();
}

interface Mistake {
  code: string;
  message: string;
  span: { file: number; line: number; col: number; len: number };
}
interface Lowered {
  sirs: unknown[];
  startSir: unknown;
  testSirs: unknown[];
  diags: Mistake[];
}

// Every function in the middle form has a number of its own, in the order in which it was made.
function forgetIds(value: unknown): void {
  if (typeof value !== "object" || !value) return;
  if ("id" in value && "paramCount" in value) value.id = 0;
  for (const one of Object.values(value)) forgetIds(one);
}

// Functions of the library that have been compared already: most programs have the same ones.
const met = new Set<string>();

interface Tables {
  files: string[];
  bodies: unknown[];
  sirs: unknown[];
  defs: {
    hasTasks: boolean;
    hasInstant: boolean;
    isRules: boolean;
    modules: { file: number; isStd: boolean; writtenFor?: number }[];
    fns: { module: number; markers: Record<string, unknown> | string[]; span: { line: number; col: number } }[];
  };
}

function forgetMet(world: Shape): void {
  const { files, bodies, sirs, defs } = world as unknown as Tables;
  // The search for what is not allowed in the rules of a game and in `fn:comptime` goes into the library.
  if (defs.isRules) return;
  if (defs.fns.some(({ module, markers }) => !defs.modules[module]?.isStd && JSON.stringify(markers).includes('"comptime"'))) return;
  for (const [at, { module, span }] of defs.fns.entries()) {
    const { isStd, writtenFor, file } = defs.modules[module] ?? { isStd: false, file: 0 };
    if (!isStd || writtenFor !== undefined || !sirs[at]) continue;
    const key = `${files[file]}:${span.line}:${span.col} ${defs.hasTasks} ${defs.hasInstant}`;
    if (met.has(key)) bodies[at] = sirs[at] = null;
    met.add(key);
  }
}

const linesOf = (diags: Mistake[]): string[] =>
  diags.map(({ code, span, message }) => `${span.file}:${span.line}:${span.col}:${span.len} ${code} ${message}`).sort();

// The first differences between what the world holds and what `self/` makes of its trees; `diags` are the mistakes that
// it has to find.
function lowerAgain(world: Shape, diags: Mistake[], id: string, most = 5): string[] {
  mkdirSync(folder, { recursive: true });
  const [from, to] = [join(folder, `${id}.json`), join(folder, `${id}.out.json`)];
  const { sirs, startSir, testSirs } = world as unknown as Lowered;
  // It does without the answer: that is half of the file.
  writeFileSync(from, toJson({ ...(world as object), sirs: sirs.map(() => null), testSirs: [] }));
  const child = Bun.spawnSync([exe, "debug", "sir", from, to], { cwd: root, timeout: 240_000 });
  if (child.exitCode !== 0) return [`exit ${child.exitCode}: ${child.stdout}${child.stderr}`.slice(0, 1000)];
  const [want, got] = [toJson({ sirs, startSir, testSirs }), readFileSync(to, "utf8")].map((text) => parseJson(text) as Lowered) as [Lowered, Lowered];
  const known = want.sirs.map((sir, at) => (sir ? got.sirs[at] : null));
  for (const one of [want, got]) forgetIds([one.sirs, one.startSir, one.testSirs]);
  const mine = { sirs: known, startSir: got.startSir, testSirs: got.testSirs };
  return [...differences(want, mine, most), ...differences(linesOf(diags), linesOf(got.diags), most)];
}

// With all the functions of the library that the code of the program needs.
function wholeWorldOf(path: string, isTest: boolean): Made {
  const checked = checkProgram(path, { isTest });
  if (isTest) emitTests(checked, {});
  else emitProgram(checked, {});
  return { world: new World(checked.program, checked).all(), diags: [] };
}

function showFacts(facts: Facts | undefined): string {
  const value = (known: Known): string => {
    if (known.kind === "int") return `${known.min}..${known.max}`;
    if (typeof known.value === "number") return String(stand(known.value));
    return typeof known.value === "string" ? `"${known.value.replaceAll("\n", " ")}"` : String(known.value);
  };
  return [...(facts ?? [])].sort(([a], [b]) => a - b).map(([local, known]) => ` ${local}=${value(known)}`).join("");
}

function showRanges(sir: SirFn): string[] {
  const { points, checks } = findRanges(sir);
  const lines = sir.blocks.map(({ stmts }, at) => {
    const facts = points[at];
    const known = facts ? ` |${showFacts(facts[0])} |${showFacts(facts.at(-1))}` : " -";
    return `\t${at}${known} |${stmts.flatMap((stmt, index) => (checks.has(stmt) ? [` ${index}`] : [])).join("")}`;
  });
  return [sir.name, ...lines];
}

// The first lines about the bounds of variables that differ.
function compareRanges(path: string, isTest: boolean): string[] {
  const checked = checkProgram(path, { isTest });
  const { program, store, mainSir, testSirs } = checked;
  const sirs = [...program.fns.flatMap((fn) => store.known(fn) ?? []), ...(mainSir ? [mainSir] : []), ...testSirs];
  mkdirSync(folder, { recursive: true });
  const [from, to] = [join(folder, "ranges.json"), join(folder, "ranges.out")];
  writeFileSync(from, toJson(new World(checked.program, checked).all()));
  const child = Bun.spawnSync([exe, "debug", "ranges", from, to], { cwd: root, timeout: 240_000 });
  if (child.exitCode !== 0) return [`${path}: exit ${child.exitCode}: ${child.stdout}${child.stderr}`.slice(0, 1000)];
  // What is infinite in the file has a number in its place, what is computed from the others has not.
  const text = readFileSync(to, "utf8").replace(/=(-?Infinity|NaN)(?=[ \n])/g, (_, value: string) => `=${stand(Number(value))}`);
  const [want, got] = [sirs.flatMap(showRanges), text.split("\n")];
  const at = want.findIndex((line, index) => line !== got[index]);
  if (at < 0) return want.length === got.length - 1 ? [] : [`${path}: lines ${want.length} and ${got.length - 1}`];
  const name = want.slice(0, at + 1).findLast((line) => !line.startsWith("\t"));
  return [`${path}: ${name}\n  ts:   ${want[at]?.slice(0, 600)}\n  self: ${got[at]?.slice(0, 600)}`];
}

type Made = { world: Shape; diags: Shape[] };
type Way = { paths: () => string[]; compare: (path: string) => string[] };
let mistakes = 0;

function byWorlds(paths: () => string[], make: (path: string) => Made | undefined): Way {
  const compare = (path: string): string[] => {
    const made = make(path);
    if (!made) return [];
    forgetMet(made.world);
    mistakes += made.diags.length;
    return lowerAgain(made.world, made.diags as unknown as Mistake[], path.replaceAll(/[^\w-]+/g, "_")).map((line) => `${path}: ${line}`);
  };
  return { paths, compare };
}

const ways: Record<string, Way> = {
  run: byWorlds(() => inFolder("conformance/run"), (path) => wholeWorldOf(path, false)),
  bench: byWorlds(() => inFolder("bench/src"), (path) => wholeWorldOf(path, false)),
  std: byWorlds(() => inFolder("conformance/std"), (path) => wholeWorldOf(path, true)),
  fail: byWorlds(() => inFolder("conformance/fail"), (path) => wrongWorldOf(path)),
  tests: byWorlds(() => sourcesOfTests(["borrow", "markers"]), (path) => wrongWorldOf(path)),
  checks: byWorlds(() => sourcesOfTests(["check"]), (path) => wrongWorldOf(path)),
  spoiled: byWorlds(() => [...inFolder("conformance/run"), ...inFolder("bench/src")], (path) => spoiledWorldOf(path, Number(process.env.SEED ?? 1))),
  ranges: { paths: () => inFolder("conformance/run"), compare: (path) => compareRanges(path, false) },
};

if (import.meta.main) {
  process.chdir(root);
  const [kinds = "run", ...parts] = process.argv.slice(2);
  let isRight = true;
  for (const kind of kinds.split(",")) {
    const way = ways[kind];
    if (!way) throw new Error(`self-sir: ${Object.keys(ways).join(",")}`);
    const paths = way.paths().filter((path) => parts.length === 0 || parts.some((part) => path.includes(part)));
    mistakes = 0;
    const wrong = paths.map(way.compare).filter((found) => found.length > 0);
    for (const found of wrong) console.log(found.join("\n"));
    console.log(`${kind}: programs ${paths.length}, ownership errors ${mistakes}, with mismatches ${wrong.length}`);
    if (paths.length === 0 || wrong.length > 0) isRight = false;
  }
  // What both of them made takes gigabytes, and only a mistake needs it.
  if (isRight) rmSync(folder, { recursive: true, force: true });
  process.exit(isRight ? 0 : 1);
}
