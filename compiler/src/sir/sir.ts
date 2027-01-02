import type { Span } from "../diag.ts";
import type { ArithOp, CompareOp } from "../parse/ast.ts";
import type { StaticData } from "../interp/static.ts";
import type { Fn, Module } from "../sema/defs.ts";
import { intOf, type Limit, type PlainLimit, type Type, type TypeParam } from "../sema/types.ts";

// The middle form of a function: blocks of simple statements over numbered variables. Moves, borrows and releases
// are statements of their own here, so ownership is checked on this form, once for every generic function.

export type Proj =
  | { kind: "field"; variant: number; index: number; type: Type }
  // Follows a reference, or steps inside a `box` or a `shared`.
  | { kind: "deref"; type: Type }
  | { kind: "item"; index: Operand; type: Type };

// `type` is the type of what lies there, after all the steps.
export type Place = { local: number; proj: Proj[]; type: Type };

export type Operand =
  // `peek` takes the bits and leaves the place as it was: the statements around it answer for the ownership.
  | { kind: "copy" | "move" | "peek"; place: Place; type: Type }
  | { kind: "const"; value: bigint | number | boolean; type: Type }
  | { kind: "str"; text: string; type: Type }
  // A reference to a string literal: it lives as long as the program.
  | { kind: "strRef"; text: string; type: Type }
  // A reference to a value that was computed at build time.
  | { kind: "static"; data: StaticData; type: Type }
  | { kind: "unit"; type: Type };

export type Rvalue =
  | { kind: "use"; arg: Operand }
  | { kind: "ref"; place: Place; isMut: boolean }
  | { kind: "negate" | "not"; arg: Operand }
  | { kind: "math"; op: ArithOp; left: Operand; right: Operand; isProved: boolean }
  | { kind: "compare"; op: CompareOp; left: Operand; right: Operand }
  | { kind: "convert"; arg: Operand }
  | { kind: "limit"; arg: Operand; limit: PlainLimit }
  | { kind: "make"; variant: number; fields: Operand[] }
  // The number of the variant that an enumeration holds.
  | { kind: "tag"; place: Place }
  | { kind: "fnValue"; fn: Fn; typeArgs: Type[] }
  // `env` holds what is captured: a tuple that the closure owns, or a reference to one in the frame of its maker.
  | { kind: "closure"; body: SirFn; env: Operand }
  | { kind: "dyn"; arg: Operand };

// What holds off a cancellation of the task during a call. "whole" - the call has to end first. "deferred" - the call is
// made by a `defer` on the ordinary way out, which is a release too; unlike the first, it does not keep `exit` from
// releasing the rest.
export type Hold = "whole" | "deferred";

export type SirStmt = { span: Span } & (
  | { kind: "assign"; dest: Place; value: Rvalue }
  // `isTail`: the function has nothing left to do or to release after it.
  | { kind: "call"; dest: Place; fn: Fn; typeArgs: Type[]; args: Operand[]; hold?: Hold; isTail?: boolean }
  // Calls a value of a function type; `callee` is a reference to it.
  | { kind: "invoke"; dest: Place; callee: Operand; args: Operand[]; hold?: Hold }
  // Releases the value; when the variable may be empty, `flag` tells whether it is not.
  | { kind: "drop"; place: Place; flag?: number }
  // The variable has passed its value on in another way than by a move.
  | { kind: "forget"; local: number }
  // The variable goes out of scope.
  | { kind: "dead"; local: number }
  // The release of a cancelled task's frame begins or is over: what runs in between may wait as usual.
  | { kind: "unwinding"; isOver: boolean }
);

export type Term = { span: Span } & (
  | { kind: "goto"; to: number }
  | { kind: "if"; cond: Operand; then: number; else: number }
  | { kind: "switch"; value: Operand; cases: { value: bigint; to: number }[]; else: number }
  | { kind: "ret" }
  // After a call that may wait: `unwind` is where the function goes when its task has been cancelled meanwhile, and where
  // a trap of this block leads under `_guarded`. With `isTrap` only the latter.
  | { kind: "check"; to: number; unwind: number; isTrap?: boolean }
  // The function gives up without a result, because its task has been cancelled.
  | { kind: "unwound" }
  | { kind: "trap"; reason: string; unwind?: number }
  | { kind: "unreachable" }
);

