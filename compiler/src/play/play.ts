// A program checked and run at once, inside of the page or of a test: nothing is installed and nothing is started.
import type { AnalyzeOptions } from "../check/analyze.ts";
import { checkProgram, type Checked } from "../check/program.ts";
import { DiagError, type Diag, type Span } from "../diag.ts";
import { parseSource } from "../fmt/tree-text.ts";
import { readSource } from "../source.ts";
import { systems, type System } from "../system.ts";
import { WasmModule } from "../wasm/module.ts";
import type { Host } from "./host.ts";
import { Runner } from "./machine.ts";

export type Told = { title: string; isOk: boolean; said: string };
export type PlayMode = "check" | "run" | "test";
export type Ended = { exit?: number; tests?: Told[] };
export type Ready = {
  mistakes: Diag[];
  warnings: Diag[];
  // Runs it from its beginning, as often as one likes.
  start?: (host: Host) => Ended;
};

const encoder = new TextEncoder();
const placeOf = (span: Span | undefined): string => (span ? ` at ${span.file}:${span.line}:${span.col}` : "");

// A program in the playground prints; it has no window.
export const playground: System = { ...systems.wasm, files: "plugin", title: "the playground" };

export function prepare(path: string, mode: PlayMode | "parse", options: AnalyzeOptions = {}): Ready {
  try {
    if (mode === "parse") {
      parseSource(path, readSource(path));
      return { mistakes: [], warnings: [] };
    }
    const checked = checkProgram(path, { system: playground, ...options, isTest: mode === "test" });
    const { warnings } = checked;
    if (mode === "check") return { mistakes: [], warnings };
    return { mistakes: [], warnings, start: mode === "test" ? prepareTests(checked) : prepareMain(checked) };
  } catch (error) {
    if (error instanceof DiagError) return { mistakes: error.diags, warnings: [] };
    throw error;
  }
}

function prepareMain({ program, store, mainSir }: Checked): (host: Host) => Ended {
  if (!mainSir) return () => ({ exit: 0 });
  const module = new WasmModule(program, store);
  const runner = new Runner(module.build([{ name: "main", ref: module.instance(mainSir, []) }]));
  return (host) => {
    const { code, trap } = runner.run("main", host);
    if (trap) host.err(encoder.encode(`trap: ${trap.reason}${placeOf(trap.span ?? (trap.isAtEnd ? mainSir.span : undefined))}\n`));
    return { exit: code };
  };
}

// Every test starts from the beginning, with a memory of its own.
function prepareTests({ program, store, tests, testSirs }: Checked): (host: Host) => Ended {
  // A `bench` measures time, and there is nothing in a page to measure it with.
  const chosen = testSirs.flatMap((sir, at) => (tests[at]?.isBench ? [] : [{ sir, title: tests[at]?.title ?? "" }]));
  const module = new WasmModule(program, store);
  const runner = new Runner(module.build(chosen.map(({ sir }, at) => ({ name: `test${at}`, ref: module.instance(sir, []) }))));
  return (host) => ({
    tests: chosen.map(({ title }, at) => {
      const { code, trap } = runner.run(`test${at}`, host);
      const said = trap ? `${trap.reason}${placeOf(trap.span)}` : code === 0 ? "" : `the test has ended the program with the code ${code}`;
      return { title, isOk: said === "", said };
    }),
  });
}
