// Runs programs made by chance in three ways, which have to agree about every answer and every stop: while they are being
// built, as a debug program and as a release program, on a heap that finds whatever is lost, used after its end or
// given back twice:
//   bun tools/random-programs.ts [seed] [how many]
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiagError } from "../compiler/src/diag.ts";
import { link } from "../compiler/src/driver/build.ts";
import { checkProgram, compileProgram } from "../compiler/src/driver/compile.ts";
import type { Hir } from "../compiler/src/sema/hir.ts";
import { intType } from "../compiler/src/sema/types.ts";
import { randomCase, shared, type Case } from "../test/random-programs.ts";
import { watchHeap } from "../test/watched-heap.ts";

const pairs: [bigint, bigint][] = [[3n, -5n], [0n, 0n], [250n, 7n], [-1n, 9223372036854775807n]];

export type Tried = { answers: number; stops: number; wrong: string[] };

// One program of all the cases that pass the checker: it takes the number of a case and the two numbers for it.
// `refused` are those that did not pass for another reason than a number that never fits.
export function writeProgram(folder: string, seed: number, count: number): { path: string; cases: Case[]; refused: string[] } {
  mkdirSync(folder, { recursive: true });
  const refused: string[] = [];
  const cases: Case[] = [];
  for (let at = seed; at < seed + count; at++) {
    const one = randomCase(`c${at}`, at);
    const path = join(folder, "one.synd");
    writeFileSync(path, `${shared}\n${one.text}\nmain\n\tprint (${one.name} 1 2)\n`);
    try {
      checkProgram(path);
      cases.push(one);
    } catch (error) {
      if (!(error instanceof DiagError)) throw new Error(`${one.name}: ${error}`);
      const odd = error.diags.find(({ code, message }) => code !== "E2201" && !message.startsWith("number "));
      if (odd) refused.push(`${one.name}: ${odd.code} ${odd.message}\n${one.text.split("\n")[odd.span.line - shared.split("\n").length - 1]}`);
    }
  }
  const path = join(folder, "all.synd");
  const choice = cases.map(({ name }, at) => `\t${at === 0 ? "if" : "elif"} which == ${at}\n\t\tprint (${name} a b)\n`).join("");
  const start = "main\n\tgiven args\n\twhich ((given get 0 or \"\") to_int:safe) or -1\n\ta ((given get 1 or \"\") to_int:safe) or 0\n\tb ((given get 2 or \"\") to_int:safe) or 0\n";
  writeFileSync(path, `${shared}\n${cases.map(({ text }) => text).join("\n")}\n${start}${choice}`);
  return { path, cases, refused };
}

export async function runPrograms(folder: string, path: string, cases: Case[], partBytes?: number): Promise<Tried> {
  const plain = compileProgram(path);
  // What a program takes from the heap it also gives back, once.
  const output = { ...plain, ll: watchHeap(plain.ll) };
  const exes = [join(folder, "debug.exe"), join(folder, "release.exe")];
  await Promise.all(exes.map((exe, at) => link(output, exe, { release: at === 1, ...(partBytes && { partBytes }) })));

  const { program, entry } = checkProgram(path);
  const tried: Tried = { answers: 0, stops: 0, wrong: [] };
  const jobs = cases.flatMap(({ name }, which) => pairs.map((args) => ({ name, which, args })));
  const atBuild = ({ name, args }: (typeof jobs)[number]): string => {
    const def = entry.scope.get(name);
    const fn = def?.kind === "fn" ? def.fns[0] : undefined;
    if (!fn) throw new Error(`no function ${name}`);
    const { span } = fn;
    const call: Hir = { kind: "call", fn, typeArgs: [], args: args.map((value) => ({ kind: "int", value, type: intType, span })), type: fn.ret, span };
    try {
      const gave = program.evaluate(call, entry);
      return gave.kind === "str" ? `0 ${gave.text}` : `? ${gave.kind}`;
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      const [, reason = error.diags[0]?.message, place = ""] = /stopped: (.*) \((.*)\)$/.exec(error.diags[0]?.message ?? "") ?? [];
      return `101 trap: ${reason} at ${place}`;
    }
  };
  const expected = jobs.map(atBuild);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let at = next++; at < jobs.length; at = next++) {
      const { name, which, args } = jobs[at] as (typeof jobs)[number];
      const want = expected[at] ?? "";
      // The machine at build time has limits of its own.
      if (/million steps|MB of memory/.test(want)) continue;
      if (want.includes("assertion failed")) tried.wrong.push(`${name} ${args.join(" ")}: the number went outside the proven bound, ${want}`);
      if (want.startsWith("0")) tried.answers++;
      else tried.stops++;
      for (const exe of exes) {
        const child = Bun.spawn([exe, String(which), ...args.map(String)], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        const got = exitCode === 0 ? `0 ${stdout.slice(0, -1)}` : `${exitCode} ${stderr.trim()}`;
        if (got !== want) tried.wrong.push(`${name} ${args.join(" ")} ${exe === exes[0] ? "debug" : "release"}:\n  at build time ${want}\n  at run time   ${got}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return tried;
}

if (import.meta.main) {
  const [seed = 1, count = 100] = Bun.argv.slice(2).map(Number);
  const folder = join(import.meta.dir, "..", "out", "random", String(process.pid));
  const { path, cases, refused } = writeProgram(folder, seed, count);
  const { answers, stops, wrong } = await runPrograms(folder, path, cases);
  for (const one of [...refused.slice(0, 20), ...wrong.slice(0, 20)]) console.log(one);
  console.log(`programs ${cases.length} of ${count}, answers ${answers}, stops ${stops}; refusals without a reason ${refused.length}, mismatches ${wrong.length}`);
  if (refused.length + wrong.length > 0) process.exit(1);
  rmSync(folder, { recursive: true, force: true });
}
