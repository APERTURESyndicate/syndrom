import type { CompareOp } from "../parse/ast.ts";
import type { Program } from "../sema/collect.ts";
import { intType, isNumber, partType, substitute, type Subst, type Type, type TypeOf } from "../sema/types.ts";
import { nextOf, operandsOf, type Operand, type Place, type Proj, type SirFn, type SirStmt } from "./sir.ts";

// What the rounds of a loop that counts have in common: the numbers in it that grow or fall evenly, the lists that it leaves
// in their places, and where in them it asks for items.

export type Call = SirStmt & { kind: "call" };

// A whole number that grows or falls evenly with the number of the round. `slope`: whether it grows (1), falls (-1), stays
// (0), or nobody knows (nothing).
export type Even = { key: string; slope: number | undefined; isSteady: boolean } & (
  | { kind: "round" }
  | { kind: "leaf"; arg: Operand; value?: bigint }
  // How many items the list has.
  | { kind: "size"; home: Home }
  | { kind: "math"; op: "+" | "-" | "*"; left: Even; right: Even }
);

// A list, an array or a block of numbers that the loop leaves in its place.
export type Home = { key: string; owner: Place; type: Type; item: Type };

// Where the numbers of the rounds end: at `last + add`, the greatest one that a round begins with.
// `at`: the block with the test.
export type Bound = { last: Even; add: bigint; step: bigint; isAsked: boolean; at: number };

// A call that asks for an item or puts one into its place. `last`: the place of the last one, when it is for several.
export type Asked = { stmt: Call; home: Home; at: Even; last: Even; isHead: boolean };

// What has to be true in every round.
export type Fact = { left: Even; op: "<" | ">="; right: Even };

// Longer steps are no steps from item to item.
const far = 1n << 16n;

const placeOf = (arg: Operand): Place | undefined => ("place" in arg ? arg.place : undefined);

export const theRound: Even = { kind: "round", key: "i", slope: 1, isSteady: false };

export const isLang = (type: Type, lang: string): type is TypeOf<"adt"> => type.kind === "adt" && type.def.lang === lang;

const keyOf = ({ local, proj }: Place): string => `${local}${proj.map((step) => (step.kind === "field" ? `.${step.variant}.${step.index}` : "^")).join("")}`;

// Nothing when the loop is not one that counts, or when it asks for nothing at such numbers.
export function findRound(program: Program, sir: SirFn, subst: Subst, head: number, part: number[]): { round: Round; end: number; filled: Filled } | undefined {
  const end = endOf(sir, head, part);
  if (end === undefined) return undefined;
  const filled = filledIn(sir, part);
  const round = countersOf(sir, part, filled).map((local) => walk(program, sir, subst, head, end, part, filled, local)).find((one) => one !== undefined);
  return round && { round, end, filled };
}

// Where every whole round ends; nothing when the rounds end in several places.
function endOf(sir: SirFn, head: number, part: number[]): number | undefined {
  const ends = part.filter((at) => nextOf(sir.blocks[at]!.term).includes(head));
  return ends.length === 1 ? ends[0] : undefined;
}

// The next block that every way from this one to the end of the round goes through, and those that lie on some of the ways
// to it.
function meetingOf(sir: SirFn, head: number, end: number, part: Set<number>, from: number): { at: number; between: Set<number> } | undefined {
  const inner = (at: number): number[] => (at === end ? [] : nextOf(sir.blocks[at]!.term).filter((next) => part.has(next) && next !== head));
  const reach = (without?: number): Set<number> => {
    const seen = new Set<number>();
    const queue = inner(from);
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      if (at === without || seen.has(at)) continue;
      seen.add(at);
      queue.push(...inner(at));
    }
    return seen;
  };
  let nearest: { at: number; between: Set<number> } | undefined;
  for (const at of reach()) {
    const between = reach(at);
    if ((at === end || !between.has(end)) && (!nearest || between.size < nearest.between.size)) nearest = { at, between };
  }
  return nearest;
}

export type Filled = {
  // The variables that a round changes at all, and those that may change through a reference or in parts.
  all: Set<number>;
  wild: Set<number>;
  // The variables that are one and the same number all the time, like the step of `for i in 0..n step 4`.
  fixed: Map<number, bigint>;
};

