import type { Span } from "../diag.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn, Module } from "../sema/defs.ts";
import { childrenOf, takesParts, type Body, type Capture, type Hir, type HirOf, type Local, type Pattern } from "../sema/hir.ts";
import {
  boolType,
  derefType,
  intType,
  isAdt,
  isExact,
  outOf,
  partType,
  refOf,
  tupleOf,
  unitType,
  type Limit,
  type Type,
  type TypeParam,
} from "../sema/types.ts";
import { movesNothing } from "./clean.ts";
import { keepExact, plainOf } from "./exact.ts";
import { localPlace, pruneBlocks, tagType, type Block, type Hold, type Operand, type Place, type Proj, type Rvalue, type SirFn, type SirStmt, type Term } from "./sir.ts";

export type Source = {
  name: string;
  module: Module;
  typeParams: TypeParam[];
  ret: Type;
  span: Span;
  fn?: Fn;
  isMain?: boolean;
  cancel?: Cancel;
};

// What a function does when its task is cancelled while it calls another one: "leave" - releases all it has and
// returns; "finish" - lets the call end as if nothing had happened; "never" - it runs in the first task of
// the program, which nobody can cancel. `exit` cancels whatever calls it.
export type Cancel = "leave" | "finish" | "never";

// The library is written with raw memory, so only the functions that are marked for it are left in the middle.
function cancelOf(source: Source): Cancel {
  const { module, fn, cancel } = source;
  if (cancel) return cancel;
  if (module.isStd) return fn?.markers.has("cut") ? "leave" : "finish";
  return isRelease(source) ? "finish" : "leave";
}

const isRelease = ({ fn }: Source): boolean => fn?.owner?.kind === "impl" && fn.owner.impl.trait?.trait.lang === "drop";

// A number that does not fit, or a division by zero.
function mayTrap(stmt: SirStmt): boolean {
  if (stmt.kind !== "assign") return false;
  const { value, dest } = stmt;
  if (value.kind === "limit") return true;
  return (value.kind === "negate" || (value.kind === "math" && !value.isProved)) && dest.type.kind !== "float";
}

// Translates the body of a function, of `main` or of a test.
export function lowerBody(program: Program, body: Body, source: Source): SirFn {
  const lowerer = new Lowerer(program, source, false);
  for (const param of body.params) lowerer.addParam(param);
  return lowerer.finish(body.value);
}

// What has to be done when control leaves a scope, in the reverse order of its appearance.
type Entry =
  | { kind: "local"; id: number }
  | { kind: "place"; place: Place }
  // A flag that goes down on the way out.
  | { kind: "unset"; place: Place }
  | { kind: "defer"; body: Hir };

// A statement has a scope of its own for the values that live until its end.
type Scope = { entries: Entry[]; isStatement: boolean };

const no: Rvalue = { kind: "use", arg: { kind: "const", value: false, type: boolType } };

type Target = { depth: number; block: number; dest: Place };

type Step = Extract<Proj, { kind: "field" }>;

// What a closure has of a variable from outside: with a path, a reference to that part of it only.
type Taken = Capture & { path: Step[]; type: Type };

class Lowerer {
  private readonly sir: SirFn;
  private current = 0;
  private scopes: Scope[] = [];
  private readonly places = new Map<Local, Place>();
  // What a closure has of a variable of which it does not look at the whole.
  private readonly parts = new Map<Local, { path: Step[]; place: Place }[]>();
  private readonly labels = new Map<number, Target>();
  // Blocks that release a frame bit by bit, shared by all calls that may be cut short: by what comes after them.
  private readonly releases = new Map<number, Map<Entry, number>>();
  private lastRelease: number | undefined;
  // What the arguments of the next call have lent instead of a place with a limit.
  private lent: { place: Place; kept: Place; limit: Limit; span: Span }[] = [];
  // What a cancellation does here; while the frame is being released, nothing.
  private cancel: Cancel;
  // Whether a trap may end less than the program here.
  private canTrap: boolean;
  // A statement of this block may trap, and what is to be released then has not changed since.
  private isRisky = false;
  // A `defer` runs on the ordinary way out: a cancellation that is still pending does not cut it short.
  private isDeferred = false;

  constructor(
    private readonly program: Program,
    private readonly source: Source,
    isClosure: boolean,
  ) {
    const { name, module, typeParams, ret, span, fn } = source;
    this.sir = { name, module, typeParams, locals: [], paramCount: 0, blocks: [], span, ...(fn && { fn }), isClosure };
    this.cancel = program.hasTasks || program.canQuit ? cancelOf(source) : "never";
    // The first function of the program has nobody above it, and a release is never left half-done.
    this.canTrap = program.hasGuard && (isClosure || (source.cancel === undefined && !isRelease(source)));
    if (this.canTrap && this.cancel === "leave") this.sir.isCut = true;
    this.newLocal(ret, span);
    this.current = this.newBlock();
    this.scopes.push({ entries: [], isStatement: true });
  }

  addParam(param: Local): void {
    const id = this.newLocal(param.type, param.span, param.name);
    this.sir.paramCount++;
    this.places.set(param, localPlace(id, param.type));
    this.scopes[0]?.entries.push({ kind: "local", id });
  }

  finish(value: Hir): SirFn {
    const { span } = value;
    const { ret } = this.source;
    if (this.source.isMain) {
      // `main` without `ret` ends with the code 0.
      this.effect(value);
      this.assign(localPlace(0, ret), { kind: "use", arg: { kind: "const", value: 0n, type: ret } }, span);
    } else if (this.source.fn?.isGen) this.effect(value);
    else this.into(value, localPlace(0, ret));
    this.exitTo(0, span);
    this.end({ kind: "ret", span });
    pruneBlocks(this.sir);
    dropUselessDeaths(this.sir, this.program.isDebug);
    return this.sir;
  }

  private newLocal(type: Type, span: Span, name?: string): number {
    this.sir.locals.push({ type, span, ...(name !== undefined && { name }) });
    return this.sir.locals.length - 1;
  }

  // A value without a name; it is released at the end of the statement.
  private newTemp(type: Type, span: Span): Place {
    const id = this.newLocal(type, span);
    this.scopes.findLast((scope) => scope.isStatement)?.entries.push({ kind: "local", id });
    return localPlace(id, type);
  }

  private newBlock(): number {
    this.sir.blocks.push({ stmts: [], term: { kind: "unreachable", span: this.source.span } });
    return this.sir.blocks.length - 1;
  }

  private get block(): Block {
    const block = this.sir.blocks[this.current];
    if (!block) throw new Error("lower: no current block");
    return block;
  }

