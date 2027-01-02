// The compiler that the tests are about. With SYNDROM_SELF=1 it is the one of self/, which `bun run test` builds first;
// without it the one in TypeScript.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DiagError, type Diag } from "../compiler/src/diag.ts";
import * as build from "../compiler/src/driver/build.ts";
import * as compile from "../compiler/src/driver/compile.ts";
import { runTests } from "../compiler/src/driver/test.ts";
import type { ProfilePlace } from "../compiler/src/sema/collect.ts";
import type { System } from "../compiler/src/system.ts";
import { exe } from "../tools/self-check.ts";

const root = join(import.meta.dir, "..");

export const isSelf = process.env.SYNDROM_SELF !== undefined;

// With SYNDROM_BRIDGE=<path of tools/self-bridge.ts> only the command line is that of self/: all that stands behind it
// answers from TypeScript.
function commandOf({ SYNDROM_BRIDGE }: NodeJS.ProcessEnv): string[] {
  if (isSelf) return [exe];
  return SYNDROM_BRIDGE === undefined ? [process.execPath, join(root, "compiler", "src", "cli.ts")] : [exe, "debug", "cli"];
}

export const command: string[] = commandOf(process.env);

// ---- What self/debug/compile.synd answers ----

type Found = { code: string; message: string; file: string; line: number; col: number; len: number };
type What = "check" | "program" | "tests" | "profiled" | "hot" | "wasm-file";
type Order = { what: What; system?: System; isRelease?: boolean; isTraced?: boolean; isDebug?: boolean; isNamed?: boolean; out?: string; ir?: string };
type Answer = {
  warnings: Diag[];
  tests: { title: string; isIsolated: boolean; line: number }[];
  places: { name: string; isFn: boolean; file: string; line: number }[];
  shapes: Record<string, string>;
};

const orderOf = (file: string, { what, system, isRelease = false, isTraced = false, isDebug = false, isNamed = false, out = "", ir = "" }: Order): string[] => [
  exe,
  "debug",
  "compile",
  JSON.stringify({ file, system: system?.name ?? "", what, isRelease, isTraced, isDebug, isNamed, out, ir }),
];

const diagOf = ({ code, message, file, line, col, len }: Found): Diag => ({ code, message, span: { file, line, col, len } });

function answerOf(code: number | null, stdout: string, stderr: string): Answer {
  if (code !== 0) throw new Error(`synd debug compile: exit ${code}\n${stdout}${stderr}`);
  const { refused, diags, warnings, ...answer } = JSON.parse(stdout) as Omit<Answer, "warnings"> & { refused: string | null; diags: Found[]; warnings: Found[] };
  if (refused !== null) throw new Error(refused);
  if (diags.length > 0) throw new DiagError(diags.map(diagOf));
  return { ...answer, warnings: warnings.map(diagOf) };
}

function askNow(file: string, order: Order): Answer {
  const child = Bun.spawnSync(orderOf(file, order), { cwd: process.cwd(), env: process.env });
  return answerOf(child.exitCode, child.stdout.toString(), child.stderr.toString());
}

async function ask(file: string, order: Order): Promise<Answer> {
  const child = Bun.spawn(orderOf(file, order), { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return answerOf(code, stdout, stderr);
}

function askForText(file: string, order: Order): { ll: string; answer: Answer } {
  const folder = join(root, "out", "self-ir");
  mkdirSync(folder, { recursive: true });
  const ir = join(folder, `${process.pid}-${Bun.randomUUIDv7()}.ll`);
  const answer = askNow(file, { ...order, ir });
  const ll = readFileSync(ir, "utf8");
  rmSync(ir);
  return { ll, answer };
}

// ---- What the tests call ----

export type Target = { system?: System };
export type TestCase = { title: string; isIsolated: boolean };

// Mistakes come as DiagError.
export function checkProgram(file: string, target: Target = {}): { warnings: Diag[]; checked?: compile.Checked } {
  if (isSelf) return { warnings: askNow(file, { ...target, what: "check" }).warnings };
  const checked = compile.checkProgram(file, target);
  return { warnings: checked.warnings, checked };
}

// The text for LLVM.
export function compileProgram(file: string, target: Target = {}): string {
  return isSelf ? askForText(file, { ...target, what: "program" }).ll : compile.compileProgram(file, undefined, target).ll;
}

export async function buildExe(file: string, out: string, { release, ...target }: Target & { release: boolean }): Promise<void> {
  if (isSelf) await ask(file, { ...target, what: "program", isRelease: release, isTraced: !release, out });
  else await build.buildExe(file, out, { ...target, release });
}

// A program for a page without LLVM.
export async function buildQuick(file: string, out: string, target: Target): Promise<void> {
  if (isSelf) await ask(file, { ...target, what: "wasm-file", out });
  else await build.buildQuick(file, out, target);
}

// The program that does the test whose number stands in SYNDROM_TEST.
export async function buildTests(file: string, out: string, { release, ...target }: Target & { release: boolean }): Promise<TestCase[]> {
  if (isSelf) return (await ask(file, { ...target, what: "tests", isRelease: release, isTraced: !release, out })).tests;
  const { output, tests } = compile.compileTests(file, { ...target, isTraced: !release });
  await build.link(output, out, { ...target, release });
  return tests;
}

// Runs the tests of a file here. `failed` has what each of them has said.
export async function testFile(file: string, release: boolean): Promise<{ count: number; failed: string[] }> {
  const failed: string[] = [];
  if (!isSelf) {
    const results = await runTests(file, {
      release,
      onResult: ({ title, line, isOk, output }) => {
        if (!isOk) failed.push(`${file}:${line} \`${title}\`\n${output}`);
      },
    });
    return { count: results.length, failed };
  }
  const child = Bun.spawn([...command, "test", file, ...(release ? ["--release"] : [])], { cwd: process.cwd(), env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const total = /^passed: (\d+), failed: (\d+)$/m.exec(stdout);
  if (!total) throw new Error(`exit ${child.exitCode}\n${stdout}${stderr}`);
  failed.push(...(stdout.match(/^FAIL .*\n(?: {5}.*\n)*/gm) ?? []));
  if (failed.length !== Number(total[2])) throw new Error(`did not pass ${total[2]}, but shown ${failed.length}\n${stdout}`);
  return { count: Number(total[1]) + failed.length, failed };
}

export async function buildProfiled(file: string, out: string, target: Target): Promise<ProfilePlace[]> {
  if (!isSelf) return build.buildProfiled(file, out, target);
  const { places } = await ask(file, { ...target, what: "profiled", isRelease: true, out });
  return places.map(({ name, isFn, file: from, line }) => ({ name, isFn, span: { file: from, line, col: 1, len: 1 } }));
}

export function compileHot(file: string): { ll: string; shapes: [string, string][] } {
  if (isSelf) {
    const { ll, answer } = askForText(file, { what: "hot" });
    return { ll, shapes: Object.entries(answer.shapes) };
  }
  const { program, shapes } = compile.compileHot(file);
  return { ll: program.ll, shapes: [...shapes] };
}
