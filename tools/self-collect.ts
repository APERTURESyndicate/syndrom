// The tables of declarations that `self/sema/collect.synd` makes against those of the compiler in TypeScript.
//   bun tools/self-collect.ts [parts of paths] [--fuzz N seed] [--part 1/4]
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdFiles } from "../std/index.ts";
import { DiagError, type Diag } from "../compiler/src/diag.ts";
import { loadModules } from "../compiler/src/driver/load.ts";
import { Program } from "../compiler/src/sema/collect.ts";
import { readConstExpr } from "../compiler/src/sema/const-expr.ts";
import type { Module } from "../compiler/src/sema/defs.ts";
import { hostSystem } from "../compiler/src/system.ts";
import { differences, parseJson, readJson } from "./json-diff.ts";
import { exe, sourcesOf, spoil } from "./self-check.ts";
import { toJson, World } from "./self-world.ts";

const root = join(import.meta.dir, "..");
type Json = Record<string, unknown>;
type Tables = Record<"modules" | "defs" | "overloads" | "adts" | "traits" | "impls" | "fns" | "consts" | "gameFns" | "gameExports", Json[]> & { prelude: Record<string, number>; gameLog: number | null };

// What the loader gives, with the texts of the files.
export function sourceOf(modules: Module[]): string {
  const world = new World({ modules, fns: [], adts: [], solver: { traits: [], impls: [] }, prelude: new Map(), hasTasks: false, canQuit: false, hasGaps: false, isProfiled: false, isTraced: false, isDebug: false, isCovered: false, isRules: false, isInGame: false, root: "", gameFns: [], gameExports: [], writtenLines: new Map() } as unknown as Program);
  const used = world.usedImports();
  const { modules: shapes, defs } = world.tables() as unknown as { modules: unknown; defs: unknown };
  const std = stdFiles[hostSystem.files];
  const files = world.fileNames().map((name) => ({ name, text: std[name.replace(/\.synd$/, "")] ?? readFileSync(name, "utf8").replace(/^\uFEFF/, "") }));
  return toJson({ files, modules: shapes, defs, used });
}

const isKind = (value: unknown, kind: string): value is Record<string, Json> => typeof value === "object" && value !== null && kind in value;

// Both compilers number definitions in the order in which they meet them, and that differs: here they are numbered
// again, by the places where they stand in the scopes.
export function ordered(tables: Tables): Tables {
  const order = (count: number): { of: (old: number) => number; list: number[] } => {
    const known = new Map<number, number>();
    const list: number[] = [];
    return { list, of: (old) => {
      const found = known.get(old);
      if (found !== undefined || old < 0 || old >= count) return found ?? old;
      known.set(old, list.length);
      return list.push(old) - 1;
    } };
  };
  const [defs, sets, consts, fns] = [order(tables.defs.length), order(tables.overloads.length), order(tables.consts.length), order(tables.fns.length)];
  const scope = (names: Json): Json => Object.fromEntries(Object.entries(names).map(([name, id]) => [name, defs.of(id as number)]));
  // Operations of contracts come last.
  const operations = tables.traits.flatMap(({ methods }) => (methods as { fn_id: number }[]).map(({ fn_id }) => fn_id));
  for (let id = 0; id < tables.fns.length; id++) if (!operations.includes(id)) fns.of(id);
  operations.forEach(fns.of);
  const modules = tables.modules.map((module) => ({ ...module, scope: scope(module.scope as Json) }));
  const prelude = scope(tables.prelude) as Record<string, number>;
  const shared = tables.modules.map((module) => {
    const own = module.shared as { names: Json; by: number | null } | null;
    return own && { names: scope(own.names), by: own.by === null ? null : defs.of(own.by) };
  });
  const kinds = defs.list.map((old) => {
    const def = tables.defs[old] as Json;
    if (isKind(def.kind, "Fns")) return { ...def, kind: { Fns: { set: sets.of(def.kind.Fns?.set as number) } } };
    if (isKind(def.kind, "Const")) return { ...def, kind: { Const: { id: consts.of(def.kind.Const?.id as number) } } };
    return def;
  });
  const byNumber = (all: unknown, ...names: string[]): Json[] => (all as Json[]).map((one) => ({ ...one, ...Object.fromEntries(names.map((name) => [name, fns.of(one[name] as number)])) }));
  const hasDefault = (all: unknown): Json[] => (all as Json[]).map((one) => ({ ...one, default: one.default ? true : null }));
  const methods = (all: unknown): Json[] => (all as { name: string; fns: number[] }[]).map((one) => ({ ...one, fns: one.fns.map(fns.of) }));
  return {
    ...tables,
    gameFns: byNumber(tables.gameFns, "fn_id"),
    gameExports: byNumber(tables.gameExports, "fn_id", "around"),
    gameLog: tables.gameLog === null ? null : fns.of(tables.gameLog),
    prelude,
    modules: modules.map((module, at) => ({ ...module, shared: shared[at], rows: (module as Json).rows })),
    defs: kinds,
    overloads: sets.list.map((old) => (tables.overloads[old] as unknown as number[]).map(fns.of)) as unknown as Json[],
    adts: tables.adts.map((adt) => ({ ...adt, variants: (adt.variants as Json[]).map((one) => ({ ...one, fields: hasDefault(one.fields) })) })),
    traits: tables.traits.map((trait) => ({ ...trait, methods: (trait.methods as { name: string; fn_id: number }[]).map((one) => ({ ...one, fn_id: fns.of(one.fn_id) })) })),
    impls: tables.impls.map((impl) => ({ ...impl, methods: methods(impl.methods) })),
    consts: consts.list.map((old, id) => {
      const value = tables.consts[old] as Json;
      return { ...value, id, def: defs.of(value.def as number), decl: null };
    }),
    fns: fns.list.map((old, id) => {
      const fn = tables.fns[old] as Json;
      return { ...fn, id, decl: null, params: hasDefault(fn.params) };
    }),
  };
}

