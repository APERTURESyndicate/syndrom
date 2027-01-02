import type { Diag } from "../diag.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn } from "../sema/defs.ts";
import type { SirStore } from "./store.ts";

const isInline = (fn: Fn): boolean => !fn.module.isStd && fn.markers.has("inline") && fn.body !== undefined;

// The functions `:inline` that lead back to themselves through others that are copied in too: there would be no end to it.
// Calls through a contract are not followed.
export function findEndless(program: Program, store: SirStore): Diag[] {
  const told = new Set<Fn>();
  return program.fns.filter(isInline).flatMap((fn): Diag[] => {
    const way = told.has(fn) ? undefined : wayBack(store, fn, fn, new Set());
    if (!way) return [];
    for (const one of way) told.add(one);
    const through = way.slice(1).map(({ name }) => `\`${name}\``);
    const message =
      through.length === 0
        ? `\`${fn.name}\` calls itself, so there would be no end to copying it in: take \`:inline\` off`
        : `\`${fn.name}\` calls itself through ${through.join(", ")}, so there would be no end to copying it in: take \`:inline\` off one of them`;
    return [{ code: "E1101", span: fn.span, message }];
  });
}

// The functions on the way from `from` to a call of `to`.
function wayBack(store: SirStore, from: Fn, to: Fn, seen: Set<Fn>): Fn[] | undefined {
  seen.add(from);
  const calls = store.of(from).blocks.flatMap(({ stmts }) => stmts.flatMap((stmt) => (stmt.kind === "call" ? [stmt.fn] : [])));
  if (calls.includes(to)) return [from];
  for (const fn of calls) {
    const rest = isInline(fn) && !seen.has(fn) ? wayBack(store, fn, to, seen) : undefined;
    if (rest) return [from, ...rest];
  }
  return undefined;
}
