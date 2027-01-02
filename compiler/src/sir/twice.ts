import { substitute, substOf, type Subst } from "../sema/types.ts";
import { innermostLoops, type Loop } from "./flow.ts";
import { findInside } from "./inside.ts";
import type { Quiet } from "./quiet.ts";
import { resolveCall } from "./resolve.ts";
import { isPlace, isWide } from "./rounds.ts";
import { nextOf, type Block, type Operand, type SirFn, type SirLocal, type SirStmt, type Term } from "./sir.ts";
import type { SirStore } from "./store.ts";

// A loop that asks lists for items usually goes on when one is missing: `xs get i or 0`, `ys set_at:safe i x or unit`. As a
// rule these ways back into the loop are never taken, and yet LLVM has to reckon with them at every step. So such a loop is
// written down a second time without them: the program stays in this smooth copy as long as every item is there, and the
// first missing one leads out of it, through the rest of that round and on to the loop as it was. All the copies have the
// same statements with the same checks, so what the program does is the same as well.

export type Twice = {
  blocks: Block[];
  // For each of them the block that it was made of.
  origin: number[];
  // The variables of the function and those that the copies need besides.
  locals: SirLocal[];
};

type Call = SirStmt & { kind: "call" };

// By blocks, where they lead when an item is missing.
type Ways = (number | undefined)[];

// So many statements at most: a longer round gains little from it.
const MOST = 128;
// So many in a function, and calls so deep in it, still make it small.
const FEW = 24;
const DEEP = 2;

const askers = new Map([
  ["std/core/list", new Set(["get", "get_mut", "set_at", "swap"])],
  ["std/core/array", new Set(["get", "set_at"])],
  ["std/mem", new Set(["read"])],
  ["std/text", new Set(["byte"])],
]);

type QuietOf = (sir: SirFn, isQuiet: boolean) => Quiet | undefined;

const isAsking = (stmt: SirStmt): stmt is Call => stmt.kind === "call" && (askers.get(stmt.fn.module.path)?.has(stmt.fn.name) ?? false);

// `quiet`: the calls whose error nobody looks at; `quietOf` tells them for other functions. Nothing when there are no such
// loops.
export function writeTwice(store: SirStore, sir: SirFn, subst: Subst, quiet: Quiet | undefined, quietOf: QuietOf): Twice | undefined {
  // The variables that receive the answers.
  const answers = new Set(sir.blocks.flatMap(({ stmts }) => stmts.filter(isAsking).map(({ dest }) => dest.local)));
  if (answers.size === 0 && !sir.blocks.some(({ stmts }) => stmts.some((stmt) => isPlace(stmt) || isWide(stmt)))) return undefined;
  const ways = sir.blocks.map((block) => missing(block, answers));
  const blocks = [...sir.blocks];
  const origin = sir.blocks.map((_, at) => at);
  const locals = [...sir.locals];
  const copy = (numbers: number[], to: (next: number, from: number) => number, changed?: Map<number, Block>): void => {
    for (const at of numbers) {
      const { stmts, term } = changed?.get(at) ?? blocks[at]!;
      blocks.push({ stmts, term: renumbered(term, (next) => to(next, at)) });
      origin.push(at);
    }
  };
  // By the first block of a loop, that of its smooth copy.
  const starts = new Map<number, number>();
  const loops = innermostLoops(sir);
  for (const loop of loops) {
    const part = smoothPart(sir, loop, ways, (call) => isAsking(call) || isSmall(store, quietOf, call, subst, quiet?.calls.has(call) ?? false));
    if (!part) continue;
    const { smooth, isBroken } = part;
    const rest = restOf(sir, loop, smooth.map((at) => ways[at]));
    const [restAt, smoothAt] = [blocks.length, blocks.length + rest.length];
    const inRest = (next: number): number => (rest.includes(next) ? restAt + rest.indexOf(next) : next);
    // Where the smooth copy that begins at `start` goes on.
    const goOn = (start: number) => (next: number, from: number): number =>
      next === ways[from] || !smooth.includes(next) ? inRest(next) : start + smooth.indexOf(next);
    copy(rest, inRest);
    let begin = loop.head;
    if (isBroken) {
      copy(smooth, goOn(smoothAt));
      begin = smoothAt + smooth.indexOf(loop.head);
      starts.set(loop.head, begin);
    }
    const inside = findInside(store.program, sir, subst, locals, loop.head, smooth);
    if (!inside) continue;
    const [askAt, insideAt] = [blocks.length, blocks.length + inside.count];
    for (const block of inside.ask(askAt, insideAt + smooth.indexOf(loop.head), begin)) {
      blocks.push(block);
      origin.push(loop.head);
    }
    copy(smooth, goOn(insideAt), inside.blocks);
    starts.set(loop.head, askAt);
  }
  if (starts.size === 0) return undefined;
  // Whoever comes into such a loop from outside begins with the smooth copy.
  for (const { head, body } of loops) {
    const start = starts.get(head);
    if (start === undefined) continue;
    blocks.forEach(({ stmts, term }, at) => {
      if (body.has(origin[at]!) || !nextOf(term).includes(head)) return;
      blocks[at] = { stmts, term: renumbered(term, (next) => (next === head ? start : next)) };
    });
  }
  return { blocks, origin, locals };
}

