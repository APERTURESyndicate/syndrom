import type { Token } from "../lex/token.ts";

type Node = Record<string, unknown>;

const isObject = (value: unknown): value is Node => typeof value === "object" && value !== null && !(value instanceof Set) && !(value instanceof Error);

// Every object of the tree, the outer ones first; `below` says whether to go into it.
export function walk(node: unknown, visit: (node: Node) => boolean | void): void {
  if (Array.isArray(node)) {
    for (const one of node) walk(one, visit);
    return;
  }
  if (!isObject(node) || visit(node) === false) return;
  for (const [key, value] of Object.entries(node)) if (key !== "span") walk(value, visit);
}

// The lines where a name stands, by the name, also inside of strings. Any word counts: `min` in a limit as well.
export function mentions(tokens: Token[], found = new Map<string, number[]>()): Map<string, number[]> {
  for (const { kind, text, span, parts } of tokens) {
    if (kind === "id") found.set(text, [...(found.get(text) ?? []), span.line]);
    for (const part of parts ?? []) if (part.kind === "expr") mentions(part.tokens, found);
  }
  return found;
}
