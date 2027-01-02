import type { Diag, Span } from "../diag.ts";
import type { Fn } from "../sema/defs.ts";
import type { Solver } from "../sema/solve.ts";
import { derefType, isGeneric, showType, type Type } from "../sema/types.ts";
import { Bits, previousOf, settle } from "./flow.ts";
import { nextOf, operandsOf, type Operand, type Place, type Proj, type SirFn, type SirStmt, type Term } from "./sir.ts";

// The check of borrows, in the way of Rust: a reference holds what it points to until its last use, not until the
// end of a block. For every variable it is known which loans its value may come from; a loan is live while a variable
// that holds it may still be read. Reading, changing, moving or losing a place is then compared with the live loans.
//
// What a parameter points to belongs to the caller. It is stood for by two loans that conflict with nothing:
// `outer`, the reference itself, and `inner`, the references inside of what came in. Callers rely on the types and on
// the declared origin of a result, so a function may return `inner` freely and `outer` only when it is declared.

// A loan that a reference holds only because it lives no longer, while nothing can be put anywhere through it, is `of`
// the same one that is open: the two conflict with the same things.
type Loan = { of?: number } & (
  | { kind: "place"; place: Place; isMut: boolean; isGuarded: boolean; span: Span }
  | { kind: "outer" | "inner"; param: number; isMut: boolean }
);

type Loans = ReadonlySet<number>;
type Access = "read" | "write" | "move" | "drop" | "dead";
// The loans that a variable may hold; those that hold none are left out.
type State = Map<number, Loans>;

const none: Loans = new Set();

// The place that the end of a block looks at to choose the way.
function readBy(term: Term): Place | undefined {
  const read = term.kind === "if" ? term.cond : term.kind === "switch" ? term.value : undefined;
  return read && "place" in read ? read.place : undefined;
}

// What to do instead of changing a list in the loop that goes over it.
function walkAdvice({ type, proj }: Place, name: string | undefined): string {
  const own = derefType(type);
  const isCounted = own.kind === "array" || (own.kind === "adt" && own.def.lang === "list");
  if (!isCounted || !name) return "collect what has to change in a list of its own, and change it after the loop";
  const list = proj.every(({ kind }) => kind === "deref") ? name : "…";
  return `change the items themselves, \`for item:mut in ${list}\`, or go by number, \`for i in 0..<${list}.len\``;
}

export function checkBorrows(sir: SirFn, solver: Solver): Diag[] {
  return new BorrowChecker(sir, solver).run();
}

class BorrowChecker {
  private readonly loans: Loan[] = [];
  private readonly byStmt = new Map<SirStmt, number>();
  // Variables that a loan starts from; no other access needs a look at the live loans.
  private readonly lent = new Set<number>();
  // By the loan of a reference that goes through others: what those came from, whenever it has been made.
  private readonly passed = new Map<number, Set<number>>();
  private readonly closed = new Map<number, number>();
  // Variables with what a closure has captured.
  private readonly envs = new Set<number>();
  // Variables with functions in them.
  private readonly callers: number[] = [];
  // Something has got to where a function may see it.
  private isStirred = false;
  // References that allow changes and that some function can let out of what it has captured: alone, as out of an
  // `option`, or with another function.
  private readonly loose = new Set<number>();
  private readonly carried = new Set<number>();
  private readonly diags: Diag[] = [];
  private readonly reported = new Set<string>();

  constructor(
    private readonly sir: SirFn,
    private readonly solver: Solver,
  ) {}

  run(): Diag[] {
    const { sir } = this;
    this.checkTypes();
    sir.locals.forEach(({ type }, id) => {
      if (type.kind !== "ref" && this.solver.keepsFns(type)) this.callers.push(id);
    });
    const entry: State = new Map();
    for (let id = 1; id <= sir.paramCount; id++) this.addParam(id, entry);
    // A generator works after the call: it looks at everything it was given for as long as it lives.
    if (sir.fn?.isGen) for (let id = 1; id <= sir.paramCount; id++) this.addTo(entry, 0, this.held(entry, id));
    for (const { stmts } of sir.blocks) {
      for (const stmt of stmts) {
        if (stmt.kind !== "assign" || stmt.value.kind !== "ref") continue;
        const { place, isMut } = stmt.value;
        // Behind a shared reference nothing can change, and the owner is guarded by the loan of the reference.
        const isGuarded = !this.derefs(place, place.proj).some((type) => type?.kind === "ref" && !type.isMut);
        this.byStmt.set(stmt, this.loans.length);
        this.loans.push({ kind: "place", place, isMut, isGuarded, span: stmt.span });
        this.lent.add(place.local);
      }
    }
    if (this.loans.length === 0) return this.diags;
    const states = this.flow(entry);
    const liveOut = this.liveness();
    sir.blocks.forEach((_, at) => {
      const state = states[at];
      if (state) this.checkBlock(at, new Map(state), liveOut[at] ?? new Bits(sir.locals.length));
    });
    return this.diags;
  }

  // Parameters.

  // What the reference in a parameter points to has a number of its own after those of the variables.
  private outside(param: number): number {
    return this.sir.locals.length + param;
  }

