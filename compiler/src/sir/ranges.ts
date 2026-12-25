import { intRange, type Limit, type Type } from "../sema/types.ts";
import { Bits, settle } from "./flow.ts";
import { nextOf, type Operand, type Place, type Rvalue, type SirFn, type SirStmt, type Term } from "./sir.ts";

// What is known about the variables before the program runs: the bounds of whole numbers and the values of constants.
// Only the inspector asks: LLVM finds the checks that can go by itself.

export type Known =
  | { kind: "int"; min: bigint; max: bigint }
  | { kind: "const"; value: number | boolean | string };

export type Facts = Map<number, Known>;

export type Ranges = {
  // What is known before each statement of a block and, last, before its end; nothing for a block never reached.
  points: (Facts[] | undefined)[];
  // The statements whose check at run time is not proved to be needless.
  checks: Set<SirStmt>;
};

const visitsBeforeWidening = 3;
const narrowingRounds = 30;

export function findRanges(sir: SirFn): Ranges {
  return new RangeFinder(sir).run();
}

class RangeFinder {
  // Variables that can change through a reference: nothing is claimed about them.
  private readonly lent: Bits;
  private readonly steps: bigint[];

  constructor(private readonly sir: SirFn) {
    this.lent = new Bits(sir.locals.length);
    const steps = new Set<bigint>();
    const see = (arg: Operand): void => {
      if (arg.kind === "const" && typeof arg.value === "bigint") for (const near of [-1n, 0n, 1n]) steps.add(arg.value + near);
    };
    for (const { stmts } of sir.blocks) {
      for (const stmt of stmts) {
        if (stmt.kind === "call") stmt.args.forEach(see);
        if (stmt.kind !== "assign") continue;
        const { value } = stmt;
        if (value.kind === "ref" && value.isMut) this.lent.add(value.place.local);
        if (value.kind === "math" || value.kind === "compare") [value.left, value.right].forEach(see);
        if (value.kind === "use") see(value.arg);
      }
    }
    this.steps = [...steps].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  run(): Ranges {
    const { blocks } = this.sir;
    const entry: (Facts | undefined)[] = blocks.map((_, at) => (at === 0 ? new Map() : undefined));
    const visits = blocks.map(() => 0);
    const links = (at: number): number[] => (blocks[at] ? nextOf(blocks[at].term) : []);
    settle(blocks.length, links, true, (at) => {
      const [block, start] = [blocks[at], entry[at]];
      if (!block || !start) return false;
      visits[at] = (visits[at] ?? 0) + 1;
      const facts = new Map(start);
      for (const stmt of block.stmts) this.step(facts, stmt);
      let isChanged = false;
      for (const [to, news] of this.leave(at, facts)) {
        const old = entry[to];
        const merged = old ? this.merge(old, news, (visits[to] ?? 0) > visitsBeforeWidening) : news;
        if (old && isSame(old, merged)) continue;
        entry[to] = merged;
        isChanged = true;
      }
      return isChanged;
    });
    for (let round = 0; round < narrowingRounds && this.sharpen(entry); round++);
    const checks = new Set<SirStmt>();
    const points = blocks.map((block, at) => {
      const start = entry[at];
      if (!start) return undefined;
      const facts = new Map(start);
      const seen = [new Map(facts)];
      for (const stmt of block.stmts) {
        if (this.needsCheck(facts, stmt)) checks.add(stmt);
        this.step(facts, stmt);
        seen.push(new Map(facts));
      }
      return seen;
    });
    return { points, checks };
  }

  // Widening overshoots; going round once more from what holds anyway brings the bounds back.
  private sharpen(entry: (Facts | undefined)[]): boolean {
    const news: (Facts | undefined)[] = entry.map((_, at) => (at === 0 ? new Map() : undefined));
    this.sir.blocks.forEach((block, at) => {
      const start = entry[at];
      if (!start) return;
      const facts = new Map(start);
      for (const stmt of block.stmts) this.step(facts, stmt);
      for (const [to, more] of this.leave(at, facts)) {
        const old = news[to];
        news[to] = old ? this.merge(old, more, false) : more;
      }
    });
    let isChanged = false;
    news.forEach((facts, at) => {
      const old = entry[at];
      if (facts && old ? !isSame(facts, old) : facts !== old) isChanged = true;
      entry[at] = facts;
    });
    return isChanged;
  }

  private operand(facts: Facts, arg: Operand): Known | undefined {
    switch (arg.kind) {
      case "const":
        return typeof arg.value === "bigint" ? { kind: "int", min: arg.value, max: arg.value } : { kind: "const", value: arg.value };
      case "str":
      case "strRef":
        return { kind: "const", value: arg.text };
      case "copy":
      case "move":
      case "peek":
        return (arg.place.proj.length === 0 ? facts.get(arg.place.local) : undefined) ?? ofType(arg.type);
      default:
        return undefined;
    }
  }

  private step(facts: Facts, stmt: SirStmt): void {
    if (stmt.kind === "dead" || stmt.kind === "forget") facts.delete(stmt.local);
    if (!("dest" in stmt) || stmt.dest.proj.length > 0) return;
    const { local } = stmt.dest;
    const value = stmt.kind === "assign" ? this.rvalue(facts, stmt.value, stmt.dest.type) : ofCall(stmt);
    if (value && !this.lent.has(local)) facts.set(local, value);
    else facts.delete(local);
  }

  private rvalue(facts: Facts, value: Rvalue, type: Type): Known | undefined {
    switch (value.kind) {
      case "use":
        return this.operand(facts, value.arg);
      case "convert": {
        const arg = this.operand(facts, value.arg);
        return arg?.kind === "int" && type.kind === "int" ? arg : ofType(type);
      }
      case "limit":
        return ofLimit(this.operand(facts, value.arg), value.limit, type);
      case "negate": {
        const arg = this.operand(facts, value.arg);
        if (arg?.kind === "const" && typeof arg.value === "number") return { kind: "const", value: -arg.value };
        return arg?.kind === "int" ? fit({ kind: "int", min: -arg.max, max: -arg.min }, type) : undefined;
      }
      case "not": {
        const arg = this.operand(facts, value.arg);
        return arg?.kind === "const" ? { kind: "const", value: !arg.value } : undefined;
      }
      case "math": {
        const exact = this.math(facts, value);
        return exact?.kind === "int" ? fit(exact, type) : (exact ?? ofType(type));
      }
      case "compare":
        return compared(value.op, this.operand(facts, value.left), this.operand(facts, value.right));
      default:
        return undefined;
    }
  }

  private math(facts: Facts, { op, left, right }: Rvalue & { kind: "math" }): Known | undefined {
    const [a, b] = [this.operand(facts, left), this.operand(facts, right)];
    if (a?.kind === "const" && b?.kind === "const" && typeof a.value === "number" && typeof b.value === "number") {
      const [x, y] = [a.value, b.value];
      const value = { "+": x + y, "-": x - y, "*": x * y, "/": x / y, "%": x % y }[op];
      return { kind: "const", value: left.type.kind === "float" && left.type.bits === 32 ? Math.fround(value) : value };
    }
    if (a?.kind !== "int" || b?.kind !== "int") return undefined;
    if (op === "+") return { kind: "int", min: a.min + b.min, max: a.max + b.max };
    if (op === "-") return { kind: "int", min: a.min - b.max, max: a.max - b.min };
    if (op === "%") {
      const size = most([b.min < 0n ? -b.min : b.min, b.max < 0n ? -b.max : b.max]) - 1n;
      if (size < 0n) return undefined;
      if (a.min === a.max && b.min === b.max) return { kind: "int", min: a.min % b.min, max: a.min % b.min };
      return { kind: "int", min: a.min >= 0n ? 0n : most([-size, a.min]), max: a.max <= 0n ? 0n : least([size, a.max]) };
    }
    if (op === "/" && b.min <= 0n && b.max >= 0n) return undefined;
    const corners = [a.min, a.max].flatMap((x) => [b.min, b.max].map((y) => (op === "*" ? x * y : x / y)));
    return { kind: "int", min: least(corners), max: most(corners) };
  }

  private needsCheck(facts: Facts, stmt: SirStmt): boolean {
    if (stmt.kind !== "assign") return false;
    const { value, dest } = stmt;
    if (value.kind === "limit") {
      const arg = this.operand(facts, value.arg);
      const wanted = ofLimit(undefined, value.limit, dest.type);
      return !(arg?.kind === "int" && wanted?.kind === "int" && arg.min >= wanted.min && arg.max <= wanted.max);
    }
    if (dest.type.kind !== "int") return false;
    if (value.kind === "negate") {
      const arg = this.operand(facts, value.arg);
      return !(arg?.kind === "int" && -arg.min <= intRange(dest.type).max);
    }
    if (value.kind !== "math" || value.isProved) return false;
    const exact = this.math(facts, value);
    const { min, max } = intRange(dest.type);
    return !(exact?.kind === "int" && exact.min >= min && exact.max <= max);
  }

  // The facts on every way out of the block; a condition says something about what it has compared.
  private leave(at: number, facts: Facts): [number, Facts][] {
    const block = this.sir.blocks[at];
    if (!block) return [];
    const { term, stmts } = block;
    if (term.kind === "goto") return [[term.to, facts]];
    // A trap leaves the block somewhere in the middle, before what is known at its end.
    if (term.kind === "check") return [[term.to, facts], [term.unwind, term.isTrap ? new Map() : facts]];
    if (term.kind === "trap" && term.unwind !== undefined) return [[term.unwind, new Map()]];
    if (term.kind === "switch") return this.choose(term, facts);
    if (term.kind !== "if") return [];
    const cond = this.operand(facts, term.cond);
    if (cond?.kind === "const") return [[cond.value ? term.then : term.else, facts]];
    const test = "place" in term.cond ? comparisonOf(stmts, term.cond.place) : undefined;
    if (!test) return [[term.then, facts], [term.else, facts]];
    const ways: [number, Facts][] = [];
    for (const [to, isTrue] of [[term.then, true], [term.else, false]] as const) {
      const news = new Map(facts);
      const op = isTrue ? test.op : opposite[test.op];
      const [a, b] = [this.operand(facts, test.left), this.operand(facts, test.right)];
      const canBe = this.narrow(news, stmts, test.left, op, a, b) && this.narrow(news, stmts, test.right, mirrored[op], b, a);
      if (canBe) ways.push([to, news]);
    }
    return ways;
  }

  private choose(term: Term & { kind: "switch" }, facts: Facts): [number, Facts][] {
    const known = this.operand(facts, term.value);
    const range = known?.kind === "int" ? known : undefined;
    const isPossible = (value: bigint): boolean => !range || (value >= range.min && value <= range.max);
    const { value: arg } = term;
    const ways = term.cases.filter(({ value }) => isPossible(value)).map(({ value, to }): [number, Facts] => {
      const news = new Map(facts);
      if ("place" in arg && arg.place.proj.length === 0 && !this.lent.has(arg.place.local)) news.set(arg.place.local, { kind: "int", min: value, max: value });
      return [to, news];
    });
    const isCovered = range && range.min === range.max && term.cases.some(({ value }) => value === range.min);
    return isCovered ? ways : [...ways, [term.else, facts]];
  }

  // Returns whether the comparison can come out this way at all.
  private narrow(facts: Facts, stmts: SirStmt[], arg: Operand, op: Compare, mine: Known | undefined, other: Known | undefined): boolean {
    if (mine?.kind !== "int" || other?.kind !== "int") return true;
    let { min, max } = mine;
    if (op === "<") max = least([max, other.max - 1n]);
    else if (op === "<=") max = least([max, other.max]);
    else if (op === ">") min = most([min, other.min + 1n]);
    else if (op === ">=") min = most([min, other.min]);
    else if (op === "==") [min, max] = [most([min, other.min]), least([max, other.max])];
    else if (other.min === other.max) {
      if (min === other.min) min++;
      if (max === other.max) max--;
    }
    if (min > max) return false;
    if (!("place" in arg) || arg.place.proj.length > 0) return true;
    for (const local of sourcesOf(stmts, arg.place.local)) if (!this.lent.has(local)) facts.set(local, { kind: "int", min, max });
    return true;
  }

  private merge(old: Facts, news: Facts, isWide: boolean): Facts {
    const merged: Facts = new Map();
    for (const [local, a] of old) {
      const b = news.get(local);
      if (a.kind === "int" && b?.kind === "int") {
        let [min, max] = [least([a.min, b.min]), most([a.max, b.max])];
        const type = this.sir.locals[local]?.type;
        if (isWide && type?.kind === "int") {
          const range = intRange(type);
          const lower = min;
          const upper = max;
          if (min < a.min) min = this.steps.findLast((step) => step <= lower && step >= range.min) ?? range.min;
          if (max > a.max) max = this.steps.find((step) => step >= upper && step <= range.max) ?? range.max;
        }
        merged.set(local, { kind: "int", min, max });
      } else if (a.kind === "const" && b?.kind === "const" && Object.is(a.value, b.value)) merged.set(local, a);
    }
    return merged;
  }
}

type Compare = "==" | "!=" | "<" | "<=" | ">" | ">=";
const opposite: Record<Compare, Compare> = { "==": "!=", "!=": "==", "<": ">=", ">=": "<", ">": "<=", "<=": ">" };
const mirrored: Record<Compare, Compare> = { "==": "==", "!=": "!=", "<": ">", ">": "<", "<=": ">=", ">=": "<=" };

const least = (values: bigint[]): bigint => values.reduce((a, b) => (b < a ? b : a));
const most = (values: bigint[]): bigint => values.reduce((a, b) => (b > a ? b : a));

function isSame(a: Facts, b: Facts): boolean {
  if (a.size !== b.size) return false;
  return [...a].every(([local, one]) => {
    const other = b.get(local);
    if (one.kind === "int") return other?.kind === "int" && one.min === other.min && one.max === other.max;
    return other?.kind === "const" && Object.is(one.value, other.value);
  });
}

function ofType(type: Type): Known | undefined {
  return type.kind === "int" ? { kind: "int", ...intRange(type) } : undefined;
}

function ofCall(stmt: SirStmt): Known | undefined {
  if (stmt.kind !== "call") return undefined;
  const { retLimit } = stmt.fn;
  return retLimit ? ofLimit(undefined, retLimit, stmt.dest.type) : ofType(stmt.dest.type);
}

// An operation that does not fit ends the program, so what comes after it is within the type.
function fit(value: Known & { kind: "int" }, type: Type): Known | undefined {
  if (type.kind !== "int") return undefined;
  const range = intRange(type);
  if (value.max < range.min || value.min > range.max) return { kind: "int", ...range };
  return { kind: "int", min: most([value.min, range.min]), max: least([value.max, range.max]) };
}

function ofLimit(arg: Known | undefined, limit: Limit, type: Type): Known | undefined {
  if (type.kind !== "int") return arg;
  const range = intRange(type);
  const min = typeof limit.min === "bigint" ? limit.min : range.min;
  const max = typeof limit.max === "bigint" ? limit.max : range.max;
  if (arg?.kind !== "int") return { kind: "int", min, max };
  if (arg.min >= min && arg.max <= max) return arg;
  if (limit.mode === "wrap" || arg.min > max || arg.max < min) {
    if (limit.mode !== "clamp") return { kind: "int", min, max };
    const edge = arg.min > max ? max : min;
    return { kind: "int", min: edge, max: edge };
  }
  return { kind: "int", min: most([arg.min, min]), max: least([arg.max, max]) };
}

function compared(op: Compare, a: Known | undefined, b: Known | undefined): Known | undefined {
  const answer = (value: boolean): Known => ({ kind: "const", value });
  if (a?.kind === "const" && b?.kind === "const") {
    if (op === "==") return answer(a.value === b.value);
    if (op === "!=") return answer(a.value !== b.value);
    return typeof a.value === "number" && typeof b.value === "number" ? answer(orderHolds(op, a.value, b.value)) : undefined;
  }
  if (a?.kind !== "int" || b?.kind !== "int") return undefined;
  const all = [a.min, a.max].flatMap((x) => [b.min, b.max].map((y) => orderHolds(op, x, y)));
  if (op === "==" || op === "!=") {
    if (a.max < b.min || b.max < a.min) return answer(op === "!=");
    return a.min === a.max && b.min === b.max ? answer((a.min === b.min) === (op === "==")) : undefined;
  }
  return all.every((one) => one === all[0]) ? answer(all[0] ?? false) : undefined;
}

function orderHolds<T extends number | bigint>(op: Compare, a: T, b: T): boolean {
  if (op === "<") return a < b;
  if (op === "<=") return a <= b;
  if (op === ">") return a > b;
  if (op === ">=") return a >= b;
  return op === "==" ? a === b : a !== b;
}

function comparisonOf(stmts: SirStmt[], cond: Place): { op: Compare; left: Operand; right: Operand } | undefined {
  const last = stmts.findLast((stmt) => "dest" in stmt && stmt.dest.local === cond.local);
  return last?.kind === "assign" && last.value.kind === "compare" && cond.proj.length === 0 ? last.value : undefined;
}

// The variable itself and those it was copied from in this block, as far as nothing has changed them since.
function sourcesOf(stmts: SirStmt[], local: number): number[] {
  const found = [local];
  const changed = new Set<number>();
  for (const stmt of stmts.toReversed()) {
    if (!("dest" in stmt)) continue;
    const { dest } = stmt;
    if (dest.local === found.at(-1) && dest.proj.length === 0 && stmt.kind === "assign" && stmt.value.kind === "use") {
      const { arg } = stmt.value;
      if (arg.kind === "copy" && arg.place.proj.length === 0 && !changed.has(arg.place.local)) found.push(arg.place.local);
    }
    changed.add(dest.local);
  }
  return found;
}