// The blocks that are run while no item is missing, when it is worth it to have them twice. `isBroken`: whether one may be
// missing at all.
function smoothPart(sir: SirFn, { head, body }: Loop, ways: Ways, isShort: (call: Call) => boolean): { smooth: number[]; isBroken: boolean } | undefined {
  const smooth = new Set<number>();
  const queue = [head];
  let isRound = false;
  let isBroken = false;
  let count = 0;
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (smooth.has(at)) continue;
    smooth.add(at);
    const { stmts, term } = sir.blocks[at]!;
    for (const stmt of stmts) {
      if (stmt.kind === "invoke" || (stmt.kind === "call" && !isShort(stmt))) return undefined;
      if (stmt.kind !== "dead" && stmt.kind !== "forget") count++;
    }
    for (const next of nextOf(term)) {
      if (!body.has(next)) continue;
      if (next === ways[at]) isBroken = true;
      else if (next === head) isRound = true;
      else queue.push(next);
    }
  }
  return isRound && count <= MOST ? { smooth: [...smooth].sort((a, b) => a - b), isBroken } : undefined;
}

// What is run after a missing item until the round is over.
function restOf(sir: SirFn, { head, body }: Loop, ways: Ways): number[] {
  const rest = new Set<number>();
  const queue = ways.filter((way) => way !== undefined);
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (at === head || !body.has(at) || rest.has(at)) continue;
    rest.add(at);
    queue.push(...nextOf(sir.blocks[at]!.term));
  }
  return [...rest].sort((a, b) => a - b);
}

// Where the block leads when the item that has been asked for is missing, if that is what its end depends on.
function missing({ stmts, term }: Block, answers: Set<number>): number | undefined {
  if (term.kind !== "if") return undefined;
  const given = (arg: Operand): SirStmt | undefined => {
    if (!("place" in arg) || arg.place.proj.length > 0) return undefined;
    return stmts.findLast((stmt) => "dest" in stmt && stmt.dest.local === arg.place.local);
  };
  const test = given(term.cond);
  if (test?.kind !== "assign" || test.value.kind !== "compare" || test.value.op !== "==") return undefined;
  const { left, right } = test.value;
  const tag = given(left);
  if (right.kind !== "const" || tag?.kind !== "assign" || tag.value.kind !== "tag") return undefined;
  const { local, proj } = tag.value.place;
  if (proj.length > 0 || !answers.has(local)) return undefined;
  // `some` and `ok` are the first of their kinds.
  return right.value === 0n ? term.else : term.then;
}

// Whether the call becomes a few instructions in the place where it stands. With others in it a loop stays as it is: LLVM
// copies in what is called in one place rather than what is called in three.
function isSmall(store: SirStore, quietOf: QuietOf, { fn, typeArgs }: Call, subst: Subst, isQuiet: boolean, depth = 0): boolean {
  const found = resolveCall(store.program, fn, typeArgs.map((arg) => substitute(arg, subst)));
  if (found.kind !== "fn") return found.kind === "intrinsic";
  const { markers, module } = found.fn;
  // What is cold is never copied in.
  if ((markers.has("inline") && module.isStd) || markers.has("cold")) return true;
  if (markers.has("hot") || depth > DEEP) return false;
  const sir = store.of(found.fn);
  const stmts = sir.blocks.flatMap((block) => block.stmts).filter(({ kind }) => kind !== "dead" && kind !== "forget" && kind !== "unwinding");
  if (stmts.length > FEW || innermostLoops(sir).length > 0) return false;
  const quiet = quietOf(sir, isQuiet);
  const inner = substOf(sir.typeParams, found.typeArgs);
  return stmts.every((stmt) => {
    if (stmt.kind === "call") return isSmall(store, quietOf, stmt, inner, quiet?.calls.has(stmt) ?? false, depth + 1);
    // An error that nobody looks at is empty: there is nothing to release.
    return stmt.kind === "assign" || (stmt.kind === "drop" && quiet?.sources.has(stmt.place.local) === true);
  });
}

function renumbered(term: Term, to: (at: number) => number): Term {
  switch (term.kind) {
    case "goto":
      return { ...term, to: to(term.to) };
    case "if":
      return { ...term, then: to(term.then), else: to(term.else) };
    case "switch":
      return { ...term, cases: term.cases.map((one) => ({ ...one, to: to(one.to) })), else: to(term.else) };
    case "check":
      return { ...term, to: to(term.to), unwind: to(term.unwind) };
    case "trap":
      return term.unwind === undefined ? term : { ...term, unwind: to(term.unwind) };
    default:
      return term;
  }
}
