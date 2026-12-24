import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { systems } from "../compiler/src/system.ts";
import { parseExpect, type Expectation } from "./expect.ts";
import { buildExe, buildTests } from "./synd.ts";

// The same programs as in linux.test.ts, built for a Mac: test/macos.test.ts looks at the files, and what
// tools/macos-pack.ts makes of them is run on a real one.
export const root = join(import.meta.dir, "..");
const system = systems["macos-arm64"];
// Cases with this first line are about something that only Windows has.
const skipLine = "// only windows";
// Modules that are only for Windows so far.
const absent = /^use std\/(audio|gpu)$/m;

// `index` is the number of a test in the program; none for a program that is compared with its .expect.
export type MacCase = { program: string; title: string; index?: number; isIsolated: boolean; wanted: Expectation };
export type MacPrograms = { programs: string[]; cases: MacCase[]; wrong: string[] };

const read = (path: string): string => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");

const explain = (error: unknown): string => (error instanceof DiagError ? error.diags.map(renderDiag).join("\n") : String(error));

function sources(folder: string, only?: string): string[] {
  const names = readdirSync(join(root, folder)).filter((name) => name.endsWith(".synd")).sort();
  return names
    .map((name) => name.slice(0, -".synd".length))
    .filter((name) => only === undefined || name === only)
    .filter((name) => {
      const text = read(`${folder}/${name}.synd`);
      return !text.startsWith(skipLine) && !absent.test(text);
    });
}

async function buildRun(name: string, release: boolean, program: string, exe: string): Promise<MacCase[]> {
  await buildExe(`conformance/run/${name}.synd`, exe, { release, system });
  return [{ program, title: name, isIsolated: false, wanted: parseExpect(read(`conformance/run/${name}.expect`)) }];
}

async function buildStd(name: string, release: boolean, program: string, exe: string): Promise<MacCase[]> {
  const tests = await buildTests(`conformance/std/${name}.synd`, exe, { release, system });
  return tests.map(({ title, isIsolated }, index) => ({ program, title, index, isIsolated, wanted: { exit: 0, stdout: "" } }));
}

type Job = { program: string; build: (exe: string) => Promise<MacCase[]> };

function jobsOf(folder: "run" | "std", only?: string): Job[] {
  const build = folder === "run" ? buildRun : buildStd;
  return sources(`conformance/${folder}`, only).flatMap((name) => {
    const isDebugOnly = read(`conformance/${folder}/${name}.synd`).startsWith("// only debug");
    return (isDebugOnly ? [false] : [false, true]).map((release): Job => {
      const program = `${folder}-${name}-${release ? "release" : "debug"}`;
      return { program, build: (exe) => build(name, release, program, exe) };
    });
  });
}

// Builds all of them into the folder. The paths in the programs are those from the root of the repository, so the
// process has to stand there.
export async function buildMacPrograms(out: string, only?: string): Promise<MacPrograms> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const jobs = [...jobsOf("run", only), ...jobsOf("std", only)];
  const made = new Map<string, MacCase[]>();
  const wrong: string[] = [];
  const queue = [...jobs];
  const worker = async (): Promise<void> => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        made.set(job.program, await job.build(join(out, job.program)));
      } catch (error) {
        wrong.push(`${job.program}: ${explain(error)}`);
      }
    }
  };
  // Not more at once than the memory of the computer takes.
  await Promise.all(Array.from({ length: 3 }, worker));
  const programs = jobs.map(({ program }) => program).filter((program) => made.has(program));
  return { programs, cases: programs.flatMap((program) => made.get(program) ?? []), wrong };
}
