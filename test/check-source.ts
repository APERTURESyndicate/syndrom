import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DiagError, type Diag } from "../compiler/src/diag.ts";
import type { Checked } from "../compiler/src/driver/compile.ts";
import { checkProgram } from "./synd.ts";

export type Outcome = { diags: Diag[]; warnings: Diag[]; checked?: Checked };

// Checks sources given as text: the first one is the entry `t.synd`, the others lie next to it by their names.
export function checkSource(source: string | Buffer, others: Record<string, string> = {}): Outcome {
  // tools/self-sir.ts wants the sources themselves.
  const kept = process.env.SYND_KEEP_SOURCES;
  const dir = mkdtempSync(join(kept ?? tmpdir(), "synd-check-"));
  try {
    for (const [name, text] of Object.entries({ "t.synd": source, ...others })) {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    return { diags: [], ...checkProgram(join(dir, "t.synd")) };
  } catch (error) {
    if (error instanceof DiagError) return { diags: error.diags, warnings: [] };
    throw error;
  } finally {
    if (!kept) rmSync(dir, { recursive: true, force: true });
  }
}

// `code:line` of every error in order.
export function found(...lines: string[]): string[] {
  return checkSource(`${lines.join("\n")}\n`).diags.map(({ code, span }) => `${code}:${span.line}`);
}

// The same for a script: the lines given start at the second one.
export function script(...lines: string[]): string[] {
  return found("!script", ...lines);
}
