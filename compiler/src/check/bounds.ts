import { fail } from "../parse/cursor.ts";
import type { Span } from "../diag.ts";
import type { Hir, Local } from "../sema/hir.ts";
import { isAdt, type Type } from "../sema/types.ts";
import { intervalOf } from "./limits.ts";

// Which indexes are known to lie inside of a list: only into such an element `xs.(i) = 5` may write. The proof opens
// the way to write so and nothing more: at run time the index is looked at anyway.
//
// `list` is a variable with the numbers of the fields that lead to the list: "12.0". All arrays of one size `N` have
// one name, "#7": nothing changes their length.
type Fact = { from: Fact[] } & (
  // index + gap < the length
  | { kind: "below"; list: string; index: Local; gap: bigint }
  // the length >= count
  | { kind: "long"; list: string; count: bigint }
  | { kind: "is"; index: Local; value: bigint }
  // index >= min
  | { kind: "low"; index: Local; min: bigint }
  // `for index, item in list`
  | { kind: "walk"; list: string; index: Local }
  // index <= max
  | { kind: "high"; index: Local; max: bigint }
);

// `i + 1`, `xs.len - 1` and `3`: a variable or a length, and what is added to it.
type Sum = { local?: Local; list?: string; more: bigint; from: Fact[] };
type Turn = { outside: Set<Fact>; dead: Set<Fact>; uses: { facts: Fact[]; span: Span; name: string }[] };

// The methods of a list after which it is not shorter than before.
const keepers = new Set(["add", "insert", "reserve", "set_at", "swap", "reverse", "shuffle", "sort", "sort_desc", "sort_by", "sort_by_desc", "get_mut"]);

// How a number changes: `i += 1` leaves it where it was not below, `i -= 1` where it was not above.
export type Way = "up" | "down" | undefined;

export const keepsLength = (type: Hir["type"], method: string): boolean => isAdt(type, "list") && keepers.has(method);

export class Bounds {
  private facts: Fact[] = [];
  private readonly turns: Turn[] = [];
  private isCalm = false;

  // What is learned inside holds only there, and what is lost inside is lost for good.
  scoped<T>(run: () => T): T {
    const before = new Set(this.facts);
    try {
      return run();
    } finally {
      this.facts = this.facts.filter((fact) => before.has(fact));
    }
  }

  // One of these runs and not the others, so none of them hears what another has lost.
  either<A, B>(first: () => A, second: () => B): [A, B] {
    const before = this.facts;
    const a = this.scoped(first);
    const left = new Set(this.facts);
    this.facts = before;
    const b = this.scoped(second);
    this.facts = this.facts.filter((fact) => left.has(fact));
    return [a, b];
  }

  // The body may run again after its own end, so what it loses must not have been relied on at its beginning.
  loop<T>(run: () => T, report: (check: () => void) => void): T {
    const turn: Turn = { outside: new Set(this.facts), dead: new Set(), uses: [] };
    this.turns.push(turn);
    let made: T;
    try {
      made = this.scoped(run);
    } finally {
      this.turns.pop();
    }
    const lost = turn.uses.find(({ facts }) => chainOf(facts).some((fact) => turn.outside.has(fact) && turn.dead.has(fact)));
    if (lost) {
      report(() => fail("E2101", lost.span, `the index is not proven for the next turn of the loop: \`${lost.name}\` or the index changes further down, so ask right before the write, \`if i < ${lost.name}.len\``));
    }
    return made;
  }

  // The place is about to be changed.
  change(place: Hir, way?: Way): void {
    if (this.isCalm || this.facts.length === 0) return;
    const path = pathOf(place);
    if (path === undefined) return;
    const local = place.kind === "local" ? place.local : undefined;
    const isLost = (fact: Fact): boolean => {
      if ("list" in fact && (`${fact.list}.`.startsWith(`${path}.`) || `${path}.`.startsWith(`${fact.list}.`))) return true;
      if (!("index" in fact) || fact.index !== local) return false;
      return !(way === "up" ? fact.kind === "low" : way === "down" && (fact.kind === "below" || fact.kind === "high"));
    };
    const dead = this.facts.filter(isLost);
    if (dead.length === 0) return;
    this.facts = this.facts.filter((fact) => !dead.includes(fact));
    for (const turn of this.turns) for (const fact of dead) turn.dead.add(fact);
  }