  private addParam(id: number, entry: State): void {
    const type = this.typeOf(id);
    const inside = derefType(type);
    if (this.solver.mayHoldLoans(inside)) {
      const inner = new Set([this.loans.length]);
      // Nothing can be put behind plain references: `list<ref str>` is only read, whoever it is passed on to.
      const isMut = this.solver.changesInside(inside) || this.solver.keepsFns(inside) || isGeneric(inside);
      this.loans.push({ kind: "inner", param: id, isMut });
      entry.set(this.outside(id), inner);
      if (type.kind !== "ref") entry.set(id, inner);
    }
    if (type.kind !== "ref") return;
    entry.set(id, new Set([this.loans.length]));
    this.loans.push({ kind: "outer", param: id, isMut: type.isMut });
  }

  // The calls are looked at one argument after the other, by the types of the parameters. If one value brought both a
  // place where references may lie and what may get there, nobody would see it: that waits for lifetimes with names.
  private checkTypes(): void {
    const { sir, envs } = this;
    if (sir.isClosure) envs.add(1);
    for (const { stmts } of sir.blocks) {
      for (const [at, stmt] of stmts.entries()) {
        if (stmt.kind === "call") this.checkKeeper(stmt.fn, stmt.typeArgs, stmt.span);
        if (stmt.kind !== "assign" || stmt.value.kind !== "closure" || !("place" in stmt.value.env)) continue;
        // A closure that is only lent to a call has a reference to what it has captured.
        const { local } = stmt.value.env.place;
        const before = stmts[at - 1];
        envs.add(local);
        if (before?.kind === "assign" && before.value.kind === "ref" && before.dest.local === local) envs.add(before.value.place.local);
      }
    }
    sir.locals.forEach(({ type, span }, id) => {
      // Of a parameter nobody would see that a part of it stays in itself.
      const bare = this.solver.bare(type, id === 0 || id > sir.paramCount);
      if (envs.has(id) || !this.solver.nestsOpen(bare)) return;
      const name = showType(derefType(type));
      this.add(`nested ${name}`, span, `\`${name}\` holds a mutable reference to a value that may have other references in it: pass it as a separate parameter or capture it in a lambda`);
    });
  }

  // A lambda keeps what it is given as a `T` whenever it likes, and that `T` is a reference does not show in it.
  private checkKeeper(fn: Fn, typeArgs: Type[], span: Span): void {
    for (const at of this.solver.keepersOf(fn)) {
      const [param, type] = [fn.typeParams[at], typeArgs[at]];
      if (type?.kind !== "ref" || !param) continue;
      this.add(`keeper ${span.line}`, span, `\`${fn.name}\` passes a function of \`${param.name}\`, but \`${param.name}\` is a reference here (\`${showType(type)}\`): the type does not show whether that function keeps it. Let it take \`ref ${param.name}\``);
    }
  }

  private typeOf(local: number): Type {
    const type = this.sir.locals[local]?.type;
    if (!type) throw new Error("borrow: an unknown variable");
    return type;
  }

  // Loans of values.

  // The types that the dereferences among the last steps of a place go through; the others give `undefined`.
  private derefs(place: Place, steps: Proj[]): (Type | undefined)[] {
    const from = place.proj.length - steps.length;
    return steps.map((step, at) => {
      if (step.kind !== "deref") return undefined;
      return from + at === 0 ? this.typeOf(place.local) : place.proj[from + at - 1]?.type;
    });
  }

  private held(state: State, local: number): Loans {
    return state.get(local) ?? none;
  }

  // The loans inside of what the loans point to.
  private inside(state: State, loans: Loans, seen: Set<number> = new Set()): Loans {
    const all = new Set<number>();
    for (const id of loans) {
      if (seen.has(id)) continue;
      seen.add(id);
      const loan = this.loans[id];
      if (!loan) continue;
      const found = loan.kind === "place" ? this.content(state, loan.place, seen) : this.held(state, this.outside(loan.param));
      for (const one of found) all.add(one);
    }
    return all;
  }

  // The loans of the value that lies at the place.
  private content(state: State, place: Place, seen?: Set<number>): Loans {
    let loans = this.held(state, place.local);
    for (const type of this.derefs(place, place.proj)) if (type?.kind === "ref") loans = this.inside(state, loans, seen);
    return loans;
  }

  // The variables, or what lies outside, that the place is a part of.
  private owners(state: State, place: Place, seen: Set<number> = new Set()): Set<number> {
    let owners = new Set([place.local]);
    for (const type of this.derefs(place, place.proj)) {
      if (type?.kind !== "ref") continue;
      const next = new Set<number>();
      for (const owner of owners) {
        for (const id of this.held(state, owner)) {
          const loan = this.loans[id];
          // A reference that allows changes never comes from one that does not.
          if (!loan || seen.has(id) || (type.isMut && !this.isOpen(loan))) continue;
          seen.add(id);
          if (loan.kind !== "place") next.add(this.outside(loan.param));
          else for (const one of this.owners(state, loan.place, seen)) next.add(one);
        }
      }
      owners = next;
    }
    return owners;
  }

  private ofOperand(state: State, arg: Operand): Loans {
    if (arg.kind !== "copy" && arg.kind !== "move" && arg.kind !== "peek") return none;
    return this.solver.mayHoldLoans(arg.type) ? this.content(state, arg.place) : none;
  }

