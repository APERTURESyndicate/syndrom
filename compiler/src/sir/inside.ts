import type { Program } from "../sema/collect.ts";
import { boolType, intType, partType, ptrOf, refOf, u64Type, unitType, type Subst, type Type } from "../sema/types.ts";
import { findRound, isLang, isPlace, isWide, leafOf, seatOf, sizeIn, theRound, vectorOf, type Bound, type Even, type Fact, type Home } from "./rounds.ts";
import type { Block, Operand, Place, Rvalue, SirFn, SirLocal, SirStmt } from "./sir.ts";
import { twinsOf } from "./twins.ts";

// A loop that goes over numbers one after another mostly asks for items at places like `y * width + x`: their first and
// their last place tell about all the others. So one look before the loop is enough to know that every item is there and
// that no sum on the way to it is too big for its type, and the loop itself needs no checks. What is found here is one more
// copy of the loop, with the questions that decide whether it may be taken; when it may not, the loop is run as before.

export type Inside = {
  // The questions; the last of their blocks goes on to `to`, and whoever has got a wrong answer goes to `other`.
  ask: (first: number, to: number, other: number) => Block[];
  // How many blocks they take.
  count: number;
  // What the copy has instead of these blocks.
  blocks: Map<number, Block>;
};

type Asking = { stmts: SirStmt[]; cond: Operand };

// So big at most that the difference of two of them still is a number.
const most = (1n << 62n) - 2n;
// Every number that the questions begin with has to be less than this power of two; a smaller limit would turn away
// ordinary sizes.
const [largest, smallest] = [61n, 20n];

const number = (value: bigint): Operand => ({ kind: "const", value, type: intType });