  private push(stmt: SirStmt): void {
    if (this.isRisky && !movesNothing(this.program, stmt)) this.splitRisky(stmt.span);
    this.block.stmts.push(stmt);
    if (this.canTrap && mayTrap(stmt)) this.isRisky = true;
  }

  // From here on something else is to be released, so the traps so far need a way out of their own.
  private splitRisky(span: Span): void {
    const next = this.newBlock();
    this.isRisky = false;
    this.block.term = { kind: "check", to: next, unwind: this.unwinding(undefined, span), isTrap: true, span };
    this.current = next;
  }

  // A `defer` begins to count here, or counts no longer: a trap before this place does not see that.
  private splitHere(span: Span): void {
    if (this.isRisky) this.splitRisky(span);
  }

  private trap(reason: string, span: Span, next?: number): void {
    this.end({ kind: "trap", reason, span, ...(this.canTrap && { unwind: this.unwinding(undefined, span) }) }, next);
  }

  // Closes the block; what is lowered after a jump lands in a block that nothing leads to.
  private end(term: Term, next?: number): void {
    this.splitHere(term.span);
    this.block.term = term;
    this.current = next ?? this.newBlock();
  }

  private goto(to: number, span: Span, next?: number): void {
    this.end({ kind: "goto", to, span }, next);
  }

  private assign(dest: Place, value: Rvalue, span: Span): void {
    this.push({ kind: "assign", dest, value, span });
  }

  private scoped<T>(isStatement: boolean, span: Span, run: () => T): T {
    this.scopes.push({ entries: [], isStatement });
    const result = run();
    this.exitTo(this.scopes.length - 1, span);
    this.scopes.pop();
    return result;
  }

  // Emits the ends of all scopes above `depth`; the scopes themselves stay for the other ways out.
  private exitTo(depth: number, span: Span): void {
    const { scopes } = this;
    for (let at = scopes.length - 1; at >= depth; at--) {
      const scope = scopes[at];
      if (!scope) continue;
      const { entries } = scope;
      for (let last = entries.length - 1; last >= 0; last--) {
        const entry = entries[last];
        if (entry?.kind === "place") this.push({ kind: "drop", place: entry.place, span });
        else if (entry?.kind === "unset") this.assign(entry.place, no, span);
        else if (entry?.kind === "local") {
          const type = this.sir.locals[entry.id]?.type ?? unitType;
          if (this.program.solver.needsDrop(type)) this.push({ kind: "drop", place: localPlace(entry.id, type), span });
          this.push({ kind: "dead", local: entry.id, span });
        } else if (entry) {
          // The cleanup sees what was there when it was registered.
          this.splitHere(span);
          this.scopes = [...scopes.slice(0, at), { ...scope, entries: entries.slice(0, last) }];
          const { isDeferred } = this;
          this.isDeferred = this.program.hasTasks && this.cancel === "leave";
          this.scoped(true, span, () => this.effect(entry.body));
          this.isDeferred = isDeferred;
          this.splitHere(span);
        }
      }
    }
    this.scopes = scopes;
  }

  private get hold(): { hold?: Hold } {
    if (this.cancel === "finish") return { hold: "whole" };
    return this.isDeferred ? { hold: "deferred" } : {};
  }

  // After a call: when the task has been cancelled during it, the function releases all it has and leaves too.
  private mayUnwind(dest: Place, span: Span): void {
    const isCut = this.cancel === "leave";
    if (!isCut && !this.canTrap) return;
    const next = this.newBlock();
    this.end({ kind: "check", to: next, unwind: this.unwinding(dest, span), span, ...(!isCut && { isTrap: true }) }, next);
  }

  // The call has not filled `dest`.
  private unwinding(dest: Place | undefined, span: Span): number {
    const isEmpty = dest && dest.proj.length === 0;
    const stmts: SirStmt[] = [...(isEmpty ? [{ kind: "forget" as const, local: dest.local, span }] : [])];
    stmts.push({ kind: "unwinding", isOver: false, span });
    return this.sideBlock(stmts, this.releaseAll(span), span);
  }

  private sideBlock(stmts: SirStmt[], to: number, span: Span): number {
    this.sir.blocks.push({ stmts, term: { kind: "goto", to, span } });
    return this.sir.blocks.length - 1;
  }

  private releaseAll(span: Span): number {
    this.lastRelease ??= this.finalRelease();
    let to = this.lastRelease;
    this.scopes.forEach((scope, at) => {
      scope.entries.forEach((entry, index) => {
        const known = this.releases.get(to) ?? new Map<Entry, number>();
        this.releases.set(to, known);
        const block = known.get(entry) ?? this.release(entry, to, [...this.scopes.slice(0, at), { ...scope, entries: scope.entries.slice(0, index) }], span);
        known.set(entry, block);
        to = block;
      });
    });
    return to;
  }

  // The result may be ready when a `defer` that runs after it is cut short.
  private finalRelease(): number {
    const { ret, span } = this.source;
    const stmts: SirStmt[] = this.program.solver.needsDrop(ret) ? [{ kind: "drop", place: localPlace(0, ret), span }] : [];
    stmts.push({ kind: "unwinding", isOver: true, span });
    this.sir.blocks.push({ stmts, term: { kind: "unwound", span } });
    return this.sir.blocks.length - 1;
  }

  private release(entry: Entry, to: number, below: Scope[], span: Span): number {
    if (entry.kind === "place") return this.sideBlock([{ kind: "drop", place: entry.place, span }], to, span);
    if (entry.kind === "unset") return this.sideBlock([{ kind: "assign", dest: entry.place, value: no, span }], to, span);
    if (entry.kind === "local") {
      const type = this.sir.locals[entry.id]?.type ?? unitType;
      const stmts: SirStmt[] = this.program.solver.needsDrop(type) ? [{ kind: "drop", place: localPlace(entry.id, type), span }] : [];
      return this.sideBlock([...stmts, { kind: "dead", local: entry.id, span }], to, span);
    }
    // The call that is being cut short has not given back yet what it was lent.
    const { current, scopes, cancel, canTrap, isRisky, isDeferred, lent } = this;
    const start = this.newBlock();
    Object.assign(this, { current: start, scopes: below, cancel: "never", canTrap: false, isRisky: false, isDeferred: false, lent: [] });
    this.scoped(true, span, () => this.effect(entry.body));
    this.goto(to, span);
    Object.assign(this, { current, scopes, cancel, canTrap, isRisky, isDeferred, lent });
    return start;
  }

  // Evaluates for the sake of the effects; the value is released at the end of the statement.
  private effect(hir: Hir): void {
    this.into(hir, this.newTemp(hir.type.kind === "never" ? unitType : hir.type, hir.span));
  }