  private ofRef(state: State, stmt: SirStmt, place: Place): Loans {
    const id = this.byStmt.get(stmt) ?? 0;
    let loans = this.sources(state, place, [id]);
    if (!this.solver.mayHoldLoans(place.type)) loans = new Set([...loans].map((one) => (one === id ? one : this.close(one))));
    this.passed.set(id, new Set([...(this.passed.get(id) ?? none), ...loans]));
    return loans;
  }

  private close(id: number): number {
    const loan = this.loans[id];
    if (!loan || loan.of !== undefined) return id;
    const known = this.closed.get(id);
    if (known !== undefined) return known;
    this.closed.set(id, this.loans.length);
    return this.loans.push({ ...loan, of: id }) - 1;
  }

  private opened(id: number): number {
    return this.loans[id]?.of ?? id;
  }

  private isAmong(loans: Loans | undefined, id: number): boolean {
    const wanted = this.opened(id);
    return loans !== undefined && (loans.has(wanted) || loans.has(this.closed.get(wanted) ?? wanted));
  }

  // A reference into what another one points to lives no longer than that one's source. Where the way goes on from a
  // shared one it does not matter how that was reached: it might as well have been copied first.
  private sources(state: State, place: Place, own: number[]): Set<number> {
    const loans = new Set(own);
    let passed = this.held(state, place.local);
    for (const type of this.derefs(place, place.proj)) {
      if (type?.kind !== "ref") continue;
      if (!type.isMut) loans.clear();
      for (const id of passed) loans.add(id);
      passed = this.inside(state, passed);
    }
    return loans;
  }

  // Everything that can be reached from the loans.
  private reach(state: State, loans: Iterable<number>): Set<number> {
    const all = new Set<number>(loans);
    for (const id of all) {
      const loan = this.loans[id];
      if (loan) for (const one of this.inside(state, new Set([id]))) all.add(one);
    }
    return all;
  }

  private store(state: State, dest: Place, loans: Loans): void {
    if (dest.proj.length === 0) {
      if (loans.size > 0) {
        state.set(dest.local, loans);
        this.isStirred ||= this.callers.includes(dest.local);
      } else state.delete(dest.local);
      return;
    }
    if (loans.size === 0) return;
    for (const owner of this.owners(state, dest)) this.addTo(state, owner, loans);
  }

  private addTo(state: State, owner: number, loans: Loans): void {
    const old = this.held(state, owner);
    if ([...loans].every((id) => old.has(id))) return;
    state.set(owner, new Set([...old, ...loans]));
    this.isStirred = true;
  }

  // Everything that holds the place of the loan and has room for others.
  private addBehind(state: State, loan: Loan, loans: Loans): void {
    const owners = loan.kind === "place" ? this.owners(state, loan.place) : [this.outside(loan.param)];
    for (const owner of owners) {
      if (owner >= this.sir.locals.length || this.solver.mayHoldLoans(this.typeOf(owner))) this.addTo(state, owner, loans);
    }
  }

  // Flows.

  // What may stay where the loans of `into` lead: in the types of `seen`, if it is only through these. With `isBound` it
  // gets there only together with a function.
  private spread(state: State, into: Iterable<number>, kept: Iterable<number>, seen?: Type[], isBound = false): void {
    const found: [Loan, Set<number>][] = [];
    for (const id of into) {
      const to = this.loans[id];
      if (!to || !this.isOpen(to)) continue;
      const rooms = (seen ?? this.roomsOf(to)).filter((type) => (isBound ? this.solver.keepsFns(type) : this.solver.mayHoldLoans(type)));
      if (rooms.length === 0) continue;
      const news = new Set<number>();
      for (const one of kept) {
        const loan = this.loans[one];
        if (!loan) continue;
        // `inner` stands for many references: this one may lead to where another one of them does.
        const isOther = to.kind === "inner" && loan.kind !== "inner";
        if (!isOther && this.isNear(state, one, id)) continue;
        if (!rooms.some((type) => this.fits(type, loan))) continue;
        news.add(one);
        // It lives no longer than the references that it goes through.
        for (const from of this.passed.get(this.opened(one)) ?? none) news.add(from);
      }
      if (news.size > 0) found.push([to, news]);
    }
    for (const [to, news] of found) this.addBehind(state, to, news);
  }

  // Whether something can be put where the loan leads. A function changes what it owns whoever calls it.
  private isOpen(loan: Loan): boolean {
    return loan.of === undefined && (loan.isMut || (loan.kind === "place" && this.solver.keepsFns(loan.place.type)));
  }

  // A function does with what it has captured whatever the types allow, and nobody sees when: it may be called by another
  // one, and a task goes on by itself. So what one of its references leads to is always where another one of them leads.
  private mixCaptured(state: State): void {
    while (this.isStirred) {
      this.isStirred = false;
      for (const local of this.callers) {
        const held = this.held(state, local);
        if (held.size === 0) continue;
        const [free, bound] = [new Set<number>(), new Set<number>()];
        this.sort(held, this.typeOf(local), false, free, bound);
        const all = new Set(held);
        for (const id of all) {
          const inside = this.inside(state, new Set([id]));
          for (const one of inside) all.add(one);
          const isLent = this.isEnv(id);
          this.sort(inside, isLent ? undefined : this.placeType(id), !isLent, free, bound);
        }
        this.spread(state, all, free);
        this.spread(state, all, [...bound].filter((id) => !free.has(id)), undefined, true);
      }
    }
  }

