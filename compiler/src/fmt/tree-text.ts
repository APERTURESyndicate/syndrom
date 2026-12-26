import { DiagError } from "../diag.ts";
import { lexFile } from "../lex/lexer.ts";
import type { Program } from "../parse/ast.ts";
import { parseProgram } from "../parse/parser.ts";
import { sortMarkers } from "./markers.ts";
import { hasSpace, type Word } from "./spacing.ts";

export function parseSource(file: string, source: string): Program {
  const { tokens, inspects } = lexFile(file, source);
  return parseProgram(file, tokens, inspects);
}

const isWords = (value: unknown[]): value is Word[] =>
  typeof value[0] === "object" && value[0] !== null && "spaceBefore" in value[0];

// The parser keeps some lines as tokens (DSL blocks): there the changes that the printer makes are undone.
function normalizeWords(words: Word[]): Word[] {
  const sorted = sortMarkers(words, false);
  return sorted.map((word, at) => {
    const previous = sorted[at - 1];
    return { ...word, spaceBefore: previous ? hasSpace(previous, word) : true };
  });
}

// The tree without places, so that two writings of one program compare as equal.
export function treeText(program: Program): string {
  return JSON.stringify(program, (key, value: unknown) => {
    if (key === "span" || key === "mainSpan" || key === "loose") return undefined;
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "string") return value.replaceAll("\r\n", "\n");
    if (value instanceof Set) return [...value];
    // A reading of a line that is impossible: its message quotes the source, so only the code counts.
    if (value instanceof DiagError) return value.diags.map((diag) => diag.code);
    if (!Array.isArray(value)) return value;
    if (key === "markers") return [...(value as { name: string }[])].sort((a, b) => a.name.localeCompare(b.name));
    return isWords(value) ? normalizeWords(value) : value;
  });
}