  private statement(hir: Hir): void {
    const { span } = hir;
    if (hir.kind !== "let") {
      this.scoped(true, span, () => this.effect(hir));
      return;
    }
    const { local, init } = hir;
    const id = this.newLocal(local.type, local.span, local.isHidden ? undefined : local.name);
    const made = this.sir.locals[id];
    if (made && local.limit) made.limit = local.limit;
    if (made && local.isWalk) made.isWalk = true;
    const place = localPlace(id, local.type);
    this.places.set(local, place);
    this.scopes.findLast((scope) => !scope.isStatement)?.entries.push({ kind: "local", id });
    if (init) this.scoped(true, span, () => this.into(init, place));
  }

  private into(hir: Hir, dest: Place): void {
    const { span } = hir;
    switch (hir.kind) {
      case "int":
      case "float":
      case "bool":
      case "str":
      case "unit":
      case "static":
      case "copy":
      case "move":
        this.assign(dest, { kind: "use", arg: this.operand(hir) }, span);
        return;
      case "local":
      case "field":
      case "deref":
      case "item":
        // A place in the position of a statement: nothing is taken out of it.
        this.place(hir);
        return;
      case "temp":
        this.into(hir.value, dest);
        return;
      case "ref": {
        const { place } = hir;
        if (place.kind === "temp" && place.value.kind === "str" && !hir.isMut) {
          this.assign(dest, { kind: "use", arg: this.operand(hir) }, span);
          return;
        }
        this.assign(dest, { kind: "ref", place: this.place(place), isMut: hir.isMut }, span);
        return;
      }
      case "call":
        this.call(hir, dest);
        return;
      case "invoke": {
        const [callee, ...args] = this.operands([hir.callee, ...hir.args]);
        if (callee) this.push({ kind: "invoke", dest, callee, args, span, ...this.hold });
        this.mayUnwind(dest, span);
        this.takeBack();
        if (hir.type.kind === "never") this.end({ kind: "unreachable", span });
        return;
      }
      case "fnValue":
        this.assign(dest, { kind: "fnValue", fn: hir.fn, typeArgs: hir.typeArgs }, span);
        return;
      case "make":
        this.assign(dest, { kind: "make", variant: hir.variant, fields: this.fieldsOf(hir.fields, hir.order, span) }, span);
        return;
      case "negate":
      case "not":
        this.assign(dest, { kind: hir.kind, arg: this.operand(hir.arg) }, span);
        return;
      case "math": {
        const [left, right] = this.pair(hir.left, hir.right);
        this.assign(dest, { kind: "math", op: hir.op, left, right, isProved: hir.isProved ?? false }, span);
        return;
      }
      case "compare": {
        const [left, right] = this.pair(hir.left, hir.right);
        this.assign(dest, { kind: "compare", op: hir.op, left, right }, span);
        return;
      }
      case "both":
      case "either": {
        const [yes, no, join] = [this.newBlock(), this.newBlock(), this.newBlock()];
        this.condition(hir, yes, no);
        const store = (value: boolean): void =>
          this.assign(dest, { kind: "use", arg: { kind: "const", value, type: boolType } }, span);
        this.current = yes;
        store(true);
        this.goto(join, span, no);
        store(false);
        this.goto(join, span, join);
        return;
      }
      case "convert":
        this.assign(dest, { kind: "convert", arg: this.operand(hir.arg) }, span);
        return;
      case "limit":
        this.limit(hir, dest);
        return;
      case "closure":
        this.closure(hir, dest, false);
        return;
      case "dyn":
        this.assign(dest, { kind: "dyn", arg: this.operand(hir.arg) }, span);
        return;
      case "block":
        this.scoped(false, span, () => {
          for (const stmt of hir.body) this.statement(stmt);
          if (hir.value) this.into(hir.value, dest);
        });
        return;
      case "let":
        this.statement(hir);
        return;
      case "assign":
        this.assignTo(hir);
        return;
      case "unpack":
        this.unpack(hir);
        return;
      case "if": {
        const [yes, no, join] = [this.newBlock(), this.newBlock(), this.newBlock()];
        this.condition(hir.cond, yes, no);
        this.current = yes;
        this.into(hir.then, dest);
        this.goto(join, span, no);
        if (hir.else) this.into(hir.else, dest);
        this.goto(join, span, join);
        return;
      }
      case "match":
        this.match(hir, dest);
        return;
      case "loop": {
        const top = this.newBlock();
        this.goto(top, span, top);
        this.scoped(false, span, () => this.statement(hir.body));
        this.goto(top, span);
        return;
      }
      case "label": {
        const block = this.newBlock();
        this.labels.set(hir.label.id, { depth: this.scopes.length, block, dest });
        this.into(hir.body, dest);
        this.goto(block, span, block);
        return;
      }
      case "leave": {
        const target = this.labels.get(hir.label.id);
        if (!target) throw new Error("lower: a jump to an unknown label");
        if (hir.value) this.into(hir.value, target.dest);
        this.exitTo(target.depth, span);
        this.goto(target.block, span);
        return;
      }
      case "ret":
        if (this.source.fn?.isGen) this.scoped(true, span, () => this.effect(hir.value));
        else this.into(hir.value, localPlace(0, this.source.ret));
        this.exitTo(0, span);
        this.end({ kind: "ret", span });
        return;
      case "defer":
        this.splitHere(span);
        this.scopes.findLast((scope) => !scope.isStatement)?.entries.push({ kind: "defer", body: hir.body });
        return;
      case "trap":
        this.trap(hir.reason, span);
        return;
    }
  }

  private call(hir: HirOf<"call">, dest: Place): void {
    const { fn, typeArgs, span } = hir;
    const args = this.operands(hir.args);
    if (fn.makes) this.assign(dest, { kind: "make", variant: fn.makes.variant, fields: args }, span);
    else {
      this.push({ kind: "call", dest, fn, typeArgs, args, span, ...this.hold });
      if ((fn.intrinsic === "_raise" || fn.intrinsic === "_quit") && this.cancel === "leave") this.goto(this.unwinding(undefined, span), span);
      else if (this.canTrap && (fn.intrinsic === "_trap" || fn.intrinsic === "_trap_at")) {
        const nowhere = this.newBlock();
        this.end({ kind: "check", to: nowhere, unwind: this.unwinding(undefined, span), isTrap: true, span }, nowhere);
      } else if (!fn.extern && !fn.intrinsic) this.mayUnwind(dest, span);
    }
    this.takeBack();
    if (hir.type.kind === "never") this.end({ kind: "unreachable", span });
  }