  // What can get out of a value of the type with such loans, for a function that reaches it: alone, or only together with
  // a function. A captured reference that allows changes stays where it is, only what lies behind it can get out.
  private sort(loans: Loans, type: Type | undefined, isBehind: boolean, free: Set<number>, bound: Set<number>): void {
    const isShown = type !== undefined && (this.solver.showsRefs(type) || this.solver.handsMut(type));
    for (const id of loans) {
      if (this.isEnv(id)) continue;
      if (isShown || !this.loans[id]?.isMut || this.isAmong(this.loose, id)) free.add(id);
      else if (isBehind || this.isAmong(this.carried, id)) bound.add(id);
    }
  }

  // What a function captures: the parts of a value can be taken out of it, unlike a reference that allows changes.
  private capture(state: State, parts: Operand[]): void {
    for (const part of parts) {
      // A function that has come from elsewhere may give away what it holds: this one gets it by a call.
      const isGiven = this.solver.handsMut(part.type);
      if ((part.type.kind === "fn" && !isGiven) || (part.type.kind === "ref" && part.type.isMut)) continue;
      const loans = [...this.ofOperand(state, part)];
      // Those that a plain reference goes through follow it anyway.
      const passed = new Set(loans.flatMap((id) => (this.loans[id]?.isMut ? [] : [...(this.passed.get(this.opened(id)) ?? none)])));
      const out = isGiven || this.solver.showsRefs(part.type) ? this.loose : this.carried;
      for (const id of loans) if (this.loans[id]?.isMut && !this.isAmong(passed, id)) out.add(id);
    }
  }

  // Whether the loan is that of a closure on what it has captured: nobody else ever gets it.
  private isEnv(id: number): boolean {
    const loan = this.loans[id];
    return loan?.kind === "place" && this.envs.has(loan.place.local);
  }

  // The type of what the loan is of.
  private placeType(id: number): Type | undefined {
    const loan = this.loans[id];
    return loan && (loan.kind === "place" ? loan.place.type : derefType(this.typeOf(loan.param)));
  }

  // The types of the places that are open to changes through the loan.
  private roomsOf(loan: Loan): Type[] {
    // Behind a plain reference only the functions in there can put something away.
    if (loan.kind === "place") return loan.isMut ? [loan.place.type] : this.solver.openedBy(loan.place.type);
    const type = derefType(this.typeOf(loan.param));
    return loan.kind === "outer" ? [type] : this.solver.openedBy(type);
  }

  // Whether a reference that comes from the loan has a place in such a value.
  private fits(type: Type, loan: Loan): boolean {
    if (loan.kind === "inner") return true;
    return this.solver.canKeep(type, loan.kind === "place" ? loan.place.type : derefType(this.typeOf(loan.param)), loan.isMut);
  }

  // Whether one of the two is surely made from the other: they cannot be in use side by side.
  private isNear(state: State, one: number, two: number, asked: Set<string> = new Set()): boolean {
    const [a, b] = [this.opened(one), this.opened(two)];
    const [mine, other] = [this.loans[a], this.loans[b]];
    if (a === b || !mine || !other) return true;
    const key = a < b ? `${a} ${b}` : `${b} ${a}`;
    if (asked.has(key)) return true;
    asked.add(key);
    if (mine.kind === "place" && other.kind === "place" && mine.place.local === other.place.local) return !this.areApart(mine.place, other.place);
    if (mine.kind !== "place" && other.kind !== "place") return mine.param === other.param;
    const areNear = (ids: number[]): boolean => ids.every((one, at) => ids.slice(at + 1).every((next) => this.isNear(state, one, next, asked)));
    const isFrom = (loan: Loan, id: number, from: number): boolean => {
      if (loan.kind !== "place") return false;
      // The reference that it goes through may be gone by now.
      const known = this.passed.get(id);
      if (known && this.isAmong(known, from) && areNear([...known])) return true;
      let passed = this.held(state, loan.place.local);
      for (const type of this.derefs(loan.place, loan.place.proj)) {
        if (type?.kind !== "ref") continue;
        if (this.isAmong(passed, from)) return areNear([...passed]);
        passed = this.inside(state, passed);
      }
      return false;
    };
    return isFrom(mine, a, b) || isFrom(other, b, a);
  }

  // Calls.

