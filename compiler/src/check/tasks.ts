import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { childrenOf, freeLocals, type CaptureMode, type Frame, type Hir, type Label, type Local } from "../sema/hir.ts";
import { isResult } from "../sema/solve.ts";
import { boolType, derefType, fnOf, intType, isAdt, showType, unitType, type Type } from "../sema/types.ts";
import { blockOf, failQuietly, leave, readLocal, type Owner } from "./cx.ts";
import { Literals } from "./literals.ts";

// `tasks` of the current statement and the handlers that `on` has started in it.
export type Children = { local?: Local; listeners?: Local };

const quiet: ReadonlySet<Hir["kind"]> = new Set([
  "int", "float", "bool", "str", "unit", "static", "local", "field", "deref", "item", "temp", "copy", "move", "ref", "call", "make",
  "negate", "not", "math", "compare", "both", "either", "convert", "limit", "block", "let", "if", "match",
]);

// Parts of the library that only work out values.
const plainModules: ReadonlySet<string> = new Set([
  "std/core/_derive", "std/core/_intrinsics", "std/core/_names", "std/core/_show", "std/core/_traits", "std/core/_words", "std/core/array",
  "std/core/float", "std/core/grid", "std/core/list", "std/core/map", "std/core/num", "std/core/result", "std/core/str", "std/math", "std/text",
]);

// `task`, `await` and the tasks without a name. The scheduler is in std/core/_task.synd.
export abstract class Tasks extends Literals {
  // The body of an arm; its value is dropped.
  abstract armBody(stmts: ast.Stmt[]): Hir;

  // Variables that the source declares, to report the ones nobody reads.

  // The tasks without a handle that the current statement of a function has started: they end together with it.
  protected children: Children | undefined;

  // `job task load "a"`: a value that owns the task.
  taskExpr(expr: ast.ExprOf<"task">): Hir {
    const { span } = expr;
    const isParallel = this.isParallel(expr.markers, span);
    const owner: Owner = { name: "task", ok: unitType, ret: unitType, isSafe: false, isMain: false };
    const { result, frame } = this.inFrame(owner, this.askedBy(expr.call), () => this.settle(this.expr(expr.call)), []);
    const body = this.withGiven(frame, this.withReady(frame, result, isParallel));
    if (body.type.kind === "error") failQuietly();
    if (body.type.kind === "ref") fail("E3002", span, "the task returns a reference: return a copy with `… clone`");
    const type = body.type.kind === "never" ? unitType : body.type;
    if (isParallel) this.expectSend(frame, type, span);
    const closure: Hir = { kind: "closure", frame, params: [], body, type: fnOf([], type), span };
    const inner = isResult(type) ? type.args[0] : undefined;
    const made = this.callHook(inner ? "_spawn_safe" : "_spawn", [inner ?? type], [closure, this.flag(isParallel, span)], span);
    return this.withHandles(frame, made);
  }

  // A `task` block has no handle, so nobody can take its error: it stops the program.
  taskStmt(stmt: ast.StmtOf<"task">): Hir {
    const { span } = stmt;
    const isParallel = this.isParallel(stmt.markers, span);
    return this.child(stmt.body, () => this.body(stmt.body, this.outcome(), span), isParallel, span);
  }