const showDiag = ({ code, span, message }: Diag): string => `${span.file}:${span.line}:${span.col}+${span.len} ${code} ${message}`;

type Wanted = { path: string; tables: Tables; diags: string[] };

function wantOf(path: string, modules: Module[]): Wanted {
  const program = new Program(modules, (expr, type, module) => readConstExpr(expr, type, module, () => undefined));
  return { path, tables: parseJson(toJson(new World(program).tables())) as Tables, diags: program.diags.map(showDiag) };
}

// A program with everything it uses takes ten megabytes in each direction, so the files are made for a few at a time.
const batch = 12;

export function compareCollected(paths: string[], id = "check"): string[] {
  const starts = Array.from({ length: Math.ceil(paths.length / batch) }, (_, at) => at * batch);
  return starts.flatMap((from) => compareBatch(paths.slice(from, from + batch), id));
}

function compareBatch(paths: string[], id: string): string[] {
  const folder = join(root, "out", "self", "collect", id);
  mkdirSync(folder, { recursive: true });
  const wanted: Wanted[] = [];
  for (const path of paths) {
    let modules: Module[];
    try {
      modules = loadModules(path);
    } catch (error) {
      if (error instanceof DiagError) continue;
      throw error;
    }
    writeFileSync(join(folder, `${wanted.length}.in.json`), sourceOf(modules));
    wanted.push(wantOf(path, modules));
  }
  const list = join(folder, "list.txt");
  writeFileSync(list, wanted.map((_, at) => `${join(folder, `${at}.in.json`)}\t${join(folder, `${at}.out.json`)}`).join("\n"));
  const child = Bun.spawnSync([exe, "debug", "collect", list], { cwd: root });
  if (child.exitCode !== 0) return [`exit ${child.exitCode}: ${child.stdout}${child.stderr}`];
  return wanted.flatMap(({ path, tables, diags }, at) => {
    const made = join(folder, `${at}.out.json`);
    const got = readJson(made) as { files: string[]; defs: Tables; diags: (Omit<Diag, "span"> & { span: { file: number; line: number; col: number; len: number } })[] };
    for (const file of [join(folder, `${at}.in.json`), made]) rmSync(file);
    const theirs = got.diags.map(({ code, message, span }) => showDiag({ code, message, span: { ...span, file: got.files[span.file] ?? "?" } }));
    const wrong = differences(diags, theirs, 5);
    // After a mistake the tables may have what the other compiler has thrown away.
    const all = wrong.length > 0 || diags.length > 0 ? wrong : differences(ordered(tables), ordered(got.defs), 5);
    return all.length > 0 ? [`${path}\n  ${all.join("\n  ")}`] : [];
  });
}

if (import.meta.main) {
  const given = process.argv.slice(2);
  // `--part 2/4`: a quarter of the programs, so that four of these can work side by side.
  const part = given.indexOf("--part");
  const [number = 1, count = 1] = part < 0 ? [] : (given.splice(part, 2)[1] ?? "").split("/").map(Number);
  const fuzz = given.indexOf("--fuzz");
  const parts = fuzz < 0 ? given : given.slice(0, fuzz);
  const paths = sourcesOf(parts.length > 0 ? parts : ["conformance"]);
  const all = fuzz < 0 ? paths : spoil(paths, Number(given[fuzz + 1]), Number(given[fuzz + 2]), true);
  const mine = all.filter((_, at) => at % count === number - 1);
  const wrong = compareCollected(mine, `part${number}`);
  for (const one of wrong.slice(0, 12)) console.log(one);
  console.log(`${mine.length} programs, differences: ${wrong.length}`);
}