function filledIn(sir: SirFn, part: number[]): Filled {
  const [all, wild] = [new Set<number>(), new Set<number>()];
  for (const at of part) {
    for (const stmt of sir.blocks[at]!.stmts) {
      if (!("dest" in stmt)) continue;
      all.add(stmt.dest.local);
      if (stmt.dest.proj.length > 0) wild.add(stmt.dest.local);
    }
  }
  // Whoever has a reference may use it at any time.
  for (const { stmts } of sir.blocks) {
    for (const stmt of stmts) {
      if (stmt.kind !== "assign" || stmt.value.kind !== "ref" || !stmt.value.isMut) continue;
      const { local, proj } = stmt.value.place;
      if (!proj.some((step) => step.kind === "deref")) wild.add(local);
    }
  }
  return { all, wild, fixed: fixedIn(sir, wild) };
}

function fixedIn(sir: SirFn, wild: Set<number>): Map<number, bigint> {
  const fixed = new Map<number, bigint>();
  // A parameter has a value before the first line.
  const again = new Set(Array.from({ length: sir.paramCount }, (_, at) => at + 1));
  for (const { stmts } of sir.blocks) {
    for (const stmt of stmts) {
      if (!("dest" in stmt)) continue;
      const { local } = stmt.dest;
      const value = stmt.kind === "assign" && stmt.dest.proj.length === 0 && isInt(stmt.dest.type) && stmt.value.kind === "use" ? stmt.value.arg : undefined;
      if (value?.kind === "const" && !again.has(local)) fixed.set(local, value.value as bigint);
      else fixed.delete(local);
      again.add(local);
    }
  }
  for (const local of wild) fixed.delete(local);
  return fixed;
}

const isInt = (type: Type): boolean => type === intType;

// The variables that every round makes greater by the same number, as far as one can see at once.
function countersOf(sir: SirFn, part: number[], { wild, fixed }: Filled): number[] {
  const sums = new Set<number>();
  const counters = new Set<number>();
  for (const at of part) {
    for (const stmt of sir.blocks[at]!.stmts) {
      if (stmt.kind !== "assign" || stmt.dest.proj.length > 0 || !isInt(stmt.dest.type)) continue;
      const { dest, value } = stmt;
      if (value.kind === "math" && value.op === "+" && (value.right.kind === "const" || fixed.has(placeOf(value.right)?.local ?? -1))) sums.add(dest.local);
      const from = value.kind === "use" ? placeOf(value.arg) : undefined;
      if (from && from.proj.length === 0 && sums.has(from.local) && !wild.has(dest.local)) counters.add(dest.local);
    }
  }
  return [...counters];
}

// What a test at the end of a block says about the number of the round: until when the rounds go on.
function boundOf({ test, at, isHead, goesOn }: Ending, step: bigint): Bound | undefined {
  const { op, left, right: last } = test;
  if (!last.isSteady) return undefined;
  // `for i in a..b` ends after the round with the last number.
  if (op === "==" && !goesOn && left.kind === "round" && step === 1n) return { last, add: 0n, step, isAsked: true, at };
  // `for i in a..b step 4` ends when less than a step is left.
  if (op === "<" && !goesOn && left.kind === "math" && left.op === "-" && left.left.isSteady && left.right.kind === "round") {
    return last.kind === "leaf" && last.value === step ? { last: left.left, add: 0n, step, isAsked: true, at } : undefined;
  }
  if (!isHead || !goesOn || (op !== "<" && op !== "<=")) return undefined;
  // `while i < n`, `while i + 3 < n`
  const ahead = left.kind === "round" ? 0n : aheadOf(left);
  return ahead === undefined || ahead < 0n || ahead > far ? undefined : { last, add: (op === "<" ? -1n : 0n) - ahead, step, isAsked: false, at };
}

// How much is added to the number of the round.
function aheadOf(one: Even): bigint | undefined {
  return one.kind === "math" && one.op === "+" && one.left.kind === "round" && one.right.kind === "leaf" ? one.right.value : undefined;
}

export function leafOf(arg: Operand): Even {
  if (arg.kind === "const") return { kind: "leaf", key: String(arg.value), arg, value: arg.value as bigint, slope: 0, isSteady: true };
  return { kind: "leaf", key: `%${placeOf(arg)?.local}`, arg: { ...arg, kind: "copy" } as Operand, slope: 0, isSteady: true };
}

export type Round = {
  counter: number;
  bound: Bound;
  asked: Asked[];
  // The calls that only tell how long a list is.
  sizes: Map<Call, Home>;
  // The additions and the like whose result is known for every round.
  sums: Map<SirStmt, Even>;
  // What tests on the way have to say in every round for the copy to go the usual way, and by blocks where that leads.
  facts: Fact[];
  ways: Map<number, number>;
};