  // `on sock.message msg`: a task that calls the block at every event. The type of the value says which events it has:
  // they are its operations `_on_<event>`. A function that comes to its end waits for all its handlers.
  onStmt(stmt: ast.StmtOf<"on">): Hir {
    const { event, name, body, span } = stmt;
    if (this.isBuildTime) fail("E4001", span, "there are no events at build time: `on` cannot run here");
    const { children } = this;
    if (!children || this.deferDepth > 0) fail("E1101", span, "no handlers are set up in `defer`: it already runs on the way out");
    if (event.kind !== "field") fail("E1101", event.span, "a handler is written `on socket.message text`");
    const source = this.strip(this.expr(event.base));
    const { type } = source;
    if (type.kind === "error") failQuietly();
    const [fn] = this.methodsNamed(type, `_on_${event.name.name}`) ?? [];
    const taken = fn?.params[2]?.type;
    if (!fn || taken?.kind !== "fn") {
      const events = this.solver.methodNames(type).flatMap((known) => (known.startsWith("_on_") ? [known.slice(4)] : []));
      const advice = events.length > 0 ? `there are: ${events.join(", ")}` : isAdt(type, "chan") ? "a channel is read with `recv`, `for` or `select`" : "it has no events";
      fail("E2001", event.name.span, `\`${showType(type)}\` has no event \`${event.name.name}\`; ${advice}`);
    }
    const [given = unitType] = taken.params;
    const { isSafe, isTest } = this.owner;
    const ret = this.outcome();
    const owner: Owner = { name: `on ${event.name.name}`, ok: unitType, ret: isSafe ? ret : unitType, isSafe, isMain: false, ...(isTest && { isTest }) };
    const { result, frame } = this.inFrame(owner, new Map(), () => {
      const param = name ? this.declare(name, given) : this.hidden("event", given, span);
      if (name && !name.name.startsWith("_")) this.declared.push(param);
      const made = this.body(body, owner.ret, span);
      if (isSafe || made.type.kind === "never") return { param, body: made };
      const unit: Hir = { kind: "unit", type: unitType, span };
      return { param, body: blockOf([made], { kind: "make", variant: 0, fields: [unit], type: ret, span }, span) };
    }, []);
    children.listeners ??= this.hidden("listeners", this.program.langType("_listeners"), span);
    const into = this.borrow(readLocal(children.listeners, span), true);
    const closure: Hir = { kind: "closure", frame, params: [result.param], body: result.body, type: fnOf([given], ret), span };
    const call: Hir = { kind: "call", fn, typeArgs: [], args: [this.borrow(source, false), into, closure], type: fn.ret, span };
    return this.withHandles(frame, call);
  }

  private outcome(): Type {
    return this.program.langType("result", unitType, this.program.langType("error"));
  }

  // Runs the block as a task of the function around it. `given` are the values that move into the task.
  protected child(source: ast.Stmt[], build: () => Hir, isParallel: boolean, span: Span, given: Local[] = []): Hir {
    const { children } = this;
    if (!children || this.deferDepth > 0) fail("E1101", span, "no tasks are started in `defer`: it already runs on the way out");
    const ret = this.outcome();
    const owner: Owner = { name: "task", ok: unitType, ret, isSafe: true, isMain: false };
    const asked = this.askedBy(source);
    for (const local of given) asked.set(local, { mode: "own", span });
    const { result, frame } = this.inFrame(owner, asked, build, []);
    if (isParallel) this.expectSend(frame, unitType, span);
    children.local ??= this.hidden("tasks", this.program.langType("_children"), span);
    const closure: Hir = { kind: "closure", frame, params: [], body: this.withGiven(frame, result), type: fnOf([], ret), span };
    const into = this.borrow(readLocal(children.local, span), true);
    return this.withHandles(frame, this.callHook("_adopt", [], [into, closure, this.flag(isParallel, span)], span));
  }

