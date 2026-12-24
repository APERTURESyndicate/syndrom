import type { Span } from "../diag.ts";
import type { Token } from "../lex/token.ts";

export type Line = { tokens: Token[]; children: Line[]; span: Span };

function spanOf(first: Token, last: Token): Span {
  // A line continued inside parentheses ends on another physical line; the span then covers the first token only.
  const len = last.span.line === first.span.line ? last.span.col + last.span.len - first.span.col : first.span.len;
  return { ...first.span, len };
}

export function buildLines(tokens: Token[]): Line[] {
  const root: Line[] = [];
  const stack: Line[][] = [root];
  let current: Token[] = [];
  for (const token of tokens) {
    const level = stack.at(-1) ?? root;
    if (token.kind === "indent") {
      let parent = level.at(-1);
      if (!parent) {
        // An indented first line has no opener; an empty line stands in so that the parser can report it.
        parent = { tokens: [], children: [], span: token.span };
        level.push(parent);
      }
      stack.push(parent.children);
    } else if (token.kind === "dedent") {
      stack.pop();
    } else if (token.kind === "nl") {
      const first = current[0];
      const last = current.at(-1);
      if (first && last) level.push({ tokens: current, children: [], span: spanOf(first, last) });
      current = [];
    } else if (token.kind !== "eof") {
      current.push(token);
    }
  }
  return root;
}