  private operand(hir: Hir): Operand {
    const { type, span } = hir;
    switch (hir.kind) {
      case "int":
      case "float":
      case "bool":
        return { kind: "const", value: hir.value, type };
      case "str":
        return { kind: "str", text: hir.text, type };
      case "unit":
        return { kind: "unit", type };
      case "static":
        return { kind: "static", data: hir.data, type };
      case "copy":
      case "move":
        return { kind: hir.kind, place: this.place(hir.place), type };
      case "ref": {
        const { place } = hir;
        if (place.kind === "temp" && place.value.kind === "str" && !hir.isMut) {
          return { kind: "strRef", text: place.value.text, type };
        }
      }
    }
    const temp = this.newTemp(type.kind === "never" ? unitType : type, span);
    this.into(hir, temp);
    return { kind: "move", place: temp, type: temp.type };
  }

  // The operands of one statement, from left to right. References are made last, right before the statement,
  // so that `xs add (xs len)` may still read what it is about to change.
  private operands(list: Hir[], order?: number[]): Operand[] {
    const isChanging = list.some((hir) => hir.kind === "ref" && hir.isMut);
    const inOrder = order ? order.flatMap((at) => list[at] ?? []) : list;
    const late = inOrder.map((hir, at): (() => Operand) => {
      const { type, span } = hir;
      const isLiteral = hir.kind === "ref" && hir.place.kind === "temp" && hir.place.value.kind === "str";
      if (hir.kind === "ref" && !isLiteral) {
        const made = this.refPlace(hir.place);
        const place = inOrder.slice(at + 1).some(hasEffects) ? this.settled(made, span) : made;
        return () => {
          const temp = this.newTemp(type, span);
          this.assign(temp, { kind: "ref", place, isMut: hir.isMut }, span);
          return { kind: "move", place: hir.limit ? this.lend(temp, place, hir.limit, hir.isGrowing === true, span) : temp, type };
        };
      }
      const arg = this.operand(hir);
      if (arg.kind !== "copy" || !(isChanging || inOrder.slice(at + 1).some(hasEffects))) return () => arg;
      const temp = this.newTemp(type, span);
      this.assign(temp, { kind: "use", arg }, span);
      return () => ({ kind: "move", place: temp, type });
    });
    const ready = late.map((make) => make());
    return order ? list.flatMap((_, at) => ready[order.indexOf(at)] ?? []) : ready;
  }

  // The values of a constructor. `Game record: record skill: record.skill`: what is given away leaves last, so the other
  // values may still look at it, wherever they stand.
  private fieldsOf(list: Hir[], order: number[] | undefined, span: Span): Operand[] {
    const given = new Set<number>();
    return this.operands(list, order).map((arg) => {
      if (arg.kind === "move" && arg.place.proj.length === 0) given.add(arg.place.local);
      if (arg.kind !== "copy" || !given.has(arg.place.local)) return arg;
      const temp = this.newTemp(arg.type, span);
      this.assign(temp, { kind: "use", arg }, span);
      return { kind: "move", place: temp, type: arg.type };
    });
  }

  // The place with the indexes that it has now, whatever becomes of the variables that they were read from.
  private settled(place: Place, span: Span): Place {
    const proj = place.proj.map((step): Proj => {
      if (step.kind !== "item" || step.index.kind !== "copy") return step;
      const { type } = step.index;
      const temp = this.newTemp(type, span);
      this.assign(temp, { kind: "use", arg: step.index }, span);
      return { ...step, index: { kind: "copy", place: temp, type } };
    });
    return { ...place, proj };
  }

  // The function works on a copy: it may leave there what the limit does not allow, and may never come back from the
  // call. The reference to the place stays until then, so that nobody else touches it meanwhile.
  private lend(owner: Place, from: Place, limit: Limit, isGrowing: boolean, span: Span): Place {
    const { type } = from;
    // One item more: whether there is room for it is known without a copy.
    if (isGrowing) {
      this.measure(derefPlace(owner, type), limit, 1n, span);
      return owner;
    }
    const kept = this.newTemp(type, span);
    const [made, source] = [this.sir.locals[kept.local], this.sir.locals[from.local]];
    if (made) made.isTrial = true;
    if (made && source?.name !== undefined) made.stands = source.name;
    const place = derefPlace(owner, type);
    if (this.program.solver.isCopy(type)) this.assign(kept, { kind: "use", arg: { kind: "copy", place, type } }, span);
    else {
      const clone = this.program.solver.trait("clone").methods.get("clone");
      if (!clone) throw new Error("lower: Clone has no clone");
      this.push({ kind: "call", dest: kept, fn: clone, typeArgs: [type], args: [this.lookAt(place, span)], span });
    }
    const temp = this.newTemp(owner.type, span);
    this.assign(temp, { kind: "ref", place: kept, isMut: true }, span);
    this.lent.push({ place, kept, limit, span });
    return temp;
  }

  // After the call: what it has left in the copies goes into the places if their limits allow it.
  private takeBack(): void {
    for (const { place, kept, limit, span } of this.lent.splice(0)) {
      const { type } = kept;
      if (this.program.solver.isCopy(type)) {
        this.assign(place, isExact(type) ? { kind: "use", arg: this.exactly(kept, limit, span) } : { kind: "limit", arg: { kind: "copy", place: kept, type }, limit: plainOf(limit) }, span);
        continue;
      }
      if (limit.isLength) this.measure(kept, limit, 0n, span);
      else this.oneOf(kept, limit, span);
      this.push({ kind: "drop", place, span });
      this.assign(place, { kind: "use", arg: { kind: "move", place: kept, type } }, span);
    }
  }

  private lookAt(place: Place, span: Span): Operand {
    const type = refOf(place.type, false);
    const temp = localPlace(this.newLocal(type, span), type);
    this.assign(temp, { kind: "ref", place, isMut: false }, span);
    return { kind: "copy", place: temp, type };
  }

  // A closure that is only lent to a call keeps what it captures in the frame of the caller.
  private refPlace(place: Hir): Place {
    if (place.kind !== "temp" || place.value.kind !== "closure") return this.place(place);
    const temp = this.newTemp(place.type, place.span);
    this.closure(place.value, temp, true);
    return temp;
  }

  private pair(left: Hir, right: Hir): [Operand, Operand] {
    const [a, b] = this.operands([left, right]);
    if (!a || !b) throw new Error("lower: an operand is lost");
    return [a, b];
  }