export type Block = { stmts: SirStmt[]; term: Term };

// `stands`: the name of the variable whose value is kept here for a while. With `isTrial` a function changes it here first,
// with `isWalk` a loop goes over what it looks at.
export type SirLocal = { type: Type; span: Span; name?: string; stands?: string; isTrial?: boolean; isWalk?: boolean; limit?: Limit };

// Variable 0 receives the result, the parameters follow it.
export type SirFn = {
  name: string;
  module: Module;
  typeParams: TypeParam[];
  locals: SirLocal[];
  paramCount: number;
  blocks: Block[];
  span: Span;
  // The function as it was declared; closures, tests and `main` have none.
  fn?: Fn;
  // For a closure its first parameter is a reference to what it has captured.
  isClosure: boolean;
  // For a debugger, by the parts of that: what the variable is called, nothing for one without a name.
  captures?: string[];
  // Its callers may be left in the middle of a call of it.
  isCut?: boolean;
};

// Wide enough for the number of any variant.
export const tagType = intOf(32, true);

export function localPlace(local: number, type: Type): Place {
  return { local, proj: [], type };
}

export function operandsOf(stmt: SirStmt): Operand[] {
  switch (stmt.kind) {
    case "assign":
      return operandsIn(stmt.value);
    case "call":
      return stmt.args;
    case "invoke":
      return [stmt.callee, ...stmt.args];
    default:
      return [];
  }
}

export function operandsIn(value: Rvalue): Operand[] {
  switch (value.kind) {
    case "math":
    case "compare":
      return [value.left, value.right];
    case "make":
      return value.fields;
    case "ref":
    case "tag":
    case "fnValue":
      return [];
    case "closure":
      return [value.env];
    default:
      return [value.arg];
  }
}

export function nextOf(term: Term): number[] {
  if (term.kind === "goto") return [term.to];
  if (term.kind === "check") return [term.to, term.unwind];
  if (term.kind === "trap") return term.unwind === undefined ? [] : [term.unwind];
  if (term.kind === "switch") return [...term.cases.map((one) => one.to), term.else];
  return term.kind === "if" ? [term.then, term.else] : [];
}

// Leaves only the blocks that can be reached, numbered in the order of a walk from the first one.
export function pruneBlocks(fn: SirFn): void {
  const order: number[] = [];
  const seen = new Set<number>();
  const stack = [0];
  while (stack.length > 0) {
    const at = stack.pop() ?? 0;
    if (seen.has(at)) continue;
    seen.add(at);
    order.push(at);
    const block = fn.blocks[at];
    if (block) stack.push(...nextOf(block.term).toReversed());
  }
  const numbers = new Map(order.map((from, to) => [from, to]));
  const renumber = (at: number): number => numbers.get(at) ?? 0;
  fn.blocks = order.flatMap((at) => {
    const block = fn.blocks[at];
    if (!block) return [];
    const { term } = block;
    if (term.kind === "goto") return [{ stmts: block.stmts, term: { ...term, to: renumber(term.to) } }];
    if (term.kind === "check") {
      return [{ stmts: block.stmts, term: { ...term, to: renumber(term.to), unwind: renumber(term.unwind) } }];
    }
    if (term.kind === "trap" && term.unwind !== undefined) return [{ stmts: block.stmts, term: { ...term, unwind: renumber(term.unwind) } }];
    if (term.kind === "switch") {
      const cases = term.cases.map(({ value, to }) => ({ value, to: renumber(to) }));
      return [{ stmts: block.stmts, term: { ...term, cases, else: renumber(term.else) } }];
    }
    if (term.kind !== "if") return [block];
    return [{ stmts: block.stmts, term: { ...term, then: renumber(term.then), else: renumber(term.else) } }];
  });
}