// Goes once through a round and finds the questions that can be asked before the loop, and the sums on the way to them.
function walk(program: Program, sir: SirFn, subst: Subst, head: number, end: number, blocks: number[], { all, wild, fixed }: Filled, counter: number): Round | undefined {
  const known = new Map<number, Even>([[counter, theRound]]);
  const part = new Set(blocks);
  const refs = new Map<number, Place>();
  const tests: Ending[] = [];
  const asked: Asked[] = [];
  const sizes = new Map<Call, Home>();
  const sums = new Map<SirStmt, Even>();
  const facts: Fact[] = [];
  const ways = new Map<number, number>();
  const valueOf = (arg: Operand): Even | undefined => {
    if (!isInt(arg.type)) return undefined;
    if (arg.kind === "const") return leafOf(arg);
    const place = placeOf(arg);
    if (!place || place.proj.length > 0 || wild.has(place.local)) return undefined;
    if (known.has(place.local) || all.has(place.local)) return known.get(place.local);
    const value = fixed.get(place.local);
    return leafOf(value === undefined ? arg : { kind: "const", value, type: intType });
  };
  const homeOf = (self: Operand | undefined): Home | undefined => {
    const home = self && homeIn(sir, self, refs, all);
    return home && !isTouched(sir, blocks, home.owner) ? home : undefined;
  };
  const look = (stmt: SirStmt & { dest: Place }, to: Asked[], isHead: boolean): Even | undefined => {
    const { dest } = stmt;
    if (stmt.kind === "call") {
      const { fn, args } = stmt;
      const seat = seatOf(stmt);
      const isLen = fn.name === "len" && holders.has(fn.module.path);
      if (seat === undefined && !isLen) return undefined;
      const home = homeOf(args[seat ?? 0]);
      if (!home) return undefined;
      if (seat === undefined) {
        if (dest.proj.length === 0) sizes.set(stmt, home);
        return sizeIn(home);
      }
      const index = args[seat + 1];
      const at = index && valueOf(index);
      if (!at || dest.proj.length > 0) return undefined;
      if (fn.name === "set_at" && program.solver.needsDrop(substitute(home.item, subst))) return undefined;
      const lanes = lanesOf(stmt);
      const last = lanes === 1n ? at : mathOf("+", at, leafOf({ kind: "const", value: lanes - 1n, type: intType }));
      if (last) to.push({ stmt, home, at, last, isHead });
      return undefined;
    }
    if (stmt.kind !== "assign" || dest.proj.length > 0) return undefined;
    const { value } = stmt;
    if (value.kind === "use") return valueOf(value.arg);
    if (value.kind !== "math" || !isInt(dest.type)) return undefined;
    const made = mathOf(value.op, valueOf(value.left), valueOf(value.right));
    if (made && !value.isProved) sums.set(stmt, made);
    return made;
  };
  // Goes through a block and gives the test at its end, as far as it is one of such numbers.
  const visit = (at: number, to: Asked[]): Tested | undefined => {
    const { stmts, term } = sir.blocks[at]!;
    const cond = term.kind === "if" ? placeOf(term.cond) : undefined;
    let test: Tested | undefined;
    for (const stmt of stmts) {
      if (!("dest" in stmt)) continue;
      const { local, proj } = stmt.dest;
      if (cond?.local === local) {
        const compared = stmt.kind === "assign" && stmt.value.kind === "compare" ? stmt.value : undefined;
        const [left, right] = compared ? [valueOf(compared.left), valueOf(compared.right)] : [];
        test = compared && left && right && { op: compared.op, left, right };
      }
      const value = look(stmt, to, at === head);
      if (value) known.set(local, value);
      else known.delete(local);
      if (stmt.kind === "assign" && stmt.value.kind === "ref" && proj.length === 0) refs.set(local, stmt.value.place);
      else refs.delete(local);
    }
    return test;
  };
  // What is asked in some of the rounds only.
  const maybe: Asked[] = [];
  for (let at = head; ; ) {
    const { term } = sir.blocks[at]!;
    const isHead = at === head;
    const test = visit(at, asked);
    if (at === end) break;
    if (test && term.kind === "if") {
      const goesOn = part.has(term.then);
      const isEnd = goesOn !== part.has(term.else);
      if (isEnd) tests.push({ test, at, isHead, goesOn });
      const fact = isHead && isEnd ? undefined : factOf(test);
      const to = fact?.isTrue ? term.then : term.else;
      if (fact && part.has(to) && to !== head) {
        facts.push(fact.fact);
        ways.set(at, to);
        at = to;
        continue;
      }
    }
    const next = meetingOf(sir, head, end, part, at);
    if (!next) return undefined;
    // What is changed on some of the ways only is not known any more.
    for (const one of next.between) {
      for (const stmt of sir.blocks[one]!.stmts) {
        if (!("dest" in stmt)) continue;
        known.delete(stmt.dest.local);
        refs.delete(stmt.dest.local);
      }
    }
    const [before, refsBefore] = [[...known], [...refs]];
    for (const one of next.between) {
      visit(one, maybe);
      known.clear();
      refs.clear();
      for (const [local, value] of before) known.set(local, value);
      for (const [local, place] of refsBefore) refs.set(local, place);
    }
    at = next.at;
  }
  const after = known.get(counter);
  const step = after && aheadOf(after);
  if (step === undefined || step <= 0n || step > far) return undefined;
  const bound = tests.map((test) => boundOf(test, step)).find((one) => one !== undefined);
  if (!bound) return undefined;
  // A block with the test that ends the loop is also run when the rounds are over.
  const sure = asked.filter(({ isHead }) => !isHead || bound.isAsked);
  // The question is asked before the first round: it had better be one that has to be answered anyway.
  const usual = new Set([theRound.key, ...sure.map(({ at }) => at.key)]);
  const chosen = [...sure, ...maybe.filter(({ at }) => usual.has(at.key))];
  return chosen.length === 0 ? undefined : { counter, bound, asked: chosen, sizes, sums, facts, ways };
}