  private place(hir: Hir): Place {
    const { type } = hir;
    switch (hir.kind) {
      case "local": {
        const place = this.places.get(hir.local);
        if (!place) throw new Error(`lower: \`${hir.local.name}\` has no place`);
        return place;
      }
      case "field": {
        const { local, path } = pathOf(hir);
        if (local && this.parts.has(local)) return this.seen(local, path);
        const base = this.place(hir.base);
        return { ...base, proj: [...base.proj, { kind: "field", variant: hir.variant, index: hir.index, type }], type };
      }
      case "deref":
        return derefPlace(this.place(hir.base), type);
      case "item": {
        const base = this.place(hir.base);
        const index = this.operand(hir.index);
        return { ...base, proj: [...base.proj, { kind: "item", index, type }], type };
      }
      default: {
        const value = hir.kind === "temp" ? hir.value : hir;
        const temp = this.newTemp(type, hir.span);
        this.into(value, temp);
        return temp;
      }
    }
  }

  // What the path leads to from the value of the variable, not from a reference to it.
  private seen(local: Local, path: Step[]): Place {
    const parts = this.parts.get(local);
    const part = parts?.find((one) => isStart(one.path, path));
    const place = part?.place ?? this.places.get(local);
    if (!place) throw new Error(`lower: \`${local.name}\` is captured before it exists`);
    const start = !part && local.type.kind === "ref" ? derefPlace(place, local.type.to) : place;
    return path.slice(part?.path.length ?? 0).reduce((base, step) => ({ ...base, proj: [...base.proj, step], type: step.type }), start);
  }

  // What is decided while the program is built: the other way is not even in it.
  private builtWith(intrinsic: string | undefined): boolean | undefined {
    if (intrinsic === "_has_tasks") return this.program.hasTasks;
    if (intrinsic === "_has_guard") return this.program.hasGuard;
    if (intrinsic === "_has_instant") return this.program.hasInstant;
    if (intrinsic === "_is_traced") return this.program.isTraced;
    return intrinsic === "_is_profiled" ? this.program.isProfiled : undefined;
  }

  // Jumps to one of the blocks. What a comparison borrows or makes is released before the jump.
  private condition(hir: Hir, yes: number, no: number): void {
    const { span } = hir;
    const known = hir.kind === "call" ? this.builtWith(hir.fn.intrinsic) : undefined;
    if (known !== undefined) {
      this.goto(known ? yes : no, span);
      return;
    }
    if (hir.kind === "not") {
      this.condition(hir.arg, no, yes);
      return;
    }
    if (hir.kind === "both" || hir.kind === "either") {
      const middle = this.newBlock();
      if (hir.kind === "both") this.condition(hir.left, middle, no);
      else this.condition(hir.left, yes, middle);
      this.current = middle;
      this.condition(hir.right, yes, no);
      return;
    }
    const answer = localPlace(this.newLocal(boolType, span), boolType);
    this.scoped(true, span, () => this.into(hir, answer));
    this.end({ kind: "if", cond: { kind: "copy", place: answer, type: boolType }, then: yes, else: no, span });
  }

  private limit(hir: HirOf<"limit">, dest: Place): void {
    const { arg, limit, type, span } = hir;
    if (!limit.values && !limit.isLength && type.kind !== "ref" && !isExact(type)) {
      this.assign(dest, { kind: "limit", arg: this.operand(arg), limit: plainOf(limit) }, span);
      return;
    }
    const value = this.newTemp(type, span);
    this.into(arg, value);
    const place = type.kind === "ref" ? derefPlace(value, type.to) : value;
    if (isExact(place.type)) {
      const kept = this.exactly(place, limit, span);
      this.assign(dest, { kind: "use", arg: type.kind === "ref" ? { kind: "move", place: value, type } : kept }, span);
      return;
    }
    if (limit.values) this.oneOf(place, limit, span);
    else if (limit.isLength) this.measure(place, limit, 0n, span);
    else this.assign(this.newTemp(place.type, span), { kind: "limit", arg: { kind: "copy", place, type: place.type }, limit: plainOf(limit) }, span);
    this.assign(dest, { kind: "use", arg: { kind: "move", place: value, type } }, span);
  }

  // Goes on only when the string or the list at the place, with so many `more` in it, is as long as the limit says.
  private measure(place: Place, limit: Limit, more: bigint, span: Span): void {
    const count = this.newTemp(intType, span);
    const [name, typeArgs] = isAdt(place.type, "str") ? ["_str_count", []] : ["_list_count", place.type.kind === "adt" ? place.type.args : []];
    this.push({ kind: "call", dest: count, fn: this.program.langFn(name), typeArgs, args: [this.lookAt(place, span)], span });
    const sum = this.newTemp(intType, span);
    const read = (from: Place): Operand => ({ kind: "copy", place: from, type: intType });
    this.assign(sum, { kind: "math", op: "+", left: read(count), right: { kind: "const", value: more, type: intType }, isProved: true }, span);
    this.assign(this.newTemp(intType, span), { kind: "limit", arg: read(sum), limit: plainOf(limit) }, span);
  }

  private exactly(from: Place, limit: Limit, span: Span): Operand {
    return keepExact(from, limit, {
      place: (type) => this.newTemp(type, span),
      set: (dest, value) => this.assign(dest, value, span),
      call: (name, args, dest) => this.push({ kind: "call", dest, fn: this.program.langFn(name), typeArgs: [], args, span }),
    });
  }

  // Goes on only when the text at the place is one of those that the limit names.
  private oneOf(place: Place, limit: Limit, span: Span): void {
    const done = this.newBlock();
    for (const text of limit.values ?? []) this.testStr(place, text, done, span);
    this.trap(outOf(limit), span, done);
  }

  // Goes to `yes` when the string at the place has this text, otherwise goes on.
  private testStr(place: Place, text: string, yes: number, span: Span): void {
    const eq = this.program.solver.trait("eq").methods.get("eq");
    if (!eq) throw new Error("lower: Eq has no eq");
    const mine = this.lookAt(place, span);
    const answer = localPlace(this.newLocal(boolType, span), boolType);
    const args: Operand[] = [mine, { kind: "strRef", text, type: mine.type }];
    this.push({ kind: "call", dest: answer, fn: eq, typeArgs: [place.type], args, span });
    const next = this.newBlock();
    this.end({ kind: "if", cond: { kind: "copy", place: answer, type: boolType }, then: yes, else: next, span }, next);
  }

