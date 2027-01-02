import type { Diag, Span } from "../diag.ts";
import { boolType, isAdt, unitType } from "../sema/types.ts";
import { Bits, settle } from "./flow.ts";
import { localPlace, nextOf, operandsOf, type Operand, type Place, type SirFn, type SirStmt } from "./sir.ts";

type State = { mayHold: Bits; mayLack: Bits };

// Reports values used after they have been given away, and decides for every release at the end of a scope whether
// it happens: always, never, or as a flag tells at run time.
export function settleMoves(sir: SirFn): Diag[] {
  const entry = statesOf(sir);
  const diags: Diag[] = [];
  const seen = new Set<string>();
  const flags = new Map<number, number>();
  const report = (place: Place, span: Span, at: number): void => {
    const local = sir.locals[place.local];
    if (!local?.name) return;
    const key = `${place.local}:${span.line}:${span.col}`;
    if (seen.has(key)) return;
    seen.add(key);
    diags.push({ code: "E3001", span, message: describeMove(sir, place.local, local.name, span, at) });
  };
  sir.blocks.forEach((block, at) => {
    const state = entry[at];
    if (!state) return;
    const kept: SirStmt[] = [];
    const check = (place: Place, span: Span): void => {
      if (state.mayLack.has(place.local)) report(place, span, at);
      for (const step of place.proj) if (step.kind === "item") checkOperand(step.index, span);
    };
    const checkOperand = (arg: Operand, span: Span): void => {
      if (arg.kind === "copy" || arg.kind === "move" || arg.kind === "peek") check(arg.place, span);
    };
    for (const stmt of block.stmts) {
      // What is given away is gone for the operands after it too.
      for (const arg of operandsOf(stmt)) {
        checkOperand(arg, stmt.span);
        if (arg.kind === "move" && arg.place.proj.length === 0) lose(state, arg.place.local);
      }
      if (stmt.kind === "assign" && (stmt.value.kind === "ref" || stmt.value.kind === "tag")) check(stmt.value.place, stmt.span);
      if ("dest" in stmt && stmt.dest.proj.length > 0) check(stmt.dest, stmt.span);
      if (stmt.kind === "drop" && stmt.place.proj.length === 0) {
        const { local } = stmt.place;
        if (state.mayHold.has(local)) {
          if (state.mayLack.has(local) && !flags.has(local)) {
            sir.locals.push({ type: boolType, span: stmt.span });
            flags.set(local, sir.locals.length - 1);
          }
          const flag = state.mayLack.has(local) ? flags.get(local) : undefined;
          kept.push(flag === undefined ? stmt : { ...stmt, flag });
        }
      } else kept.push(stmt);
      step(state, stmt);
    }
    block.stmts = kept;
    if (block.term.kind === "if") checkOperand(block.term.cond, block.term.span);
    if (block.term.kind === "switch") checkOperand(block.term.value, block.term.span);
  });
  if (flags.size > 0) setFlags(sir, flags);
  return diags;
}

function statesOf(sir: SirFn): State[] {
  const size = sir.locals.length;
  const states: State[] = sir.blocks.map(() => ({ mayHold: new Bits(size), mayLack: new Bits(size) }));
  const [first] = states;
  for (let id = 0; id < size; id++) {
    if (id > 0 && id <= sir.paramCount) first?.mayHold.add(id);
    else first?.mayLack.add(id);
  }
  // A block is worth looking at once something has come to it.
  const reached = new Set<number>([0]);
  const next = (at: number): number[] => (sir.blocks[at] ? nextOf(sir.blocks[at].term) : []);
  settle(sir.blocks.length, next, true, (at) => {
    const block = sir.blocks[at];
    const from = states[at];
    if (!block || !from || !reached.has(at)) return false;
    const state = { mayHold: from.mayHold.copy(), mayLack: from.mayLack.copy() };
    for (const stmt of block.stmts) step(state, stmt);
    let isChanged = false;
    for (const to of nextOf(block.term)) {
      const other = states[to];
      if (!other) continue;
      const isNew = !reached.has(to);
      reached.add(to);
      const hasMore = other.mayHold.addAll(state.mayHold);
      isChanged = other.mayLack.addAll(state.mayLack) || hasMore || isNew || isChanged;
    }
    return isChanged;
  });
  return states;
}

function lose(state: State, id: number): void {
  state.mayHold.delete(id);
  state.mayLack.add(id);
}