  // Changes in here leave the length as it is, or make the list longer.
  calm<T>(run: () => T): T {
    const before = this.isCalm;
    this.isCalm = true;
    try {
      return run();
    } finally {
      this.isCalm = before;
    }
  }

  // A variable has got its first value.
  declared(local: Local, value: Hir, length?: number): void {
    const path = pathOf({ kind: "local", local, type: local.type, span: local.span });
    if (length !== undefined && path !== undefined && isAdt(local.type, "list")) {
      this.facts.push({ kind: "long", list: path, count: BigInt(length), from: [] });
    }
    if (local.type.kind !== "int") return;
    const sum = this.sumOf(value);
    const low = this.leastOf(value);
    if (low) this.facts.push({ kind: "low", index: local, min: low.min, from: low.from });
    if (sum && !sum.local && sum.list === undefined) this.facts.push({ kind: "is", index: local, value: sum.more, from: [] });
    else if (sum) this.under({ local, more: 0n, from: [] }, { ...sum, more: sum.more + 1n });
  }

  // `i += step` does not make the number less. What has been known of it hangs on what is known of the step then.
  goesUp(place: Hir, step: Hir): boolean {
    const least = this.leastOf(step);
    if (!least || least.min < 0n) return false;
    if (place.kind === "local") for (const fact of this.facts) if (fact.kind === "low" && fact.index === place.local) fact.from.push(...least.from);
    return true;
  }

  private leastOf(hir: Hir): { min: bigint; from: Fact[] } | undefined {
    const sum = this.sumOf(hir);
    const known = (sum && this.lowOf(sum)) ?? (intervalOf(hir) && { min: intervalOf(hir)?.min ?? 0n, from: [] });
    if (known || hir.kind !== "math" || !["+", "*", "/"].includes(hir.op)) return known;
    const [left, right] = [this.leastOf(hir.left), this.leastOf(hir.right)];
    if (!left || !right) return undefined;
    const from = [...left.from, ...right.from];
    if (hir.op === "+") return { min: left.min + right.min, from };
    if (left.min < 0n || right.min < 0n) return undefined;
    return { min: hir.op === "*" ? left.min * right.min : 0n, from };
  }

  // `for i in from..to`: the end is computed once, before the first turn. The anchors tell of a list that gets shorter
  // in the middle.
  ends(from: Hir, to: Hir): { from: Sum | undefined; to: Sum | undefined } {
    const last = this.sumOf(to);
    const sum = last?.list === undefined ? last : { ...last, from: [...last.from, this.anchor(last.list)] };
    return { from: this.sumOf(from), to: sum };
  }

  private anchor(list: string): Fact {
    const fact: Fact = { kind: "long", list, count: 0n, from: [] };
    this.facts.push(fact);
    return fact;
  }

  counts(local: Local, { from, to }: ReturnType<Bounds["ends"]>): void {
    const low = from && this.lowOf(from);
    if (low) this.facts.push({ kind: "low", index: local, min: low.min, from: low.from });
    if (to) this.under({ local, more: 0n, from: [] }, { ...to, more: to.more + 1n });
  }

  // The condition has come out so.
  learn(cond: Hir, isTrue: boolean): void {
    if (cond.kind === "not") this.learn(cond.arg, !isTrue);
    if (cond.kind === (isTrue ? "both" : "either") && "left" in cond) {
      this.learn(cond.left, isTrue);
      this.learn(cond.right, isTrue);
    }
    if (cond.kind === "call" && !isTrue && cond.fn.name === "is_empty") {
      const list = lengthOf(cond);
      if (typeof list === "string") this.facts.push({ kind: "long", list, count: 1n, from: [] });
    }
    if (cond.kind !== "compare") return;
    const [left, right] = [this.sumOf(cond.left), this.sumOf(cond.right)];
    if (!left || !right) return;
    const op = isTrue ? cond.op : opposite[cond.op];
    const after = (sum: Sum): Sum => ({ ...sum, more: sum.more + 1n });
    if (op === "<") this.under(left, right);
    if (op === ">") this.under(right, left);
    if (op === "<=" || op === "==") this.under(left, after(right));
    if (op === ">=" || op === "==") this.under(right, after(left));
    // A length that is not zero is one at least.
    if (op === "!=") for (const [a, b] of [[left, right], [right, left]] as const) if (a.list !== undefined && a.more === 0n && !b.local && b.list === undefined && b.more === 0n) this.under(b, a);
  }