  private closure(hir: HirOf<"closure">, dest: Place, isLent: boolean): void {
    const { frame, params, body, span } = hir;
    const { module, typeParams, name } = this.source;
    // A variable that is only looked at does not have to be there as a whole: the other fields of it stay free.
    const read = new Set(frame.captures.flatMap(({ outer, inner, mode }) => (mode === "ref" || this.parts.has(outer) ? [inner] : [])));
    const looks = looksOf(body, read);
    const captures = frame.captures.flatMap((capture) => {
      return (looks.get(capture.inner) ?? [[]]).map((path): Taken => ({ ...capture, path, type: path.length > 0 ? refOf(path.at(-1)?.type ?? unitType, false) : capture.inner.type }));
    });
    const ret = dest.type.kind === "fn" ? dest.type.ret : body.type;
    // A closure from `main` may run in a task of its own.
    const own = cancelOf(this.source);
    const cancel = own === "never" ? "leave" : own;
    const inner = new Lowerer(this.program, { name: `${name}.fn`, module, typeParams, ret, span, cancel }, true);
    const flagType = this.needsFlag(hir) ? this.program.langType("atomic", boolType) : undefined;
    const envType = tupleOf([...captures.map((capture) => capture.type), ...(flagType ? [flagType] : [])]);
    const inside = inner.addEnv(envType, captures, span);
    for (const param of params) inner.addParam(param);
    if (flagType) inner.enterOnce(partOf(partOf(inside, 0, captures.length), 0, 0), span);
    const made = inner.finish(body);
    const parts = captures.map(({ outer, type, mode, path }): Operand => {
      if (mode === "own" || (mode === "copy" && path.length === 0)) {
        const place = this.places.get(outer);
        if (!place) throw new Error(`lower: \`${outer.name}\` is captured before it exists`);
        return { kind: mode === "copy" ? "copy" : "move", place, type };
      }
      const temp = this.newTemp(type, span);
      this.assign(temp, { kind: "ref", place: this.seen(outer, path), isMut: mode === "mut" }, span);
      return { kind: "move", place: temp, type };
    });
    if (flagType) {
      const flag = this.newTemp(flagType, span);
      this.assign(flag, { kind: "make", variant: 0, fields: [{ kind: "const", value: false, type: boolType }] }, span);
      parts.push({ kind: "move", place: flag, type: flagType });
    }
    const env = this.newTemp(envType, span);
    this.assign(env, { kind: "make", variant: 0, fields: parts }, span);
    // One without captures has nothing to lend, and looks the same wherever it is: `clone` goes by that.
    if (!isLent || parts.length === 0) {
      this.assign(dest, { kind: "closure", body: made, env: { kind: "move", place: env, type: envType } }, span);
      return;
    }
    const lentType = refOf(envType, true);
    const lent = this.newTemp(lentType, span);
    this.assign(lent, { kind: "ref", place: env, isMut: true }, span);
    this.assign(dest, { kind: "closure", body: made, env: { kind: "move", place: lent, type: lentType } }, span);
  }

  // A closure that changes what it has captured must not begin again before it is done: it would change things under
  // its own hands. Nobody but itself can prevent that, for the type does not show it. It can come to that when somebody
  // it calls has the closure too, or when another task runs meanwhile.
  private needsFlag({ frame, params, body }: HirOf<"closure">): boolean {
    const { solver, hasTasks } = this.program;
    const isChanging = frame.captures.some(({ mode, inner }) => mode === "mut" || (mode !== "ref" && inner.isWritten));
    if (!isChanging) return false;
    const isQuick = (hir: Hir): boolean => {
      if (hir.kind === "invoke" || hir.kind === "closure" || (hir.kind === "call" && !hir.fn.intrinsic)) return false;
      return !solver.needsDrop(hir.type) && childrenOf(hir).every(isQuick);
    };
    return params.some(({ type }) => solver.hidesLoans(type)) || (hasTasks && !isQuick(body));
  }

  // The flag is up while the closure runs; it goes down on every way out.
  private enterOnce(flag: Place, span: Span): void {
    const [busy, free] = [this.newBlock(), this.newBlock()];
    this.end({ kind: "if", cond: { kind: "copy", place: flag, type: boolType }, then: busy, else: free, span }, busy);
    this.trap("a function that changes what it has captured is called again before it is done", span, free);
    this.assign(flag, { kind: "use", arg: { kind: "const", value: true, type: boolType } }, span);
    this.scopes[0]?.entries.push({ kind: "unset", place: flag });
  }

  private addEnv(type: Type, captures: Taken[], span: Span): Place {
    const to = refOf(type, true);
    const id = this.newLocal(to, span);
    this.sir.paramCount++;
    this.sir.captures = captures.map(titleOf);
    const env = derefPlace(localPlace(id, to), type);
    captures.forEach(({ inner, path, type }, index) => {
      const place: Place = { ...env, proj: [...env.proj, { kind: "field", variant: 0, index, type }], type };
      if (path.length === 0) this.places.set(inner, place);
      else this.parts.set(inner, [...(this.parts.get(inner) ?? []), { path, place: derefPlace(place, derefType(type)) }]);
    });
    return env;
  }

  private assignTo(hir: HirOf<"assign">): void {
    const { span } = hir;
    // Only the indexes come first: a reference that a call returns as the place would be in the way of the value.
    const early = isPath(hir.place) && hasEffects(hir.value) ? this.settled(this.place(hir.place), span) : undefined;
    let value = this.operand(hir.value);
    // `xs.(a) = xs.(b)`: the value is read before the call that finds the place.
    if (!early && value.kind === "copy" && value.place.proj.some(({ kind }) => kind === "deref") && hasEffects(hir.place)) value = this.keptAside(value, span);
    const dest = early ?? this.place(hir.place);
    // `xs = xs`: the value leaves the place before the old one is released there.
    if (value.kind === "move" && value.place.local === dest.local) value = this.keptAside(value, span);
    if (this.program.solver.needsDrop(dest.type)) this.push({ kind: "drop", place: dest, span });
    this.assign(dest, { kind: "use", arg: value }, span);
  }

  private keptAside(value: Operand, span: Span): Operand {
    const temp = this.newTemp(value.type, span);
    this.assign(temp, { kind: "use", arg: value }, span);
    return { kind: "move", place: temp, type: value.type };
  }

  private unpack(hir: HirOf<"unpack">): void {
    const { locals, value, span } = hir;
    const whole = this.newTemp(value.type, span);
    this.into(value, whole);
    const outer = this.scopes.findLast((scope) => !scope.isStatement);
    locals.forEach((local, index) => {
      const type = value.type.kind === "tuple" ? (value.type.items[index] ?? unitType) : unitType;
      const part: Place = { ...whole, proj: [{ kind: "field", variant: 0, index, type }], type };
      if (!local) {
        if (this.program.solver.needsDrop(type)) this.push({ kind: "drop", place: part, span });
        return;
      }
      const id = this.newLocal(type, local.span, local.isHidden ? undefined : local.name);
      this.places.set(local, localPlace(id, type));
      outer?.entries.push({ kind: "local", id });
      this.assign(localPlace(id, type), { kind: "use", arg: { kind: "peek", place: part, type } }, span);
    });
    this.push({ kind: "forget", local: whole.local, span });
  }

