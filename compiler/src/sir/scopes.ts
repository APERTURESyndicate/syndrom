import { nextOf, type SirFn, type SirStmt } from "./sir.ts";

// Where the variables with a name can be seen, for a debugger: each from its first value on until it goes out of scope.
// By then the older ones around it are still there, so every one of them has a scope of its own inside that of another.
export type Scopes = {
  // By blocks, the variables that can be seen where they begin, the oldest first.
  starts: number[][];
  // By variables, the one in whose scope it begins; -1 for those right in the function, nothing for those without a value.
  outer: (number | undefined)[];
};

// What can be seen after a statement.
export function seenAfter(sir: SirFn, seen: number[], stmt: SirStmt): number[] {
  if (stmt.kind === "dead") {
    const at = seen.indexOf(stmt.local);
    return at < 0 ? seen : seen.slice(0, at);
  }
  if (stmt.kind !== "assign" && stmt.kind !== "call" && stmt.kind !== "invoke") return seen;
  const { local, proj } = stmt.dest;
  const isNew = local > sir.paramCount && proj.length === 0 && sir.locals[local]?.name !== undefined && !seen.includes(local);
  return isNew ? [...seen, local] : seen;
}

export function findScopes(sir: SirFn): Scopes {
  const starts: (number[] | undefined)[] = [[]];
  const open = [0];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    const block = sir.blocks[at];
    if (!block) continue;
    const seen = block.stmts.reduce((before, stmt) => seenAfter(sir, before, stmt), starts[at] ?? []);
    for (const to of nextOf(block.term)) {
      const known = starts[to];
      const common = known ? known.slice(0, sameLength(known, seen)) : seen;
      if (known?.length === common.length) continue;
      starts[to] = common;
      open.push(to);
    }
  }
  const outer: (number | undefined)[] = [];
  sir.blocks.forEach(({ stmts }, at) => {
    let seen = starts[at] ?? [];
    for (const stmt of stmts) {
      const next = seenAfter(sir, seen, stmt);
      const made = next.length > seen.length ? next.at(-1) : undefined;
      if (made !== undefined) outer[made] ??= seen.at(-1) ?? -1;
      seen = next;
    }
  });
  return { starts: sir.blocks.map((_, at) => starts[at] ?? []), outer };
}

// The blocks in the order in which they run, those of a trap at the end. A line in two pieces, with another one between
// them, would stop a debugger twice.
export function runOrder(sir: SirFn): number[] {
  const order: number[] = [];
  const seen = new Set<number>();
  // A block that is left is there as `-1 - at`.
  const open = [0];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    if (at < 0) order.push(-1 - at);
    if (at < 0 || seen.has(at)) continue;
    seen.add(at);
    const block = sir.blocks[at];
    open.push(-1 - at, ...(block ? nextOf(block.term) : []));
  }
  return order.toReversed();
}

function sameLength(a: number[], b: number[]): number {
  const at = a.findIndex((local, index) => b[index] !== local);
  return at < 0 ? a.length : at;
}