  // The task sits in the lines of all the channels until one of them has something for it. The arm that wins gets
  // the result only after the seats in the other lines have been given up.
  selectStmt(stmt: ast.StmtOf<"select">): Hir {
    const { arms, span } = stmt;
    if (this.isBuildTime) fail("E4001", span, "there are no tasks at build time: `select` cannot run here");
    const end = this.newLabel(unitType);
    const int = (value: number): Hir => ({ kind: "int", value: BigInt(value), type: intType, span });
    const pick = this.hidden("pick", this.program.langType("_pick"), span);
    const into = (): Hir => this.borrow(readLocal(pick, span), true);
    const turn = this.hidden("turn", intType, span);
    const start = (local: Local, value: Hir): Hir => ({ kind: "let", local, init: value, type: unitType, span });
    const before: Hir[] = [start(pick, this.callHook("_pick_new", [], [int(arms.length)], span))];
    before.push(start(turn, this.callHook("_pick_turn", [], [into()], span)));
    const ways: { label: Label; arm: ast.SelectArm; seat?: Local; item?: Type }[] = [];
    let late = -1;
    for (const [at, arm] of arms.entries()) {
      const { event } = arm;
      const [time, extra] = event.kind === "seq" ? event.args : [];
      if (event.kind === "seq" && event.head.kind === "name" && event.head.name === "timeout" && time && !extra) {
        if (late >= 0) fail("E1101", arm.span, "`select` has only one `timeout`");
        late = at;
        before.push(this.callHook("_pick_time", [], [into(), this.nanoseconds(time.value, "timeout")], span));
        ways.push({ label: this.newLabel(unitType), arm });
        continue;
      }
      if (event.kind !== "field" || event.name.name !== "recv") {
        fail("E1101", event.span, "a `select` branch is `on channel.recv name` or `on timeout 1000`");
      }
      const bus = this.strip(this.expr(event.base));
      if (bus.type.kind === "error") failQuietly();
      if (!isAdt(bus.type, "chan")) fail("E2101", event.base.span, `\`select\` waits for a channel, but this is \`${showType(bus.type)}\``);
      const [item = unitType] = bus.type.args;
      const seat = this.hidden("arm", this.program.langType("_arm", item), arm.span);
      before.push(start(seat, this.callHook("_arm_new", [item], [this.borrow(bus, false), into(), int(at)], arm.span)));
      ways.push({ label: this.newLabel(this.program.langType("result", item, this.program.langType("error"))), arm, seat, item });
    }
    const won = this.newLabel(intType);
    const tries = ([true, false] as const).flatMap((isFirst) =>
      ways.flatMap(({ seat, item }, at): Hir[] => {
        if (!seat || !item) return [];
        const mine = this.take(readLocal(turn, span));
        const isTurn: Hir = { kind: "compare", op: isFirst ? "<=" : ">", left: mine, right: int(at), type: boolType, span };
        const tried = this.callHook("_arm_try", [item], [this.borrow(readLocal(seat, span), true)], span);
        const cond: Hir = { kind: "both", left: isTurn, right: tried, type: boolType, span };
        return [{ kind: "if", cond, then: leave(won, int(at), span), type: unitType, span }];
      }),
    );
    const waited = this.callHook("_pick_wait", [], [into(), int(late)], span);
    const winner = this.hidden("winner", intType, span);
    before.push(start(winner, { kind: "label", label: won, body: blockOf(tries, waited, span), type: intType, span }));
    ways.forEach(({ label, seat, item }, at) => {
      const value = seat && item ? this.callHook("_arm_result", [item], [this.borrow(readLocal(seat, span), true)], span) : undefined;
      const go = leave(label, value, span);
      const cond: Hir = { kind: "compare", op: "==", left: this.take(readLocal(winner, span)), right: int(at), type: boolType, span };
      before.push(at === ways.length - 1 ? go : { kind: "if", cond, then: go, type: unitType, span });
    });
    let whole = blockOf(before, undefined, span);
    for (const { label, arm } of ways) {
      const got: Hir = { kind: "label", label, body: whole, type: label.type, span: arm.span };
      whole = this.scoped(() => {
        const local = arm.name && this.declare(arm.name, label.type);
        if (local && !local.name.startsWith("_")) this.declared.push(local);
        const body = this.armBody(arm.body);
        return blockOf([local ? start(local, got) : got, body, ...(body.type.kind === "never" ? [] : [leave(end, undefined, span)])], undefined, span);
      });
    }
    return end.isUsed ? { kind: "label", label: end, body: whole, type: unitType, span } : whole;
  }

