// The driver of the compiler in `self/` against the one in TypeScript: the same questions to both.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { readArgs, usage, UsageError, type Command } from "../compiler/src/args.ts";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { link } from "../compiler/src/driver/build.ts";
import { checkProgram, emitHotBuild, emitProgram, emitTests, type Checked } from "../compiler/src/driver/compile.ts";
import { inspect, showAnswer, type Question } from "../compiler/src/driver/inspect.ts";
import { shapeOf } from "../compiler/src/driver/js-glue.ts";
import { loadModules, type Site } from "../compiler/src/driver/load.ts";
import type { PluginInfo } from "../compiler/src/driver/package.ts";
import { findProjectRoot, readProject } from "../compiler/src/driver/project.ts";
import type { Host, Output } from "../compiler/src/llvm/module.ts";
import type { Module } from "../compiler/src/sema/defs.ts";
import type { Type } from "../compiler/src/sema/types.ts";
import type { Token } from "../compiler/src/lex/token.ts";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import type { SirFn } from "../compiler/src/sir/sir.ts";
import { showRights, type PackageRight } from "../compiler/src/packages/allow.ts";
import { findSystem } from "../compiler/src/system.ts";
import { rulesFiles, stdFiles } from "../std/index.ts";
import { exe, randomFrom } from "./self-check.ts";
import { toJson, World } from "./self-world.ts";

export const root = resolve(import.meta.dir, "..");
export { exe };

const yes = (is: boolean): string => (is ? "+" : "-");

const counts = new Map<string, number>();
// How many tokens the text of a module has, so that a tree cannot be of another file.
function countTokens(module: Module, system: string): number {
  const isOfRules = module.file.startsWith("std/rules/");
  const text = module.isStd ? ((isOfRules ? rulesFiles : stdFiles[findSystem(system).files])[module.path] ?? "") : readFileSync(module.file, "utf8");
  const key = `${module.file}\0${text}`;
  const known = counts.get(key);
  if (known !== undefined) return known;
  const tokens: Token[] = lexFile(module.file, text).tokens;
  counts.set(key, tokens.length);
  return tokens.length;
}

function showModules(modules: Module[], system: string): string {
  return modules
    .map((module) => {
      const { ast, data } = module;
      const lines = [
        `${module.path} ${module.file} std${yes(module.isStd)} unsafe${yes(module.allowsUnsafe)} tasks${yes(module.usesTasks)} script${yes(ast.isScript)}` +
          ` tokens ${data ? 0 : countTokens(module, system)} items ${ast.items.length} start ${ast.main.length}` +
          (module.rows?.size ? ` rows ${[...module.rows].join(",")}` : ""),
      ];
      for (const [name, def] of module.scope) {
        if (def.kind !== "module") continue;
        const { span } = def;
        lines.push(`  ${name} = ${def.module.path} ${span.file}:${span.line}:${span.col}:${span.len} pub${yes(def.isPub)} used${yes(def.isUsed)}`);
      }
      if (data) lines.push(`  data ${Buffer.byteLength(data.text)} ${data.keys.length}`);
      if (data?.locales) {
        lines.push(`  locales ${data.locales.folder} pkg${yes(data.locales.isPackage)}`);
        for (const { tag, file, text } of data.locales.files) lines.push(`    ${tag} ${file} ${Buffer.byteLength(text)}`);
      }
      return `${lines.join("\n")}\n`;
    })
    .join("");
}

function siteOf(file: string): Site {
  const found = statSync(file, { throwIfNoEntry: false });
  if (!found) throw new Error(`there is no file ${file}`);
  if (found.isDirectory()) throw new Error(`${file} is a folder, not a file`);
  const home = findProjectRoot(dirname(file));
  if (home === undefined) return {};
  const project = readProject(home);
  return { root: home, packages: project.packages, system: project.system };
}