type Tested = { op: CompareOp; left: Even; right: Even };
// A test at the end of a block that may end the loop.
type Ending = { test: Tested; at: number; isHead: boolean; goesOn: boolean };

// A test whether something lies within a list: as a rule the answer is the same in every round.
function factOf({ op, left, right }: Tested): { fact: Fact; isTrue: boolean } | undefined {
  const isZero = right.kind === "leaf" && right.value === 0n;
  if (isZero && (op === ">=" || op === "<")) return { fact: { left, op: ">=", right }, isTrue: op === ">=" };
  if (right.kind === "size" && (op === "<" || op === ">=")) return { fact: { left, op: "<", right }, isTrue: op === "<" };
  return undefined;
}

function mathOf(op: string, left: Even | undefined, right: Even | undefined): Even | undefined {
  if (!left || !right || (op !== "+" && op !== "-" && op !== "*")) return undefined;
  const isSteady = left.isSteady && right.isSteady;
  if (op === "*" && !left.isSteady && !right.isSteady) return undefined;
  const key = `(${left.key}${op}${right.key})`;
  const made = (slope: number | undefined): Even => ({ kind: "math", key, op, left, right, isSteady, slope });
  if (isSteady) return made(0);
  if (op === "*") {
    const [moving, factor] = left.isSteady ? [right, left] : [left, right];
    const value = factor.kind === "leaf" ? factor.value : undefined;
    if (value === undefined || moving.slope === undefined) return made(undefined);
    return made(value > 0n ? moving.slope : value < 0n ? -moving.slope : 0);
  }
  const other = op === "-" && right.slope !== undefined ? -right.slope : right.slope;
  if (left.slope === undefined || other === undefined || left.slope * other < 0) return made(undefined);
  return made(left.slope || other);
}

const holders = new Set(["std/core/list", "std/core/array"]);
// What asks for an item or for its place, and what puts one there.
const askers = new Set(["get", "get_mut", "set_at", "_list_slot", "_array_slot", "_buf_slot", "_list_item", "_array_item", "_buf_item"]);

// What takes the lanes of a vector from a list and what puts them there, and which of its arguments the list is.
const wides = new Map([
  ["load", 0],
  ["save", 1],
]);

export const isWide = (stmt: SirStmt): boolean => stmt.kind === "call" && stmt.fn.module.path === "std/simd" && wides.has(stmt.fn.name);

// Which argument is the list; nothing when the call asks for no item. The place in the list is the next argument.
export function seatOf(stmt: Call): number | undefined {
  if (isWide(stmt)) return wides.get(stmt.fn.name);
  return holders.has(stmt.fn.module.path) && askers.has(stmt.fn.name) ? 0 : undefined;
}

