// Compares the code that the compiler in `self/` writes with that of the one in TypeScript:
//   bun tools/self-llvm.ts parts|ll|tests|hot|profile [--target name] [parts of paths, or a file]
import { Glob } from "bun";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiagError } from "../compiler/src/diag.ts";
import { hotBuildNumber } from "../compiler/src/driver/compile.ts";
import { findSystem } from "../compiler/src/system.ts";
import { differences, parseJson, readJson } from "./json-diff.ts";
import { exe } from "./self-check.ts";
import { worldOf, type Mode } from "./self-world.ts";

const root = join(import.meta.dir, "..");
const folder = join(root, "out", "llvm");


const filesOf = (at: string): string[] => [...new Glob("*.synd").scanSync({ cwd: join(root, at) })].map((name) => `${at}/${name}`).sort();
const pick = (all: string[], parts: string[]): string[] => {
  const files = parts.filter((part) => part.endsWith(".synd") && !all.includes(part));
  return [...all.filter((path) => parts.length === files.length ? files.length === 0 : parts.some((part) => path.includes(part))), ...files];
};

export const programsOf = (parts: string[] = []): string[] => pick([...filesOf("bench/src"), ...filesOf("conformance/run")], parts);
export const testsOf = (parts: string[] = []): string[] => pick(filesOf("conformance/std"), parts);

const nameOf = (path: string): string => {
  mkdirSync(folder, { recursive: true });
  return join(folder, path.replace(/\W+/g, "-"));
};

// Layouts, meanings of calls and the functions that types have by themselves.
export function checkParts(path: string): string[] {
  const name = nameOf(path);
  const { world, parts } = worldOf(path);
  writeFileSync(`${name}.json`, world);
  writeFileSync(`${name}.parts.json`, parts);
  const child = Bun.spawnSync([exe, "debug", "parts", `${name}.json`, `${name}.parts.json`, `${name}.self.json`], { cwd: root });
  if (child.exitCode !== 0) return [`${path}: exit ${child.exitCode}: ${child.stdout}${child.stderr}`];
  return differences(parseJson(parts), readJson(`${name}.self.json`), 3).map((line) => `${path}: ${line}`);
}

export type Way = { target?: string; mode?: Mode; isProfiled?: boolean };

// The first line that is not the same.
function firstOther(what: string, right: string, ours: string): string[] {
  if (right === ours) return [];
  const [a, b] = [right.split("\n"), ours.split("\n")];
  const at = a.findIndex((line, index) => line !== b[index]);
  const show = (line: string | undefined): string => (line ?? "no").slice(0, 200);
  return [`${what}:${at + 1}: ${show(a[at])} | ${show(b[at])}`];
}

// What our compiler says to a world: its answer lies in files that begin with `out`.
export function writeCode(world: string, out: string, target: string, what: string): { code: number; text: string } {
  const child = Bun.spawnSync([exe, "debug", "ll", world, out, "runtime", target, what], { cwd: root });
  return { code: child.exitCode ?? -1, text: `${child.stdout}${child.stderr}` };
}

// The whole code, byte by byte.
export function checkCode(path: string, { target = "windows-x64", mode = "program", isProfiled = false }: Way = {}): string[] {
  const system = findSystem(target);
  const name = `${nameOf(path)}.${target}.${mode}${isProfiled ? ".profile" : ""}`;
  const right = worldOf(path, { system, mode, isProfiled });
  writeFileSync(`${name}.json`, right.world);
  writeFileSync(`${name}.ll`, right.ll);
  if (right.module !== undefined) writeFileSync(`${name}.module.ll`, right.module);
  const what = mode === "hot" ? `${hotBuildNumber(system)}` : mode;
  const { code, text } = writeCode(`${name}.json`, `${name}.self`, target, what);
  if (code !== 0) return [`${path}: exit ${code}: ${text}`];
  const read = (end: string): string => readFileSync(`${name}.self${end}`, "utf8");
  const found = firstOther(name, right.ll, read(""));
  if (right.module !== undefined) found.push(...firstOther(`${name}.module`, right.module, read(".module")));
  const compare = (what: string, text: string): void =>
    void found.push(...differences(JSON.parse(text), JSON.parse(read(`.${what}`)), 3).map((line) => `${name}.${what}: ${line}`));
  if (right.report !== undefined) compare("report", right.report);
  compare("about", right.about);
  return found;
}

// Some programs are not for every system: those are counted apart.
export function checkAll(paths: string[], check: (path: string) => string[]): { wrong: string[]; skipped: string[] } {
  const [wrong, skipped]: [string[], string[]] = [[], []];
  for (const path of paths) {
    try {
      wrong.push(...check(path));
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      skipped.push(`${path}: ${error.diags[0]?.message}`);
    }
  }
  return { wrong, skipped };
}

if (import.meta.main) {
  process.chdir(root);
  const [what = "ll", ...rest] = process.argv.slice(2);
  const at = rest.indexOf("--target");
  const [, target] = at < 0 ? [] : rest.splice(at, 2);
  const start = performance.now();
  const paths = what === "tests" ? testsOf(rest) : programsOf(rest);
  const way: Way = { ...(target && { target }), mode: what === "tests" || what === "hot" ? what : "program", isProfiled: what === "profile" };
  const { wrong, skipped } = checkAll(paths, what === "parts" ? checkParts : (path) => checkCode(path, way));
  for (const line of [...skipped.map((one) => `skipped ${one}`), ...wrong]) console.log(line);
  console.log(`programs ${paths.length - skipped.length}, skipped ${skipped.length}, mismatches ${wrong.length} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  process.exit(wrong.length === 0 ? 0 : 1);
}