export function modulesOf(line: string): string {
  const [system = "", file = ""] = line.split(" ");
  try {
    const site = siteOf(file);
    const target = findSystem(system.replace("+hot", ""));
    return showModules(loadModules(file, { ...site, system: target, isHot: system.endsWith("+hot") }), target.name);
  } catch (error) {
    if (error instanceof DiagError) return error.diags.map((one) => `${renderDiag(one)}\n`).join("");
    return `synd: ${error instanceof Error ? error.message : String(error)}\n[1]\n`;
  }
}

// ---- Linking ----

export type Job = { system: string; isRelease: boolean; out: string; dir: string; output: Output; plugin?: PluginInfo; borrowed?: { from: string; names: string[] }; partBytes?: number };

function hostOf({ functions, hasMain, media = [] }: Host): object {
  const shape = (kind: string, type: Type): string => (kind === "json" ? shapeOf(type) : "");
  return {
    hasMain,
    media,
    functions: functions.map(({ name, params, ret, retType, isSafe }) => ({
      name,
      params: params.map(({ name, kind, type, min, max }) => ({ name, kind, shape: shape(kind, type), min: min ?? null, max: max ?? null })),
      kind: ret,
      shape: shape(ret, retType),
      isSafe,
    })),
  };
}

const roles = { program: "Program", module: "Module" };

// The structure `Output` of self/llvm/output.synd.
export function shapeOfOutput(output: Output): object {
  const imports = [...output.imports].map(([library, names]) => ({ library, names: [...names] }));
  const host = output.host ? hostOf(output.host) : null;
  return { text: output.ll, imports, host, role: output.hot ? roles[output.hot.role] : "Whole", rest: output.hot?.rest ?? "", blobs: [...output.blobs].map(([name, bytes]) => ({ name, bytes: [...bytes] })), lib: output.lib ?? null, natvis: output.debug?.natvis ?? null, isWindowed: output.isWindowed ?? false };
}

// A bound beyond 2^63 without a point would be a whole number that does not fit.
export const writeJson = (value: object): string => JSON.stringify(value).replace(/"(min|max)":(-?\d+)(?=[,}])/g, '"$1":$2.0');

// The compiler in `self/` links the text that the one in TypeScript has written.
export function linkBySelf(job: Job, id: string): string {
  mkdirSync(job.dir, { recursive: true });
  const path = join(root, "out", "self-driver", `${id}.job.json`);
  writeFileSync(path, writeJson({ ...job, plugin: job.plugin ?? null, borrowed: job.borrowed ?? null, partBytes: job.partBytes ?? null, output: shapeOfOutput(job.output) }));
  const out = join(root, "out", "self-driver", `${id}.out`);
  const child = Bun.spawnSync([exe, "debug", "link", path, out], { cwd: process.cwd(), env: process.env });
  if (child.exitCode !== 0) throw new Error(`exit ${child.exitCode}: ${child.stdout}${child.stderr}`);
  return readFileSync(out, "utf8");
}

export async function linkByTs(job: Job): Promise<string> {
  mkdirSync(job.dir, { recursive: true });
  const { out, output, plugin, borrowed, partBytes } = job;
  try {
    await link(output, out, { release: job.isRelease, workDir: job.dir, system: findSystem(job.system), ...(plugin && { plugin }), ...(borrowed && { borrowed }), ...(partBytes && { partBytes }) });
    return "ok\n";
  } catch (error) {
    return `synd: ${error instanceof Error ? error.message : String(error)}\n[1]\n`;
  }
}

const said = (text: string | undefined): string => (text === undefined ? "~" : JSON.stringify(text));

const saidRights = (rights: PackageRight[] | undefined): string => (rights === undefined ? "~" : showRights(rights));