  private match(hir: HirOf<"match">, dest: Place): void {
    const { subject, isOwn, arms, span } = hir;
    let whole: Place;
    if (isOwn) {
      whole = this.newTemp(subject.type, span);
      const made = this.sir.locals[whole.local];
      if (made && subject.kind === "move" && subject.place.kind === "local" && !subject.place.local.isHidden) made.stands = subject.place.local.name;
      this.into(subject, whole);
    } else {
      whole = this.place(subject);
      // A condition may change the index: every arm still looks at the element that was chosen first.
      if (arms.some(({ guard }) => guard && hasEffects(guard))) whole = this.settled(whole, span);
    }
    const join = this.newBlock();
    const jumps = this.jumpTable(arms, whole, join, dest);
    for (const arm of arms.slice(jumps)) {
      const next = this.newBlock();
      const { pattern, guard, body } = arm;
      this.test(pattern, whole, next);
      this.scoped(false, arm.span, () => {
        const takes = isOwn && takesParts(pattern);
        const rest: Place[] = [];
        if (guard) {
          this.bind(pattern, whole, rest, "look");
          this.guard(guard, whole, isOwn, next);
        }
        this.bind(pattern, whole, rest, guard ? "take" : "all");
        if (takes) {
          // From here on the parts answer for themselves.
          this.push({ kind: "forget", local: whole.local, span: arm.span });
          this.scopes.at(-1)?.entries.unshift(...rest.map((place) => ({ kind: "place" as const, place })));
        }
        this.into(body, dest);
      });
      this.goto(join, arm.span, next);
    }
    // The arms cover everything, which is checked before.
    this.end({ kind: "unreachable", span }, join);
  }

  // Until the condition has answered, what is being taken apart must stay as it is: the pattern has fitted it.
  private guard(cond: Hir, whole: Place, isOwn: boolean, no: number): void {
    const { span } = cond;
    const yes = this.newBlock();
    if (isOwn || !hasEffects(cond)) {
      this.condition(cond, yes, no);
      this.current = yes;
      return;
    }
    const type = refOf(whole.type, false);
    const held = localPlace(this.newLocal(type, span), type);
    this.assign(held, { kind: "ref", place: whole, isMut: false }, span);
    const release = (): void => this.assign(localPlace(this.newLocal(type, span), type), { kind: "use", arg: { kind: "copy", place: held, type } }, span);
    const failed = this.newBlock();
    this.condition(cond, yes, failed);
    this.current = failed;
    release();
    this.goto(no, span, yes);
    release();
  }

  // The arms at the beginning that only name numbers, if there are enough of them: one jump finds the right one. Returns
  // how many of them it has taken care of, and goes on where none of them fits.
  private jumpTable(arms: HirOf<"match">["arms"], outer: Place, join: number, dest: Place): number {
    const place = follow(outer);
    const { type } = place;
    const end = arms.findIndex(({ pattern, guard }) => guard || !numbersOf(pattern));
    const count = end === -1 ? arms.length : end;
    const numbers = arms.slice(0, count).map(({ pattern }) => numbersOf(pattern) ?? []);
    if (type.kind !== "int" || numbers.flat().length < 4) return 0;
    const rest = this.newBlock();
    const starts = numbers.map(() => this.newBlock());
    const cases = numbers.flatMap((values, at) => values.map((value) => ({ value, to: starts[at] ?? rest })));
    const span = arms[0]?.span ?? this.source.span;
    this.end({ kind: "switch", value: { kind: "copy", place, type }, cases, else: rest, span }, rest);
    starts.forEach((to, at) => {
      const arm = arms[at];
      if (!arm) return;
      this.current = to;
      this.scoped(false, arm.span, () => this.into(arm.body, dest));
      this.goto(join, arm.span, rest);
    });
    return count;
  }

  // Goes on when the value has the shape of the pattern, otherwise jumps to `no`.
  private test(pattern: Pattern, outer: Place, no: number): void {
    const { span } = pattern;
    const place = follow(outer);
    const check = (value: Rvalue): void => {
      const answer = localPlace(this.newLocal(boolType, span), boolType);
      this.assign(answer, value, span);
      const yes = this.newBlock();
      this.end({ kind: "if", cond: { kind: "copy", place: answer, type: boolType }, then: yes, else: no, span }, yes);
    };
    const { type } = place;
    const mine: Operand = { kind: "copy", place, type };
    switch (pattern.kind) {
      case "any":
      case "bind":
        return;
      case "value": {
        const { value } = pattern;
        if (typeof value === "string") {
          const yes = this.newBlock();
          this.testStr(place, value, yes, span);
          this.goto(no, span, yes);
          return;
        }
        check({ kind: "compare", op: "==", left: mine, right: { kind: "const", value, type } });
        return;
      }
      case "range":
        check({ kind: "compare", op: ">=", left: mine, right: { kind: "const", value: pattern.min, type } });
        check({ kind: "compare", op: "<=", left: mine, right: { kind: "const", value: pattern.max, type } });
        return;
      case "either": {
        const yes = this.newBlock();
        pattern.patterns.forEach((one, at) => {
          const isLast = at === pattern.patterns.length - 1;
          const other = isLast ? no : this.newBlock();
          this.test(one, outer, other);
          this.goto(yes, span, isLast ? yes : other);
        });
        return;
      }
      case "variant": {
        const { variant, fields } = pattern;
        const count = type.kind === "adt" && type.def.kind === "enum" ? type.def.variants.length : 1;
        if (count > 1) {
          const tag = localPlace(this.newLocal(tagType, span), tagType);
          this.assign(tag, { kind: "tag", place }, span);
          const right: Operand = { kind: "const", value: BigInt(variant), type: tagType };
          check({ kind: "compare", op: "==", left: { kind: "copy", place: tag, type: tagType }, right });
        }
        fields.forEach((field, index) => this.test(field, partOf(place, variant, index), no));
      }
    }
  }