  // left < right
  private under(left: Sum, right: Sum): void {
    const from = [...left.from, ...right.from];
    const distance = left.more - right.more;
    if (left.local && !right.local && right.list === undefined) this.facts.push({ kind: "high", index: left.local, max: -distance - 1n, from });
    if (left.local && right.list !== undefined) this.facts.push({ kind: "below", list: right.list, index: left.local, gap: distance, from });
    else if (left.local && right.local) {
      for (const fact of [...this.facts]) {
        if (fact.kind === "high" && fact.index === right.local) this.facts.push({ kind: "high", index: left.local, max: fact.max - distance - 1n, from: [...from, fact] });
        if (fact.kind === "below" && fact.index === right.local) this.facts.push({ kind: "below", list: fact.list, index: left.local, gap: fact.gap + distance + 1n, from: [...from, fact] });
      }
    }
    const low = this.lowOf(left);
    if (!low) return;
    const least = low.min - right.more + 1n;
    if (right.list !== undefined) this.facts.push({ kind: "long", list: right.list, count: least, from: [...low.from, ...right.from] });
    else if (right.local) this.facts.push({ kind: "low", index: right.local, min: least, from: [...low.from, ...right.from] });
  }

  walks(index: Local, list: Hir): void {
    const path = pathOf(list);
    const size = sizeOf(list.type);
    if (size !== undefined) this.facts.push({ kind: "low", index, min: 0n, from: [] });
    if (typeof size === "string") this.facts.push({ kind: "below", list: size, index, gap: 0n, from: [] });
    if (typeof size === "bigint") this.facts.push({ kind: "high", index, max: size - 1n, from: [] });
    if (path !== undefined) this.facts.push({ kind: "walk", list: path, index, from: [] });
  }

  // Whether the index is one of an element that is there, or what is not known of it; `name` is how the list is called
  // in the program.
  proves(list: Hir, index: Hir, span: Span, name: string): "yes" | "no" | "low" | "walk" {
    const sum = this.sumOf(index);
    const own = pathOf(list);
    const isWalked = sum !== undefined && this.facts.some((fact) => fact.kind === "walk" && fact.list === own && fact.index === sum.local);
    if (isWalked && list.type.kind === "array") return "walk";
    // An array has no length that changes, so a path to it says nothing.
    const path = list.type.kind === "array" ? sizeOf(list.type) : own;
    if (path === undefined || !sum) return "no";
    const proof = this.proofOf(path, sum) ?? this.proofOf(path, this.valueOf(sum));
    if (!proof && isWalked) return "walk";
    if (!proof) return this.topOf(path, sum) ? "low" : "no";
    for (const turn of this.turns) turn.uses.push({ facts: [...sum.from, ...proof], span, name });
    return "yes";
  }

  // A variable that has not changed since it got a number written in the program.
  private valueOf(sum: Sum): Sum {
    const is = this.facts.findLast((fact) => fact.kind === "is" && fact.index === sum.local);
    return is?.kind === "is" ? { more: is.value + sum.more, from: [...sum.from, is] } : sum;
  }

  private topOf(list: string | bigint, { local, more }: Sum): Fact | undefined {
    if (typeof list === "bigint") return local && this.facts.findLast((fact) => fact.kind === "high" && fact.index === local && fact.max + more < list);
    return local && this.facts.findLast((fact) => fact.kind === "below" && fact.list === list && fact.index === local && fact.gap >= more);
  }

  // The newest facts go first: what the innermost loop has learned itself holds whatever its body does later.
  private proofOf(list: string | bigint, sum: Sum): Fact[] | undefined {
    if (sum.list !== undefined) return typeof list === "string" && sum.list === list && sum.more < 0n ? this.longOf(list, -sum.more) : undefined;
    const low = this.lowOf(sum, 0n);
    if (!low || low.min < 0n) return undefined;
    if (!sum.local) return typeof list === "bigint" ? (sum.more < list ? low.from : undefined) : this.longOf(list, sum.more + 1n);
    const top = this.topOf(list, sum);
    return top && [...low.from, top];
  }

  // What says that the list has so many elements.
  private longOf(list: string, count: bigint): Fact[] | undefined {
    for (const fact of this.facts.toReversed()) {
      if (fact.kind === "long" && fact.list === list && fact.count >= count) return [fact];
      if (fact.kind !== "below" || fact.list !== list) continue;
      const low = this.lowOf({ local: fact.index, more: fact.gap, from: [] }, count - 1n);
      if (low && low.min + 1n >= count) return [fact, ...low.from];
    }
    return undefined;
  }