function showWork(command: Command): string {
  switch (command.kind) {
    case "new":
      return `new ${command.name} ${command.template}`;
    case "check":
      return `check ${said(command.file)} name ${said(command.name)} watch${yes(command.isWatch)}`;
    case "ir":
      return `ir ${said(command.file)} system ${command.system?.name ?? "~"}`;
    case "rust":
      return `rust ${said(command.file)} out ${said(command.out)}`;
    case "bind":
      return `bind ${said(command.header)} lib ${said(command.library)} out ${said(command.out)} system ${command.system?.name ?? "~"} include ${JSON.stringify(command.includes)} define ${JSON.stringify(command.defines)} prefix ${said(command.prefix)} force${yes(command.force)}`;
    case "build":
      return `build ${said(command.file)} release${yes(command.release)} debug${yes(command.isDebug)} quick${yes(command.isQuick)} test ${said(command.test)} out ${said(command.out)} system ${command.system?.name ?? "~"} hot ${command.hot ?? "~"} lib${yes(command.isLib)} python${yes(command.isForPython)}`;
    case "run":
      return `run ${said(command.file)} release${yes(command.release)} hot${yes(command.isHot)} args ${JSON.stringify(command.args)}`;
    case "test":
      return `test ${said(command.file)} release${yes(command.release)} output${yes(command.showsOutput)} filter ${said(command.filter)} seed ${command.seed ?? "~"} coverage ${said(command.coverage)}`;
    case "bench":
      return `bench ${said(command.file)} filter ${said(command.filter)}`;
    case "profile":
      return `profile ${said(command.file)} json ${said(command.json)} args ${JSON.stringify(command.args)}`;
    case "fix":
      return `fix ${JSON.stringify(command.paths)} dry${yes(command.isDryRun)}`;
    case "fmt":
      return `fmt ${JSON.stringify(command.paths)} check${yes(command.isCheck)}`;
    case "lint":
      return `lint ${JSON.stringify(command.paths)}`;
    case "doc":
      return `doc ${said(command.subject)} out ${said(command.out)}`;
    case "add":
      return `add ${command.name} ${said(command.range)} as ${said(command.alias)} allow ${saidRights(command.allow)}`;
    case "allow":
      return `allow ${said(command.name)} ${saidRights(command.rights)}`;
    case "remove":
      return `remove ${command.name}`;
    case "publish":
      return `publish dry${yes(command.isDryRun)}`;
    case "update":
      return `update ${said(command.name)} dry${yes(command.isDryRun)}`;
    case "packages":
      return `packages ${command.action} dry${yes(command.isDryRun)}`;
    case "lock":
    case "install":
    case "login":
    case "logout":
    case "lsp":
      return command.kind;
    case "completions":
      return `completions ${command.shell}`;
  }
}