  awaitExpr(expr: ast.ExprOf<"await">): Hir {
    const { span } = expr;
    // `await job:pass`: what is passed up is the error of the task.
    if (expr.task.kind === "marked" && expr.task.markers.some((marker) => marker.name === "pass")) {
      const { base, markers } = expr.task;
      const others = markers.filter((marker) => marker.name !== "pass");
      const task: ast.Expr = others.length > 0 ? { ...expr.task, markers: others } : base;
      return this.unwrapPass(this.awaitExpr({ ...expr, task }), span);
    }
    if (this.isBuildTime) fail("E4001", span, "there are no tasks at build time: `await` cannot run here");
    const place = this.strip(this.expr(expr.task));
    const { type } = place;
    if (type.kind === "error") failQuietly();
    if (!isAdt(type, "task")) {
      fail("E2101", expr.task.span, `\`await\` waits for a task (\`job task …\`), but this is \`${showType(type)}\`: an ordinary call runs to the end anyway`);
    }
    const [made = unitType] = type.args;
    const job = this.take(place, true);
    const timeout = expr.timeout && this.nanoseconds(expr.timeout, "timeout");
    const waited = this.callHook(timeout ? "_await_for" : "_await", [made], timeout ? [job, timeout] : [job], span);
    const inner = isResult(made) ? made.args[0] : undefined;
    return inner ? this.callHook("_flat", [inner], [waited], span) : waited;
  }

  // A time: milliseconds or a value with a unit, `1_s`.
  protected nanoseconds(expr: ast.Expr, what: string): Hir {
    const time = this.settle(this.expr(expr, intType));
    if (time.type.kind === "error") failQuietly();
    const isTime = isAdt(time.type, "duration");
    if (!isTime && time.type.kind !== "int") fail("E2101", expr.span, `${what}: expected a time, 500 (ms) or 2_s, but this is \`${showType(time.type)}\``);
    const { span } = expr;
    return this.callHook(isTime ? "_time_to_ns" : "_ms_to_ns", [], [isTime ? time : this.fit(time, intType, what)], span);
  }

  private flag(value: boolean, span: Span): Hir {
    return { kind: "bool", value, type: boolType, span };
  }

  private isParallel(markers: ast.Marker[], span: Span): boolean {
    if (this.isBuildTime) fail("E4001", span, "there are no tasks at build time: `task` cannot run here");
    const odd = markers.find((marker) => marker.name !== "parallel");
    if (odd) fail("E1101", odd.span, `\`task\` has no \`:${odd.name}\` marker, only \`:parallel\``);
    return markers.length > 0;
  }