  // What a call may put where its arguments lead by references that allow changes, and what its result may hold.
  private call(state: State, dest: Place, args: Operand[], fn?: Fn): void {
    const direct = args.map((arg) => this.ofOperand(state, arg));
    const isRef = args.map((arg, at) => (fn ? fn.params[at]?.passed.kind === "ref" : arg.type.kind === "ref"));
    const given = direct.map((loans, at) => {
      if (!isRef[at]) return loans;
      const type = args[at]?.type;
      if (type?.kind === "ref" && !this.solver.mayHoldLoans(type.to)) return none;
      const all = new Set(this.inside(state, loans));
      for (const id of all) if (this.isEnv(id)) for (const one of this.inside(state, new Set([id]))) all.add(one);
      return new Set([...all].filter((id) => !this.isEnv(id)));
    });
    // Whether what a function has captured ends with the call: it is only called there and does not stay in `keeper`.
    const isUsedUp = (at: number, keeper: Type): boolean => {
      const type = args[at] && derefType(args[at].type);
      if (type?.kind !== "fn" || this.solver.givesAway(type)) return false;
      return (!fn && at === 0) || !this.solver.keepsFns(keeper);
    };
    args.forEach((arg, at) => {
      const own = direct[at];
      if (!own || own.size === 0) return;
      const taken = fn ? fn.params[at]?.type : arg.type.kind === "ref" ? arg.type.to : arg.type;
      // A reference itself can be kept only where the type has a place for one, and never by a function that is only
      // known by its own type.
      const keepsRefs = fn !== undefined && taken !== undefined && this.solver.keepsRefs(taken);
      const target = derefType(arg.type);
      const isOpen = this.solver.changesInside(target);
      // A function that is only called may keep what lies in its arguments, not the references to them.
      const isChanged = (arg.type.kind === "ref" && arg.type.isMut) || this.solver.showsMut(target);
      const kept = new Set<number>();
      direct.forEach((loans, other) => {
        if (other === at) return;
        // References that show in the type stay only where that shows too: `checkKept` sees to it.
        const shown = fn?.params[other]?.type;
        const isLeft = shown && !keepsRefs && !this.solver.hidesLoans(shown);
        if (!isLeft && (isOpen || !isUsedUp(other, target))) for (const one of given[other] ?? none) kept.add(one);
        const lent = args[other]?.type;
        const isWanted = lent?.kind !== "ref" || this.solver[isChanged ? "canKeep" : "takesIn"](target, derefType(lent), lent.isMut);
        if (keepsRefs && isWanted) for (const one of loans) kept.add(one);
      });
      if (kept.size === 0) return;
      // What lies behind the references among them can be taken from there.
      for (const id of this.reach(state, kept)) if (!this.isEnv(id)) kept.add(id);
      const isRefHere = arg.type.kind === "ref";
      // Behind plain references nothing changes, wherever they come from.
      const isDeep = isOpen || this.solver.keepsFns(target) || isGeneric(target) || (arg.type.kind === "ref" && arg.type.to.kind === "ref");
      if (isRefHere) this.spread(state, own, kept, [target]);
      if (isDeep) this.spread(state, this.reach(state, isRefHere ? this.inside(state, own) : own), kept);
    });
    let result: Loans = none;
    if (this.solver.mayHoldLoans(dest.type)) {
      const named = (fn?.origins ?? []).flatMap((at) => [...(direct[at] ?? none)]);
      const isBorrowed = fn?.origins !== undefined && !this.solver.mayHoldLoans(fn.ret);
      result = new Set([...named, ...(isBorrowed ? [] : given.flatMap((loans, at) => (isUsedUp(at, dest.type) ? [] : [...loans])))]);
    }
    this.store(state, dest, result);
  }

  private step(state: State, stmt: SirStmt): void {
    this.change(state, stmt);
    this.mixCaptured(state);
  }

  // What came by several ways has not met yet.
  private settle(state: State): void {
    this.isStirred = true;
    this.mixCaptured(state);
  }

  private change(state: State, stmt: SirStmt): void {
    switch (stmt.kind) {
      case "assign": {
        const { dest, value } = stmt;
        if (value.kind === "make" && this.envs.has(dest.local)) this.capture(state, value.fields);
        if (value.kind === "ref") this.store(state, dest, this.ofRef(state, stmt, value.place));
        else if (!this.solver.mayHoldLoans(dest.type) && value.kind !== "dyn") this.store(state, dest, none);
        else {
          const loans = operandsOf(stmt).map((arg) => this.ofOperand(state, arg));
          this.store(state, dest, loans.length === 1 && loans[0] ? loans[0] : new Set(loans.flatMap((one) => [...one])));
        }
        return;
      }
      case "call":
        this.call(state, stmt.dest, stmt.args, stmt.fn);
        // What is given out may be kept outside.
        if (stmt.fn.intrinsic === "_yield" && stmt.args[0]) this.addTo(state, 0, this.ofOperand(state, stmt.args[0]));
        return;
      case "invoke":
        this.call(state, stmt.dest, [stmt.callee, ...stmt.args]);
        return;
      case "forget":
      case "dead":
        state.delete(stmt.local);
    }
  }

  private flow(entry: State): State[] {
    const { blocks } = this.sir;
    const states: State[] = blocks.map((_, at) => (at === 0 ? entry : new Map()));
    const reached = new Set([0]);
    const next = (at: number): number[] => (blocks[at] ? nextOf(blocks[at].term) : []);
    settle(blocks.length, next, true, (at) => {
      const block = blocks[at];
      if (!block || !reached.has(at)) return false;
      const state = new Map(states[at]);
      this.settle(state);
      for (const stmt of block.stmts) this.step(state, stmt);
      let isChanged = false;
      for (const to of nextOf(block.term)) {
        const other = states[to];
        if (!other) continue;
        if (!reached.has(to)) isChanged = true;
        reached.add(to);
        for (const [local, loans] of state) {
          const old = this.held(other, local);
          if ([...loans].every((id) => old.has(id))) continue;
          other.set(local, new Set([...old, ...loans]));
          isChanged = true;
        }
      }
      return isChanged;
    });
    return states;
  }

  // Liveness.

