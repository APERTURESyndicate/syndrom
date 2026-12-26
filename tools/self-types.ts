// The trees that `self/check` makes of programs, and the mistakes it finds, against those of the compiler in TypeScript.
//   bun tools/self-types.ts [parts of paths] [--tests | --library] [--fuzz N seed] [--part 1/4]
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inOrder, inspectModules } from "../compiler/src/check/analyze.ts";
import { checkFn } from "../compiler/src/check/stmt.ts";
import { DiagError, type Diag, type Span } from "../compiler/src/diag.ts";
import { checkOwners } from "../compiler/src/driver/compile.ts";
import { loadModules } from "../compiler/src/driver/load.ts";
import type { Module } from "../compiler/src/sema/defs.ts";
import { systems } from "../compiler/src/system.ts";
import { differences, parseJson, readJson } from "./json-diff.ts";
import { exe, sourcesOf, spoil } from "./self-check.ts";
import { sourceOf } from "./self-collect.ts";
import { toJson, World } from "./self-world.ts";

const root = join(import.meta.dir, "..");
export type How = "program" | "tests" | "library";
type Json = Record<string, unknown>;
type Tree = { params: number[]; value: Json; locals: Json[]; frames: Json[] };
type Place = { file: number; line: number; col: number; len: number };
type Tables = Record<"modules" | "adts" | "traits" | "impls" | "fns" | "consts" | "params", Json[]>;
type Answer = {
  files: string[];
  defs: Tables;
  statics: { bytes: number[]; align: number; links: { at: number; to: number }[] }[];
  trees: { id: number; body: Tree }[];
  start: Tree | null;
  tests: Tree[];
  diags: { code: string; span: Place; message: string }[];
  warnings: { code: string; span: Place; message: string }[];
  ms?: number;
};

// How many trees have been compared.
let trees = 0;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// The compilers number everything in the order in which they meet it, and that differs: here names and places stand for
// the numbers.
class Reading {
  private readonly statics = new Map<number, string>();

  // `numbers`: what stands for the number of a function in a value of the program, when that is not its place in `fns`.
  constructor(
    private readonly answer: Answer,
    private readonly numbers?: ReadonlyMap<number, number>,
  ) {}

  place(value: unknown): string {
    const { file, line, col, len } = value as Place;
    return `${this.answer.files[file] ?? "?"}:${line}:${col}+${len}`;
  }

  private named(kind: "adts" | "traits" | "fns", id: number): string {
    const found = this.answer.defs[kind][id];
    if (!found) return `? ${kind} ${id}`;
    const module = this.answer.defs.modules[found.module as number];
    const owner = kind === "fns" ? this.owner(found.owner) : "";
    return `${module?.path as string}: ${owner}${found.name as string} ${this.place(found.span)}`;
  }

  private owner(owner: unknown): string {
    if (!isRecord(owner)) return "";
    if (isRecord(owner.Trait)) return `${this.named("traits", owner.Trait.id as number)}.`;
    const found = this.answer.defs.impls[(owner.Impl as Json).id as number];
    return found ? `${JSON.stringify(this.walk(found.type))}.` : "?.";
  }

  private data(id: number): string {
    const known = this.statics.get(id);
    if (known !== undefined) return known;
    this.statics.set(id, "itself");
    const found = this.answer.statics[id];
    const text = found ? JSON.stringify([found.bytes, found.align, found.links.map(({ at, to }) => [at, this.data(to)])]) : "?";
    this.statics.set(id, text);
    return text;
  }

  // Names in a tree of types: the numbers in them mean the same everywhere in the program.
  private walk(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((one) => this.walk(one));
    if (!isRecord(value)) return value;
    const made: Json = {};
    for (const [key, one] of Object.entries(value)) {
      if (key === "span") made[key] = this.place(one);
      else if (key === "Adt" && isRecord(one)) made[key] = { name: this.named("adts", one.id as number), args: this.walk(one.args) };
      else if (key === "Dyn" && isRecord(one)) made[key] = this.named("traits", one.id as number);
      else if (key === "Param" && isRecord(one)) made[key] = this.answer.defs.params[one.id as number]?.name;
      else if (key === "Static" && isRecord(one)) made[key] = this.data(one.data as number);
      else if (key === "callee" && typeof one === "number") made[key] = this.named("fns", one);
      else if (key === "Str" && isRecord(one)) made[key] = shaderText(one.text as string);
      else made[key] = this.walk(one);
    }
    if (typeof made.callee === "string" && made.callee.startsWith("std/gpu: _gpu_shader ")) return this.shader(made);
    return made;
  }

  // The first argument is the number of the function that the shader is made of.
  private shader(call: Json): Json {
    const [id, ...rest] = call.args as { kind: { Int: { value: { low: number } } } }[];
    return { ...call, args: [id && this.fn(this.numbers?.get(id.kind.Int.value.low) ?? id.kind.Int.value.low), ...rest] };
  }