  // The variables that the body gives away: they move into the task; the others it only looks at.
  private askedBy(body: ast.Expr | ast.Stmt[]): Frame["asked"] {
    const asked = new Map<Local, { mode: CaptureMode; span: Span }>();
    const visit = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) {
        for (const part of node) visit(part);
        return;
      }
      const part = node as ast.Expr;
      const isMarked = part.kind === "marked" && part.markers.some((marker) => marker.name === "own");
      const given = isMarked ? part.base : part;
      if (given.kind === "name" && (isMarked || this.program.isGivenAway(given.span))) {
        const local = this.lookup(given.name);
        if (local && local !== "broken" && local.type.kind !== "ref" && !this.solver.isCopy(local.type)) {
          asked.set(local, { mode: "own", span: given.span });
        }
      }
      for (const [key, value] of Object.entries(part)) if (key !== "span") visit(value);
    };
    visit(body);
    return asked;
  }

  // `task work label.len`: an argument that only looks at what is outside is worked out before the task starts, so that
  // the task has the value and not a reference to `label`. What may wait or do something is left to the task.
  private withReady(frame: Frame, call: Hir, isParallel: boolean): Hir {
    if (call.kind !== "call" && call.kind !== "invoke") return call;
    const args = call.args.map((arg) => this.ready(frame, arg, isParallel));
    if (args.every((arg, at) => arg === call.args[at])) return call;
    const ready: Hir = { ...call, args };
    const used = freeLocals(ready);
    frame.captures = frame.captures.filter(({ inner }) => used.has(inner) || frame.handles?.some((one) => one.inner === inner && one.local !== inner));
    return ready;
  }

  private ready(frame: Frame, arg: Hir, isParallel: boolean): Hir {
    const isLent = arg.kind === "ref" && !arg.isMut && arg.place.kind === "temp";
    const value = isLent && arg.place.kind === "temp" ? arg.place.value : arg;
    const { type, span } = value;
    const { handles = [], captures } = frame;
    if (type.kind === "ref" || type.kind === "never" || this.solver.showsRefs(type) || this.solver.hidesLoans(type)) return arg;
    if (isParallel && !this.solver.has(type, "send")) return arg;
    const looked = captures.filter(({ inner, mode }) => mode === "ref" || (mode === "copy" && inner.type.kind === "ref"));
    const free = [...freeLocals(value).keys()];
    const [first] = free.filter((local) => looked.some(({ inner }) => inner === local));
    if (!first || !free.every((local) => captures.some(({ inner, mode }) => inner === local && mode !== "own")) || !this.isQuiet(value)) return arg;
    // The value has been made for the inside of the task: it finds there what the task would have.
    for (const { outer, inner } of captures) {
      if (!free.includes(inner) || handles.some(({ local }) => local === inner)) continue;
      const read = readLocal(outer, span);
      handles.push({ source: outer, local: inner, inner, value: inner.type.kind === "ref" ? this.borrow(read, false) : this.take(read) });
    }
    if (this.solver.isCopy(type)) {
      const local = this.hidden(first.name, type, span);
      const inner: Local = { ...this.hidden(first.name, type, span), frame };
      this.locals.push(inner);
      handles.push({ source: local, local, inner, value });
      captures.push({ outer: local, inner, mode: "copy", span });
      return isLent ? this.borrow(readLocal(inner, span), false) : this.take(readLocal(inner, span));
    }
    const held = this.program.langType("option", type);
    const local = this.hidden(first.name, held, span);
    const inner: Local = { ...this.hidden(first.name, held, span), frame };
    const real: Local = { ...this.hidden(first.name, type, span), frame };
    this.locals.push(inner, real);
    handles.push({ source: real, local, inner, value: { kind: "make", variant: 0, fields: [value], type: held, span }, real });
    captures.push({ outer: local, inner, mode: "own", span });
    const read = readLocal(real, span);
    return isLent ? this.borrow(read, false) : { kind: "move", place: read, type, span };
  }

  // Whether nobody can tell when the value is worked out: it waits for nothing and changes nothing. A task cannot change
  // what is outside it, so a reference that allows changes is to something of its own here.
  private isQuiet(hir: Hir): boolean {
    if (!quiet.has(hir.kind)) return false;
    if (hir.kind === "call") {
      const { module, params } = hir.fn;
      if (!module.isStd || !plainModules.has(module.path) || params.some(({ passed }) => derefType(passed).kind === "fn")) return false;
    }
    return childrenOf(hir).every((child) => this.isQuiet(child));
  }

  // The copies of channels and the like that the task gets are made before it starts.
  private withHandles(frame: Frame, value: Hir): Hir {
    const handles = frame.handles ?? [];
    if (handles.length === 0) return value;
    const body = handles.map(({ local, value }): Hir => ({ kind: "let", local, init: value, type: unitType, span: value.span }));
    return { kind: "block", body, value, type: value.type, span: value.span };
  }

  // The body takes what it was given out of the closure first.
  private withGiven(frame: Frame, value: Hir): Hir {
    const body = (frame.handles ?? []).flatMap(({ source, inner, real }): Hir[] => {
      if (!real) return [];
      const { span } = value;
      const init = this.callHook("_take_given", [source.type], [this.borrow(readLocal(inner, span), true)], span);
      return [{ kind: "let", local: real, init, type: unitType, span }];
    });
    return body.length === 0 ? value : { kind: "block", body, value, type: value.type, span: value.span };
  }

  // What goes to another thread must be safe there.
  private expectSend(frame: Frame, result: Type, span: Span): void {
    for (const { outer, mode, span: at } of frame.captures) {
      const isRef = mode === "ref" || mode === "mut";
      const type = derefType(outer.type);
      if (this.solver.has(type, isRef ? "sync" : "send")) continue;
      const what = isRef ? "cannot be read from two threads at once" : "cannot be passed to another thread";
      fail("E3101", at, `\`${outer.name}\` (\`${showType(type)}\`) ${what}: \`task:parallel\` will not take it`);
    }
    if (!this.solver.has(result, "send")) {
      fail("E3101", span, `a result of type \`${showType(result)}\` cannot be passed from another thread`);
    }
  }
}