  // Marks what the statement reads. Going out of scope reads nothing, and a release only does if it runs user code.
  private addReads(live: Bits, stmt: SirStmt): void {
    const place = ({ local, proj }: Place): void => {
      live.add(local);
      for (const step of proj) if (step.kind === "item") operand(step.index);
    };
    const operand = (arg: Operand): void => {
      if (arg.kind === "copy" || arg.kind === "move" || arg.kind === "peek") place(arg.place);
    };
    for (const arg of operandsOf(stmt)) operand(arg);
    if (stmt.kind === "assign" && (stmt.value.kind === "ref" || stmt.value.kind === "tag")) place(stmt.value.place);
    if ("dest" in stmt && stmt.dest.proj.length > 0) place(stmt.dest);
    if (stmt.kind === "drop" && this.solver.looksOnDrop(stmt.place.type)) place(stmt.place);
  }

  private before(live: Bits, stmt: SirStmt): void {
    if ("dest" in stmt && stmt.dest.proj.length === 0) live.delete(stmt.dest.local);
    this.addReads(live, stmt);
  }

  private liveness(): Bits[] {
    const { blocks, locals } = this.sir;
    const after = blocks.map(() => new Bits(locals.length));
    const previous = previousOf(this.sir);
    settle(blocks.length, (at) => previous[at] ?? [], false, (at) => {
      const live = this.liveAtTop(at, after[at] ?? new Bits(locals.length));
      let isChanged = false;
      for (const from of previous[at] ?? []) isChanged = (after[from]?.addAll(live) ?? false) || isChanged;
      return isChanged;
    });
    return after;
  }

  private atEnd(at: number, out: Bits): Bits {
    const live = out.copy();
    const term = this.sir.blocks[at]?.term;
    if (!term) return live;
    if (term.kind === "ret") live.add(0);
    const read = readBy(term);
    if (read) live.add(read.local);
    return live;
  }

  private liveAtTop(at: number, out: Bits): Bits {
    const live = this.atEnd(at, out);
    for (const stmt of this.sir.blocks[at]?.stmts.toReversed() ?? []) this.before(live, stmt);
    return live;
  }

  // Conflicts.

  private checkBlock(at: number, state: State, out: Bits): void {
    const block = this.sir.blocks[at];
    if (!block) return;
    const { stmts, term } = block;
    this.settle(state);
    const lives: Bits[] = [];
    const live = this.atEnd(at, out);
    for (const stmt of stmts.toReversed()) {
      lives.push(live.copy());
      this.before(live, stmt);
    }
    lives.push(live);
    lives.reverse();
    stmts.forEach((stmt, index) => {
      const [before, after] = [lives[index], lives[index + 1]];
      if (!before || !after) return;
      const where = { at, index };
      const look = (place: Place, access: Access): void => this.check(place, access, state, before, stmt.span, where);
      for (const arg of operandsOf(stmt)) {
        if ("place" in arg) look(arg.place, arg.kind === "copy" ? "read" : "move");
      }
      if (stmt.kind === "assign" && stmt.value.kind === "ref") look(stmt.value.place, stmt.value.isMut ? "write" : "read");
      if (stmt.kind === "assign" && stmt.value.kind === "tag") look(stmt.value.place, "read");
      if (stmt.kind === "drop") {
        // The old value goes when a new one is set.
        const next = stmts[index + 1];
        const isReplaced = next !== undefined && "dest" in next && next.dest === stmt.place;
        this.check(stmt.place, "drop", state, before, stmt.span, where, isReplaced);
      }
      if (stmt.kind === "dead") this.check({ local: stmt.local, proj: [], type: this.typeOf(stmt.local) }, "dead", state, after, stmt.span, where);
      this.checkHidden(state, stmt, stmts[index - 1]);
      this.checkHiddenBehind(state, stmt);
      this.checkLasting(state, stmt);
      this.step(state, stmt);
      if ("dest" in stmt) this.check(stmt.dest, "dead", state, after, stmt.span, where, true);
    });
    const read = readBy(term);
    const atEnd = lives.at(-1);
    if (read && atEnd) this.check(read, "read", state, atEnd, term.span, { at, index: stmts.length });
    if (term.kind === "ret") this.checkResult(state);
    if (term.kind === "ret" || term.kind === "unwound") this.checkKept(state);
  }

  private check(
    place: Place,
    access: Access,
    state: State,
    live: Bits,
    span: Span,
    where: { at: number; index: number },
    isWrite = false,
  ): void {
    if (!this.lent.has(place.local)) return;
    for (const [holder, loans] of state) {
      const isOutside = holder >= this.sir.locals.length;
      if (!isOutside && !live.has(holder)) continue;
      for (const id of this.reach(state, loans)) {
        const loan = this.loans[id];
        if (loan?.kind !== "place" || !loan.isGuarded || !this.touches(loan.place, place, access)) continue;
        if (access === "read" && !loan.isMut) continue;
        this.report(loan, id, place, isWrite ? "write" : access, span, isOutside ? undefined : this.useOf(holder, where), holder);
      }
    }
  }

  // Whether the access reaches what is lent. Setting a variable or its end leaves alone what lies behind a reference
  // or in a box: that has a release of its own.
  private touches(lent: Place, place: Place, access: Access): boolean {
    if (lent.local !== place.local || this.areApart(lent, place)) return false;
    if (lent.proj.length <= place.proj.length) return true;
    const behind = this.derefs(lent, lent.proj.slice(place.proj.length)).filter((type) => type !== undefined);
    if (access === "dead") return behind.length === 0;
    if (access === "drop") return !behind.some((type) => type.kind === "ref");
    return true;
  }

