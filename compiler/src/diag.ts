import type { Fix } from "./fix.ts";
import { clean } from "./voice.ts";

export type Span = { file: string; line: number; col: number; len: number };

// A code that starts with `W` is a warning, any other is an error.
export type Diag = { code: string; span: Span; message: string };

// One line, whatever the names and the message have taken from the sources.
export const showPlace = ({ file, line, col }: Span): string => `${file}:${line}:${col}`;

export function renderDiag(d: Diag): string {
  const severity = d.code.startsWith("W") ? "warning" : "error";
  return clean(`${d.span.file}:${d.span.line}:${d.span.col}: ${severity}[${d.code}]: ${d.message}`);
}

// One object a line, for editors and other programs.
export function diagToJson({ code, span, message }: Diag, fixes: Fix[] = []): string {
  const severity = code.startsWith("W") ? "warning" : "error";
  const { file, line, col, len } = span;
  const edits = fixes.map((fix) => ({ line: fix.line, column: fix.col, length: fix.len, text: fix.text }));
  return JSON.stringify({ severity, code, file, line, column: col, length: len, message, ...(edits.length > 0 && { fixes: edits }) });
}

// By place inside a file; the files keep the order in which their first mistakes were found.
// What is said twice about one place is said once.
export function distinct(diags: Diag[]): Diag[] {
  const said = new Set<string>();
  return diags.filter(({ code, message, span: { file, line, col } }) => {
    const { size } = said;
    return said.add(`${file} ${line} ${col} ${code} ${message}`).size > size;
  });
}

export function sortDiags(diags: Diag[]): Diag[] {
  const files = [...new Set(diags.map((diag) => diag.span.file))];
  const place = ({ span }: Diag): number[] => [files.indexOf(span.file), span.line, span.col];
  return distinct(diags).sort((a, b) => {
    const [from, to] = [place(a), place(b)];
    return from.map((part, at) => part - (to[at] ?? 0)).find((difference) => difference !== 0) ?? 0;
  });
}

export class DiagError extends Error {
  readonly diags: Diag[];

  constructor(diags: Diag[]) {
    const sorted = sortDiags(diags);
    super(sorted.map(renderDiag).join("\n"));
    this.name = "DiagError";
    this.diags = sorted;
  }
}
