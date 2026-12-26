// The code of whole programs from the compiler in Syndrom, against the one in TypeScript: the text for LLVM has to be the
// same byte by byte, and so do the mistakes and the warnings.
//   bun tools/self-output.ts [parts of paths] [--system windows-x64,linux-x64,…] [--part 1/4] [--profiled|--hot|--traced|--lib|--debug]
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { libraryOut } from "../compiler/src/args.ts";
import { DiagError, type Diag } from "../compiler/src/diag.ts";
import { compileHot, compileProfiled, compileProgram, compileTests } from "../compiler/src/driver/compile.ts";
import { findSystem, hostSystem, type System } from "../compiler/src/system.ts";
import { exe, sourcesOf } from "./self-check.ts";

const root = join(import.meta.dir, "..");
// `hot` is a program that waits for new versions of its functions `:hot`, and `module` is such a version. `traced` is a
// program as a build without --release has it. `lib` is a library, compared with its header and its module for Python, `debug` a program
// for a debugger.
export type What = "program" | "traced" | "debug" | "tests" | "profiled" | "hot" | "module" | "lib";
type Found = { code: string; message: string; file: string; line: number; col: number; len: number };
type Answer = { refused: string | null; diags: Found[]; warnings: Found[]; shapes: Record<string, string>; header: string; python: string };
type Want = { ll: string; said: string[]; shapes?: Map<string, string>; beside?: string; refused?: string };

const isPlain = (what: What): boolean => what === "program" || what === "traced" || what === "debug";
const modeOf = (what: What): { isTraced: boolean; isDebug: boolean } => ({ isTraced: what === "traced" || what === "debug", isDebug: what === "debug" });

const showDiag = ({ code, message, span }: Diag): string => `${span.file}:${span.line}:${span.col}+${span.len} ${code} ${message}`;
const showFound = ({ code, message, ...span }: Found): string => showDiag({ code, message, span });

function wantOf(file: string, what: What, system: System): Want {
  try {
    const target = { system };
    if (what === "tests") return { ll: compileTests(file, target).output.ll, said: [] };
    if (what === "profiled") return { ll: compileProfiled(file, undefined, target).output.ll, said: [] };
    if (what === "hot" || what === "module") {
      const { program, module, shapes } = compileHot(file, undefined, target);
      return { ll: (what === "hot" ? program : module).ll, said: [], shapes };
    }
    if (what === "lib") {
      const { ll, lib } = compileProgram(file, undefined, { ...target, lib: libraryOut(file, undefined, system).lib });
      return { ll, said: [], beside: `${lib?.header}${lib?.python}` };
    }
    const warnings: Diag[] = [];
    const { ll } = compileProgram(file, (diag: Diag) => warnings.push(diag), { ...target, ...modeOf(what) });
    return { ll, said: warnings.map(showDiag) };
  } catch (error) {
    if (error instanceof DiagError) return { ll: "", said: error.diags.map(showDiag) };
    if (error instanceof Error) return { ll: "", said: [], refused: error.message };
    throw error;
  }
}

export function compareOutput(file: string, what: What, system: System = hostSystem): string[] {
  const folder = join(root, "out", "self", "output");
  mkdirSync(folder, { recursive: true });
  const ir = join(folder, `${process.pid}.ll`);
  rmSync(ir, { force: true });
  const name = `${file} ${what} ${system.name}`;
  const child = Bun.spawnSync([exe, "debug", "compile", JSON.stringify({ file, system: system.name, what: isPlain(what) ? "program" : what, isRelease: false, ...modeOf(what), out: "", ir })], { cwd: root });
  if (child.exitCode !== 0) return [`${name}: exit ${child.exitCode} ${child.stdout}${child.stderr}`.slice(0, 600)];
  const answer = JSON.parse(child.stdout.toString()) as Answer;
  const { ll, said, shapes = new Map<string, string>(), beside = "", refused = null } = wantOf(file, what, system);
  if (answer.refused !== refused) return [`${name}: ${refused} | ${answer.refused}`];
  if (refused !== null) return [];
  const isWrong = answer.diags.length > 0;
  const have = (isWrong ? answer.diags : isPlain(what) ? answer.warnings : []).map(showFound);
  if (said.join("\n") !== have.join("\n")) return [`${name}: ${JSON.stringify(said.slice(0, 3))} | ${JSON.stringify(have.slice(0, 3))}`];
  if (isWrong) return [];
  const [mine, theirs] = [JSON.stringify(Object.entries(answer.shapes)), JSON.stringify([...shapes])];
  if (mine !== theirs) return [`${name}: ${theirs.slice(0, 300)} | ${mine.slice(0, 300)}`];
  const isSame = beside === `${answer.header}${answer.python}`;
  const got = readFileSync(ir, "utf8");
  rmSync(ir);
  if (!isSame) return [`${name}: the header or the module for Python differs`];
  if (got === ll) return [];
  const [a, b] = [ll.split("\n"), got.split("\n")];
  const at = a.findIndex((line, number) => line !== b[number]);
  return [`${name}: line ${at + 1} of ${a.length} and ${b.length}: ${a[at]?.slice(0, 200)} | ${b[at]?.slice(0, 200)}`];
}

export const whatOf = (file: string): What => (/^conformance\/(std\/|plugin\/host)/.test(file) ? "tests" : "program");

if (import.meta.main) {
  process.chdir(root);
  const given = process.argv.slice(2);
  const take = (name: string): string | undefined => {
    const at = given.indexOf(name);
    return at < 0 ? undefined : given.splice(at, 2)[1];
  };
  const systems = (take("--system") ?? hostSystem.name).split(",").map(findSystem);
  const [number = 1, count = 1] = (take("--part") ?? "1/1").split("/").map(Number);
  const kinds = given.includes("--profiled") ? (["profiled"] as const) : given.includes("--hot") ? (["hot", "module"] as const) : given.includes("--traced") ? (["traced"] as const) : given.includes("--lib") ? (["lib"] as const) : given.includes("--debug") ? (["debug"] as const) : undefined;
  const parts = given.filter((word) => !word.startsWith("--"));
  const paths = sourcesOf(parts.length > 0 ? parts : ["conformance/run", "conformance/std"]).filter((_, at) => at % count === number - 1);
  let wrong = 0;
  for (const path of paths) {
    for (const system of systems) {
      for (const one of (kinds ?? [whatOf(path)]).flatMap((what) => compareOutput(path, what, system))) {
        console.log(one);
        wrong++;
      }
    }
  }
  console.log(`programs ${paths.length}, systems ${systems.length}, differences ${wrong}`);
  process.exit(wrong > 0 ? 1 : 0);
}
