import type { Program } from "../sema/collect.ts";
import type { Type } from "../sema/types.ts";
import { nextOf, operandsIn, type SirFn, type SirStmt } from "./sir.ts";

// Where a function may be left in the middle because of a trap. What the user has written may be left anywhere: its
// variables are released, and nothing else is lost. A function of the library that works with raw memory may be left
// only as long as it has changed nothing there: afterwards a list may have a length without values.

// Operations that change memory which no variable owns, or what is known about it.
const changing = /^_(?:realloc|free|store|drop_at|forget|copy_mem|zero_mem|atomic_(?:add|store|swap|put)|cell_(?:store|put|add|sub|swap)\w*|run|std(?:out|err)_\w+)$/;

// By blocks, whether nothing has been changed yet where the block begins; nothing for a function that may be left anywhere.
export function findClean(program: Program, sir: SirFn): boolean[] | undefined {
  const { isStd, allowsUnsafe } = sir.module;
  if (isStd ? sir.isCut : !allowsUnsafe) return undefined;
  const clean = sir.blocks.map(() => true);
  const seen = sir.blocks.map(() => false);
  const queue = [0];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    const block = sir.blocks[at];
    if (!block) continue;
    seen[at] = true;
    const isClean = clean[at] && !block.stmts.some((stmt) => changes(program, sir, stmt));
    for (const to of nextOf(block.term)) {
      const isNews = !seen[to] || (clean[to] && !isClean);
      if (!isClean) clean[to] = false;
      if (isNews) queue.push(to);
    }
  }
  return clean;
}

export function changes({ solver }: Program, sir: SirFn, stmt: SirStmt): boolean {
  if (stmt.kind === "assign") {
    const { dest } = stmt;
    if (dest.proj.length === 0) return false;
    const type = sir.locals[dest.local]?.type;
    return dest.proj.some((step) => step.kind === "deref") || !type || solver.needsDrop(type);
  }
  if (stmt.kind !== "call") return false;
  const { fn, typeArgs, args } = stmt;
  if (fn.extern && !fn.intrinsic) return true;
  if (fn.intrinsic === "_load") return typeArgs.some((type) => solver.needsDrop(type));
  if (fn.intrinsic) return changing.test(fn.intrinsic);
  // Whoever is given an address may leave something there: a lock that is taken, a list that has grown.
  return args.some((arg) => arg.type.kind === "ptr");
}

// Whether the variable or its parts pass from hand to hand here, so that afterwards something else is to be released.
export function movesNothing({ solver }: Program, stmt: SirStmt): boolean {
  if (stmt.kind !== "assign") return false;
  const isPlain = (type: Type): boolean => !solver.needsDrop(type);
  return isPlain(stmt.dest.type) && operandsIn(stmt.value).every((arg) => arg.kind !== "move" || isPlain(arg.type));
}
