import type { Diag } from "../diag.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn } from "../sema/defs.ts";
import type { SirFn } from "../sir/sir.ts";
import type { SirStore } from "../sir/store.ts";
import { outsideIntrinsics } from "./intrinsics.ts";

// A `fn:comptime` that nobody calls must be one all the same: it only computes. Calls through a contract are not
// followed, the computation itself stops at them.
export function findImpure(program: Program, store: SirStore): Diag[] {
  const known = new Map<Fn, string | undefined>();

  const reasonOf = (fn: Fn): string | undefined => {
    if (fn.intrinsic) return outsideIntrinsics.get(fn.intrinsic);
    // It does nothing at build time.
    if (fn.module.path === "std/core/_profile") return undefined;
    if (fn.extern) return `the call of \`${fn.name}\` from ${fn.extern.library}`;
    if (known.has(fn) || fn.owner?.kind === "trait" || !fn.decl) return known.get(fn);
    known.set(fn, undefined);
    const [first] = findIn(store.of(fn));
    known.set(fn, first?.reason);
    return first?.reason;
  };

  function* findIn(sir: SirFn): Generator<{ fn: Fn; reason: string; diag: Diag }> {
    for (const { stmts } of sir.blocks) {
      for (const stmt of stmts) {
        if (stmt.kind === "assign" && stmt.value.kind === "closure") yield* findIn(stmt.value.body);
        const fn = stmt.kind === "call" ? stmt.fn : stmt.kind === "assign" && stmt.value.kind === "fnValue" ? stmt.value.fn : undefined;
        const reason = fn && reasonOf(fn);
        if (!fn || reason === undefined) continue;
        const what = fn.name.startsWith("_") ? reason : `\`${fn.name}\` — ${reason}`;
        const message = `${what}: \`fn:comptime\` cannot do this, it only computes`;
        yield { fn, reason, diag: { code: "E4001", span: stmt.span, message } };
      }
    }
  }

  return program.fns
    .filter((fn) => !fn.module.isStd && fn.markers.has("comptime") && fn.body)
    .flatMap((fn) => [...findIn(store.of(fn))].map(({ diag }) => diag));
}
