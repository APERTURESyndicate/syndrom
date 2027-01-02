import { u8Type, type Type } from "../sema/types.ts";
import type { Asked, Even, Round } from "./rounds.ts";
import { nextOf, operandsOf, type Operand, type SirFn } from "./sir.ts";

// A loop that only counts how many bytes of two lists are the same: `while n < most and a.(at + n) == b.(from + n)`. As long
// as nothing else happens in a round, eight of them are done as well at a time. The last round is always left to the loop,
// so that every variable has in the end what it would have had.

type Item = { of: Asked; isWhole: boolean };

export function twinsOf(sir: SirFn, head: number, end: number, part: ReadonlySet<number>, all: ReadonlySet<number>, round: Round): [Asked, Asked] | undefined {
  const { counter, bound, asked, sizes, sums, facts } = round;
  if (bound.step !== 1n || facts.length > 0 || asked.length !== 2 || !asked.every(isByte)) return undefined;
  const calls = new Map(asked.map((one) => [one.stmt, one]));
  // What the variables of a round hold: an item or the answer that it lies in; what they say when it goes on.
  const items = new Map<number, Item>();
  const tags = new Set<number>();
  const says = new Map<number, "same" | "other" | "there">();
  const made = new Set([counter]);
  let pair: [Asked, Asked] | undefined;
  const itemOf = (arg: Operand): Asked | undefined => {
    if (!("place" in arg)) return undefined;
    const { local, proj } = arg.place;
    const item = items.get(local);
    const [step, ...more] = proj;
    if (!item || more.length > 0) return undefined;
    return item.isWhole ? (step?.kind === "field" && step.variant === 0 && step.index === 0 ? item.of : undefined) : step ? undefined : item.of;
  };
  for (let at = head; ; ) {
    const { stmts, term } = sir.blocks[at]!;
    for (const stmt of stmts) {
      if (stmt.kind === "dead") continue;
      if (!("dest" in stmt) || stmt.dest.proj.length > 0) return undefined;
      const { local } = stmt.dest;
      const read = operandsOf(stmt).flatMap((arg) => ("place" in arg ? [arg.place.local] : []));
      const value = stmt.kind === "assign" ? stmt.value : undefined;
      if (value?.kind === "tag") read.push(value.place.local);
      // What is left over from the round before would be wrong after a leap.
      if (read.some((one) => all.has(one) && !made.has(one))) return undefined;
      items.delete(local);
      tags.delete(local);
      says.delete(local);
      const call = stmt.kind === "call" ? calls.get(stmt) : undefined;
      if (call) items.set(local, { of: call, isWhole: true });
      else if (value?.kind === "use") {
        const item = itemOf(value.arg);
        if (item) items.set(local, { of: item, isWhole: false });
      } else if (value?.kind === "tag") {
        if (value.place.proj.length > 0 || !items.get(value.place.local)?.isWhole) return undefined;
        tags.add(local);
      } else if (value?.kind === "compare") {
        const [left, right] = [itemOf(value.left), itemOf(value.right)];
        const isSame = value.op === "==";
        if (left && right && left !== right && (isSame || value.op === "!=")) {
          says.set(local, isSame ? "same" : "other");
          pair = [left, right];
        } else if (isSame && value.right.kind === "const" && "place" in value.left && tags.has(value.left.place.local)) says.set(local, "there");
      } else if (stmt.kind === "call" ? !sizes.has(stmt) : value?.kind !== "math" || (!value.isProved && !sums.has(stmt))) return undefined;
      made.add(local);
    }
    const [to, ...others] = nextOf(term).filter((to) => part.has(to));
    if (to === undefined || others.length > 0 || (to === head) !== (at === end)) return undefined;
    if (term.kind === "if") {
      const said = "place" in term.cond ? says.get(term.cond.place.local) : undefined;
      if (said === "same" ? to !== term.then : said === "other" ? to !== term.else : said === undefined && at !== bound.at) return undefined;
      // Nothing in such a round can be cut short.
    } else if (term.kind !== "goto" && term.kind !== "check") return undefined;
    if (at === end) return pair;
    at = to;
  }
}

const isByte = ({ stmt, home, at }: Asked): boolean => stmt.fn.name === "get" && home.item === (u8Type as Type) && steepness(at) === 1n;

// By how much the number grows from round to round, when that is known.
function steepness(one: Even): bigint | undefined {
  if (one.isSteady) return 0n;
  if (one.kind !== "math") return one.kind === "round" ? 1n : undefined;
  const [left, right] = [steepness(one.left), steepness(one.right)];
  if (left === undefined || right === undefined) return undefined;
  if (one.op !== "*") return one.op === "+" ? left + right : left - right;
  const factor = one.left.isSteady ? one.left : one.right;
  return factor.kind === "leaf" && factor.value !== undefined ? factor.value * (left + right) : undefined;
}
