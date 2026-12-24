import type { Span } from "../diag.ts";
import type { ExprOf } from "./ast.ts";

const escape = /^(?:\\u\{[0-9a-fA-F]*\}|\\[^]|\{\{|\}\}|\r\n|[^])/u;
const rawChar = /^(?:\r\n|[^])/u;

// Where the character number `at` of a string stands in the file; every `{…}` counts as one character.
export function placeIn({ parts, isRaw, span }: ExprOf<"str">, at: number): Span {
  let left = at;
  for (const part of parts) {
    if ("expr" in part) {
      if (left === 0) return part.span ?? span;
      left--;
      continue;
    }
    if (part.source === undefined || !part.span) return span;
    let { line, col } = part.span;
    let rest = part.source;
    while (rest !== "") {
      const [sign = ""] = (isRaw ? rawChar : escape).exec(rest) ?? [];
      const len = Array.from(sign).length;
      if (left === 0) return { ...part.span, line, col, len: sign.endsWith("\n") ? 1 : len };
      left--;
      rest = rest.slice(sign.length);
      col = sign.endsWith("\n") ? 1 : col + len;
      if (sign.endsWith("\n")) line++;
    }
  }
  return span;
}