  // Variables, labels and frames get their numbers anew, in the order in which the tree speaks of them.
  tree(body: Tree | null): unknown {
    if (!body) return null;
    const order = (): { list: number[]; of: (old: unknown) => unknown } => {
      const known = new Map<number, number>();
      const list: number[] = [];
      return {
        list,
        of: (old) => {
          if (typeof old !== "number") return old;
          const found = known.get(old);
          if (found !== undefined) return found;
          known.set(old, list.length);
          return list.push(old) - 1;
        },
      };
    };
    const [locals, labels, frames] = [order(), order(), order()];
    frames.of(0);
    const params = body.params.map(locals.of);
    const visit = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(visit);
      if (!isRecord(value)) return value;
      const made: Json = {};
      for (const [key, one] of Object.entries(value)) {
        if (!isRecord(one)) made[key] = visit(one);
        else if (key === "Local") made[key] = { id: locals.of(one.id) };
        else if (key === "Let") made[key] = { local: locals.of(one.local), init: visit(one.init) };
        else if (key === "Bind") made[key] = { ...one, local: locals.of(one.local) };
        else if (key === "Unpack") made[key] = { locals: (one.locals as unknown[]).map(locals.of), value: visit(one.value) };
        else if (key === "Label") made[key] = { id: labels.of(one.id), body: visit(one.body) };
        else if (key === "Leave") made[key] = { id: labels.of(one.id), value: visit(one.value) };
        else if (key === "Closure") made[key] = { frame: frames.of(one.frame), params: (one.params as unknown[]).map(locals.of), body: visit(one.body) };
        else made[key] = visit(one);
      }
      return made;
    };
    const value = visit(this.walk(body.value));
    const captures: unknown[] = [];
    for (let at = 0; at < frames.list.length; at++) {
      const frame = body.frames[frames.list[at] as number];
      const all = (frame?.captures ?? []) as Json[];
      captures.push(all.map((one) => ({ outer: locals.of(one.outer), inner: locals.of(one.inner), mode: one.mode, span: this.place(one.span) })));
    }
    const about = locals.list.map((old) => {
      const { known: _known, frame, ...local } = body.locals[old] ?? {};
      const own = frames.list.indexOf(frame as number);
      return { ...(this.walk(local) as Json), frame: own };
    });
    return { params, value, captures, locals: about };
  }

  fn(id: number): string {
    return this.named("fns", id);
  }
}

