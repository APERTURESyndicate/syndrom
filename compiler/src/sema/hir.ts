import type { Span } from "../diag.ts";
import type { ArithOp, CompareOp } from "../parse/ast.ts";
import type { StaticData } from "../interp/static.ts";
import type { Fn } from "./defs.ts";
import type { Limit, Type } from "./types.ts";

// The program after type checking. Everything the source leaves unsaid is explicit here: which function is called,
// where a reference is taken or followed, what is copied and what is moved, and all sugar is gone.

export type Local = {
  id: number;
  name: string;
  type: Type;
  limit?: Limit;
  // `:const`, loop variables and the like cannot be written or borrowed as `:mut`.
  isFixed: boolean;
  span: Span;
  // Names the compiler made up are not reported as unused.
  isHidden: boolean;
  isRead: boolean;
  isWritten: boolean;
  // The function or closure it belongs to: another one can only capture it.
  frame: Frame;
  // `:secret`: the log does not show it.
  isSecret?: boolean;
  // The value of a `:const`, when it is known, and the bounds of a loop variable.
  known?: Hir;
  range?: { min: bigint; max: bigint };
  // Bound by a pattern whose condition is being checked: the arm is not chosen yet, so the value is only looked at.
  isLooked?: boolean;
  // What a `for` goes over, looked at from the first turn to the last.
  isWalk?: boolean;
  // Written `:name value`: nobody can take the value away.
  isTemp?: boolean;
};

export type CaptureMode = "copy" | "own" | "ref" | "mut";
export type Capture = { outer: Local; inner: Local; mode: CaptureMode; span: Span };

export type Frame = {
  parent?: Frame;
  captures: Capture[];
  // Modes requested with `capture [x:mut]`.
  asked: Map<Local, { mode: CaptureMode; span: Span }>;
  // The body of a task gets handles of its own to channels and the like: the variables for them and their values.
  // What the body gives away travels as an option; the body starts by taking it into `real`.
  handles?: { source: Local; local: Local; inner: Local; value: Hir; real?: Local }[];
};

export type Label = { id: number; type: Type; isUsed: boolean };

export type Hir = { type: Type; span: Span } & (
  | { kind: "int"; value: bigint }
  | { kind: "float"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "str"; text: string }
  | { kind: "unit" }
  // A reference to a value that was computed at build time.
  | { kind: "static"; data: StaticData }
  // Places.
  | { kind: "local"; local: Local }
  | { kind: "field"; base: Hir; index: number; variant: number }
  | { kind: "deref"; base: Hir }
  | { kind: "item"; base: Hir; index: Hir }
  // A value that is kept until the end of the statement so that it can be borrowed.
  | { kind: "temp"; value: Hir }
  // Values.
  | { kind: "copy" | "move"; place: Hir }
  // `limit`: of the place, for an argument of a function that does not know it. The function gets a copy, and what it
  // has left there is checked before it goes into the place.
  // `isGrowing`: the one who gets it adds one item and does nothing else.
  | { kind: "ref"; place: Hir; isMut: boolean; limit?: Limit; isGrowing?: boolean }
  | { kind: "call"; fn: Fn; typeArgs: Type[]; args: Hir[] }
  | { kind: "invoke"; callee: Hir; args: Hir[] }
  | { kind: "fnValue"; fn: Fn; typeArgs: Type[] }
  // `order`: the numbers of the fields as their values are written, when that is not the order of the fields.
  | { kind: "make"; variant: number; fields: Hir[]; order?: number[] }
  | { kind: "negate" | "not"; arg: Hir }
  // `isProved`: the result is known to fit, as in the counter of a loop.
  | { kind: "math"; op: ArithOp; left: Hir; right: Hir; isProved?: boolean }
  | { kind: "compare"; op: CompareOp; left: Hir; right: Hir }
  | { kind: "both" | "either"; left: Hir; right: Hir }
  // A conversion of a number that cannot fail.
  | { kind: "convert"; arg: Hir }
  | { kind: "limit"; arg: Hir; limit: Limit }
  | { kind: "closure"; frame: Frame; params: Local[]; body: Hir }
  | { kind: "dyn"; arg: Hir }
  // Control flow.
  | { kind: "block"; body: Hir[]; value?: Hir }
  | { kind: "let"; local: Local; init?: Hir }
  | { kind: "assign"; place: Hir; value: Hir }
  // The parts of a tuple move into variables of their own; a part without one is dropped.
  | { kind: "unpack"; locals: (Local | undefined)[]; value: Hir }
  | { kind: "if"; cond: Hir; then: Hir; else?: Hir }
  | { kind: "match"; subject: Hir; isOwn: boolean; arms: Arm[] }
  | { kind: "loop"; body: Hir }
  // `leave` jumps past the end of its label, with a value when the label has one.
  | { kind: "label"; label: Label; body: Hir }
  | { kind: "leave"; label: Label; value?: Hir }
  | { kind: "ret"; value: Hir }
  | { kind: "defer"; body: Hir }
  | { kind: "trap"; reason: string }
);