  // Names the parts of the value. `rest` collects those that nobody takes but somebody has to release. With a condition
  // it goes in two steps: "look" leaves everything where it is, and "take" comes when the arm has been chosen.
  private bind(pattern: Pattern, outer: Place, rest: Place[], step: "all" | "look" | "take"): void {
    const { span } = pattern;
    const keep = (place: Place): void => {
      if (step !== "look" && this.program.solver.needsDrop(place.type)) rest.push(place);
    };
    switch (pattern.kind) {
      case "any":
      case "value":
      case "range":
      case "either":
        keep(outer);
        return;
      case "variant": {
        const place = follow(outer);
        // What lies behind a reference has an owner of its own.
        const left = outer.type.kind === "ref" ? [] : rest;
        pattern.fields.forEach((field, index) => this.bind(field, partOf(place, pattern.variant, index), left, step));
        return;
      }
      case "bind": {
        const { local, mode } = pattern;
        const isMut = mode === "ref" && local.type.kind === "ref" && local.type.isMut;
        if (step === "look" && mode === "own") {
          this.places.set(local, outer);
          return;
        }
        if (step === "take" && mode !== "own") {
          const known = this.places.get(local);
          if (mode === "ref") keep(outer);
          if (isMut && known) this.assign(known, { kind: "ref", place: follow(outer), isMut }, span);
          return;
        }
        const id = this.newLocal(local.type, local.span, local.isHidden ? undefined : local.name);
        const dest = localPlace(id, local.type);
        this.places.set(local, dest);
        this.scopes.at(-1)?.entries.push({ kind: "local", id });
        if (mode === "ref") {
          keep(outer);
          this.assign(dest, { kind: "ref", place: follow(outer), isMut: isMut && step !== "look" }, span);
        } else this.assign(dest, { kind: "use", arg: { kind: mode === "own" ? "peek" : "copy", place: outer, type: outer.type } }, span);
      }
    }
  }
}

export function derefPlace(place: Place, type: Type): Place {
  return { ...place, proj: [...place.proj, { kind: "deref", type }], type };
}

// Goes through references to the value itself.
function follow(place: Place): Place {
  let to = place;
  while (to.type.kind === "ref") to = derefPlace(to, to.type.to);
  return to;
}

// The numbers that the pattern names, if it is about nothing else.
function numbersOf(pattern: Pattern): bigint[] | undefined {
  if (pattern.kind === "value") return typeof pattern.value === "bigint" ? [pattern.value] : undefined;
  if (pattern.kind !== "either") return undefined;
  const parts = pattern.patterns.map(numbersOf);
  return parts.every((part) => part !== undefined) ? parts.flat() : undefined;
}

function partOf(place: Place, variant: number, index: number): Place {
  const type = partType(place.type, variant, index);
  return { ...place, proj: [...place.proj, { kind: "field", variant, index, type }], type };
}

// The fields on the way from a captured variable; without `local` when the way does not begin at one.
function pathOf(hir: Hir): { local?: Local; path: Step[] } {
  const path: Step[] = [];
  let from = hir;
  while (from.kind === "field") {
    path.unshift({ kind: "field", variant: from.variant, index: from.index, type: from.type });
    from = from.base;
  }
  return from.kind === "deref" && from.base.kind === "local" ? { local: from.base.local, path } : { path };
}

function isStart(start: Step[], path: Step[]): boolean {
  return start.every(({ variant, index }, at) => path[at]?.index === index && path[at]?.variant === variant);
}

// Which parts of the variables a closure looks at; an empty path is the whole.
function looksOf(body: Hir, wanted: Set<Local>): Map<Local, Step[][]> {
  const looks = new Map<Local, Step[][]>();
  if (wanted.size === 0) return looks;
  const add = (local: Local, path: Step[]): void => {
    const known = looks.get(local) ?? [];
    if (known.some((one) => isStart(one, path))) return;
    looks.set(local, [...known.filter((one) => !isStart(path, one)), path]);
  };
  const visit = (hir: Hir): void => {
    const { local, path } = pathOf(hir);
    if (local && wanted.has(local)) return add(local, path);
    if (hir.kind === "local" && wanted.has(hir.local)) return add(hir.local, []);
    if (hir.kind === "closure") {
      const captures = hir.frame.captures.filter(({ outer }) => wanted.has(outer));
      const inside = looksOf(hir.body, new Set(captures.map(({ inner }) => inner)));
      for (const { outer, inner } of captures) for (const one of inside.get(inner) ?? [[]]) add(outer, one);
    }
    childrenOf(hir).forEach(visit);
  };
  visit(body);
  return looks;
}

// A variable or a part of it that nothing has to be called for.
function isPath(hir: Hir): boolean {
  if (hir.kind === "local") return true;
  return (hir.kind === "field" || hir.kind === "deref" || hir.kind === "item") && isPath(hir.base);
}

// Whether evaluating may change a variable that an earlier operand has read.
function hasEffects(hir: Hir): boolean {
  switch (hir.kind) {
    case "int":
    case "float":
    case "bool":
    case "str":
    case "unit":
    case "local":
    case "fnValue":
      return false;
    case "copy":
    case "move":
    case "ref":
      return hasEffects(hir.place);
    case "field":
    case "deref":
      return hasEffects(hir.base);
    case "item":
      return hasEffects(hir.base) || hasEffects(hir.index);
    case "temp":
      return hasEffects(hir.value);
    case "negate":
    case "not":
    case "convert":
    case "limit":
      return hasEffects(hir.arg);
    case "math":
    case "compare":
    case "both":
    case "either":
      return hasEffects(hir.left) || hasEffects(hir.right);
    case "make":
      return hir.fields.some(hasEffects);
    default:
      return true;
  }
}

// What a debugger calls something captured: a variable, or `hero.hp` when only that part is looked at.
function titleOf({ outer, inner, path }: Taken): string {
  if (!isNamed(outer)) return "";
  let title = inner.name;
  let from = derefType(inner.type);
  for (const { variant, index, type } of path) {
    title += `.${from.kind === "adt" ? (from.def.variants[variant]?.fields[index]?.name ?? "") : index}`;
    from = type;
  }
  return title;
}

// Whether the variable stands in the source: a copy in a function that has captured it is hidden, but has its name.
function isNamed(local: Local): boolean {
  if (!local.isHidden) return true;
  const from = local.frame.captures.find(({ inner }) => inner === local);
  return from !== undefined && isNamed(from.outer);
}

// The end of a variable matters only when something may still point to it, and to a debugger, which goes by the names.
function dropUselessDeaths(sir: SirFn, isDebug: boolean): void {
  const borrowed = new Set<number>();
  for (const { stmts } of sir.blocks) {
    for (const stmt of stmts) if (stmt.kind === "assign" && stmt.value.kind === "ref") borrowed.add(stmt.value.place.local);
  }
  for (const block of sir.blocks) block.stmts = block.stmts.filter((stmt) => stmt.kind !== "dead" || borrowed.has(stmt.local) || (isDebug && sir.locals[stmt.local]?.name !== undefined));
}