  // The least that the number can be, or the newest fact that says it is not below `need`.
  private lowOf({ local, list, more, from }: Sum, need?: bigint): { min: bigint; from: Fact[] } | undefined {
    if (list !== undefined) {
      const long = this.facts.filter((fact) => fact.kind === "long" && fact.list === list);
      const most = long.reduce<Fact | undefined>((a, b) => (a?.kind === "long" && b.kind === "long" && a.count >= b.count ? a : b), undefined);
      return most?.kind === "long" ? { min: most.count + more, from: [...from, most] } : { min: more, from };
    }
    if (!local) return { min: more, from };
    const { type } = local;
    const known = intervalOf({ kind: "local", local, type, span: local.span })?.min ?? (type.kind === "int" && !type.isSigned ? 0n : undefined);
    let best = known === undefined ? undefined : { min: known, from: [] as Fact[] };
    if (need !== undefined && best && best.min + more >= need) return { min: best.min + more, from };
    for (const fact of this.facts.toReversed()) {
      if (fact.kind !== "low" || fact.index !== local || (best && fact.min <= best.min)) continue;
      best = { min: fact.min, from: [fact] };
      if (need !== undefined && best.min + more >= need) break;
    }
    return best && { min: best.min + more, from: [...from, ...best.from] };
  }

  private sumOf(hir: Hir): Sum | undefined {
    switch (hir.kind) {
      case "int":
        return { more: hir.value, from: [] };
      case "copy":
      case "move":
        return this.sumOf(hir.place);
      case "ref":
        return this.sumOf(hir.place);
      case "deref":
        return this.sumOf(hir.base);
      case "temp":
        return this.sumOf(hir.value);
      case "convert":
        return hir.type.kind === "int" ? this.sumOf(hir.arg) : undefined;
      case "local": {
        const { local } = hir;
        return local.known ? this.sumOf(local.known) : { local, more: 0n, from: [] };
      }
      case "call": {
        const [size] = hir.typeArgs;
        const list = hir.fn.name === "len" ? lengthOf(hir) : hir.fn.name === "_count" && size ? numberOf(size) : undefined;
        if (typeof list === "bigint") return { more: list, from: [] };
        return list === undefined ? undefined : { list, more: 0n, from: [] };
      }
      case "math": {
        if (hir.op !== "+" && hir.op !== "-") return undefined;
        const [left, right] = [this.sumOf(hir.left), this.sumOf(hir.right)];
        if (!left || !right) return undefined;
        const from = [...left.from, ...right.from];
        if (!right.local && right.list === undefined) return { ...left, more: hir.op === "+" ? left.more + right.more : left.more - right.more, from };
        return hir.op === "+" && !left.local && left.list === undefined ? { ...right, more: left.more + right.more, from } : undefined;
      }
      default:
        return undefined;
    }
  }
}

const opposite = { "==": "!=", "!=": "==", "<": ">=", ">=": "<", ">": "<=", "<=": ">" } as const;

// The facts and all that they were made of.
function chainOf(facts: Fact[]): Fact[] {
  const seen = new Set(facts);
  for (const fact of seen) for (const one of fact.from) seen.add(one);
  return [...seen];
}

const numberOf = (size: Type): string | bigint | undefined => (size.kind === "count" ? size.value : size.kind === "param" ? `#${size.param.id}` : undefined);

function sizeOf(type: Type): string | bigint | undefined {
  if (type.kind === "ref") return sizeOf(type.to);
  return type.kind === "array" ? numberOf(type.size) : undefined;
}

// `xs.len` and `xs.is_empty` of a list that has a name, or of an array.
function lengthOf({ fn, args }: Hir & { kind: "call" }): string | bigint | undefined {
  const [arg] = args;
  let type = arg?.type;
  while (type?.kind === "ref") type = type.to;
  if (!arg || !type || !fn.module.isStd) return undefined;
  return isAdt(type, "list") ? pathOf(arg) : sizeOf(type);
}

// References and boxes on the way have one owner each, so they are a part of the path like any other.
function pathOf(hir: Hir): string | undefined {
  switch (hir.kind) {
    case "local":
      return `${hir.local.id}`;
    case "field": {
      const base = pathOf(hir.base);
      return base === undefined ? undefined : `${base}.${hir.index}`;
    }
    case "deref":
      return pathOf(hir.base);
    case "ref":
    case "copy":
    case "move":
      return pathOf(hir.place);
    default:
      return undefined;
  }
}
