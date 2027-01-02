import { DiagError, type Diag } from "../diag.ts";
import { findImpure } from "../interp/purity.ts";
import type { Program } from "../sema/collect.ts";
import { intType, unitType } from "../sema/types.ts";
import { findEndless } from "../sir/inline.ts";
import type { Cancel } from "../sir/lower.ts";
import type { SirFn } from "../sir/sir.ts";
import { analyze, type Analysis, type AnalyzeOptions } from "./analyze.ts";
import { findUneven } from "./rules.ts";

export type Checked = Analysis & { mainSir?: SirFn; testSirs: SirFn[] };

// Nobody can cancel the first task of the program, but `exit` ends it in the same way.
const firstTask = ({ canQuit }: Program): Cancel => (canQuit ? "leave" : "never");

// All that can be wrong with a program is found here: names and types first, then who owns what.
export function checkProgram(path: string, options: AnalyzeOptions = {}): Checked {
  const { diags, ...checked } = checkOwners(analyze(path, options));
  if (diags.length > 0) throw new DiagError(diags);
  return checked;
}

export function checkOwners(analysis: Analysis): Checked & { diags: Diag[] } {
  const { program, store, entry, main, tests } = analysis;
  for (const fn of program.fns) if (!fn.module.isStd && fn.body) store.of(fn);
  const source = { module: entry, typeParams: [], ret: intType, cancel: firstTask(program) };
  const mainSir = main && store.lower(main, { ...source, name: "main", span: main.value.span, isMain: true });
  const testSirs = tests.map(({ title, module, span, body }) => {
    return store.lower(body, { module, typeParams: [], ret: unitType, name: `test \`${title}\``, span, cancel: firstTask(program) });
  });
  const diags = [...store.diags, ...findImpure(program, store), ...findEndless(program, store), ...findUneven(program, store)];
  return { ...analysis, testSirs, ...(mainSir && { mainSir }), diags };
}