export type HirOf<K extends Hir["kind"]> = Extract<Hir, { kind: K }>;

export type Arm = { pattern: Pattern; guard?: Hir; body: Hir; span: Span };

export type Pattern = { span: Span; type: Type } & (
  | { kind: "any" }
  | { kind: "bind"; local: Local; mode: "copy" | "ref" | "own" }
  | { kind: "value"; value: bigint | number | boolean | string }
  | { kind: "range"; min: bigint; max: bigint }
  // A structure and a tuple have the only variant 0.
  | { kind: "variant"; variant: number; fields: Pattern[] }
  // Any of them, without names.
  | { kind: "either"; patterns: Pattern[] }
);

export type Body = { params: Local[]; value: Hir; frame: Frame };

export function childrenOf(hir: Hir): Hir[] {
  switch (hir.kind) {
    case "field":
    case "deref":
      return [hir.base];
    case "item":
      return [hir.base, hir.index];
    case "temp":
    case "leave":
    case "ret":
    case "unpack":
      return hir.value ? [hir.value] : [];
    case "copy":
    case "move":
    case "ref":
      return [hir.place];
    case "call":
      return hir.args;
    case "invoke":
      return [hir.callee, ...hir.args];
    case "make":
      return hir.fields;
    case "negate":
    case "not":
    case "convert":
    case "limit":
    case "dyn":
      return [hir.arg];
    case "math":
    case "compare":
    case "both":
    case "either":
      return [hir.left, hir.right];
    case "closure":
    case "loop":
    case "label":
    case "defer":
      return [hir.body];
    case "block":
      return hir.value ? [...hir.body, hir.value] : hir.body;
    case "let":
      return hir.init ? [hir.init] : [];
    case "assign":
      return [hir.place, hir.value];
    case "if":
      return [hir.cond, hir.then, ...(hir.else ? [hir.else] : [])];
    case "match":
      return [hir.subject, ...hir.arms.flatMap((arm) => [...(arm.guard ? [arm.guard] : []), arm.body])];
    default:
      return [];
  }
}

export function boundIn(pattern: Pattern): Local[] {
  if (pattern.kind === "bind") return [pattern.local];
  return pattern.kind === "variant" ? pattern.fields.flatMap(boundIn) : [];
}

// Whether the arm takes something out of the value for good.
export function takesParts(pattern: Pattern): boolean {
  if (pattern.kind === "bind") return pattern.mode === "own";
  return pattern.kind === "variant" && pattern.fields.some(takesParts);
}

// The variables that the expression takes from outside.
export function freeLocals(hir: Hir): Map<Local, Span> {
  const own = new Set<Local>();
  const free = new Map<Local, Span>();
  const visit = (one: Hir): void => {
    switch (one.kind) {
      case "local":
        if (!own.has(one.local) && !free.has(one.local)) free.set(one.local, one.span);
        return;
      case "let":
        own.add(one.local);
        break;
      case "unpack":
        for (const local of one.locals) if (local) own.add(local);
        break;
      case "match":
        for (const arm of one.arms) {
          for (const local of boundIn(arm.pattern)) own.add(local);
        }
        break;
      case "closure":
        for (const param of one.params) own.add(param);
        for (const { outer, inner, span } of one.frame.captures) {
          own.add(inner);
          if (!own.has(outer) && !free.has(outer)) free.set(outer, span);
        }
    }
    childrenOf(one).forEach(visit);
  };
  visit(hir);
  return free;
}
