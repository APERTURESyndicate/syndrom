import { operandsOf, type Operand, type Place, type SirFn, type SirStmt } from "./sir.ts";

// The variables that need no memory of their own.
export type Passing = {
  // A value only passes through: filled from a place, given on by the very next statement, never named again. By such
  // variables, the place: the value may as well stay there.
  stops: Map<number, Place>;
  // Filled once and read once, later in the same block.
  brief: Set<number>;
};

export function findPassing(sir: SirFn): Passing {
  const uses = usesOf(sir);
  const stops = new Map<number, Place>();
  const brief = new Set<number>();
  for (const { stmts, term } of sir.blocks) {
    const filled = new Set<number>();
    const read = (arg: Operand): void => {
      if (isRead(arg) && filled.has(arg.place.local)) brief.add(arg.place.local);
    };
    let last: SirStmt | undefined;
    let forgotten: number | undefined;
    for (const stmt of stmts) {
      if (stmt.kind === "forget") forgotten = stmt.local;
      if (stmt.kind === "dead" || stmt.kind === "forget") continue;
      operandsOf(stmt).forEach(read);
      const from = last?.kind === "assign" && filled.has(last.dest.local) ? passedOn(last, forgotten, stmt) : undefined;
      // Not one after another: what holds for two neighbours need not hold for the first and the last.
      if (from && last?.kind === "assign" && !stops.has(from.local)) stops.set(last.dest.local, from);
      if (stmt.kind === "assign" || stmt.kind === "call" || stmt.kind === "invoke") {
        const { local, proj } = stmt.dest;
        if (local > sir.paramCount && proj.length === 0 && uses[local] === 2) filled.add(local);
      }
      last = stmt;
      forgotten = undefined;
    }
    if (term.kind === "if") read(term.cond);
    if (term.kind === "switch") read(term.value);
  }
  return { stops, brief };
}

// Where the value of `first` lies, when `next` can take it from there.
function passedOn(first: SirStmt & { kind: "assign" }, forgotten: number | undefined, next: SirStmt): Place | undefined {
  if (first.value.kind !== "use") return undefined;
  const { arg } = first.value;
  if (!isRead(arg) || !isPlain(arg.place)) return undefined;
  if (next.kind !== "assign" && next.kind !== "call" && next.kind !== "invoke") return undefined;
  // What is filled may not be what is read.
  if (!isPlain(next.dest) || next.dest.local === arg.place.local) return undefined;
  if (next.kind === "assign") {
    if (next.value.kind !== "use" && next.value.kind !== "make") return undefined;
  } else if (arg.kind !== "move" && (arg.kind !== "peek" || forgotten !== arg.place.local)) {
    // A function does as it likes with what it is given: nobody else may count on the value.
    return undefined;
  }
  return operandsOf(next).some((one) => isRead(one) && one.place.local === first.dest.local) ? arg.place : undefined;
}

type Read = Operand & { kind: "copy" | "move" | "peek" };

const isRead = (arg: Operand): arg is Read => arg.kind === "copy" || arg.kind === "move" || arg.kind === "peek";

// No references on the way, so that two places are apart when their variables are.
const isPlain = (place: Place): boolean => place.proj.every((step) => step.kind === "field");

// How often each variable is named.
function usesOf(sir: SirFn): number[] {
  const uses = sir.locals.map(() => 0);
  const count = (local: number): void => {
    uses[local] = (uses[local] ?? 0) + 1;
  };
  const place = ({ local, proj }: Place): void => {
    count(local);
    for (const step of proj) if (step.kind === "item") read(step.index);
  };
  const read = (arg: Operand): void => {
    if (isRead(arg)) place(arg.place);
  };
  for (const { stmts, term } of sir.blocks) {
    for (const stmt of stmts) {
      operandsOf(stmt).forEach(read);
      if (stmt.kind === "assign" || stmt.kind === "call" || stmt.kind === "invoke") place(stmt.dest);
      if (stmt.kind === "assign" && (stmt.value.kind === "ref" || stmt.value.kind === "tag")) place(stmt.value.place);
      if (stmt.kind !== "drop") continue;
      place(stmt.place);
      if (stmt.flag !== undefined) count(stmt.flag);
    }
    if (term.kind === "if") read(term.cond);
    if (term.kind === "switch") read(term.value);
  }
  return uses;
}