  // Two places in the same variable.
  private areApart(one: Place, two: Place): boolean {
    const shared = Math.min(one.proj.length, two.proj.length);
    for (let at = 0; at < shared; at++) {
      const [mine, other] = [one.proj[at], two.proj[at]];
      if (mine?.kind === "field" && other?.kind === "field" && (mine.index !== other.index || mine.variant !== other.variant)) return true;
      if (mine?.kind === "item" && other?.kind === "item") {
        const [a, b] = [mine.index, other.index];
        if (a.kind === "const" && b.kind === "const" && a.value !== b.value) return true;
      }
    }
    return false;
  }

  // What a function has captured does not show in its type, so nobody could tell that its release looks at it. A value
  // without loans has nothing to look at, and nobody could give it any later.
  private checkHidden(state: State, stmt: SirStmt, before: SirStmt | undefined): void {
    if (stmt.kind !== "assign" || (stmt.value.kind !== "closure" && stmt.value.kind !== "dyn")) return;
    const [arg] = operandsOf(stmt);
    if (!arg || !this.solver.looksOnDrop(arg.type)) return;
    // The captured values one by one: what one of them holds is nothing to the others.
    const isMade = before?.kind === "assign" && before.value.kind === "make" && "place" in arg && before.dest.local === arg.place.local;
    const parts = isMade ? operandsOf(before) : [arg];
    if (!parts.some((part) => this.solver.looksOnDrop(part.type) && this.ofOperand(state, part).size > 0)) return;
    const what = stmt.value.kind === "dyn" ? "dyn" : "a function";
    this.add(`hidden ${stmt.span.line}`, stmt.span, `a value whose Drop looks through references cannot be put away in ${what}: let it own everything itself, with \`:own\` parameters and copies (\`… clone\`)`);
  }

  // The same behind a type parameter: the function that puts a `T` away does not know what it is.
  private checkHiddenBehind(state: State, stmt: SirStmt): void {
    if (stmt.kind !== "call" || !stmt.typeArgs.some((type) => this.solver.looksOnDrop(type)) || !this.solver.leavesFns(stmt.fn)) return;
    if (!stmt.args.some((arg) => this.solver.looksOnDrop(arg.type) && this.ofOperand(state, arg).size > 0)) return;
    this.add(`hidden ${stmt.span.line}`, stmt.span, `\`${stmt.fn.name}\` may put away in a function what it is given, and here that is a value whose Drop looks through references: let it own everything itself, with \`:own\` parameters and copies (\`… clone\`)`);
  }

  // What such a function of the library is given stays there until the program ends, longer than any variable.
  private checkLasting(state: State, stmt: SirStmt): void {
    if (stmt.kind !== "call" || !stmt.fn?.markers.has("lasting")) return;
    if (!stmt.args.some((arg) => this.ofOperand(state, arg).size > 0)) return;
    this.add(`lasting ${stmt.span.line}`, stmt.span, `\`${stmt.fn.name}\` keeps the function until the program ends, so it cannot hold references: let it capture copies (\`… clone\`) with \`:own\``);
  }

  // Whoever calls a closure knows only its type, so what its parameters point to must not leave it.
  private checkClosure(state: State): void {
    for (const [ids, how] of [[this.held(state, 0), "returns"], [this.held(state, this.outside(1)), "stores outside"]] as const) {
      for (const id of ids) {
        const loan = this.loans[id];
        if (loan?.kind !== "outer") continue;
        if (loan.param === 1) {
          this.add("closure 1", this.sir.span, `the lambda ${how} a reference to what it captured: return or store a copy with \`… clone\``);
          continue;
        }
        const { name, span } = this.sir.locals[loan.param] ?? {};
        this.add(`closure ${loan.param}`, span ?? this.sir.span, `the lambda ${how} a reference to the parameter \`${name}\`: return or store a copy with \`${name} clone\``);
      }
    }
  }

  // Whoever makes a call sees only the types of the parameters, those of the function or those of its contract. If they
  // do not show that a reference may stay in what is changed, none may.
  private checkKept(state: State): void {
    const { fn, isClosure, paramCount } = this.sir;
    const contract = fn?.owner?.kind === "impl" ? fn.owner.impl.trait?.trait : undefined;
    const wanted = contract?.methods.get(fn?.name ?? "")?.params.map((param) => param.type);
    const own = Array.from({ length: paramCount }, (_, at) => derefType(this.typeOf(at + 1)));
    for (let id = isClosure ? 2 : 1; id <= paramCount; id++) {
      for (const one of this.held(state, this.outside(id))) {
        const loan = this.loans[one];
        if (!loan || loan.kind === "place") continue;
        if (loan.kind === "outer" && (loan.param === id || (isClosure && loan.param === 1))) {
          const { name = "", span } = this.sir.locals[id] ?? {};
          const what = loan.param === id ? `a reference to a part of \`${name}\` stays inside \`${name}\` itself` : `a reference to what the lambda captured stays in \`${name}\``;
          this.add(`own ${loan.param} ${id}`, span ?? this.sir.span, `${what}: store a copy with \`… clone\``);
          continue;
        }
        if (loan.param === id || (isClosure && loan.param === 1)) continue;
        const [name, keeper] = [loan.param, id].map((at) => this.sir.locals[at]?.name ?? "");
        if (isClosure && loan.kind === "outer") {
          const { span } = this.sir.locals[loan.param] ?? {};
          this.add(`kept ${loan.param} ${id}`, span ?? this.sir.span, `the lambda stores a reference to the parameter \`${name}\` in \`${keeper}\`, and its type does not show this: store a copy with \`${name} clone\``);
          continue;
        }
        const isSeen = (types: Type[]): boolean => {
          const [keeper, from] = [types[id - 1], types[loan.param - 1]];
          if (!keeper || !from || this.solver.keepsRefs(keeper)) return true;
          return loan.kind === "inner" && (isClosure || this.solver.hidesLoans(from));
        };
        const isOwn = isSeen(own);
        if (isOwn && (!wanted || isSeen(wanted))) continue;
        const why = isOwn ? "and the contract does not show this" : "and its type does not show this";
        this.add(`kept ${loan.param} ${id}`, this.sir.locals[loan.param]?.span ?? this.sir.span, `a reference to \`${name}\` stays in \`${keeper}\`, ${why}: store a copy with \`${name} clone\``);
      }
    }
  }