function step(state: State, stmt: SirStmt): void {
  for (const arg of operandsOf(stmt)) if (arg.kind === "move" && arg.place.proj.length === 0) lose(state, arg.place.local);
  if (stmt.kind === "forget" || stmt.kind === "dead") lose(state, stmt.local);
  if (stmt.kind === "drop" && stmt.place.proj.length === 0) lose(state, stmt.place.local);
  if ("dest" in stmt && stmt.dest.proj.length === 0) {
    state.mayHold.add(stmt.dest.local);
    state.mayLack.delete(stmt.dest.local);
  }
}

// Keeps the flags true to what the variables hold.
function setFlags(sir: SirFn, flags: Map<number, number>): void {
  const set = (flag: number, value: boolean, span: Span): SirStmt => ({
    kind: "assign",
    dest: localPlace(flag, boolType),
    value: { kind: "use", arg: { kind: "const", value, type: boolType } },
    span,
  });
  sir.blocks.forEach((block, at) => {
    const stmts: SirStmt[] = [];
    if (at === 0) {
      for (const [local, flag] of flags) stmts.push(set(flag, local > 0 && local <= sir.paramCount, sir.span));
    }
    for (const stmt of block.stmts) {
      stmts.push(stmt);
      const lost = new Set<number>();
      for (const arg of operandsOf(stmt)) if (arg.kind === "move" && arg.place.proj.length === 0) lost.add(arg.place.local);
      if (stmt.kind === "forget") lost.add(stmt.local);
      if (stmt.kind === "drop" && stmt.place.proj.length === 0) lost.add(stmt.place.local);
      if ("dest" in stmt && stmt.dest.proj.length === 0) {
        const flag = flags.get(stmt.dest.local);
        if (flag !== undefined) stmts.push(set(flag, true, stmt.span));
        lost.delete(stmt.dest.local);
      }
      for (const local of lost) {
        const flag = flags.get(local);
        if (flag !== undefined) stmts.push(set(flag, false, stmt.span));
      }
    }
    block.stmts = stmts;
  });
}

// The variable that the line has made, named for the sake of a misspelled call: `prnt xs`.
function takerOf(sir: SirFn, stmt: SirStmt): string {
  const name = stmt.kind === "assign" && stmt.dest.proj.length === 0 ? sir.locals[stmt.dest.local]?.name : undefined;
  return name === undefined ? "" : ` to the variable \`${name}\``;
}

function describeMove(sir: SirFn, local: number, name: string, use: Span, useAt: number): string {
  const moves = sir.blocks.flatMap((block, at) =>
    block.stmts.flatMap((stmt) => {
      const isMove = operandsOf(stmt).some((arg) => arg.kind === "move" && arg.place.local === local && arg.place.proj.length === 0);
      return isMove || (stmt.kind === "forget" && stmt.local === local) ? [{ span: stmt.span, at, taker: takerOf(sir, stmt) }] : [];
    }),
  ).filter(({ at }) => at === useAt || leadsTo(sir, at, useAt));
  const before = moves.findLast(({ span }) => span.line < use.line || (span.line === use.line && span.col < use.col));
  const isGen = isAdt(sir.locals[local]?.type ?? unitType, "gen");
  const advice = isGen ? "a `gen` gives its values once, so pass a reference or make another one" : `copy it with \`${name} clone\` or pass a reference`;
  // Whoever has not written `:own` learns here that the value is gone, and what to do about it.
  if (before && !before.taker && !isGen) return `\`${name}\` was given away on line ${before.span.line}, and this is used after that: give a copy there, \`(${name} clone)\``;
  if (before) return `\`${name}\` was already moved on line ${before.span.line}${before.taker}: ${advice}`;
  const here = moves.filter(({ span }) => span.line === use.line && span.col === use.col);
  if (here.length > 0 && !here.some(({ at }) => leadsTo(sir, at, at))) return `\`${name}\` was moved right here, by one of the values before this one: ${advice}`;
  const [after] = moves;
  if (!after) return `\`${name}\` has no value yet`;
  if (moves.some(({ at }) => leadsTo(sir, at, at))) return `\`${name}\` was moved in the previous iteration of the loop: ${advice}`;
  return `\`${name}\` was moved on line ${after.span.line}, and this \`defer\` runs later: ${advice}`;
}

// Whether the block `to` can run after `from`. What only a stop of the program comes through leads nowhere.
function leadsTo(sir: SirFn, from: number, to: number): boolean {
  const seen = new Set<number>();
  const queue = [from];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    const block = sir.blocks[at];
    if (!block) continue;
    for (const next of nextOf(block.term)) {
      if (next === to) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}