export const vectorOf = ({ fn, args, dest }: Call): Type => (fn.name === "save" ? args[0]!.type : dest.type);

// For how many items one after another the call is.
function lanesOf(stmt: Call): bigint {
  if (!isWide(stmt)) return 1n;
  const lanes = partType(vectorOf(stmt), 0, 0);
  return lanes.kind === "array" && lanes.size.kind === "count" ? BigInt(lanes.size.value) : 1n;
}

// `xs.(i) = x` and `xs.(i)`: a wrong place ends the program.
export const isPlace = (stmt: SirStmt): boolean => stmt.kind === "call" && holders.has(stmt.fn.module.path) && askers.has(stmt.fn.name) && stmt.fn.name.startsWith("_");

export const sizeIn = (home: Home): Even => ({ kind: "size", key: `#${home.key}`, home, slope: 0, isSteady: true });

// What the reference leads to, as far as it is a list and the same one in every round.
function homeIn(sir: SirFn, self: Operand, refs: Map<number, Place>, all: Set<number>): Home | undefined {
  const from = placeOf(self);
  if (!from || self.type.kind !== "ref") return undefined;
  const type = self.type.to;
  const item = type.kind === "array" ? type.item : isLang(type, "list") || isLang(type, "buf") ? type.args[0] : undefined;
  const known = from.proj.length === 0 ? refs.get(from.local) : undefined;
  const owner = known ?? { local: from.local, proj: [...from.proj, { kind: "deref", type } satisfies Proj], type };
  return !item || all.has(owner.local) || !isPlain(sir, owner) ? undefined : { key: keyOf(owner), owner, type, item };
}

// Whether the place can be reached at any time: a part of a value that may be of another kind is there only sometimes.
function isPlain(sir: SirFn, { local, proj }: Place): boolean {
  let { type } = sir.locals[local]!;
  for (const step of proj) {
    if (step.kind === "item" || (step.kind === "field" && type.kind === "adt" && type.def.kind === "enum")) return false;
    if (step.kind === "deref" && type.kind !== "ref" && !isLang(type, "box")) return false;
    type = step.type;
  }
  return true;
}

// Whether the loop may do something to the list itself, not only to its items.
function isTouched(sir: SirFn, part: number[], owner: Place): boolean {
  const meets = ({ local, proj }: Place): boolean => {
    if (local !== owner.local) return false;
    const count = Math.min(proj.length, owner.proj.length);
    for (let at = 0; at < count; at++) {
      const [a, b] = [proj[at]!, owner.proj[at]!];
      if (a.kind === "field" && b.kind === "field" && (a.variant !== b.variant || a.index !== b.index)) return false;
      if (a.kind !== b.kind) return true;
    }
    return true;
  };
  // References that are only made to ask for an item or to change one.
  const lent = new Set<number>();
  const stmts = part.flatMap((at) => sir.blocks[at]!.stmts);
  const listIn = (stmt: SirStmt): Operand | undefined => {
    const seat = stmt.kind === "call" ? seatOf(stmt) : undefined;
    return seat === undefined ? undefined : (stmt as Call).args[seat];
  };
  for (const stmt of stmts) {
    const list = listIn(stmt);
    if (list) lent.add(placeOf(list)?.local ?? -1);
  }
  for (const stmt of stmts) {
    const list = listIn(stmt);
    const args = list ? (stmt as Call).args.filter((arg) => arg !== list) : operandsOf(stmt);
    for (const arg of args) {
      const place = placeOf(arg);
      if (!place || isNumber(arg.type) || arg.type.kind === "bool") continue;
      // Whoever only looks at the list leaves it as it is.
      const isMut = arg.type.kind === "ref" && arg.type.isMut;
      if (isMut && lent.has(place.local) && place.proj.length === 0) return true;
      if (meets(place) && (isMut || (arg.kind !== "copy" && arg.type.kind !== "ref"))) return true;
    }
    if ("dest" in stmt && meets(stmt.dest)) return true;
    if (stmt.kind === "drop" && meets(stmt.place)) return true;
    if ((stmt.kind === "forget" || stmt.kind === "dead") && stmt.local === owner.local) return true;
    if (stmt.kind === "assign" && stmt.value.kind === "ref" && stmt.value.isMut && meets(stmt.value.place)) {
      if (stmt.dest.proj.length > 0 || !lent.has(stmt.dest.local)) return true;
    }
  }
  return false;
}
