import { DiagError, type Diag, type Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { functionAdvice, isLibrary } from "../habits.ts";
import { fail } from "../parse/cursor.ts";
import { elements } from "../parse/elements.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Program } from "../sema/collect.ts";
import { isImplied, type Adt, type Def, type FieldDef, type Fn, type Module, type Trait } from "../sema/defs.ts";
import type { Capture, CaptureMode, Frame, Hir, HirOf, Label, Local } from "../sema/hir.ts";
import { describeDef, type TypeScope } from "../sema/scope.ts";
import { isSecret } from "../sema/secret.ts";
import { isBoxed, isOption, isResult, type Solver } from "../sema/solve.ts";
import {
  derefType,
  floatType,
  hasPart,
  intRange,
  intType,
  isAdt,
  isDecimal,
  isFx,
  isNumber,
  neverType,
  refOf,
  showLimit,
  showTrait,
  showType,
  substitute,
  substOf,
  unitType,
  type Limit,
  type Type,
  type TypeOf,
} from "../sema/types.ts";
import { intervalOf, limitOf } from "./limits.ts";

// The same mistake seen again: the statement is given up without another message.
export function failQuietly(): never {
  throw new DiagError([]);
}

type Scope = Map<string, Local | "broken">;

export type Loop = { next: Label; end: Label };

// A block under `undo`: an error leaves it with this label, so that the values can be put back first.
export type Undo = { label: Label };

export type Owner = {
  // The name for messages and the type of the values after `ret`.
  name: string;
  ok: Type;
  ret: Type;
  isSafe: boolean;
  isMain: boolean;
  // A test: an error that goes up from it makes it fail.
  isTest?: boolean;
  // Its lines are not those that `synd test --coverage` counts: a test, a `bench`, a shader.
  isUncounted?: boolean;
  // One value and no lines, `<.age or 0>`, a default, a constant: there is nothing to leave.
  isValue?: boolean;
  // A lambda with lines under it and nobody to tell what it gives: its first `ret` does.
  isOpen?: boolean;
  // A handler of `server`: what stands after `ret` becomes an answer.
  answers?: "route" | "before";
  // A handler in `ui`: `ret` leaves this and not the function around it.
  end?: Label;
  limit?: Limit;
  // A function that gives values out with `yield`: their type.
  gives?: Type;
};

export type NewLocal = Partial<Pick<Local, "limit" | "isFixed" | "isHidden" | "known" | "range" | "isSecret" | "isTemp" | "isWalk">>;

// Values that stand for something several tasks share.
export const isHandle = (type: Type): boolean => ["chan", "shared", "mutex", "weak", "server", "websocket"].some((lang) => isAdt(type, lang));

// Types that stand for the value inside wherever that value is asked for.
export const isGuarded = (type: Type | undefined): boolean => type !== undefined && (isAdt(type, "atomic") || isAdt(type, "locked"));

// The state of checking one function body, `main` or a constant.
// Types of two modules may have one name, and then a message about them has to say where each comes from.
export function twins(first: Type, second: Type): string {
  if (showType(first) !== showType(second)) return "";
  const [ours, others] = [first, second].map((type) => {
    const found: Adt[] = [];
    hasPart(type, (part) => {
      if (part.kind === "adt") found.push(part.def);
      return false;
    });
    return found;
  });
  const at = (ours ?? []).findIndex((adt, index) => adt !== others?.[index]);
  const [one, other] = [ours?.[at], others?.[at]];
  return one && other ? `: these are different types, \`${one.module.path}.${one.name}\` and \`${other.module.path}.${other.name}\`` : "";
}

// Whether a statement of the main code brings the name in.
function declares(stmt: ast.Stmt, name: string): boolean {
  if (stmt.kind === "decl") return stmt.name.name === name;
  if (stmt.kind === "line") return stmt.head.name === name;
  return stmt.kind === "unpack" && stmt.names.some((one) => one.name === name);
}

export class Cx {
  frame: Frame = { captures: [], asked: new Map() };
  readonly scopes: Scope[] = [new Map()];
  readonly locals: Local[] = [];
  loops: Loop[] = [];
  // The label that `recover` leaves, inside `on_fail`.
  handler: { label: Label; what: Type } | undefined;
  undos: Undo[] = [];
  unsafeDepth = 0;
  // Nothing may jump out of `defer`.
  deferDepth = 0;
  // std/net, inside of a `server` block: its makers of answers are known there without `net.`.
  protected net: Module | undefined;
  // Inside the value of a constant everything is computed at build time, so nothing in it is computed on its own.
  buildDepth = 0;
  // Within `f x or y`, where the `or` is that of the call and not of its argument.
  isBeforeOr = false;
  // The element inside `filter <…>`: its fields are visible without `x.`.
  element: Local | undefined;
  // The next call draws a component of `ui`.
  protected isDrawn = false;
  // What stands on the left of `=`.
  protected written: ast.Expr | undefined;
  protected readonly unknown = new Set<string>();

  constructor(
    readonly program: Program,
    readonly module: Module,
    readonly types: TypeScope,
    public owner: Owner,
    readonly fn?: Fn,
  ) {}

  get solver(): Solver {
    return this.program.solver;
  }

  // Whether the code that is being checked runs in the compiler itself.
  get isBuildTime(): boolean {
    return this.buildDepth > 0 || (this.fn?.markers.has("comptime") ?? false);
  }

  // What a number with a point is when nothing says what it should be.
  get fraction(): Type {
    return this.program.isRules && !this.module.isStd ? this.program.langType("fx") : floatType;
  }

  // Whether the code that is being checked is for the card.
  get isShader(): boolean {
    return this.fn?.markers.has("shader") ?? false;
  }

  // Mathematics that only shaders have.
  shaderName(name: string): Def | undefined {
    if (!this.isShader || this.module.isStd) return undefined;
    return this.program.modules.find((module) => module.isStd && module.path === "std/_shader")?.scope.get(name);
  }

  newLabel(type: Type): Label {
    return { id: this.program.newId(), type, isUsed: false };
  }

  scoped<T>(run: () => T): T {
    this.scopes.push(new Map());
    try {
      return run();
    } finally {
      this.scopes.pop();
    }
  }

  // A body of its own: `break` and `recover` of the outside do not reach into it.
  inFrame<T>(owner: Owner, asked: Frame["asked"], run: () => T, handles?: Frame["handles"]): { result: T; frame: Frame } {
    const { frame, loops, handler, undos, element, deferDepth } = this;
    const outer = this.owner;
    const inner: Frame = { parent: frame, captures: [], asked, ...(handles && { handles }) };
    Object.assign(this, { frame: inner, loops: [], handler: undefined, undos: [], owner, deferDepth: 0 });
    try {
      return { result: this.scoped(run), frame: inner };
    } finally {
      Object.assign(this, { frame, loops, handler, undos, element, owner: outer, deferDepth });
    }
  }

  newLocal(name: string, type: Type, span: Span, more: NewLocal = {}): Local {
    const local: Local = {
      id: this.program.newId(),
      name,
      type,
      isFixed: false,
      isHidden: false,
      ...more,
      span,
      isRead: false,
      isWritten: false,
      frame: this.frame,
    };
    this.locals.push(local);
    return local;
  }

  hidden(name: string, type: Type, span: Span): Local {
    return this.newLocal(name, type, span, { isHidden: true });
  }

  // A variable for a value that nobody has named: what is secret stays one in it.
  keeper(name: string, value: Hir, span: Span): Local {
    return this.newLocal(name, value.type, span, { isHidden: true, isSecret: isSecret(value) });
  }

  // `shadow` allows the name of an outer block, never one of the same block.
  declare(name: ast.Ident, type: Type | "broken", more: NewLocal & { isShadow?: boolean } = {}): Local {
    const { isShadow, ...rest } = more;
    const local = this.newLocal(name.name, type === "broken" ? unitType : type, name.span, rest);
    if (name.name === "_") return local;
    const scope = this.scopes.at(-1);
    const near = scope?.get(name.name);
    const known = near ?? this.lookup(name.name);
    if (known && (near || !isShadow)) {
      const line = known === "broken" ? "" : ` on line ${known.span.line}`;
      const advice = near ? "pick another name" : `pick another name or add the \`:shadow\` marker`;
      const change = `a change is written \`${name.name} = …\``;
      fail("E2001", name.span, `\`${name.name}\` is already declared${line}: ${advice}; ${change}`);
    }
    const def = this.program.names.find(this.module, name.name);
    // A function gives its name away: inside of the block it is the variable.
    if (def && !isImplied(def) && def.span.file === this.module.file && def.kind !== "const" && def.kind !== "fn" && !isShadow) {
      scope?.set(name.name, "broken");
      const what = describeDef(def, name.name);
      fail("E2001", name.span, `${what} is already on line ${def.span.line}: the variable needs another name`);
    }
    scope?.set(name.name, type === "broken" ? "broken" : local);
    return local;
  }

  // A declaration with a mistake still counts, so that its uses are not reported again.
  declareBroken(name: ast.Ident): void {
    if (!this.lookup(name.name)) this.scopes.at(-1)?.set(name.name, "broken");
  }

  lookup(name: string): Local | "broken" | undefined {
    return this.scopes.findLast((scope) => scope.has(name))?.get(name);
  }

  // Lines `count 0` that were read as calls of a function `count`, and the blocks they stand in. `isWrong`: the function
  // does not take that. `isSettled`: a right call of a function of the program that gives nothing, as `hello "Ann"` is.
  // Such a line is never a variable: the call would be gone without a word.
  protected readonly calledLines: { name: string; line: ast.Stmt; scope: Scope; isWrong: boolean; isSettled: boolean }[] = [];

  // `count += 1` and `print count` mean a variable. `isSure`: no function can be meant here.
  protected asksVariable(name: string, isSure: boolean): void {
    const known = this.calledLines.findLast((one) => one.name === name && this.scopes.includes(one.scope));
    if (known && !known.isSettled && (isSure || known.isWrong)) this.program.meansVariable(known.line);
  }

  // The function that cannot be called here because a variable has its name.
  protected hiddenFn(name: string): string | undefined {
    const local = this.lookup(name);
    const def = this.program.names.find(this.module, name);
    if (!local || local === "broken" || def?.kind !== "fn") return undefined;
    const from = def.span.file === this.module.file ? `from line ${def.span.line}` : "of the library";
    return `\`${name}\` is the variable from line ${local.span.line} here, and it hides the function ${from}: to call the function, give the variable another name`;
  }

  // Reads the name as a variable; one of an outer function is captured on the way.
  use(name: string, span: Span): HirOf<"local"> | undefined {
    const found = this.lookup(name);
    if (found === "broken") failQuietly();
    if (!found) return undefined;
    found.isRead = true;
    return this.reach(found, span);
  }

  reach(found: Local, span: Span): HirOf<"local"> {
    const local = this.through(this.frame, found, span);
    return { kind: "local", local, type: local.type, span };
  }

  private through(frame: Frame, local: Local, span: Span): Local {
    if (local.frame === frame || !frame.parent) return local;
    const outer = this.through(frame.parent, local, span);
    const known = frame.captures.find((capture) => capture.outer === outer);
    if (known) return known.inner;
    const handle = frame.handles?.find((one) => one.source === outer);
    if (handle) return handle.real ?? handle.inner;
    const asked = frame.asked.get(local);
    if (!asked && frame.handles && isHandle(derefType(outer.type))) return this.handleFor(frame, frame.parent, outer, span);
    if (asked && frame.handles) return this.moveFor(frame, frame.parent, outer, asked.span);
    const mode: CaptureMode = asked?.mode ?? (this.solver.isCopy(outer.type) ? "copy" : "ref");
    const { type, isReborrow } = this.capturedType(outer, mode);
    const inner: Local = {
      ...outer,
      id: this.program.newId(),
      type,
      // A copy inside the closure is not the variable outside: a write to it would be lost.
      isFixed: mode !== "own" || outer.isFixed,
      isHidden: true,
      isWritten: false,
      frame,
    };
    if (outer.isLooked && mode === "own" && !this.solver.isCopy(type)) this.failLooked(outer, span);
    if (outer.isLooked && mode === "mut") this.failLooked(outer, span);
    if (outer.isTemp && mode === "own" && !this.solver.isCopy(type)) this.failTemp(outer, span);
    // The closure around it may be called again, and then there would be nothing left to give.
    if (mode === "own" && !this.solver.isCopy(type) && this.isCaptured(outer)) this.failCaptured(outer, asked?.span ?? span);
    if (mode === "mut") this.expectMutable(this.reached({ kind: "local", local: outer, type: outer.type, span }), asked?.span ?? span);
    // A number given with `:own` is copied, and the one outside stays.
    const given = mode === "own" && this.solver.isCopy(type) ? "copy" : mode;
    const capture: Capture = { outer, inner, mode: isReborrow ? (mode === "mut" ? "mut" : "ref") : given, span };
    frame.captures.push(capture);
    this.locals.push(inner);
    return inner;
  }

  // A task owns a handle to a channel that is a copy of the one outside.
  private handleFor(frame: Frame, parent: Frame, source: Local, span: Span): Local {
    const type = derefType(source.type);
    const local: Local = { ...this.hidden(source.name, type, span), frame: parent };
    const inner: Local = { ...this.hidden(source.name, type, span), frame, ...(source.isSecret && { isSecret: true }) };
    this.locals.push(local, inner);
    const clone = this.solver.trait("clone").methods.get("clone");
    if (!clone) throw new Error("capture: Clone has no clone");
    const place: Hir = { kind: "local", local: source, type: source.type, span };
    const value: Hir = { kind: "call", fn: clone, typeArgs: [type], args: [this.borrow(place, false)], type, span };
    frame.handles?.push({ source, local, inner, value });
    frame.captures.push({ outer: local, inner, mode: "own", span });
    return inner;
  }

  // A task runs once, so it may give away what it was given.
  private moveFor(frame: Frame, parent: Frame, source: Local, span: Span): Local {
    if (source.type.kind === "ref") fail("E3001", span, `\`${source.name}\` is a reference to a value owned elsewhere: copy it with \`${source.name} clone\``);
    const type = this.program.langType("option", source.type);
    const local: Local = { ...this.hidden(source.name, type, span), frame: parent };
    const inner: Local = { ...this.hidden(source.name, type, span), frame };
    // It keeps its name: what happens to it inside the task is told about the variable of the source.
    const real: Local = { ...source, id: this.program.newId(), frame };
    this.locals.push(local, inner, real);
    const held = this.take({ kind: "local", local: source, type: source.type, span });
    const value: Hir = { kind: "make", variant: 0, fields: [held], type, span };
    frame.handles?.push({ source, local, inner, value, real });
    frame.captures.push({ outer: local, inner, mode: "own", span });
    return real;
  }

  private capturedType(outer: Local, mode: CaptureMode): { type: Type; isReborrow: boolean } {
    if (mode === "copy" || mode === "own") return { type: outer.type, isReborrow: false };
    const to = derefType(outer.type);
    return { type: refOf(to, mode === "mut"), isReborrow: outer.type.kind === "ref" };
  }

  // Variables of the source by the order of their lines, without those that begin with `_`.
  protected readonly declared: Local[] = [];

  failUnknown(name: string, span: Span, message: string): never {
    if (this.unknown.has(name)) failQuietly();
    this.unknown.add(name);
    fail("E2001", span, message);
  }

  // The names that a misspelled one may stand for.
  suggestion(name: string, isRead = false): string {
    if (this.fn && this.module.ast.main.some((stmt) => declares(stmt, name))) {
      return `: it is a variable of the main code, which the function cannot see, so pass it as a parameter; if it never changes, \`${name}:const …\` outside of functions is seen by all of them`;
    }
    const locals = this.scopes.flatMap((scope) => [...scope.keys()]);
    const { names } = this.program;
    const defs = [...this.module.scope.keys(), ...names.offered(this.module).map(([one]) => one), ...(this.module.shared?.names.keys() ?? [])];
    const parts = this.fn?.decl?.isUi ? elements.keys() : [];
    const beside = this.module.beside?.find((path) => path.split("/").at(-1) === name);
    if (beside) return `; if it is the module next to this file, \`use ${beside}\` brings it in`;
    const habit = functionAdvice(name);
    if (habit) return `; ${habit}`;
    if (isLibrary(name)) return `; if it is a module, \`use std/${name}\` brings it in`;
    const other = names.elsewhere(this.module, name);
    const near = other ?? closestName(name, [...locals, ...parts, ...defs]);
    // `text.trim clone`, `clone text`.
    if (isRead && other === undefined && this.solver.isMethodName(name) && !(near !== undefined && locals.includes(near))) {
      return `; \`${name}\` is a method, it goes after its value: \`x ${name}\`, or \`(x f) ${name}\` after another call`;
    }
    return near ? `; did you mean \`${near}\`?` : "";
  }

  // Follows references down to the value itself.
  strip(hir: Hir): Hir {
    let place = hir;
    while (place.type.kind === "ref") place = { kind: "deref", base: place, type: place.type.to, span: hir.span };
    return place;
  }

  // The place that a function may change: of a `box` and of what a mutex guards, the value inside if that is what it takes.
  roomIn(hir: Hir, want: Type): Hir {
    const whole = this.strip(hir);
    let place = whole;
    while (place.type !== want && (isAdt(place.type, "box") || isAdt(place.type, "locked"))) place = this.unbox(place);
    return place.type === want ? place : whole;
  }

  // What an operator works with: the value in a `box` or a `shared`, the number behind an atomic, what a mutex guards.
  bare(hir: Hir): Hir {
    let place = this.strip(hir);
    while (isBoxed(place.type)) place = this.unbox(place);
    return place;
  }

  // What `unbox` gives for a value of this type.
  insideOf(type: Type): Type {
    const [inner] = type.kind === "adt" ? type.args : [];
    if (!inner) throw new Error("insideOf: not a box");
    return isAdt(type, "view") ? this.program.langType("list", inner) : inner;
  }

  // The value inside a `box` or a `shared`, and the list that a `view` stands for.
  unbox(place: Hir): Hir {
    const { type } = place;
    const inner = this.insideOf(type);
    if (isAdt(type, "view") && type.kind === "adt") {
      const fn = this.program.langFn("_view_items");
      return this.strip(this.temp({ kind: "call", fn, typeArgs: type.args, args: [this.borrow(place, false)], type: refOf(inner, false), span: place.span }));
    }
    if (isAdt(type, "atomic")) {
      const fn = this.program.langFn("_atomic_read");
      return { kind: "call", fn, typeArgs: [inner], args: [this.borrow(place, false)], type: inner, span: place.span };
    }
    return this.strip({ kind: "deref", base: isPlace(place) ? place : this.temp(place), type: inner, span: place.span });
  }

  // Numbers and the parameters that stand for them, `T:_Int` in the standard library.
  isNumeric(type: Type): boolean {
    return isNumber(type) || (type.kind === "param" && this.solver.has(type, "_num"));
  }

  fieldOf(type: Type, name: string): { index: number; field: FieldDef; type: Type } | undefined {
    if (type.kind !== "adt" || type.def.kind !== "struct") return undefined;
    const fields = type.def.variants[0]?.fields ?? [];
    const index = fields.findIndex((field) => field.name === name);
    const field = fields[index];
    if (!field) return undefined;
    return { index, field, type: substitute(field.type, substOf(type.def.params, type.args)) };
  }

  // Why a variable that a lambda or a task has taken from the outside is only read there.
  private whyCaptured(local: Local): string | undefined {
    if (!local.frame.parent || !local.isHidden) return undefined;
    if (this.owner.answers) return "requests are answered side by side, so a route only reads what is outside it: make a counter an atomic and a shared value a mutex";
    return this.frame.handles
      ? "a task only reads what is outside it: make a counter an atomic and a shared value a mutex"
      : `the lambda captured it for reading only; to change it write \`fn capture [${local.name}:mut] …\``;
  }

  private failLooked(local: Local, span: Span): never {
    fail("E3002", span, `\`${local.name}\` can only be read in a branch condition: the branch is not chosen yet, so move this into the branch body`);
  }

  private failCaptured({ name }: Local, span: Span): never {
    fail("E3001", span, `\`${name}\` is captured by a closure and cannot be moved: use \`${name} clone\``);
  }

  // The place itself, or the one that a reference in it leads to.
  private reached(place: Hir): Hir {
    return place.type.kind === "ref" ? { kind: "deref", base: place, type: place.type.to, span: place.span } : place;
  }

  private failTemp({ name, type }: Local, span: Span): never {
    const how = this.solver.has(type, "clone") ? `give a copy, \`${name} clone\`, or declare it without the colon` : "declare it without the colon";
    fail("E3001", span, `\`${name}\` is temporary and ends with its block, so nobody else can keep it: ${how}`);
  }

  // Nothing changes behind a shared reference, not even what a `mut` reference in there leads to.
  private expectSole(place: Hir, span: Span): void {
    if (place.kind === "field" || place.kind === "item") this.expectSole(place.base, span);
    if (place.kind === "local" && place.local.isLooked) this.failLooked(place.local, span);
    if (place.kind !== "deref") return;
    this.expectShown(place.base, span);
    this.expectSole(place.base, span);
  }

  private expectShown(base: Hir, span: Span): void {
    const made = base.kind === "temp" ? base.value : undefined;
    if (made?.kind === "call" && made.fn.name === "_view_items") fail("E3002", span, "a `view` only looks at the items of others: change the list itself, or make one of your own with `… clone`");
    if (isAdt(base.type, "shared")) fail("E3002", span, "a value in `shared` is shared and read-only: keep what changes in a `mutex`");
    if (base.kind === "static") fail("E3002", span, "the value of a constant cannot be changed: copy it into a variable with `… clone`");
    if (base.kind === "if") fail("E3002", span, "a choice of two only looks at what it chooses: to change one of them, use the branches of an `if` line");
    if (base.type.kind !== "ref" || base.type.isMut) return;
    const why = base.kind === "local" ? this.whyCaptured(base.local) : undefined;
    if (why && base.kind === "local") fail("E3002", span, `\`${base.local.name}\` cannot be changed: ${why}`);
    const name = base.kind === "local" ? `\`${base.local.name}\`` : "the value";
    if (base.kind === "local" && this.declared.includes(base.local)) {
      fail("E3002", span, `${name} only looks at a value that is owned elsewhere, so it cannot be changed: for a copy of its own declare it as \`${base.local.name} (…) clone\``);
    }
    fail("E3002", span, `${name} is read-only: changing it needs \`:mut\``);
  }

  // Checks that the place may be written or borrowed as `:mut`, and remembers that it is.
  expectMutable(place: Hir, span: Span): void {
    switch (place.kind) {
      case "local": {
        const { local } = place;
        if (local.isLooked) this.failLooked(local, span);
        if (local.isFixed) fail("E3002", span, `\`${local.name}\` cannot be changed: ${this.whyCaptured(local) ?? "it is declared immutable"}`);
        // Only a method can do it so quietly that the loop has not seen it, and has let the counter prove indexes.
        if (local.range) fail("E3002", span, `\`${local.name}\` is a loop counter, so a method cannot change it: copy it into a variable`);
        local.isWritten = true;
        return;
      }
      case "field": {
        const { type } = place.base;
        const field = type.kind === "adt" ? type.def.variants[place.variant]?.fields[place.index] : undefined;
        if (field?.isConst) fail("E3002", span, `field \`${field.name}\` is declared \`:const\`: it cannot change after creation`);
        this.expectMutable(place.base, span);
        return;
      }
      case "item":
        this.expectMutable(place.base, span);
        return;
      case "deref": {
        const { base } = place;
        if (isAdt(base.type, "box") || isAdt(base.type, "locked")) {
          this.expectMutable(base, span);
          return;
        }
        this.expectSole(place, span);
        // The reference may lie in a part of the variable.
        let root = base;
        while (root.kind === "field" || root.kind === "item" || root.kind === "deref") root = root.base;
        if (root.kind === "local") root.local.isWritten = true;
        return;
      }
      default:
        return;
    }
  }

  // A reference does not carry the limit of the place, so nobody would check what is written through it. `isLent`: the
  // one who gets it knows the limit, or what it leaves there is checked.
  private expectFree(place: Hir, span: Span): void {
    const limit = limitOf(place);
    if (!limit) return;
    const name = placeText(place);
    fail("E3002", span, `\`${name}\` has the bound ${showLimit(limit)}, which a \`:mut\` reference does not know about: change \`${name}\` directly or pass it to a function, and the value is checked after the call`);
  }

  borrow(hir: Hir, isMut: boolean, span: Span = hir.span, isLent = false): Hir {
    const place = isMut ? this.placed(this.strip(hir)) : this.strip(hir);
    if (isMut && place.kind === "local") this.captured.delete(place.local);
    if (isMut) this.expectMutable(place, span);
    if (isMut && !isLent) this.expectFree(place, span);
    const packed = unalignedField(place);
    if (packed && isMut) {
      fail("E3002", span, `field \`${packed}\` of a \`:packed\` struct is not aligned, so no reference to it can be taken: change a copy in a variable and write it back`);
    }
    if (packed) return this.borrow(this.temp({ kind: "copy", place, type: place.type, span }), false);
    // `&*r` is `r` itself.
    if (place.kind === "deref" && !isMut && place.base.type.kind === "ref" && !place.base.type.isMut) {
      return this.take(place.base);
    }
    const type = refOf(place.type, isMut);
    return { kind: "ref", place: isPlace(place) ? place : this.temp(place), isMut, type, span };
  }

  // `xs.(i)` gives an element for reading. About to change, it is asked for once more, as a place in the list itself.
  placed(place: Hir): Hir {
    if (place.kind !== "field" && place.kind !== "item" && place.kind !== "deref") return place;
    const { base } = place;
    const slot = base.kind === "call" && base.fn.module.isStd ? slotOf.get(base.fn.name) : undefined;
    if (base.kind !== "call" || !slot) {
      const inner = this.placed(base);
      return inner === base ? place : { ...place, base: inner };
    }
    const [holder, ...rest] = base.args;
    if (!holder) throw new Error("placed: an element of nothing");
    const lent = this.borrow(lookedAt(holder), true, place.span, true);
    const fn = this.program.langFn(slot);
    const type = substitute(fn.ret, substOf(fn.typeParams, base.typeArgs));
    return this.strip({ kind: "call", fn, typeArgs: base.typeArgs, args: [lent, ...rest], type, span: place.span });
  }

  // What the function in a variable has captured, as long as nothing has changed the variable.
  protected readonly captured = new Map<Local, string>();

  temp(value: Hir): Hir {
    return { kind: "temp", value, type: value.type, span: value.span };
  }

  // `folder args get 1 or "."`: what the variable looks at must live as long as the variable, so a value made on the way
  // moves into a hidden variable next to it. `made` gets the declarations.
  keepTemps(hir: Hir, made: Hir[]): Hir {
    const keep = (inner: Hir): Hir => this.keepTemps(inner, made);
    const { type, span } = hir;
    if (!this.solver.holdsRef(type)) return hir;
    switch (hir.kind) {
      case "ref": {
        const value = tempOf(hir.place);
        if (!value) return { ...hir, place: this.keepInPlace(hir.place, made) };
        if (value.kind === "closure" || (value.kind === "str" && !hir.isMut)) return hir;
        const local = this.keeper("kept", value, value.span);
        made.push({ kind: "let", local, type: unitType, span });
        const place = readLocal(local, value.span);
        const set: Hir = { kind: "assign", place, value: keep(value), type: unitType, span };
        return { kind: "block", body: [set], value: { ...hir, place: withRoot(hir.place, place) }, type, span };
      }
      case "copy":
        return { ...hir, place: this.keepInPlace(hir.place, made) };
      case "temp":
        return { ...hir, value: keep(hir.value) };
      case "make":
        return { ...hir, fields: hir.fields.map(keep) };
      case "call": {
        const { origins } = hir.fn;
        return { ...hir, args: hir.args.map((arg, at) => (!origins || origins.includes(at) ? keep(arg) : arg)) };
      }
      case "block":
        return hir.value ? { ...hir, value: keep(hir.value) } : hir;
      case "if":
        return { ...hir, then: keep(hir.then), ...(hir.else && { else: keep(hir.else) }) };
      case "match":
        return { ...hir, subject: keep(hir.subject), arms: hir.arms.map((arm) => ({ ...arm, body: keep(arm.body) })) };
      default:
        return hir;
    }
  }

  // A place that lives on, also when it is a part of a value that nobody has named.
  keepRoot(place: Hir, made: Hir[]): Hir {
    const value = place.kind === "temp" ? undefined : tempOf(place);
    if (!value) return this.keepInPlace(place, made);
    const local = this.keeper("kept", value, value.span);
    const kept = this.keepTemps(value, made);
    made.push({ kind: "let", local, init: kept, type: unitType, span: value.span });
    return withRoot(place, readLocal(local, value.span));
  }

  private keepInPlace(place: Hir, made: Hir[]): Hir {
    if (place.kind === "field" || place.kind === "deref") return { ...place, base: this.keepInPlace(place.base, made) };
    return this.keepTemps(place, made);
  }

  // Turns a place into its value: copied when the type allows, otherwise moved out. `isSpent`: nobody gets the value, it
  // ends right here.
  take(hir: Hir, isSpent = false): Hir {
    const { type, span } = hir;
    if (!isPlace(hir) || type.kind === "error" || type.kind === "never") return hir;
    if (this.solver.isCopy(type)) return { kind: "copy", place: hir, type, span };
    if (hir.kind === "temp") return hir.value;
    if (hir.kind === "deref" && hir.base.kind === "if") return this.takeChosen(hir.base, type);
    if (type.kind === "ref") {
      const place: Hir = { kind: "deref", base: hir, type: type.to, span };
      this.expectMutable(place, span);
      this.expectFree(place, span);
      return { kind: "ref", place, isMut: true, type, span };
    }
    if (hir.kind === "local") {
      if (hir.local.isLooked) this.failLooked(hir.local, span);
      if (hir.local.isTemp && !isSpent) this.failTemp(hir.local, span);
      if (hir.local.isHidden && hir.local.frame.parent && this.isCaptured(hir.local)) this.failCaptured(hir.local, span);
      return { kind: "move", place: hir, type, span };
    }
    if (hir.kind === "deref" && hir.base.kind === "static") {
      fail("E3001", span, "the value of a constant cannot be taken: make a copy with `… clone` or a `…:ref` reference");
    }
    if (hir.kind === "deref" && isBoxed(hir.base.type)) {
      fail("E3001", span, "a value inside `box` or `shared` cannot be moved: make a copy with `… clone` or, for `box`, use `take`");
    }
    if (hir.kind === "deref" && hir.base.kind === "local") {
      const { name } = hir.base.local;
      this.giveToTask(hir);
      if (type.kind === "adt" && !this.solver.has(type, "clone")) {
        fail("E3001", span, `\`${name}\` is a reference to a value owned elsewhere, and \`${showType(type)}\` has no copies: take it from its owner, as \`for ${name} in items:own\` does, or pass a reference`);
      }
      fail("E3001", span, `\`${name}\` is a reference to a value owned elsewhere: copy it with \`${name} clone\` or pass a reference`);
    }
    const name = placeText(hir);
    if (type.kind === "fn" && name !== "…") {
      const call = type.params.length > 0 ? `, or call it with its ${type.params.length === 1 ? "argument" : `${type.params.length} arguments`}` : "";
      fail("E3001", span, `\`${name}\` is the function itself here, and it stays in its place: copy it with \`${name} clone\`${call}`);
    }
    if (name === "…") fail("E3001", span, "this is a reference to a value owned elsewhere: copy it with `… clone`");
    fail("E3001", span, `a part of a value cannot be moved on its own: copy it with \`${name} clone\` or take a \`${name}:ref\` reference`);
  }

  // A task that gives away a variable of the outside has it from the start: the body is checked once more with that known.
  protected giveToTask(place: Hir): void {
    if (place.kind !== "deref" || place.base.kind !== "local" || !this.frame.handles) return;
    const { local } = place.base;
    const from = this.frame.captures.find(({ inner }) => inner === local);
    if (from?.mode === "ref" && from.outer.type.kind !== "ref") this.program.givesAway(place.span);
  }

  // A choice of two values gives a reference to one of them. Whoever wants the value itself takes it where it lies.
  private takeChosen(choice: HirOf<"if">, type: Type): Hir {
    const own = (side: Hir): Hir => {
      if (side.type.kind === "never") return side;
      if (side.kind === "if") return this.takeChosen(side, type);
      if (side.kind === "ref") return this.take(side.place);
      return this.take({ kind: "deref", base: side.kind === "copy" ? side.place : side, type, span: side.span });
    };
    return { ...choice, then: own(choice.then), ...(choice.else && { else: own(choice.else) }), type };
  }

  isCaptured(local: Local): boolean {
    return local.frame.captures.some((capture) => capture.inner === local);
  }

  // The value of an expression whose type nothing prescribes: a reference to what is copied gives a copy.
  settle(hir: Hir): Hir {
    const place = this.strip(hir);
    if (isAdt(place.type, "atomic") && isPlace(place)) return this.unbox(place);
    return this.solver.isCopy(place.type) ? this.take(place) : this.take(hir);
  }

  // Makes a value of exactly the wanted type, or reports why there is none.
  fit(hir: Hir, want: Type, what: string): Hir {
    const { type, span } = hir;
    if (type.kind === "error" || type.kind === "never" || want.kind === "error") return this.take(hir);
    if (want.kind === "ref") {
      if (type === want) return want.isMut ? this.borrow(hir, true) : this.take(hir);
      const place = this.strip(hir);
      if (place.type === want.to) {
        if (want.isMut) this.mismatch(hir, want, what);
        return this.borrow(place, false);
      }
      // A box is accepted where its contents are read.
      if (isBoxed(place.type) && !want.isMut) return this.fit(this.unbox(place), want, what);
      // A reference to a reference.
      if (want.to.kind === "ref" && type.kind === "ref") {
        const inner = this.fit(hir, want.to, what);
        return { kind: "ref", place: this.temp(inner), isMut: false, type: want, span };
      }
      if (!want.isMut && this.turnsInto(place, want.to)) return this.borrow(this.temp(this.fit(place, want.to, what)), false);
      this.mismatch(hir, want, what);
    }
    if (type === want) return this.take(hir);
    const place = this.strip(hir);
    if (place.type === want) return this.take(place);
    if (this.turnsInto(place, want)) {
      return isFx(want) ? this.toFx(place, want) : { kind: "convert", arg: this.take(place), type: want, span };
    }
    if (isBoxed(place.type) && this.solver.isCopy(want)) return this.fit(this.unbox(place), want, what);
    if (want.kind === "dyn" && place.type.kind !== "dyn" && this.solver.has(place.type, want.trait, want.args)) {
      const why = whyNoDyn(want.trait);
      if (why) fail("E2101", span, `\`${showType(want)}\` is impossible here: ${why}`);
      return { kind: "dyn", arg: this.take(place), type: want, span };
    }
    this.mismatch(hir, want, what);
  }

  // A whole number becomes an exact one with a fraction.
  toFx(place: Hir, type: Type): Hir {
    return { kind: "call", fn: this.program.langFn("_fx_of"), typeArgs: [place.type], args: [this.take(place)], type, span: place.span };
  }

  // Vectors, colors and the like keep their numbers in `f32`, and nobody has to say so at every call: what the library takes
  // in that type may be an ordinary number.
  soften(hir: Hir, want: Type): Hir {
    const [place, to] = [this.strip(hir), derefType(want)];
    if (to.kind !== "float" || to.bits !== 32 || place.type.kind !== "float" || place.type.bits === 32) return hir;
    return { kind: "convert", arg: this.take(place), type: to, span: hir.span };
  }

  // Whether the number is one of the other type as well: any number of its type is, or this one is proved to be. A whole
  // number goes wherever a fractional one is wanted.
  private turnsInto(place: Hir, want: Type): boolean {
    const { type } = place;
    if (isFx(want)) return type.kind === "int";
    if (!isNumber(type) || !isNumber(want)) return false;
    if (type.kind === "int" && want.kind === "float") return true;
    if (type.kind !== want.kind) return false;
    if (widens(type, want)) return true;
    const known = intervalOf(place);
    if (want.kind !== "int" || !known) return false;
    const { min, max } = intRange(want);
    return known.min >= min && known.max <= max;
  }

  mismatch(hir: Hir, want: Type, what: string): never {
    const { span } = hir;
    const has = derefType(hir.type);
    const wanted = want.kind === "ref" && !want.isMut ? want.to : want;
    this.rejectWrapped(hir, `${what}: expected \`${showType(wanted)}\``);
    if (has === unitType) {
      fail("E2101", span, `${what}: expected \`${showType(wanted)}\`, but this is \`unit\`: the function returns nothing`);
    }
    const advice = twins(wanted, has) || this.conversion(has, wanted);
    fail("E2101", span, `${what}: expected \`${showType(wanted)}\`, found \`${showType(has)}\`${advice}`);
  }

  // A result or an option in a place where the value itself is needed.
  rejectWrapped(hir: Hir, what: string, more = ""): void {
    const type = derefType(hir.type);
    const outer = "`or` applies to the whole call here; for an argument it goes in parentheses: (value or fallback)";
    if (this.isBeforeOr && isResult(type)) fail("E2301", hir.span, `${what}, but this is still a wrapped \`${showType(type)}\`: ${outer}`);
    if (this.isBeforeOr && isOption(type)) fail("E2301", hir.span, `${what}, but this is \`${showType(type)}\`: ${outer}`);
    if (isResult(type)) {
      const ways = "`or fallback`, `on_fail` with `recover`, `:pass` inside `fn:safe`, or `match`";
      fail("E2301", hir.span, `${what}, but this is still a wrapped \`${showType(type)}\`: handle the error with ${ways}${more}`);
    }
    if (isOption(type)) {
      const way = this.written ? "to change the element in place, get it with `match (… get_mut …)`" : "unwrap it with `or` or `match`";
      fail("E2301", hir.span, `${what}, but this is \`${showType(type)}\`: the value may be absent, ${way}`);
    }
  }

  private conversion(has: Type, want: Type): string {
    if (has.kind === "fn" && has.params.length > 0 && want.kind !== "fn") return `; ${uncalled(has)}`;
    if (isAdt(want, "str") && isAdt(has, "buf")) return "; `to_text:safe` makes text from bytes";
    if (isAdt(has, "box") && has.kind === "adt" && has.args[0] === want) return "; `take` gets the value out of a `box`: (name:own take)";
    if (isAdt(want, "str") && this.solver.has(has, "display")) return "; `to_str` gives a string";
    if (isAdt(want, "sqlquery") && isAdt(has, "str")) return '; the `q:sql "… {id}"` marker builds a query, and for text known only when the program runs use `db.sql:safe text params`';
    if (isDecimal(want) && isNumber(has)) return `; to convert, write \`x.to_decimal${has.kind === "float" ? ":pass" : ""}\``;
    if (isDecimal(want) && isFx(has)) return "; to convert, write `x.to_decimal`";
    if (isFx(want) && (isNumber(has) || isDecimal(has))) return "; to convert, write `x.to_fx`";
    if (isFx(want) && isAdt(has, "str")) return "; `to_fx:safe` reads a number from a string";
    if (isFx(has) && isNumber(want)) return want.kind === "float" ? "; to convert, write `to_float`" : "; a whole number is made by `round_int`, `floor_int` or `ceil_int`";
    if (isDecimal(want) && isAdt(has, "str")) return "; `to_decimal:safe` reads a number from a string";
    if (isDecimal(has) && isNumber(want)) return `; to convert, write \`${want.kind === "float" ? "to_float" : "to_int:safe"}\``;
    if (want.kind === "float" && isNumber(has)) return `; to convert, write ${toFloat(want)}`;
    if (want.kind === "int" && has.kind === "float") return "; a whole number is made by `round_int`, `floor_int` or `ceil_int`";
    if (isNumber(want) && isAdt(has, "str")) return `; \`to_${showType(want)}:safe\` reads a number from a string`;
    if (want.kind === "int" && has.kind === "int") return `; to narrow it, write \`to_${want.key}:safe\`, or \`wrap_${want.key}\` to keep only the low bits`;
    if (want.kind === "bool" && has.kind === "int") return "; write the comparison `x != 0`";
    if (isAdt(has, "view") && this.insideOf(has) === want) return "; `clone` makes a list of its own from a `view`";
    if (isAdt(want, "box") && want.args[0]?.kind === "dyn") return `; ${showType(want.args[0])} holds the value itself and needs no \`box\``;
    if (isAdt(want, "box") && !isAdt(has, "box")) return "; `box` puts a value in a box: box (…)";
    if (want.kind === "dyn" && has.kind !== "dyn" && this.solver.has(has, want.trait, want.args)) {
      return `; a \`dyn\` owns the value: move it into a variable with \`x(${showType(want)}) y:own\`, or let the function take \`<T:${showTrait(want)}>\``;
    }
    return "";
  }
}

// Somebody has written the name of a function and forgotten what it takes.
export function uncalled({ params }: TypeOf<"fn">): string {
  return `this is the function itself, and a call gives it its ${params.length === 1 ? "argument" : `${params.length} arguments`}`;
}

// What gives an element for reading, and what gives its place.
const slotOf = new Map([
  ["_list_item", "_list_slot"],
  ["_array_item", "_array_slot"],
  ["_buf_item", "_buf_slot"],
  ["_grid_item", "_grid_slot"],
  ["_map_item", "_map_item_mut"],
  ["_map_item_said", "_map_item_said_mut"],
]);
export const slotNames: ReadonlySet<string> = new Set([...slotOf.values(), "_map_slot"]);

// The place behind a reference that was made to look at it.
function lookedAt(hir: Hir): Hir {
  return hir.kind === "ref" || hir.kind === "copy" ? hir.place : hir;
}

// The method that brings a number to this type.
export const toFloat = (type: Type): string => (type.kind === "float" && type.bits === 32 ? "to_f32" : "to_float");

// How a place is written, as far as names go: `road.to`, and `…` for what has no name.
export function placeText(place: Hir): string {
  if (place.kind === "local") return place.local.name;
  if (place.kind === "deref") return placeText(place.base);
  if (place.kind !== "field") return "…";
  const { type } = place.base;
  const field = type.kind === "adt" ? type.def.variants[place.variant]?.fields[place.index] : undefined;
  const base = placeText(place.base);
  return field && base !== "…" ? `${base}.${field.name}` : "…";
}

// The field of a structure `:packed` that keeps the place away from its alignment: there is no reference to it.
export const unalignedField = (place: Hir): string | undefined => (isByteWide(place.type) ? undefined : packedField(place));

function packedField(place: Hir): string | undefined {
  if (place.kind === "item") return packedField(place.base);
  if (place.kind !== "field") return undefined;
  const { type } = place.base;
  const field = type.kind === "adt" && type.def.markers.has("packed") ? type.def.variants[place.variant]?.fields[place.index] : undefined;
  return field?.name ?? packedField(place.base);
}

// Whether a value of the type may begin at any byte.
function isByteWide(type: Type): boolean {
  if (type.kind === "int") return type.bits === 8;
  if (type.kind === "array") return isByteWide(type.item);
  return type.kind === "bool" || (type.kind === "adt" && type.def.markers.has("packed"));
}

export function isPlace(hir: Hir): boolean {
  return ["local", "field", "deref", "item", "temp"].includes(hir.kind);
}

function widens(from: Type, to: Type): boolean {
  if (from.kind === "float" && to.kind === "float") return from.bits <= to.bits;
  if (from.kind !== "int" || to.kind !== "int") return false;
  if (from.isSigned === to.isSigned) return from.bits <= to.bits;
  return !from.isSigned && from.bits < to.bits;
}

export function unitAt(span: Span): Hir {
  return { kind: "unit", type: unitType, span };
}

export function leave(label: Label, value: Hir | undefined, span: Span): Hir {
  label.isUsed = true;
  return { kind: "leave", label, ...(value && { value }), type: neverType, span };
}

// The value made on the spot that a place is a part of.
function tempOf(place: Hir): Hir | undefined {
  if (place.kind === "temp") return place.value;
  return place.kind === "field" || (place.kind === "deref" && isBoxed(place.base.type)) ? tempOf(place.base) : undefined;
}

function withRoot(place: Hir, root: Hir): Hir {
  return place.kind === "field" || place.kind === "deref" ? { ...place, base: withRoot(place.base, root) } : root;
}

export function readLocal(local: Local, span: Span = local.span): Hir {
  local.isRead = true;
  return { kind: "local", local, type: local.type, span };
}

export function blockOf(body: Hir[], value: Hir | undefined, span: Span): Hir {
  const isEndless = body.some((part) => part.type.kind === "never");
  const type = isEndless ? neverType : (value?.type ?? unitType);
  return { kind: "block", body, ...(value && { value }), type, span };
}

export function collectDiags(run: () => void): Diag[] {
  try {
    run();
    return [];
  } catch (error) {
    if (error instanceof DiagError) return error.diags;
    throw error;
  }
}

// A table of operations is made once for a type, so each of them has to be known by its address alone.
function whyNoDyn(trait: Trait): string | undefined {
  const isSelf = (type: Type): boolean => hasPart(type, (part) => part.kind === "param" && part.param === trait.self);
  for (const fn of trait.methods.values()) {
    const [self, ...params] = fn.params;
    if (!fn.hasSelf) return `\`${fn.name}\` has no \`self\``;
    if (self?.passing === "own") return `\`${fn.name}\` takes ownership of \`self\``;
    if (fn.ownParams > 0) return `\`${fn.name}\` has type parameters`;
    if (isSelf(fn.ret)) return `\`${fn.name}\` returns \`Self\``;
    if (params.some(({ type }) => isSelf(type))) return `\`${fn.name}\` takes \`Self\``;
  }
  return undefined;
}