// Functions, structures and variables of HLSL and GLSL are named by their numbers; those of the variables count in one function.
function shaderText(text: string): string | string[] {
  if (!/cbuffer Params : register\(b0\)|uniform Params \{/.test(text)) return text;
  const [global, local] = [new Map<string, string>(), new Map<string, string>()];
  return text.split("\n").map((line) => {
    if (line === "}") local.clear();
    return line.replace(/(?<![A-Za-z0-9])([fSv])\d+(?![A-Za-z0-9])/g, (name, kind: string) => {
      const known = kind === "v" ? local : global;
      const found = known.get(name) ?? `${kind}#${known.size}`;
      known.set(name, found);
      return found;
    });
  });
}

const showDiag = (code: string, place: string, message: string): string => `${place} ${code} ${message}`;
const spanText = ({ file, line, col, len }: Span): string => `${file}:${line}:${col}+${len}`;

type Wanted = { path: string; answer: Answer; numbers: Map<number, number>; diags: string[]; warnings: string[] };

function wantOf(path: string, modules: Module[], how: How): Wanted {
  const analysis = inspectModules(modules, { isTest: how === "tests", system: systems["windows-x64"] });
  const { program } = analysis;
  // What the check of owners finds stays in the order in which it was found, as in the compiler itself.
  const diags = analysis.diags.length > 0 ? inOrder(analysis.diags, modules) : checkOwners(analysis).diags;
  if (how === "library") for (const fn of program.fns) checkFn(program, fn);
  const world = new World(program, { ...analysis, testSirs: [] });
  const everything = parseJson(toJson(world.all())) as Json;
  const bodies = everything.bodies as (Tree | null)[];
  const answer = {
    ...everything,
    trees: bodies.flatMap((body, id) => (body ? [{ id, body }] : [])),
    start: everything.start,
    tests: (everything.tests as Json[]).map(({ body }) => body),
  } as unknown as Answer;
  const show = (all: Diag[]): string[] => all.map(({ code, span, message }) => showDiag(code, spanText(span), message));
  const numbers = new Map(program.fns.map((fn, at) => [fn.id, at]));
  return { path, answer, numbers, diags: show(diags), warnings: show(analysis.warnings) };
}

function compare({ path, answer, numbers, diags, warnings }: Wanted, got: Answer): string[] {
  const [want, have] = [new Reading(answer, numbers), new Reading(got)];
  const show = (all: Answer["diags"]): string[] => all.map(({ code, span, message }) => showDiag(code, have.place(span), message));
  const wrong = [...differences(diags, show(got.diags), 6), ...(diags.length > 0 ? [] : differences(warnings, show(got.warnings), 6))];
  // A program with a mistake has trees too, but nobody uses them.
  if (wrong.length > 0 || diags.length > 0) return wrong.map((one) => `${path}: ${one}`);
  wrong.push(...compareTrees(answer, got, want, have));
  return wrong.map((one) => `${path}: ${one}`);
}

function compareTrees(answer: Answer, got: Answer, want: Reading, have: Reading): string[] {
  const wrong: string[] = [];
  const theirs = new Map(got.trees.map(({ id, body }) => [have.fn(id), body]));
  for (const { id, body } of answer.trees) {
    const name = want.fn(id);
    trees++;
    const other = theirs.get(name);
    if (!other) wrong.push(`${name}: not checked`);
    else wrong.push(...differences(want.tree(body), have.tree(other), 3).map((one) => `${name}: ${one}`));
    theirs.delete(name);
  }
  for (const name of theirs.keys()) wrong.push(`${name}: checked needlessly`);
  wrong.push(...differences(want.tree(answer.start), have.tree(got.start), 3).map((one) => `main: ${one}`));
  answer.tests.forEach((body, at) => wrong.push(...differences(want.tree(body), have.tree(got.tests[at] ?? null), 3).map((one) => `test ${at}: ${one}`)));
  return wrong;
}

// A program with everything it uses takes tens of megabytes in each direction, so the files are made for a few at a time.
const batch = 8;

type Load = (path: string) => Module[];

export function compareChecked(paths: string[], how: How = "program", id = "types", load: Load = loadModules): { wrong: string[]; ms: number } {
  const wrong: string[] = [];
  let ms = 0;
  for (let from = 0; from < paths.length; from += batch) {
    const found = compareBatch(paths.slice(from, from + batch), how, id, load);
    wrong.push(...found.wrong);
    ms += found.ms;
  }
  return { wrong, ms };
}

function compareBatch(paths: string[], how: How, id: string, load: Load): { wrong: string[]; ms: number } {
  const folder = join(root, "out", "self", "types", id);
  mkdirSync(folder, { recursive: true });
  const wanted: Wanted[] = [];
  for (const path of paths) {
    try {
      writeFileSync(join(folder, `${wanted.length}.in.json`), sourceOf(load(path)));
      wanted.push(wantOf(path, load(path), how));
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
    }
  }
  const files = wanted.map((_, at) => [join(folder, `${at}.in.json`), join(folder, `${at}.out.json`)] as const);
  // One by one: a program on which the compiler falls says so itself.
  let ms = 0;
  const wrong = wanted.flatMap((one, at) => {
    const [source, made] = files[at] as readonly [string, string];
    const list = join(folder, "list.txt");
    writeFileSync(list, `${source}\t${made}`);
    const child = Bun.spawnSync([exe, "debug", "check", list, how], { cwd: root });
    if (child.exitCode !== 0) return [`${one.path}: exit ${child.exitCode}: ${child.stdout}${child.stderr}`.trim()];
    const got = readJson(made) as Answer;
    ms += got.ms ?? 0;
    for (const file of [source, made]) rmSync(file);
    return compare(one, got);
  });
  return { wrong, ms };
}

if (import.meta.main) {
  const given = process.argv.slice(2);
  const take = (name: string): boolean => {
    const at = given.indexOf(name);
    if (at >= 0) given.splice(at, 1);
    return at >= 0;
  };
  const how: How = take("--tests") ? "tests" : take("--library") ? "library" : "program";
  // `--part 2/4`: a quarter of the programs, so that four of these can work side by side.
  const part = given.indexOf("--part");
  const [number = 1, count = 1] = part < 0 ? [] : (given.splice(part, 2)[1] ?? "").split("/").map(Number);
  const fuzz = given.indexOf("--fuzz");
  const parts = fuzz < 0 ? given : given.slice(0, fuzz);
  const paths = sourcesOf(parts.length > 0 ? parts : ["conformance/run"]);
  const all = fuzz < 0 ? paths : spoil(paths, Number(given[fuzz + 1]), Number(given[fuzz + 2]), true);
  const mine = all.filter((_, at) => at % count === number - 1);
  const { wrong, ms } = compareChecked(mine, how, `${process.pid}-${number}`);
  for (const one of wrong.slice(0, 40)) console.log(one.slice(0, 600));
  console.log(`${mine.length} programs, trees ${trees}, in ${Math.round(ms)} ms, differences: ${wrong.length}`);
  process.exit(wrong.length > 0 ? 1 : 0);
}