  private checkResult(state: State): void {
    const { fn, isClosure, paramCount } = this.sir;
    if (isClosure) return this.checkClosure(state);
    if (!fn) return;
    for (const id of this.held(state, 0)) {
      const loan = this.loans[id];
      if (!loan || loan.kind === "place") continue;
      if (fn.origins?.includes(loan.param - 1)) continue;
      // References that came in inside of a value of a type parameter go out by the same parameter.
      if (loan.kind === "inner" && !this.solver.holdsRef(fn.ret)) continue;
      const names = Array.from({ length: paramCount }, (_, at) => fn.params[at]?.name ?? "");
      const name = names[loan.param - 1] ?? "";
      const has = fn.origins?.map((at) => names[at]).join(", ");
      const advice = has ? `but it is declared \`:ref<${has}>\`` : `say so in the result: \`:ref<${name}>\``;
      this.add(`result ${loan.param}`, fn.span, `the result of \`${fn.name}\` looks at the parameter \`${name}\`: ${advice}`);
    }
  }

  // Messages.

  private add(key: string, span: Span, message: string): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.diags.push({ code: "E3002", span, message });
  }

  private report(loan: Loan & { kind: "place" }, one: number, place: Place, access: Access, span: Span, use: Span | undefined, holder: number): void {
    const id = this.opened(one);
    const lentLocal = this.sir.locals[loan.place.local];
    const name = lentLocal?.name ?? lentLocal?.stands;
    const what = name ? `\`${name}\`` : "a temporary value";
    if (lentLocal?.isTrial) {
      return this.add(`loan ${id}`, loan.span, `the result looks at ${what}, and this place has a bound that is checked after the call: call the function on a variable of your own and then write it back`);
    }
    const lent = loan.isMut ? "a mutable reference" : "a reference";
    const holderName = this.sir.locals[holder]?.name;
    const by = `${lent}${holderName ? ` \`${holderName}\`` : ""} from line ${loan.span.line}`;
    const later = use && use.line !== span.line ? ` and is needed on line ${use.line}` : "";
    const wrong: Record<Access, string> = {
      read: `${what} cannot be read: ${by} still looks at it${later}`,
      write: `${what} cannot be changed: ${by} still looks at it${later}`,
      move: `${what} cannot be moved: ${by} still looks at it${later}`,
      drop: `${what} does not live as long as the reference from line ${loan.span.line} is used`,
      dead: `${what} does not live as long as the reference from line ${loan.span.line} is used`,
    };
    const isLost = access === "drop" || access === "dead";
    const keeper = this.sir.locals[holder]?.type;
    if (keeper?.kind === "adt" && keeper.def.lang === "_children" && name) {
      const at = isLost ? loan.span : span;
      const advice = `the task from line ${loan.span.line} looks at \`${name}\`, and it lives to the end of the function`;
      return this.add(`loan ${id}`, at, `${advice}: give it the value itself, \`${name}:own\``);
    }
    if (access === "write" && this.sir.locals[holder]?.isWalk) {
      return this.add(`loan ${id}`, span, `${what} cannot be changed while the loop from line ${loan.span.line} goes over it: ${walkAdvice(loan.place, name)}`);
    }
    const advice = !isLost ? "" : name ? ": return or store the value itself" : ": store it in a variable first";
    this.add(`loan ${id}`, isLost ? loan.span : span, `${wrong[access]}${advice}`);
  }

  // The next place where the variable is read, for the message.
  private useOf(holder: number, from: { at: number; index: number }): Span | undefined {
    const { blocks } = this.sir;
    const queue = [from];
    const seen = new Set<number>();
    for (const { at, index } of queue) {
      const block = blocks[at];
      if (!block) continue;
      for (const stmt of block.stmts.slice(index + 1)) {
        const reads = new Bits(this.sir.locals.length);
        this.addReads(reads, stmt);
        if (reads.has(holder)) return stmt.span;
      }
      if (readBy(block.term)?.local === holder) return block.term.span;
      for (const to of nextOf(block.term)) {
        if (seen.has(to)) continue;
        seen.add(to);
        queue.push({ at: to, index: -1 });
      }
    }
    return undefined;
  }
}