export function findInside(program: Program, sir: SirFn, subst: Subst, locals: SirLocal[], head: number, part: number[]): Inside | undefined {
  const found = findRound(program, sir, subst, head, part);
  if (!found) return undefined;
  const { round, end, filled } = found;
  const { counter, bound, asked, sizes, sums, facts, ways } = round;
  const numbers = [...sums.values(), ...asked.flatMap(({ at, last }) => [at, last]), ...facts.flatMap(({ left, right }) => [left, right]), bound.last];
  let bits = largest;
  while (bits >= smallest && numbers.some((one) => sizeOf(one, 1n << bits, bound) > most)) bits--;
  if (bits < smallest) return undefined;
  const { span } = sir.blocks[head]!.term;
  const fresh = (type: Type): Place => ({ local: locals.push({ type, span }) - 1, proj: [], type });
  const copyOf = (place: Place): Operand => ({ kind: "copy", place, type: place.type });
  let stmts: SirStmt[] = [];
  const call = (name: string, typeArgs: Type[], args: Operand[], type: Type): { dest: Place; stmt: SirStmt } => {
    const dest = fresh(type);
    return { dest, stmt: { kind: "call", dest, fn: program.langFn(name), typeArgs, args, span } };
  };

  // By lists, where their items lie and how many there are.
  const homes = new Map<string, { data: Operand; size: Operand }>();
  const enter = ({ key, owner, type, item }: Home): void => {
    if (homes.has(key)) return;
    if (type.kind === "array") {
      const ref = fresh(refOf(type, false));
      stmts.push({ kind: "assign", dest: ref, value: { kind: "ref", place: owner, isMut: false }, span });
      const whole = call("_addr", [type], [copyOf(ref)], ptrOf(type));
      const first = call("_ptr_cast", [item, type], [copyOf(whole.dest)], ptrOf(item));
      const size = call("_count", [type.size], [], intType);
      stmts.push(whole.stmt, first.stmt, size.stmt);
      homes.set(key, { data: copyOf(first.dest), size: copyOf(size.dest) });
      return;
    }
    const list = isLang(type, "buf") ? fieldOf(owner, 0) : owner;
    const [data, size] = [fresh(ptrOf(item)), fresh(intType)];
    stmts.push({ kind: "assign", dest: data, value: { kind: "use", arg: copyOf(fieldOf(list, 0)) }, span });
    stmts.push({ kind: "assign", dest: size, value: { kind: "use", arg: copyOf(fieldOf(list, 1)) }, span });
    homes.set(key, { data: copyOf(data), size: copyOf(size) });
  };
  for (const { home } of asked) enter(home);
  for (const home of sizes.values()) enter(home);
  const leaves = new Map<string, Operand>();
  const collect = (one: Even): void => {
    if (one.kind === "math") [one.left, one.right].forEach(collect);
    else if (one.kind === "size") {
      enter(one.home);
      leaves.set(one.key, homes.get(one.home.key)!.size);
    } else if (one.kind === "leaf" && one.value === undefined) leaves.set(one.key, one.arg);
  };
  numbers.forEach(collect);

  // All the answers of a kind are put together, bit by bit: so there are two questions, however many there are to ask.
  let answers: Operand | undefined;
  const join = (value: Operand): void => {
    if (!answers) answers = value;
    else {
      const both = call("_or", [intType], [answers, value], intType);
      stmts.push(both.stmt);
      answers = copyOf(both.dest);
    }
  };
  const question = (value: Rvalue): Asking => {
    const answer = fresh(boolType);
    stmts.push({ kind: "assign", dest: answer, value, span });
    const asking = { stmts, cond: copyOf(answer) };
    stmts = [];
    answers = undefined;
    return asking;
  };
  // Whether every number is from -2^bits to 2^bits: with 2^bits added no higher bit is left.
  const start = copyOf({ local: counter, proj: [], type: intType });
  for (const arg of [start, ...leaves.values()]) {
    const moved = call("_wrap_add", [intType], [arg, number(1n << bits)], intType);
    stmts.push(moved.stmt);
    join(copyOf(moved.dest));
  }
  const whole = call("_cast", [u64Type, intType], [answers!], u64Type);
  stmts.push(whole.stmt);
  const areShort = question({ kind: "compare", op: "<", left: copyOf(whole.dest), right: { kind: "const", value: 1n << (bits + 1n), type: u64Type } });
  // From here on no sum is too big.
  const sum = (op: "+" | "-" | "*" | "%", left: Operand, right: Operand): Operand => {
    const dest = fresh(intType);
    stmts.push({ kind: "assign", dest, value: { kind: "math", op, left, right, isProved: true }, span });
    return copyOf(dest);
  };
  // The sign shows whether one of them is below zero.
  const atLeast = (big: Operand, small: Operand): void => join(small.kind === "const" && small.value === 0n ? big : sum("-", big, small));
  const made = new Map<string, Operand>();
  const at = (one: Even, isLast: boolean): Operand => {
    if (one.kind === "leaf") return one.value === undefined ? one.arg : number(one.value);
    if (one.kind === "size") return homes.get(one.home.key)!.size;
    const key = `${one.isSteady ? "" : isLast ? "last " : "first "}${one.key}`;
    const known = made.get(key);
    if (known) return known;
    let value: Operand = start;
    if (one.kind === "math") value = sum(one.op, at(one.left, isLast), at(one.right, isLast));
    else if (isLast) {
      value = bound.add === 0n ? at(bound.last, true) : sum("+", at(bound.last, true), number(bound.add));
      // Longer steps may end before the last number.
      if (bound.step > 1n) value = sum("-", value, sum("%", sum("-", value, start), number(bound.step)));
    }
    made.set(key, value);
    return value;
  };
  if (bound.isAsked) atLeast(at(theRound, true), start);
  // The difference of the two sides changes evenly as well, so its ends tell about all the rounds.
  const tested = new Set<string>();
  const always = ({ left, op, right }: Fact): void => {
    const falls = left.slope === undefined || right.slope === undefined ? undefined : op === "<" ? right.slope - left.slope : left.slope - right.slope;
    const isOne = left.isSteady && right.isSteady;
    for (const isLast of isOne ? [false] : falls === undefined || (left.slope && right.slope) ? [false, true] : [falls < 0]) {
      const key = `${isLast} ${left.key} ${op} ${right.key}`;
      if (tested.has(key)) continue;
      tested.add(key);
      if (op === ">=") atLeast(at(left, isLast), at(right, isLast));
      else atLeast(sum("-", at(right, isLast), number(1n)), at(left, isLast));
    }
  };
  facts.forEach(always);
  for (const { home, at, last } of asked) {
    always({ left: at, op: ">=", right: leafOf(number(0n)) });
    always({ left: last, op: "<", right: sizeIn(home) });
  }

  const areThere = question({ kind: "compare", op: ">=", left: answers!, right: number(0n) });

  const changed = new Map<SirStmt, SirStmt[]>();
  for (const { stmt, home } of asked) {
    const { item } = home;
    const { dest, args } = stmt;
    const [index, value] = args.slice(seatOf(stmt)! + 1);
    const place = call("_at", [item], [homes.get(home.key)!.data, index!], ptrOf(item));
    const at = copyOf(place.dest);
    const make = (field: Operand): SirStmt => ({ kind: "assign", dest, value: { kind: "make", variant: 0, fields: [field] }, span: stmt.span });
    if (isWide(stmt)) {
      const vector = vectorOf(stmt);
      const lanes = call("_ptr_cast", [vector, item], [at], ptrOf(vector));
      const isSave = stmt.fn.name === "save";
      changed.set(stmt, [place.stmt, lanes.stmt, { ...stmt, fn: program.langFn(isSave ? "_store" : "_load"), typeArgs: [vector], args: [copyOf(lanes.dest), ...(isSave ? [args[0]!] : [])] }]);
    } else if (isPlace(stmt)) {
      changed.set(stmt, [place.stmt, { ...stmt, fn: program.langFn(dest.type.kind === "ref" && !dest.type.isMut ? "_ref" : "_ref_mut"), typeArgs: [item], args: [at] }]);
    } else if (value) {
      changed.set(stmt, [place.stmt, call("_store", [item], [at, value], unitType).stmt, make({ kind: "unit", type: unitType })]);
    } else {
      // The item itself, or a reference to it; an item may be a reference as well.
      const type = isLang(dest.type, "option") ? dest.type.args[0] : undefined;
      const got = type === item || type?.kind !== "ref" ? call("_load", [item], [at], item) : call(type.isMut ? "_ref_mut" : "_ref", [item], [at], type);
      changed.set(stmt, [place.stmt, got.stmt, make(copyOf(got.dest))]);
    }
  }
  for (const [stmt, { key }] of sizes) {
    changed.set(stmt, [{ kind: "assign", dest: stmt.dest, value: { kind: "use", arg: homes.get(key)!.size }, span: stmt.span }]);
  }
  for (const stmt of sums.keys()) {
    if (stmt.kind === "assign" && stmt.value.kind === "math") changed.set(stmt, [{ ...stmt, value: { ...stmt.value, isProved: true } }]);
  }
  const blocks = new Map(part.map((number): [number, Block] => {
    const { stmts, term } = sir.blocks[number]!;
    const to = ways.get(number);
    return [number, { stmts: stmts.flatMap((stmt) => changed.get(stmt) ?? [stmt]), term: to === undefined ? term : { kind: "goto", to, span: term.span } }];
  }));
  const twins = twinsOf(sir, head, end, new Set(part), filled.all, round);
  if (twins) {
    const [one, other] = twins.map(({ home, at: index }) => {
      const place = call("_at", [home.item], [homes.get(home.key)!.data, at(index, false)], ptrOf(home.item));
      stmts.push(place.stmt);
      return copyOf(place.dest);
    });
    const count = call("_same_bytes", [], [one!, other!, sum("-", at(theRound, true), start)], intType);
    stmts.push(count.stmt);
    stmts.push({ kind: "assign", dest: { local: counter, proj: [], type: intType }, value: { kind: "math", op: "+", left: start, right: copyOf(count.dest), isProved: true }, span });
  }
  const ask = (first: number, to: number, other: number): Block[] => [
    ...[areShort, areThere].map(({ stmts, cond }, index): Block => ({ stmts, term: { kind: "if", cond, then: first + index + 1, else: other, span } })),
    { stmts, term: { kind: "goto", to, span } },
  ];
  return { ask, count: 3, blocks };
}

function fieldOf(place: Place, index: number): Place {
  const type = partType(place.type, 0, index);
  return { ...place, proj: [...place.proj, { kind: "field", variant: 0, index, type }], type };
}

// How big the number can be when the ones that it is made of are within the limit.
function sizeOf(one: Even, limit: bigint, bound: Bound): bigint {
  if (one.kind === "round") return limit + sizeOf(bound.last, limit, bound) + (bound.add < 0n ? -bound.add : bound.add) + bound.step;
  if (one.kind === "size") return limit;
  if (one.kind === "leaf") return one.value === undefined ? limit : one.value < 0n ? -one.value : one.value;
  const [a, b] = [sizeOf(one.left, limit, bound), sizeOf(one.right, limit, bound)];
  return one.op === "*" ? a * b : a + b;
}
