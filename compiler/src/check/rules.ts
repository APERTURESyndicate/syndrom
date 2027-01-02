import type { Diag, Span } from "../diag.ts";
import { isLog, type Program } from "../sema/collect.ts";
import { gameBefore, type Fn } from "../sema/defs.ts";
import { hasPart, showType, type Type } from "../sema/types.ts";
import type { SirFn, SirStmt } from "../sir/sir.ts";
import type { SirStore } from "../sir/store.ts";

// What the rules of a game may not do. The same call has to give the same answer on every machine, so nothing is counted in
// `float`, and nothing is asked of anybody but the game.
export function findUneven(program: Program, store: SirStore): Diag[] {
  if (!program.isRules) return [];
  const own = program.fns.filter((fn) => !fn.module.isStd && fn.body).map((fn) => store.of(fn));
  const reasonOf = reasons(store);
  return own.flatMap((sir) => [...findIn(program, sir, reasonOf)]);
}

type Reason = "time" | "chance" | "print" | "inspect" | "end" | "outside";

// The functions of the library behind which something else begins.
const outside = new Map<string, Reason>([
  ...["_pause", "_os_now", "_os_clock", "_os_time_offset"].map((name): [string, Reason] => [name, "time"]),
  ...["_rand_next", "_rand_step", "_os_entropy", "_os_crypto_random"].map((name): [string, Reason] => [name, "chance"]),
  ...["_stdout_put", "_stdout_flush"].map((name): [string, Reason] => [name, "print"]),
  ["_stderr_put", "inspect"],
  ...["exit", "_quit", "_exit", "_abort"].map((name): [string, Reason] => [name, "end"]),
  ...["_os_args", "_os_env", "_read_line", "_os_read_file", "_os_write_file", "_os_append_file"].map((name): [string, Reason] => [name, "outside"]),
]);

function reasons(store: SirStore): (fn: Fn) => Reason | undefined {
  const known = new Map<Fn, Reason | undefined>();
  const reasonIn = (sir: SirFn): Reason | undefined => {
    for (const stmt of statementsOf(sir)) {
      const fn = calledBy(stmt);
      const reason = fn && reasonOf(fn);
      if (reason) return reason;
    }
    return undefined;
  };
  const reasonOf = (fn: Fn): Reason | undefined => {
    // What is wrong in a function of the program is said there; what the compiler has written for it is in order.
    if (!fn.module.isStd || fn.module.writtenFor) return undefined;
    if (known.has(fn)) return known.get(fn);
    const own = outside.get(fn.name);
    known.set(fn, own);
    if (own || fn.intrinsic || fn.extern || fn.owner?.kind === "trait" || !fn.decl) return own;
    const found = reasonIn(store.of(fn));
    known.set(fn, found);
    return found;
  };
  return reasonOf;
}

const calledBy = (stmt: SirStmt): Fn | undefined => (stmt.kind === "call" ? stmt.fn : stmt.kind === "assign" && stmt.value.kind === "fnValue" ? stmt.value.fn : undefined);

function* statementsOf(sir: SirFn): Generator<SirStmt> {
  for (const { stmts } of sir.blocks) {
    for (const stmt of stmts) {
      if (stmt.kind === "assign" && stmt.value.kind === "closure") yield* statementsOf(stmt.value.body);
      yield stmt;
    }
  }
}

function* findIn(program: Program, sir: SirFn, reasonOf: (fn: Fn) => Reason | undefined): Generator<Diag> {
  const isHeard = program.gameFns.some(({ fn, game }) => game !== gameBefore && isLog(fn));
  const seen = new Set<string>();
  const isNew = ({ line, col }: Span, what: string): boolean => !seen.has(`${what}${line}:${col}`) && seen.add(`${what}${line}:${col}`) !== undefined;
  for (const stmt of statementsOf(sir)) {
    const fn = calledBy(stmt);
    const reason = fn && reasonOf(fn);
    if (fn && reason && !(reason === "print" && isHeard) && isNew(stmt.span, "")) yield { code: "E6001", span: stmt.span, message: explain(program, fn.name, reason) };
    const type = stmt.kind === "assign" || stmt.kind === "call" || stmt.kind === "invoke" ? stmt.dest.type : undefined;
    // One `float` leads to the next, so a line is named once.
    if (type && hasPart(type, isFloat) && isNew({ ...stmt.span, col: 0 }, "float ")) yield { code: "E2101", span: stmt.span, message: explainFloat(program, type, fn) };
  }
}

const isFloat = (type: Type): boolean => type.kind === "float";

function explainFloat(program: Program, type: Type, fn: Fn | undefined): string {
  const what = fn && !fn.name.startsWith("_") ? `\`${fn.name}\` gives` : "this is";
  const fx = program.langType("fx");
  const isThere = fn !== undefined && fn.name !== "to_float" && program.solver.methodsOf(fx, fn.name).length > 0;
  const advice = isThere ? `turn the number into an exact one first: \`x.to_fx.${fn.name}\`` : "rules count in `Fx`, which `x.to_fx` makes, and in `decimal`";
  return `${what} \`${showType(type)}\`, which may come out differently on another machine: ${advice}`;
}

function explain({ gameFns }: Program, name: string, reason: Reason): string {
  const game = gameFns.find((one) => one.game !== gameBefore)?.game ?? "game";
  const what = name.startsWith("_") ? "this" : `\`${name}\``;
  switch (reason) {
    case "time":
      return `${what} asks for the time, and rules get it from their game: take the hour or the day as a parameter`;
    case "chance":
      return `${what} draws numbers that nobody can draw again: take a seed from the game and draw them from \`math.Rng seed\``;
    case "print":
      return `${what} has nowhere to write, for rules have no screen: declare \`fn log text(str)\` under \`extern host "${game}"\`, and the game gets every line`;
    case "inspect":
      return `${what} writes to a terminal, and rules have none: \`print\` gives a line to the function \`log\` of the game`;
    case "end":
      return `${what} would end the game: return a value, or \`fail\` in a function \`:safe\``;
    case "outside":
      return `${what} asks for something outside, and rules have only what their game gives them: declare a function of the game under \`extern host "${game}"\``;
  }
}