function showCommand(words: string[]): string {
  try {
    const command = readArgs(words);
    return `deny${yes(command.deniesWarnings)} json${yes(command.isJson)} ${showWork(command)}`;
  } catch (error) {
    if (error instanceof UsageError) return `help: ${error.message}`;
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const commands = "new build run bind check test bench profile fix fmt lint doc lock add remove install update packages publish login logout completions".split(" ");

const pieces = [
  ...commands,
  "open",
  "clean",
  ..."--release --debug --test --hot --plugin --lib --python --out --include --define --prefix --force --emit --target --watch --var --output --filter --seed --json --check --as --dry-run --deny-warnings --diagnostic-format -- - -x --odd".split(" "),
  ..."--template console game server window library . Gmae".split(" "),
  ..."@ann/colors @ann/colors@1.0.0 @ann/colors@^1.2.3-beta.1 @ann/colors@ @ann/colors@latest @Ann/x @ann @/x colors@1.0.0 @ann/colors@1.0.0@2".split(" "),
  ..."ir rust json text native windows-x64 linux-x64 macos-arm64 wasm wasm-plugin wasm-rules amiga main.synd a.synd std std/fs 12 007 123456789012345 1234567890123456 x1".split(" "),
  "",
  "two words",
  '"',
];

export function commandLines(count: number, seed: number): string[][] {
  const random = randomFrom(seed);
  return Array.from({ length: count }, () => [commands[random(commands.length)] ?? "", ...Array.from({ length: random(6) }, () => pieces[random(pieces.length)] ?? "")]);
}

export function ask(what: string, lines: string[], id = what): string {
  const folder = join(root, "out", "self-driver");
  mkdirSync(folder, { recursive: true });
  const [list, out] = [join(folder, `${id}.list`), join(folder, `${id}.out`)];
  writeFileSync(list, lines.join("\n"));
  const child = Bun.spawnSync([exe, "debug", what, list, out], { cwd: process.cwd() });
  if (child.exitCode !== 0) throw new Error(`exit ${child.exitCode}: ${child.stdout}${child.stderr}`);
  return readFileSync(out, "utf8");
}

// The first line in which the two differ.
export function differ(name: string, want: string, got: string): string[] {
  if (want === got) return [];
  const [ts, self] = [want.split("\n"), got.split("\n")];
  const at = ts.findIndex((line, index) => line !== self[index]);
  const line = at < 0 ? ts.length : at;
  return [`${name}: line ${line + 1}\n  ts:   ${ts[line]?.slice(0, 400)}\n  self: ${self[line]?.slice(0, 400)}`];
}

export function compareModules(lines: string[], id?: string): string[] {
  const parts = ask("modules", lines, id).split(/^=== /m).slice(1);
  const theirs = new Map(parts.map((one) => [one.slice(0, one.indexOf("\n")), one.slice(one.indexOf("\n") + 1)]));
  return lines.flatMap((line) => differ(line, modulesOf(line), theirs.get(line) ?? ""));
}

export function compareArgs(lines: string[][]): string[] {
  const got = ask("args", lines.map((words) => JSON.stringify({ words })));
  const start = `${usage}\n`;
  if (!got.startsWith(start)) return differ("help", start, got.slice(0, start.length));
  const answers = got.slice(start.length).split("\n");
  return lines.flatMap((words, at) => differ(JSON.stringify(words), showCommand(words), answers[at] ?? ""));
}

// ---- The code ----

export type Order = { file: string; system: string; what: "program" | "tests" | "hot" };

// The whole output for the driver, and for `--hot` both of its parts.
export function compareOutputs(orders: Order[]): string[] {
  const folder = join(root, "out", "self-driver", "worlds");
  mkdirSync(folder, { recursive: true });
  const asked = orders.map(({ file, system, what }, at) => {
    const site = { system: findSystem(system), isTest: what === "tests", isHot: what === "hot" };
    const checked = checkProgram(file, site);
    const made = (): object => {
      if (what === "tests") return shapeOfOutput(emitTests(checked, site));
      if (what === "program") return shapeOfOutput(emitProgram(checked, site));
      const { program, module, shapes, shared } = emitHotBuild(checked, site.system);
      return { program: shapeOfOutput(program), module: shapeOfOutput(module), shapes: Object.fromEntries(shapes), shared_: shared };
    };
    // Writing the code asks for more functions, and the world has to have them.
    const want = made();
    const world = join(folder, `code-${at}.json`);
    writeFileSync(world, toJson(new World(checked.program, checked).all()));
    return { world, system, what, want };
  });
  const got = ask("output", asked.map(({ world, system, what }) => JSON.stringify({ world, system, what }))).split("\n");
  return orders.flatMap(({ file, system, what }, at) => {
    const name = `${file} ${system} ${what}`;
    const answer = got[at] ?? "";
    if (!answer.startsWith("{")) return [`${name}: ${answer}`];
    const sorted = (_: string, value: unknown): unknown => (typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);
    const lines = (value: unknown): string => JSON.stringify(value, sorted, 1).replaceAll("\\n", "\n");
    return differ(name, lines(JSON.parse(writeJson(asked[at]?.want ?? {}))), lines(JSON.parse(answer)));
  });
}

// ---- The inspector ----

function withClosures(sir: SirFn): SirFn[] {
  const inner = sir.blocks.flatMap(({ stmts }) => stmts.flatMap((stmt) => (stmt.kind === "assign" && stmt.value.kind === "closure" ? [stmt.value.body] : [])));
  return [sir, ...inner.flatMap(withClosures)];
}

const questionsAtMost = 80;

// Every variable of the entry: at the end of its function and in some lines near it.
function questionsOf({ program, store, entry, mainSir, testSirs }: Checked): Question[] {
  const own = program.fns.filter((fn) => fn.module === entry && fn.body).map((fn) => store.of(fn));
  const questions = new Map<string, Question>();
  for (const { locals } of [...own, ...(mainSir ? [mainSir] : []), ...testSirs].flatMap(withClosures)) {
    for (const { name, span } of locals) {
      if (name === undefined) continue;
      for (const line of [undefined, span.line, span.line + 1, span.line + 3]) questions.set(`${name} ${line}`, { name, ...(line !== undefined && { line }) });
    }
  }
  // Every question goes through its function anew, so a long program is asked about some of its variables.
  const all = [...questions.values()];
  const every = Math.ceil(all.length / questionsAtMost);
  return all.filter((_, at) => at % every === 0);
}

export function compareInspect(files: string[]): string[] {
  const folder = join(root, "out", "self-driver", "worlds");
  mkdirSync(folder, { recursive: true });
  const asked = files.map((file, at) => {
    const checked = checkProgram(file, { isTest: true });
    const world = join(folder, `${at}.json`);
    const questions = questionsOf(checked);
    writeFileSync(world, toJson(new World(checked.program, checked).all()));
    const answers = questions.map((one) => `== ${one.name} ${one.line ?? 0}\n${inspect(checked, one).map((it) => `${showAnswer(it)}\n`).join("")}`);
    return { world, questions: questions.map(({ name, line }) => ({ name, line: line ?? null })), answers: answers.join("") };
  });
  const got = ask("inspect", asked.map(({ world, questions }) => JSON.stringify({ world, questions }))).split(/^=== .*\n/m).slice(1);
  return files.flatMap((file, at) => differ(file, asked[at]?.answers ?? "", got[at] ?? ""));
}

// What `.d.ts` says about the types of all the functions in the file.
export function compareShapes(file: string): string[] {
  const checked = checkProgram(file, { isTest: true });
  const world = join(root, "out", "self-driver", "shapes.json");
  writeFileSync(world, toJson(new World(checked.program, checked).all()));
  const own = checked.program.fns.filter((fn) => fn.module === checked.entry && fn.body);
  const want = own.map((fn) => [...fn.params.map(({ type }) => type), fn.ok].map((type) => `${fn.name} ${shapeOf(type)}\n`).join("")).join("");
  const out = join(root, "out", "self-driver", "shapes.out");
  const child = Bun.spawnSync([exe, "debug", "shapes", world, out]);
  if (child.exitCode !== 0) throw new Error(`exit ${child.exitCode}: ${child.stdout}${child.stderr}`);
  return differ(file, want, readFileSync(out, "utf8"));
}

export const here = (path: string): string => relative(process.cwd(), path).replaceAll("\\", "/");

if (import.meta.main) {
  process.chdir(root);
  const [what, ...rest] = process.argv.slice(2);
  const start = performance.now();
  const programs = (glob: string): string[] => [...new Bun.Glob(glob).scanSync(".")].map((path) => path.replaceAll("\\", "/"));
  const compare = (): string[] => {
    if (what === "args") return compareArgs(commandLines(Number(rest[0] ?? 2000), Number(rest[1] ?? 1)));
    if (what === "inspect") return compareInspect(rest.length > 0 ? rest : programs("conformance/run/*.synd"));
    if (what === "output") return compareOutputs(rest.map((one) => one.split("=")).map(([file, system, kind]) => ({ file, system, what: kind }) as Order));
    if (what === "shapes") return rest.flatMap(compareShapes);
    return compareModules(rest.length > 0 ? rest : programs("conformance/**/*.synd").map((path) => `windows-x64 ${path}`));
  };
  const wrong = compare();
  console.log(wrong.slice(0, 8).join("\n"));
  console.log(`mismatches ${wrong.length} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
}
