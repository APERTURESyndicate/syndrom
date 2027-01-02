import { DiagError, type Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { isCompareOp } from "../parse/ast.ts";
import { isAction, isOuter, nativeWord, ownMethod, statementAdvice } from "../habits.ts";
import { fail } from "../parse/cursor.ts";
import { elementLike } from "../parse/elements.ts";
import { misspelledOpener } from "../parse/openers.ts";
import { declMarkers, parseEntries, type Entry } from "../parse/parser.ts";
import { closestName, nearHint } from "../sema/closest-name.ts";
import type { ProfilePlace, Program } from "../sema/collect.ts";
import { isImplied, type Adt, type Const, type Def, type Fn, type Module, type ParamDef } from "../sema/defs.ts";
import type { Body, Hir, Local } from "../sema/hir.ts";
import { basicTypes, describeDef } from "../sema/scope.ts";
import { isBoxed, isOption, isResult } from "../sema/solve.ts";
import {
  boolType,
  derefType,
  intRange,
  intType,
  hasPart,
  isAdt,
  isExact,
  isFx,
  isGeneric,
  isNumber,
  neverType,
  paramOf,
  refOf,
  showType,
  unitsOf,
  unitType,
  type Border,
  type Limit,
  type Type,
  type TypeParam,
} from "../sema/types.ts";
import { isSecret } from "../sema/secret.ts";
import { whyNotMade } from "../sema/tried.ts";
import { blockOf, failQuietly, isGuarded, isHandle, isPlace, leave, readLocal, slotNames, unalignedField, unitAt, type Loop, type NewLocal, type Owner } from "./cx.ts";
import type { GameLoop } from "./frames.ts";
import type { Children } from "./tasks.ts";
import { askingNames, noKeyboard, signAdvice, splitMark, type CallArg } from "./calls.ts";
import { pathText } from "./expr.ts";
import { beforeOf, exactAt, intervalOf, limited, limitOf } from "./limits.ts";
import { lostTasks } from "./lost-tasks.ts";
import { Interfaces, type Rows } from "./ui.ts";

const typeMakers = ["words", "map", "set"];
// Whether the place lies in the variable itself, not behind a reference.
function isPartOf(place: Hir, local: Local): boolean {
  let base = place;
  while (base.kind === "field") base = base.base;
  return base.kind === "local" && base.local === local && base.type.kind !== "ref";
}

const exitMax = 255n;
// Rounds of a loop in a shader.
const longestLoop = 65536n;

type Declaration = {
  name: ast.Ident;
  isTemp?: true | undefined;
  type?: ast.TypeExpr | undefined;
  constraint?: ast.Constraint | undefined;
  markers: ast.Marker[];
  init?: ast.Expr | undefined;
  block: ast.Tail["block"];
  onFail?: ast.OnFail | undefined;
  span: Span;
};

const manyNames = "three names go over a grid alone, `for x, y, cell in field`; a list gives one or two, `for item in items` and `for at, item in items`";
const plainKinds = new Set(["int", "float", "bool", "measure", "list", "none"]);

// What stands after `input`, `confirm` or `choose` begins with a text in quotes. `choose "Color" xs` is no value at all.
function isQuestion(init: ast.Reading<ast.Expr>): boolean {
  if ("error" in init) return true;
  const first = firstOf(init.ok);
  return (first.kind === "seq" ? first.head : first).kind === "str";
}

// What comes first in `xs pop or 0` and `xs filter … | map …`.
function firstOf(expr: ast.Expr): ast.Expr {
  if (expr.kind === "pipe") return firstOf(expr.source);
  return expr.kind === "binary" && expr.op === "or" ? firstOf(expr.left) : expr;
}

// `recovr 0` as the last line makes a variable that nobody reads: it was to be a way out.
function misspelledEnd(stmts: ast.Stmt[]): string {
  const last = stmts.at(-1);
  const head = last?.kind === "line" ? last.head : last?.kind === "decl" ? last.name : undefined;
  const near = head && closestName(head.name, ["recover", "ret", "fail", "exit"].filter((word) => word[0] === head.name[0]));
  return near ? `; maybe line ${head.span.line} needs \`${near}\`` : "";
}

export class Checker extends Interfaces {
  // What to say of a variable that nobody reads: `sort xs` was meant as a call.
  private readonly meant = new Map<Local, string>();

  // Every statement is checked on its own, so that all mistakes are reported in one run.
  private statements(stmts: ast.Stmt[]): Hir[] {
    return this.gather(stmts).flatMap((stmt) => this.counted(stmt, this.program.attempt(() => this.statement(stmt)) ?? []));
  }

  // With `--coverage` a probe in front of a statement marks its line.
  private counted(stmt: ast.Stmt | GameLoop, made: Hir[]): Hir[] {
    const { program } = this;
    if (!program.isCovered || this.module.isStd || this.owner.isUncounted || made.length === 0) return made;
    const { span } = stmt;
    const key = `${span.file}:${span.line}`;
    let at = program.coverNumbers.get(key);
    if (at === undefined) {
      at = program.coverPlaces.push({ file: span.file, line: span.line }) - 1;
      program.coverNumbers.set(key, at);
    }
    return [this.callHook("_cover_hit", [], [{ kind: "int", value: BigInt(at), type: intType, span }], span), ...made];
  }

  // A statement of the function itself and not of a block in it: the tasks that it starts are released next to it.
  private outerStatement(stmt: ast.Stmt | GameLoop, waited: Local[]): Hir[] {
    if (stmt.kind === "decl" && stmt.isTemp) {
      const { name } = stmt.name;
      this.declareBroken(stmt.name);
      this.program.attempt(() => fail("E1101", stmt.span, `a temporary variable lives in a block such as \`if\` or \`while\`: here an ordinary one is enough, \`${name} …\``));
      return [];
    }
    return this.counted(stmt, this.withChildren(stmt.span, waited, () => this.program.attempt(() => this.statement(stmt)) ?? []));
  }

  private withChildren(span: Span, waited: Local[], build: () => Hir[]): Hir[] {
    const outer = this.children;
    const children: Children = {};
    this.children = children;
    try {
      const made = build();
      const { local, listeners } = children;
      if (listeners) {
        waited.push(listeners);
        made.unshift(this.let(listeners, this.callHook("_listeners_new", [], [], span), span));
      }
      return local ? [this.let(local, this.callHook("_children_new", [], [], span), span), ...made] : made;
    } finally {
      this.children = outer;
    }
  }

  // A task that repeats a block. What the block starts belongs to this task and lives as long as its loop.
  private rounds(span: Span, build: () => Hir[]): Hir {
    const waited: Local[] = [];
    const made = this.withChildren(span, waited, build);
    if (made.at(-1)?.type.kind === "never") return blockOf(made, undefined, span);
    return blockOf([...made, ...waited.map((one) => this.listenOut(one, span)), this.finish(unitAt(span), span)], undefined, span);
  }

  block(stmts: ast.Stmt[], span: Span): Hir {
    return this.scoped(() => blockOf(this.statements(stmts), undefined, span));
  }

  armBody(stmts: ast.Stmt[]): Hir {
    return this.block(stmts, stmts[0]?.span ?? { file: this.module.file, line: 0, col: 0, len: 0 });
  }

  body(stmts: ast.Stmt[], wanted: Type | undefined, span: Span): Hir {
    if (!this.module.isStd) this.program.warnings.push(...lostTasks(stmts));
    const before = this.program.failures;
    const body = this.scoped(() => {
      const waited: Local[] = [];
      const made = blockOf(this.gather(stmts).flatMap((stmt) => this.outerStatement(stmt, waited)), undefined, span);
      if (waited.length === 0 || made.type.kind === "never") return made;
      // In the same block: at its end the handlers are gone already.
      return blockOf([...(made.kind === "block" ? made.body : [made]), ...waited.map((one) => this.listenOut(one, span))], undefined, span);
    });
    const ret = wanted ?? this.owner.ret;
    if (ret === unitType || body.type.kind === "never" || this.program.failures > before) return body;
    if (this.owner.isSafe && this.owner.ok === unitType) return blockOf([body, this.finish(unitAt(span), span)], undefined, span);
    if (ret.kind === "never") fail("E2101", span, `\`${this.owner.name}\` is declared \`-> never\`, but it can come to its end: every path has to stop the program or call what does`);
    fail("E2101", span, `\`${this.owner.name}\` returns \`${showType(this.owner.ok)}\`, but not every path has a \`ret\`${misspelledEnd(stmts) || this.safeAdvice()}`);
  }

  private safeAdvice(): string {
    const { name, ret, isSafe } = this.owner;
    return name === "lambda" && !isSafe && isResult(ret) ? "; `fn:safe` instead of `fn` makes a success of its end" : "";
  }

  // The function has come to its end and waits until its handlers have nothing more to hear.
  private listenOut(listeners: Local, span: Span): Hir {
    const { isSafe, isTest } = this.owner;
    const canFail = isSafe && !isTest;
    const call = this.callHook(canFail ? "_listen_out" : "_listen_on", [], [this.borrow(readLocal(listeners, span), true)], span);
    return canFail ? this.unwrapPass(call, span) : call;
  }

  private statement(stmt: ast.Stmt | GameLoop): Hir[] {
    const { span } = stmt;
    switch (stmt.kind) {
      case "decl":
        return this.declaration(stmt);
      case "line":
        return this.line(stmt);
      case "expr":
        return this.markedLine(stmt);
      case "assign":
        return this.assignment(stmt);
      case "unpack":
        return this.unpack(stmt);
      case "if":
        return [this.ifStmt(stmt, 0)];
      case "while": {
        this.expectEnd("while", span);
        const { name } = stmt;
        if (name) {
          return [
            this.loop(span, (loop) => {
              const body = (): Hir => this.nextLabel(loop, this.block(stmt.body, span));
              const made = this.namedMatch(name, stmt.cond, "while", false, body, () => leave(loop.end, undefined, span));
              return made ? [made] : [];
            }),
          ];
        }
        return [
          this.loop(span, (loop) => {
            const cond = this.program.attempt(() => this.condition(stmt.cond, "the condition of `while`"));
            const body = this.block(stmt.body, span);
            const exit = leave(loop.end, undefined, span);
            if (!cond) return [body];
            return [{ kind: "if", cond, then: this.nextLabel(loop, body), else: exit, type: unitType, span }];
          }),
        ];
      }
      case "loop":
        this.expectEnd("loop", span);
        return [this.loop(span, (loop) => [this.nextLabel(loop, this.block(stmt.body, span))])];
      case "for":
        return [this.scoped(() => this.forStmt(stmt))];
      case "match":
        return [this.matchStmt(stmt)];
      case "ret":
        return [this.ret(stmt)];
      case "yield":
        return [this.giveOut(stmt)];
      case "fail":
        return [this.failStmt(stmt)];
      case "recover": {
        const { handler } = this;
        if (!handler) fail("E1101", span, "`recover` only goes inside `on_fail`");
        if (this.deferDepth > 0) fail("E1101", span, "`recover` cannot leave a `defer`");
        const value = this.value(stmt.value, handler.what, "recover");
        return [leave(handler.label, value, span)];
      }
      case "assert": {
        const { message, value } = stmt;
        if (message) {
          const cond = this.condition(value, "assert");
          return [this.asserted(cond, this.callHook("_assert_failed", [], [this.value(message, this.program.langType("str"), "the message of `assert`")], span), span)];
        }
        // Each half says for itself what is wrong with it.
        if (value.kind === "binary" && value.op === "and") return [value.left, value.right].flatMap((half) => this.statement({ ...stmt, value: half }));
        if (value.kind === "binary" && isCompareOp(value.op) && !this.module.isStd) return [this.assertion(value.op, value, span)];
        return [this.asserted(this.condition(value, "assert"), { kind: "trap", reason: "assertion failed", type: neverType, span }, span)];
      }
      case "defer": {
        const { loops, handler } = this;
        Object.assign(this, { loops: [], handler: undefined });
        this.deferDepth++;
        try {
          return [{ kind: "defer", body: this.block(stmt.body, span), type: unitType, span }];
        } finally {
          this.deferDepth--;
          Object.assign(this, { loops, handler });
        }
      }
      case "unsafe": {
        if (!this.module.allowsUnsafe && !this.module.isStd) {
          fail("E1101", span, "an `unsafe` block is only allowed in a module with the `!unsafe` directive");
        }
        this.unsafeDepth++;
        try {
          return [this.block(stmt.body, span)];
        } finally {
          this.unsafeDepth--;
        }
      }
      case "break":
      case "next":
        return [this.leaving({ kind: "leave", word: stmt.kind, span })];
      case "pass":
        return [];
      case "task":
        return [this.taskStmt(stmt)];
      case "select":
        return [this.selectStmt(stmt)];
      case "every":
        return [this.everyStmt(stmt)];
      case "undo":
        return [this.undoStmt(stmt)];
      case "server":
        return [this.serverStmt(stmt)];
      case "cli":
        return [this.cliStmt(stmt)];
      case "watch":
        return [this.watchStmt(stmt)];
      case "profile":
        return [this.profiled(this.block(stmt.body, span), { name: stmt.name, isFn: false, span })];
      case "on":
        this.rejectLoose(stmt);
        return [this.onStmt(stmt)];
      case "game":
        return [this.gameStmt(stmt)];
      case "fixed_step":
        this.rejectLoose(stmt);
        return failQuietly();
      case "frame":
        throw new Error("Checker: frame outside of its loop");
      case "element":
        return [this.elementStmt(stmt)];
      case "component":
        return [this.componentStmt(stmt)];
      case "draw_ui":
        return [this.drawUiStmt(stmt)];
    }
  }

  // `undo hero, shop.stock`: copies are made in front of the block. An error leaves it with a label, so everything
  // inside has ended by the time the copies go back, `defer` too.
  private undoStmt(stmt: ast.StmtOf<"undo">): Hir {
    const { span } = stmt;
    const { owner } = this;
    if (this.deferDepth > 0) fail("E1101", span, "no error can leave `defer`, so `undo` has nothing to do there");
    if (!isResult(owner.ret)) {
      const where = owner.isTest ? "in a test an error is the end: call a function with `undo` inside" : owner.isMain ? "in `main` an error ends the program: call a function with `undo` inside" : `\`${owner.name}\` is not declared as \`fn:safe\``;
      fail("E1101", span, `\`undo\` puts the values back when an error leaves the function, but ${where}`);
    }
    const errorType = owner.ret.args[1] ?? unitType;
    const kept = stmt.places.map((place) => this.undoPlace(place));
    const undo = { label: this.newLabel(errorType) };
    const end = this.newLabel(unitType);
    const before = this.program.diags.length;
    let body: Hir;
    this.undos.push(undo);
    try {
      body = this.block(stmt.body, span);
    } finally {
      this.undos.pop();
    }
    if (!undo.label.isUsed) {
      if (this.program.diags.length > before) return body;
      fail("E1101", span, "no error leaves this block, so there is nothing to put back: `undo` is for a block with `:pass` or `fail`");
    }
    const inner = body.type.kind === "never" ? body : blockOf([body], leave(end, undefined, span), span);
    const error = this.hidden("error", errorType, span);
    const failed: Hir = { kind: "label", label: undo.label, body: inner, type: errorType, span };
    const back = kept.map(({ place, copy }): Hir => ({ kind: "assign", place, value: this.take(readLocal(copy, span)), type: unitType, span }));
    const round = blockOf([this.let(error, failed, span), ...back], this.leaveWith(this.take(readLocal(error, span)), span), span);
    const whole: Hir = end.isUsed ? { kind: "label", label: end, body: round, type: unitType, span } : round;
    return blockOf([...kept.map(({ copy, value }) => this.let(copy, value, span)), whole], undefined, span);
  }

  private undoPlace(target: ast.Expr): { place: Hir; copy: Local; value: Hir } {
    const { span } = target;
    let root = target;
    while (root.kind === "field") root = root.base;
    if (root.kind !== "name") fail("E1101", span, "`undo` takes variables and their fields: `undo hero, shop.stock`");
    const what = `\`${pathText(target)}\``;
    const { name } = root;
    if (!this.lookup(name) && this.program.names.find(this.module, name)?.kind !== "const") this.failUnknown(name, root.span, `unknown variable \`${name}\`${this.suggestion(name)}`);
    let place = this.strip(this.targetOf(target));
    while (isAdt(place.type, "locked")) place = this.unbox(place);
    const { type } = place;
    if (type.kind === "error") failQuietly();
    if (hasPart(type, (part) => isHandle(part) || isAdt(part, "atomic"))) {
      fail("E2101", span, `${what} is \`${showType(type)}\`, and a copy of it stands for the same value: \`undo\` cannot put it back`);
    }
    if (!this.solver.has(type, "clone")) fail("E2101", span, `\`undo\` keeps a copy of ${what}, but \`${showType(type)}\` cannot be copied: name the fields that change`);
    this.expectMutable(place, span);
    return { place, copy: this.keeper("copy", place, span), value: this.cloneOf(place, span) };
  }

  // `every 1000`: a task that repeats the block. A round that has missed its time is skipped.
  private everyStmt(stmt: ast.StmtOf<"every">): Hir {
    const { span } = stmt;
    if (this.isBuildTime) fail("E4001", span, "there are no tasks at build time: `every` cannot run here");
    const time = this.nanoseconds(stmt.time, "every");
    const rounds = (): Hir[] => {
      const clock = this.hidden("clock", this.program.langType("_clock"), span);
      const made = this.let(clock, this.callHook("_clock_new", [], [this.take(this.reach(period, span))], span), span);
      const wait = (): Hir => this.callHook("_clock_wait", [], [this.borrow(readLocal(clock, span), true)], span);
      return [made, this.loop(span, (labels) => [wait(), this.nextLabel(labels, this.block(stmt.body, span))])];
    };
    const period = this.hidden("period", intType, span);
    const start = this.let(period, time, span);
    return blockOf([start, this.child(stmt.body, () => this.rounds(span, rounds), false, span)], undefined, span);
  }

  // The body is the same with the profiler and without it; the probe in front of it ends on every way out.
  private profiled(body: Hir, place: ProfilePlace): Hir {
    const { program } = this;
    if (!program.isProfiled) return body;
    const { span } = place;
    const probe = this.hidden("probe", program.langType("_probe"), span);
    const at: Hir = { kind: "int", value: BigInt(program.profilePlaces.push(place) - 1), type: intType, span };
    return blockOf([this.let(probe, this.callHook("_profile_open", [], [at], span), span), body], undefined, span);
  }

  // `fs.watch "src" event`: a task that runs the block for every change. The folder is watched from this line on, not
  // from the moment the task gets its turn.
  private watchStmt(stmt: ast.StmtOf<"watch">): Hir {
    const { span, event } = stmt;
    if (this.isBuildTime) fail("E4001", span, "there are no tasks at build time: `fs.watch` cannot run here");
    const open = this.watchFn(stmt.module);
    if (!open) {
      this.expr(stmt.module);
      fail("E1101", stmt.body[0]?.span ?? span, "only the std/fs module has a block under `name.watch`");
    }
    const path = this.fit(this.expr(stmt.path, this.program.langType("str")), refOf(this.program.langType("str"), false), "fs.watch");
    const deep: Hir = { kind: "bool", value: true, type: boolType, span };
    const watcher = this.hidden("watcher", open.ret, span);
    const start = this.let(watcher, { kind: "call", fn: open, typeArgs: [], args: [path, deep], type: open.ret, span }, span);
    const rounds = (): Hir[] => {
      const from = this.reach(watcher, span);
      const loop = this.loop(span, (labels) => [
        this.scoped(() => {
          const change = this.callMethod({ name: "wait", isSafe: false, receiver: { hir: from, mark: "mut" }, args: [], span }, span);
          const value = this.watchFailed(change, stmt.onFail, labels, span);
          const local = this.declare(event, value.type);
          if (!event.name.startsWith("_")) this.declared.push(local);
          return blockOf([this.let(local, value, span), this.nextLabel(labels, this.block(stmt.body, span))], undefined, span);
        }),
      ]);
      return [loop];
    };
    return blockOf([start, this.child(stmt.body, () => this.rounds(span, rounds), false, span, [watcher])], undefined, span);
  }

  private watchFn(module: ast.Expr): Fn | undefined {
    const def = this.pathDef(module);
    if (def?.kind !== "module" || def.module.path !== "std/fs") return undefined;
    const made = def.module.scope.get("_fs_watching");
    return made?.kind === "fn" ? made.fns[0] : undefined;
  }

  // The change inside; after a failure there is nothing more to wait for.
  private watchFailed(change: Hir, onFail: ast.OnFail | undefined, labels: Loop, span: Span): Hir {
    if (!onFail) return this.unwrapPass(change, span);
    const [value = unitType] = change.type.kind === "adt" ? change.type.args : [];
    const handle = (error: Hir | undefined): Hir =>
      this.scoped(() => {
        const cause = error ?? this.missingError(onFail.span);
        const local = this.declare(onFail.error, cause.type);
        const body = this.block(onFail.body, onFail.span);
        const end = body.type.kind === "never" ? [] : [leave(labels.end, undefined, span)];
        return blockOf([this.let(local, cause, onFail.span), body, ...end], undefined, onFail.span);
      });
    return this.splitFail(this.take(this.strip(change)), handle, value, span);
  }

  private ifStmt(stmt: ast.StmtOf<"if">, at: number): Hir {
    const { span } = stmt;
    const arm = stmt.arms[at];
    if (!arm) return stmt.else ? this.block(stmt.else, span) : blockOf([], undefined, span);
    if (arm.name) {
      const body = (): Hir => this.block(arm.body, arm.cond.span);
      const made = this.namedMatch(arm.name, arm.cond, "if", stmt.else !== undefined, body, () => this.ifStmt(stmt, at + 1));
      return made ?? blockOf([], undefined, span);
    }
    const cond = this.program.attempt(() => this.condition(arm.cond));
    const then = this.block(arm.body, arm.cond.span);
    const other = this.ifStmt(stmt, at + 1);
    const isEndless = then.type.kind === "never" && other.type.kind === "never";
    const type = isEndless ? neverType : unitType;
    return { kind: "if", cond: cond ?? { kind: "bool", value: true, type: boolType, span }, then, else: other, type, span };
  }

  private loop(span: Span, build: (loop: Loop) => Hir[]): Hir {
    const loop: Loop = { next: this.newLabel(unitType), end: this.newLabel(unitType) };
    this.loops.push(loop);
    let body: Hir[];
    try {
      body = build(loop);
    } finally {
      this.loops.pop();
    }
    const endless: Hir = { kind: "loop", body: { kind: "block", body, type: unitType, span }, type: neverType, span };
    if (!loop.end.isUsed) return endless;
    return { kind: "label", label: loop.end, body: endless, type: unitType, span };
  }

  private nextLabel(loop: Loop, body: Hir): Hir {
    if (!loop.next.isUsed) return body;
    return { kind: "label", label: loop.next, body, type: unitType, span: body.span };
  }

  private let(local: Local, init: Hir, span: Span): Hir {
    return { kind: "let", local, init, type: unitType, span };
  }

  // Values that a line may leave unused: the result of a call, but not a lost error or a maybe missing value.
  private exprStmt(expr: ast.Expr, onFail: ast.OnFail | undefined, block: ast.Tail["block"], span: Span): Hir {
    const [odd] = block;
    if (odd) fail("E1101", odd.span, "only `on_fail` or a `|` stage can go under this line");
    const head = expr.kind === "binary" && expr.op === "or" ? expr.left : expr;
    if (head.kind === "seq" && head.head.kind === "field" && head.head.name.name === "watch" && this.watchFn(head.head.base)) {
      fail("E1101", span, "`fs.watch` needs a block below it, which runs on every change");
    }
    const isCall = ["name", "field", "seq", "marked", "generic", "pipe", "await"].includes(head.kind);
    if (!isCall) {
      // `check a and b`: the call ends at `and`.
      let first = head;
      while (first.kind === "binary" && first.op === "and") first = first.left;
      const callee = first.kind === "seq" && first !== head && first.head.kind === "name" ? first.head.name : undefined;
      fail("E1101", expr.span, `only a call can stand on its own line${callee ? `; an argument with \`and\` goes in parentheses: \`${callee} (… and …)\`` : ""}`);
    }
    const isIgnored = expr.kind === "binary" && expr.op === "or" && expr.right.kind === "unit";
    const hir = isIgnored ? this.orElse(expr, undefined, true) : this.expr(expr);
    if (hir.type.kind === "error") return blockOf([], undefined, span);
    if (head.kind === "seq" && this.isWith(this.strip(hir).type, head.args)) {
      const name = pathText(head.head);
      fail("E1101", span, `\`with\` makes a changed copy and leaves \`${name}\` as it is: write \`${name} = ${name} with …\` or give the copy a name`);
    }
    if (onFail) return this.handled(hir, onFail, span, true);
    if (isResult(hir.type)) {
      fail("E2301", span, "the error of this call gets lost: add `on_fail`, `or unit` or `:pass`");
    }
    const isEmpty = isPlace(hir) && hir.kind !== "temp";
    const answer = this.owner.ok.kind === "unit" ? "" : "; `ret` gives the answer of a function";
    const unused = this.strip(hir);
    // The call was meant, and the function is not one without parameters.
    if (isEmpty && unused.type.kind === "fn") this.invoke(unused, unused.type, [], head.kind === "field" ? head.name.name : pathText(head), span);
    if (isEmpty) fail("E1101", span, `the line does nothing: \`${showType(derefType(hir.type))}\` is not used anywhere${answer}`);
    if (isOption(derefType(hir.type))) {
      fail("E2301", span, `nobody reads the answer of this call, \`${showType(derefType(hir.type))}\`: read it or drop it explicitly with \`_ call\``);
    }
    return hir;
  }

  // `subject` with the handler below it: the value inside, or whatever the handler recovers with. Nobody needs the value
  // of a line of its own, so its handler may come to the end without one.
  private handled(subject: Hir, onFail: ast.OnFail, span: Span, isAlone = false): Hir {
    const type = derefType(subject.type);
    if (type.kind === "error") failQuietly();
    if (!isOption(type) && !isResult(type)) {
      fail("E1101", onFail.span, `\`on_fail\` is not needed here: the call returns \`${showType(type)}\` and cannot fail`);
    }
    const [value = unitType] = type.args;
    // What a failure says may quote the value it is about.
    const isHidden = isSecret(subject);
    const label = this.newLabel(value);
    const end = isAlone && value !== unitType ? this.newLabel(unitType) : undefined;
    const outer = this.handler;
    const split = this.splitFail(
      this.take(this.strip(subject)),
      (error) => {
        this.handler = { label, what: value };
        try {
          return this.scoped(() => {
            const cause = error ?? this.missingError(onFail.span);
            const local = this.declare(onFail.error, cause.type, { isSecret: isHidden });
            const before = this.program.diags.length;
            const body = this.block(onFail.body, onFail.span);
            const first = this.let(local, cause, onFail.span);
            if (body.type.kind !== "never" && end) return blockOf([first, body], leave(end, undefined, onFail.span), onFail.span);
            if (body.type.kind !== "never" && value !== unitType && this.program.diags.length === before) {
              const what = `the handler must give \`${showType(value)}\` with \`recover\` or leave with \`ret\`, \`fail\` or \`exit\`${misspelledEnd(onFail.body)}`;
              fail("E2301", onFail.span, what);
            }
            return blockOf([first, body], undefined, onFail.span);
          });
        } finally {
          this.handler = outer;
        }
      },
      value,
      span,
    );
    const whole: Hir = label.isUsed ? { kind: "label", label, body: split, type: value, span } : split;
    return end?.isUsed ? { kind: "label", label: end, body: blockOf([whole], undefined, span), type: unitType, span } : whole;
  }

  // `a b c`: a call when `a` is a function or a value with the operation `b`, otherwise a declaration.
  private line(stmt: ast.StmtOf<"line">): Hir[] {
    const { head, init, call, block, onFail, span } = stmt;
    const read = (reading: ast.Reading<ast.Expr>): ast.Expr => {
      if ("ok" in reading) return reading.ok;
      throw reading.error;
    };
    const local = this.lookup(head.name);
    if (local === "broken") failQuietly();
    const named = local ? undefined : this.program.names.find(this.module, head.name);
    // `speed 5` outside of functions: the name stands for the constant that this very line declares.
    const isVariable = this.program.variableLines.has(stmt);
    const isOwn = isVariable || (named?.kind === "const" && named.const.decl === stmt) || (named !== undefined && init !== undefined && this.isFreeWord(head.name, named, init));
    const def = isOwn ? undefined : named;
    if (!init) {
      if (block.length > 0 && !local && !def) {
        return this.habitual(head, () => this.declaration({ name: head, markers: [], block, onFail, span }));
      }
      return [this.exprStmt(read(call), onFail, block, span)];
    }
    // `math match n` can only be meant as a variable, so the name is what is wrong with it.
    const isMatch = "ok" in init && init.ok.kind === "match";
    if (isMatch && def?.kind === "module" && !isImplied(def)) this.expr({ kind: "name", name: head.name, span: head.span });
    const isCallable = def?.kind === "fn" || (def?.kind === "module" && !isImplied(def));
    if (def?.kind === "fn") return this.calledLine(stmt, def.fns, () => this.exprStmt(read(call), onFail, block, span));
    if (isCallable || (local && this.isOperation(local, call))) return [this.exprStmt(read(call), onFail, block, span)];
    if (def?.kind === "const" && "ok" in call && this.isMethodLine(this.constValue(def.const).type, call.ok)) {
      return [this.exprStmt(call.ok, onFail, block, span)];
    }
    if (local) {
      if ("error" in call && !isMatch) throw call.error;
      const hidden = this.hiddenFn(head.name);
      if (hidden) fail("E2001", head.span, `${hidden}; a change is written \`${head.name} = …\``);
      const change = `\`${head.name}\` is already declared on line ${local.span.line}: a change is written \`${head.name} = …\``;
      fail("E2001", head.span, `${change}, and a new variable with the same name is \`${head.name}:shadow …\``);
    }
    const method = this.methodAhead(head.name, init);
    const declare = (): Hir[] => {
      if ("error" in init) this.declareBroken(head);
      const value = read(init);
      try {
        return this.declaration({ name: head, markers: [], init: value, block, onFail, span });
      } catch (error) {
        throw this.slipIn(head, value, error);
      }
    };
    if (isVariable && named?.kind === "fn") return this.declaredLine(stmt, declare, () => this.exprStmt(read(call), onFail, block, span));
    const made = this.habitual(head, declare, method, "ok" in init ? this.argsFrom(init.ok) : undefined);
    const declared = method && this.lookup(head.name);
    if (declared && declared !== "broken") this.meant.set(declared, method);
    return made;
  }

  // `show 5` where there is a function `show`. A line below it may still say that a variable was meant.
  private calledLine(line: ast.StmtOf<"line">, fns: Fn[], run: () => Hir): Hir[] {
    const known = { name: line.head.name, line, scope: this.scopes.at(-1) ?? new Map(), isWrong: true, isSettled: false };
    try {
      const made = run();
      known.isWrong = made.type.kind === "error";
      known.isSettled = !known.isWrong && fns.every(({ module, ret }) => !module.isStd && ret.kind === "unit");
      return [made];
    } finally {
      this.calledLines.push(known);
    }
  }

  // The same line once more, as a variable. If it cannot be one, the function was meant after all.
  private declaredLine({ head }: ast.StmtOf<"line">, declare: () => Hir[], run: () => Hir): Hir[] {
    const told = [...this.unknown];
    try {
      return declare();
    } catch (error) {
      // What the first reading has met is not told yet.
      this.unknown.clear();
      for (const name of told) this.unknown.add(name);
      const scope = this.scopes.at(-1);
      scope?.delete(head.name);
      try {
        run();
      } finally {
        scope?.set(head.name, "broken");
      }
      throw error;
    }
  }

  // `input "Name? "` asks, and `input 5` is a variable: these words were free for longer than the language has asked.
  private isAskingName(name: string, def: Def): boolean {
    return askingNames.has(name) && def.kind === "fn" && def === this.program.names.prelude.get(name);
  }

  // The same goes for `dbg 5`, which would show nothing new.
  private isFreeWord(name: string, def: Def, init: ast.Reading<ast.Expr>): boolean {
    if (name === "dbg") return def === this.program.names.prelude.get(name) && "ok" in init && plainKinds.has(init.ok.kind);
    if (name === "save") return def === this.program.names.prelude.get(name) && !this.isSaving(init);
    return this.isAskingName(name, def) && !isQuestion(init);
  }

  // `save "best.synx" best` and `save path best` write a file; `save 5`, `save name upper` and `save make 5` make a
  // variable, as they did before there was such a function.
  private isSaving(init: ast.Reading<ast.Expr>): boolean {
    if ("error" in init) return true;
    const first = firstOf(init.ok);
    if (first.kind !== "seq") return false;
    if (first.head.kind === "str") return true;
    let word = first.args[0]?.value;
    while (word?.kind === "marked" || word?.kind === "generic") word = word.base;
    const method = word?.kind === "name" && !this.lookup(word.name) ? word.name : undefined;
    const type = this.typeAt(first.head);
    if (type) return isAdt(type, "str") && !(method !== undefined && this.methodsNamed(type, method));
    // `save (named 5) best`.
    return !["name", "field", "marked", "generic"].includes(first.head.kind) && !(method !== undefined && this.solver.isMethodName(method));
  }

  // The type of `path` and `self.path`, without reading them.
  private typeAt(expr: ast.Expr): Type | undefined {
    if (expr.kind === "field") {
      const base = this.typeAt(expr.base);
      const found = base && this.fieldOf(base, expr.name.name);
      return found && derefType(found.type);
    }
    if (expr.kind !== "name") return undefined;
    const local = this.lookup(expr.name);
    if (local) return local === "broken" ? undefined : derefType(local.type);
    const def = this.program.names.find(this.module, expr.name);
    return def?.kind === "const" ? derefType(this.constValue(def.const).type) : undefined;
  }

  // `sort xs` and `add xs 5` read as declarations, but in other languages they are calls.
  private methodAhead(name: string, init: ast.Reading<ast.Expr>): string | undefined {
    if (this.module.isStd || !("ok" in init)) return undefined;
    const value = init.ok.kind === "seq" ? init.ok.head : init.ok;
    const local = value.kind === "name" ? this.lookup(value.name) : undefined;
    if (!local || local === "broken") return undefined;
    const known = this.solver.methodNames(derefType(local.type));
    const own = known.includes(name) ? name : ownMethod(name, known);
    return own && `\`${name}\` is a method and goes after the value: \`${local.name} ${own}${init.ok.kind === "seq" ? " …" : ""}\``;
  }

  // The column where the arguments begin in `net.listen:pass "127.0.0.1" 0`. In `del xs 0` it is a variable that comes
  // first, and there are none.
  private argsFrom(value: ast.Expr): number | undefined {
    if (value.kind !== "seq") return undefined;
    let head = value.head.kind === "marked" ? value.head.base : value.head;
    while (head.kind === "field") head = head.base;
    return head.kind === "name" && !this.lookup(head.name) ? value.args[0]?.value.span.col : undefined;
  }

  // `throw "x"` reads as a declaration too. When nothing comes of it, the word itself was meant; but not when the
  // value calls a function that is there, and only its arguments are wrong: they begin at `args`.
  private habitual(head: ast.Ident, declare: () => Hir[], method?: string, args?: number): Hir[] {
    const word = nativeWord(head.name);
    if (word) fail("E1101", head.span, `\`${head.name}\` is written \`${word}\` in Syndrom`);
    const advice = method ?? (isOuter(head.name) ? undefined : statementAdvice(head.name));
    const typed = `the type goes in parentheses right after the name: \`x(${head.name}) 5\``;
    const wrong = advice ?? (basicTypes.has(head.name) ? typed : undefined);
    if (!wrong) return declare();
    try {
      return declare();
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      // Nothing else in the line made sense; what is wrong with a value or in the lines below is said as it is.
      const [diag, more] = error.diags;
      // `from xs.(0) or 0` is a good name and an old way to ask for an element.
      const isSame = diag && !more && diag.span.line === head.span.line && diag.code !== "E2301" && !diag.message.includes("` is the element itself, and `");
      if (isSame && diag.span.col < (args ?? Infinity)) fail("E1101", head.span, wrong);
      throw error;
    }
  }

  // `x:cosnt 5` was to declare `x`: the uses of the name have nothing to answer for.
  private markedLine({ expr, onFail, block, span }: ast.StmtOf<"expr">): Hir[] {
    const marked = expr.kind === "seq" ? expr.head : expr;
    const head = marked.kind === "marked" ? marked.base : undefined;
    const isNew = head?.kind === "name" && !this.lookup(head.name) && !this.program.names.find(this.module, head.name);
    try {
      const mut = isNew && marked.kind === "marked" && marked.markers.find((marker) => marker.name === "mut");
      if (mut) fail("E1101", mut.span, `a variable needs no \`:mut\`, it can be changed as it is: \`${head.name} …\`; a reference for changing another one is \`${head.name} value:mut\``);
      if (isNew && marked.kind === "marked") this.marksOf(marked.markers);
      return [this.exprStmt(expr, onFail, block, span)];
    } catch (error) {
      if (isNew) this.declareBroken({ name: head.name, span: head.span });
      throw error;
    }
  }

  // The first word of a line that declares it for the reader may be a slip: `xz add 5` where there is an `xs`, or
  // `putt xs 5` where there is a `put`. The mistake is then in that word and not in the next ones.
  private slipIn(head: ast.Ident, init: ast.Expr, error: unknown): unknown {
    const [diag] = error instanceof DiagError ? error.diags : [];
    if (!diag) return error;
    const isAt = ({ span }: ast.Expr): boolean => diag.span.line === span.line && diag.span.col === span.col;
    const first = firstOf(init);
    const asked = first.kind === "seq" ? first.head : first;
    const target = asked.kind === "marked" ? asked.base : asked;
    if (target.kind !== "name") return error;
    if (diag.code === "E2001" && isAt(target) && this.solver.isMethodName(target.name)) {
      const near = closestName(head.name, this.scopes.flatMap((scope) => [...scope.keys()]).filter((name) => name !== head.name));
      if (near === undefined) return error;
      return new DiagError([{ code: "E2001", span: head.span, message: `unknown name \`${head.name}\` before \`${target.name}\`; did you mean \`${near}\`?` }]);
    }
    const arg = first.kind === "seq" ? first.args[0] : undefined;
    const near = arg && isAt(arg.value) && this.lookup(target.name) ? nearHint(head.name, this.callees()) : "";
    return near === "" ? error : new DiagError([{ code: "E2001", span: head.span, message: `unknown function \`${head.name}\`${near}` }]);
  }

  private callees(): string[] {
    return [...this.program.names.prelude, ...this.module.scope].flatMap(([name, def]) => (def.kind === "fn" ? [name] : []));
  }

  private isOperation(local: Local, call: ast.Reading<ast.Expr>): boolean {
    const type = derefType(local.type);
    if (type.kind === "fn") return true;
    if (!("ok" in call)) return false;
    return this.isMethodLine(type, call.ok);
  }

  private isMethodLine(outer: Type, expr: ast.Expr): boolean {
    const first = firstOf(expr);
    if (first.kind !== "seq") return false;
    let name = first.args[0]?.value;
    while (name?.kind === "marked" || name?.kind === "generic") name = name.base;
    if (name?.kind !== "name" || this.lookup(name.name)) return false;
    const type = derefType(outer);
    // `xs set 0 5`: a list has `set_at`, a grid `field.(x, y) = 5`, and the type `set` was not meant.
    const isSetAt = name.name === "set" && (isAdt(type, "grid") || this.methodsNamed(type, "set_at") !== undefined);
    return isSetAt || this.methodsNamed(type, name.name) !== undefined || !this.isKnownName(name.name);
  }

  private isKnownName(name: string): boolean {
    const def = this.program.names.find(this.module, name);
    // `best save "best.synx"`: it goes first.
    return def !== undefined && !(name === "save" && def === this.program.names.prelude.get(name));
  }

  private declaration(decl: Declaration): Hir[] {
    try {
      return this.scopedDeclaration(decl);
    } catch (error) {
      // The name is taken as declared, so that its uses are not reported too. A type that is written holds.
      if (!(error instanceof DiagError)) throw error;
      const type = decl.type && this.quietly(() => this.program.names.type(decl.type as ast.TypeExpr, this.types));
      if (type && !this.lookup(decl.name.name)) this.declare(decl.name, type).isRead = true;
      else this.declareBroken(decl.name);
      throw error;
    }
  }

  private quietly<T>(run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      if (error instanceof DiagError) return undefined;
      throw error;
    }
  }

  // The constant that a path like `limits.start.x` begins with.
  private constantIn(target: ast.Expr): string | undefined {
    if (this.pathDef(target)?.kind === "const") return pathText(target);
    const isPart = target.kind === "field" || target.kind === "index" || target.kind === "at";
    return isPart ? this.constantIn(target.base) : undefined;
  }

  private noType(type: ast.TypeExpr, { name, span }: ast.Ident): Type {
    const [word, ...others] = type.kind === "name" ? type.path : [];
    // `show(a)` reads as a declaration with the type `a`.
    if (word && others.length === 0 && this.lookup(word.name)) {
      fail("E1101", span, `an argument follows a space, without parentheses: \`${name} ${word.name}\``);
    }
    return this.program.names.type(type, this.types);
  }

  private scopedDeclaration(decl: Declaration): Hir[] {
    const { name, span, onFail } = decl;
    const marks = new Set<string>();
    for (const marker of decl.markers) {
      if (!declMarkers.has(marker.name)) fail("E1101", marker.span, `variables have no \`:${marker.name}\` marker${nearHint(marker.name, declMarkers, ":")}`);
      marks.add(marker.name);
    }
    if (marks.has("pub") && !this.owner.name.startsWith("the constant")) {
      fail("E1101", span, "the `:pub` marker goes on module constants, not on local variables");
    }
    if (marks.has("secret") && this.owner.name.startsWith("the constant")) {
      fail("E1101", span, "a secret is not written into the program: read it at run time from the environment, or from a file into a variable with `:secret`");
    }
    if (marks.has("const") && marks.has("var")) fail("E1101", span, "the `:const` and `:var` markers conflict");
    const modes = ["strict", "clamp", "wrap"].filter((mode) => marks.has(mode));
    if (modes.length > 1) fail("E1101", span, `the markers \`:${modes.join(" and :")}\` conflict`);
    const type = decl.type && (this.quietly(() => this.program.names.type(decl.type as ast.TypeExpr, this.types)) ?? this.noType(decl.type, name));
    const limit = this.limitOfDecl(decl, marks, type);
    const what = `\`${name.name}\``;
    const isComptime = marks.has("comptime");
    if (isComptime) this.buildDepth++;
    let init: Hir | undefined;
    try {
      init = this.initialValue(decl, marks, type, limit);
    } finally {
      if (isComptime) this.buildDepth--;
    }
    if (onFail) {
      if (!init) fail("E1101", onFail.span, "`on_fail` goes below the call");
      init = this.handled(init, onFail, span);
    }
    const isBorrow = decl.init?.kind === "marked" && ["ref", "mut"].includes(decl.init.markers[0]?.name ?? "");
    const value = init ? this.initFit(init, type, what, isBorrow) : this.zeroOf(type, limit, what, span);
    if (value.type.kind === "error") failQuietly();
    if (value.type.kind === "never") {
      this.declareBroken(name);
      return [value];
    }
    const own = type ?? value.type;
    const actual = limit && !type ? this.readLimitLate(decl, marks, own) : limit;
    const made: Hir[] = [];
    let checked = this.keepTemps(limited(value, actual, what), made);
    const isFixed = isComptime || marks.has("const");
    if (isComptime && !isKnown(checked)) {
      // What does not fit a literal stays in the program, and the variable is a reference to it.
      checked = this.program.evaluate(blockOf(made.splice(0), checked, span), this.module);
      if (checked.kind === "deref" && checked.base.kind === "static") checked = checked.base;
    }
    if (marks.has("atomic")) return [...made, this.atomicDeclaration(decl, checked, own, actual)];
    const known = isFixed && isKnown(checked) ? checked : undefined;
    const range = isFixed ? intervalOf(checked) : undefined;
    const isRef = own.kind === "ref" || checked.kind === "static";
    const local = this.declare(name, isRef ? checked.type : own, {
      ...(actual && { limit: actual }),
      isFixed,
      ...(known && { known }),
      ...(range && { range }),
      // A reference is another name of the same value, not a copy that the program has made on purpose.
      ...((marks.has("secret") || (own.kind === "ref" && isSecret(checked))) && { isSecret: true }),
      isShadow: marks.has("shadow") || decl.isTemp === true,
      ...(decl.isTemp && { isTemp: true }),
    });
    if (!name.name.startsWith("_")) this.declared.push(local);
    this.noteCaptured(local, checked);
    return [...made, this.let(local, checked, span)];
  }

  private noteCaptured(local: Local, value: Hir): void {
    const names = value.kind === "closure" ? value.frame.captures.map(({ outer }) => `\`${outer.name}\``) : [];
    if (names.length > 0) this.captured.set(local, names.join(", "));
  }

  private atomicDeclaration(decl: Declaration, value: Hir, type: Type, limit: Limit | undefined): Hir {
    const { name, span, markers } = decl;
    if (markers.some((marker) => marker.name === "const" || marker.name === "comptime")) {
      fail("E1101", span, "the `:atomic` marker is for what changes: it conflicts with `:const` and `:comptime`");
    }
    if (type.kind !== "int" && type.kind !== "bool") fail("E2101", span, `\`:atomic\` is an integer or a bool, but this is \`${showType(type)}\``);
    const cell = this.program.langType("atomic", type);
    const local = this.declare(name, cell, {
      ...(limit && { limit }),
      ...(markers.some((marker) => marker.name === "secret") && { isSecret: true }),
      isShadow: markers.some((marker) => marker.name === "shadow") || decl.isTemp === true,
      ...(decl.isTemp && { isTemp: true }),
    });
    if (!name.name.startsWith("_")) this.declared.push(local);
    return this.let(local, { kind: "make", variant: 0, fields: [this.fit(value, type, `\`${name.name}\``)], type: cell, span }, span);
  }

  private limitOfDecl(decl: Declaration, marks: Set<string>, type: Type | undefined): Limit | undefined {
    if (type) return this.program.readLimit(decl.constraint, marks, type, this.module, decl.name.span);
    const mode = ["clamp", "wrap", "strict"].find((name) => marks.has(name));
    if (mode) fail("E1101", decl.span, `\`:${mode}\` works with a bound: \`${decl.name.name}(int)<0..100>:${mode} …\``);
    return undefined;
  }

  private readLimitLate(decl: Declaration, marks: Set<string>, type: Type): Limit | undefined {
    return this.program.readLimit(decl.constraint, marks, type, this.module, decl.name.span);
  }

  private zeroOf(type: Type | undefined, limit: Limit | undefined, what: string, span: Span): Hir {
    if (!type) fail("E1101", span, `${what} needs a value or a type`);
    return this.zero(type, limit, what, span);
  }

  private initFit(init: Hir, type: Type | undefined, what: string, isBorrow: boolean): Hir {
    if (type) return this.fit(init, type, what);
    if (isBorrow) return init;
    // An element of an array and a constant that cannot be copied are looked at, not taken.
    const isLent = init.kind === "item" || (init.kind === "deref" && init.base.kind === "static");
    const value = isLent && !this.solver.isCopy(init.type) ? this.borrow(init, false) : this.settle(init);
    if (isResult(value.type)) this.rejectWrapped(value, `${what}: needs the value itself`, `; to keep the error for later too, write the type: \`${what.slice(1, -1)}(${showType(value.type)}) …\``);
    if (value.type === unitType) {
      fail("E2101", init.span, `${what} needs a value, but this is \`unit\`: the function returns nothing`);
    }
    return value;
  }

  private initialValue(decl: Declaration, marks: Set<string>, type: Type | undefined, limit: Limit | undefined): Hir | undefined {
    const { init, block, span } = decl;
    const maker = typeMakers.find((name) => marks.has(name));
    if (marks.has("regex") || marks.has("sql")) return this.markedLiteral(decl, marks);
    const isAsked = this.isAsked(decl, type, limit);
    if (marks.has("input") || isAsked) {
      if (this.isBuildTime) fail("E4001", span, `\`${decl.name.name}\`: ${noKeyboard}`);
      const prompt = isAsked && init?.kind === "seq" ? init.args[0]?.value : isAsked ? undefined : init;
      return this.input({ ...decl, init: prompt }, type ?? this.program.langType("str"), limit);
    }
    if (maker === "words") return this.words(decl);
    if (block.length === 0) {
      if (maker === "map") {
        if (init?.kind === "list" && init.isPairs) return this.list(init, type);
        if (init) fail("E1101", init.span, 'the entries of a map go in brackets, `["key" -> value]`, or in a block on the lines below: "key" -> value');
        if (!type) fail("E2101", span, "the type of an empty map cannot be inferred: write `scores(map<str, int>)`");
        return undefined;
      }
      if (maker === "set") {
        if (init?.kind !== "list" || init.isPairs) fail("E1101", span, 'a set is written as a list: tags:set ["a", "b"]');
        return this.setOf(init, type);
      }
      if (!init) return undefined;
      return this.expr(init, type);
    }
    const loaded = this.pluginLoad(init, block);
    if (loaded) return loaded;
    const entries = parseEntries(block);
    const [first] = entries;
    const odd = entries.find((entry) => entry.kind !== first?.kind);
    if (odd) fail("E1101", odd.span, "a block holds only `- …` items, only `key -> value` pairs or only fields");
    if (first?.kind === "field") return this.fieldBlock(decl, entries, type);
    if (init) fail("E1101", init.span, "a value or a block below, not both");
    if (first?.kind === "pair") return this.mapOf(entries.flatMap((entry) => (entry.kind === "pair" ? [entry] : [])), type, span);
    const list: ast.ExprOf<"list"> = { kind: "list", items: entries.map((entry) => entry.value), span };
    return maker === "set" ? this.setOf(list, type) : this.expr(list, type);
  }

  // `age(int) input "Age: "` is the same as `age(int):input "Age: "`: the answer is read as the type says.
  private isAsked({ init, block }: Declaration, type: Type | undefined, limit: Limit | undefined): boolean {
    if (!type || !init || block.length > 0 || (isAdt(type, "str") && !limit)) return false;
    const { head, args } = init.kind === "seq" ? init : { head: init, args: [] };
    if (head.kind !== "name" || head.name !== "input" || this.lookup("input") || args.length > 1 || args[0]?.tag) return false;
    const def = this.program.names.find(this.module, "input");
    return def !== undefined && this.isAskingName("input", def);
  }

  private markedLiteral({ init, block, span, name }: Declaration, marks: Set<string>): Hir {
    const own = marks.has("regex") ? "regex" : "sql";
    const other = [...typeMakers, "input", "atomic", "comptime", "regex", "sql"].find((mark) => mark !== own && marks.has(mark));
    if (other) fail("E1101", span, `the markers \`:${own}\` and \`:${other}\` conflict`);
    if (own === "regex" && this.owner.name.startsWith("the constant")) {
      fail("E4001", span, `a regular expression keeps working memory and cannot be a module constant: declare \`${name.name}:regex\` in \`main\` or in a function, the pattern is already compiled`);
    }
    if (block.length > 0) fail("E1101", span, `\`${name.name}:${own}\` is followed by one string in quotes, without a block`);
    return own === "regex" ? this.regexOf(init, span) : this.sqlOf(init, span);
  }

  private setOf(list: ast.ExprOf<"list">, type: Type | undefined): Hir {
    if (type) return this.list(list, type);
    const items = this.expr(list);
    const [item] = items.type.kind === "adt" ? items.type.args : [];
    if (!item) failQuietly();
    return this.list(list, this.program.langType("set", item));
  }

  private fieldBlock({ name, init, span }: Declaration, entries: Entry[], type: Type | undefined): Hir {
    if (!init) fail("E1101", span, misspelledOpener(name.name) ?? "fields need a type before them: hero Player");
    const { head, args } = init.kind === "seq" ? init : { head: init, args: [] };
    const tagged = entries.flatMap((entry): ast.Arg[] => (entry.kind === "field" ? [{ tag: entry.name, value: entry.value }] : []));
    const seen = new Map<string, ast.Ident>();
    for (const { tag } of tagged) {
      if (tag && seen.has(tag.name)) fail("E2001", tag.span, `field \`${tag.name}\` is repeated`);
      if (tag) seen.set(tag.name, tag);
    }
    return this.expr({ kind: "seq", head, args: [...args, ...tagged], span: init.span }, type);
  }

  private words(decl: Declaration): Hir {
    const { init, span } = decl;
    if (init?.kind !== "list" || init.isPairs) fail("E1101", span, "words are written as a list: items:words [sword, shield]");
    const type = this.program.langType("str");
    const values = init.items.map((item): Hir => {
      if (item.kind === "name") return { kind: "str", text: item.name, type, span: item.span };
      const [part, more] = item.kind === "str" ? item.parts : [];
      if (item.kind !== "str" || more || (part && !("text" in part))) {
        fail("E1101", item.span, "`:words` takes only words and strings without `{…}`");
      }
      return { kind: "str", text: part && "text" in part ? part.text : "", type, span: item.span };
    });
    return this.collection("list", type, values, span);
  }

  // Asks again until the answer can be read and fits the limit.
  private input(decl: Declaration, type: Type, limit: Limit | undefined): Hir {
    const { init, span } = decl;
    if (!this.solver.has(type, "parse")) fail("E2101", span, `\`${showType(type)}\` cannot be read from a line of input`);
    const str = this.program.langType("str");
    const text: Hir = init ? this.expr(init, str) : { kind: "str", text: "", type: str, span };
    const prompt = this.hidden("prompt", str, span);
    const ask = (): Hir => {
      const call = this.callHook("_input", [type], [this.borrow(readLocal(prompt, span), false)], span);
      return { ...call, type };
    };
    const start = this.let(prompt, this.fit(text, str, "the prompt"), span);
    if (!limit) return { kind: "block", body: [start], value: ask(), type, span };
    const label = this.newLabel(type);
    const answer = this.hidden("answer", type, span);
    const good = leave(label, this.take(readLocal(answer, span)), span);
    const retry = this.callHook("_input_retry", [], [], span);
    const check: Hir = { kind: "if", cond: this.limitTest(answer, limit, span), then: good, else: retry, type: unitType, span };
    const round: Hir = { kind: "block", body: [this.let(answer, ask(), span), check], type: unitType, span };
    const loop: Hir = { kind: "loop", body: round, type: neverType, span };
    return { kind: "block", body: [start], value: { kind: "label", label, body: loop, type, span }, type, span };
  }

  protected limitTest(local: Local, limit: Limit, span: Span): Hir {
    const type = limit.isLength ? intType : local.type;
    const value = (): Hir => (limit.isLength ? this.callHook("_str_count", [], [this.borrow(readLocal(local, span), false)], span) : this.take(readLocal(local, span)));
    const test = (op: ">=" | "<=", border: Border): Hir => {
      if (typeof border === "object") return this.compared(op, value(), exactAt(border, type, span), span);
      const right: Hir = type.kind === "float" ? { kind: "float", value: Number(border), type, span } : { kind: "int", value: BigInt(border), type, span };
      return { kind: "compare", op, left: value(), right, type: boolType, span };
    };
    const tests: Hir[] = [];
    if (limit.min !== undefined) tests.push(test(">=", limit.min));
    if (limit.max !== undefined) tests.push(test("<=", limit.max));
    if (limit.values) {
      const eq = this.solver.trait("eq").methods.get("eq");
      if (!eq) throw new Error("limitTest: Eq has no eq");
      const same = limit.values.map((text): Hir => {
        const args = [readLocal(local, span), { kind: "str" as const, text, type, span }].map((hir) => this.borrow(hir, false));
        return { kind: "call", fn: eq, typeArgs: [type], args, type: boolType, span };
      });
      return same.reduce((left, right) => ({ kind: "either", left, right, type: boolType, span }));
    }
    return tests.reduce((left, right) => ({ kind: "both", left, right, type: boolType, span }));
  }

  private assignment(stmt: ast.StmtOf<"assign">): Hir[] {
    const { target } = stmt;
    if (target.kind === "tuple") return this.assignMany(target.items, stmt);
    const map = target.kind === "at" || target.kind === "index" ? this.mapIn(target.base) : undefined;
    const owner = map || (target.kind !== "at" && target.kind !== "index") ? undefined : this.ownerOf(this.strip(this.readTarget(target.base)), "set");
    if (!map && (!owner || this.lendsPlace(owner.type))) return this.change(stmt, this.targetOf(target));
    const key: ast.Expr = target.kind === "at" ? target.key : { kind: "int", value: (target as ast.ExprOf<"index">).at, span: target.span };
    if (map) return this.changeEntry(stmt, map, key);
    return owner ? this.changeOwn(stmt, owner, key) : [];
  }

  // `grid.(x, y) = 5` of a type of one's own is its `set x y 5`, and `+=` asks its `get` first.
  private changeOwn({ target, op, value, onFail, span }: ast.StmtOf<"assign">, owner: Hir, key: ast.Expr): Hir[] {
    const call = (name: string, args: CallArg[]): Hir => this.callMethod({ name, isSafe: false, receiver: { hir: owner }, args, span }, target.span);
    const items = this.keysOf(owner.type, "set", key, 2);
    const what = `\`${pathText(target)}\``;
    const put = (args: CallArg[]): Hir => {
      const done = call("set", args);
      if (done.type !== unitType) fail("E2101", span, `${what} is written by \`set\`, and here it gives \`${showType(done.type)}\`: call it itself, \`${pathText((target as ast.ExprOf<"at">).base)} set …\``);
      return done;
    };
    if (op === "=") {
      const given: CallArg = onFail ? { value, hir: this.handled(this.expr(value), onFail, span) } : splitMark({ value });
      return [put([...items.map((item) => splitMark({ value: item })), given])];
    }
    if (onFail) fail("E1101", onFail.span, `\`on_fail\` cannot go under \`${op}\`: first get the value on its own line`);
    const early: Hir[] = [];
    owner = this.steady(this.placed(owner), early);
    const [method] = this.methodsNamed(owner.type, "set") ?? [];
    const keys = items.map((item, at): CallArg => {
      const type = method?.params[at + 1]?.type;
      const hir = this.settle(this.expr(item, type && method?.typeParams.length === 0 ? derefType(type) : undefined));
      if (hir.type.kind === "error") failQuietly();
      if (hir.kind === "int" || hir.kind === "str") return { value: item, hir };
      const kept = this.hidden("key", hir.type, item.span);
      early.push(this.let(kept, hir, item.span));
      return { value: item, hir: readLocal(kept, item.span) };
    });
    if (!this.methodsNamed(owner.type, "get")) fail("E2101", span, `\`${op}\` reads ${what} first, and \`${showType(owner.type)}\` has no \`get\``);
    const found = call("get", keys.map((one) => ({ ...one })));
    const now = this.strip(this.itemIn(found, target));
    const right = this.strip(this.expr(value, this.isNumeric(now.type) || now.type.kind === "adt" ? now.type : undefined));
    if (right.type.kind === "error") failQuietly();
    return [...early, put([...keys, { value, hir: this.mathOf(op.slice(0, 1) as ast.ArithOp, now, right, span) }])];
  }

  // `a, b = b, a`: all the values are there before the first of them is put in its place.
  private assignMany(targets: ast.Expr[], { value, onFail, span }: ast.StmtOf<"assign">): Hir[] {
    const unknown = targets.find((target) => target.kind === "name" && !this.lookup(target.name));
    if (unknown?.kind === "name" && targets.every((target) => target.kind === "name")) {
      const names = targets.map(pathText).join(", ");
      const known = this.program.names.find(this.module, unknown.name);
      if (!known) fail("E2001", unknown.span, `unknown variable \`${unknown.name}\`: several variables are declared from a tuple and without \`=\`, \`${names} (…, …)\``);
    }
    const typeOf = (target: ast.Expr): Type | undefined => {
      const map = target.kind === "at" || target.kind === "index" ? this.quietly(() => this.mapIn(target.base)) : undefined;
      if (map?.type.kind === "adt") return map.type.args[1];
      const place = this.quietly(() => this.targetOf(target));
      return place && this.strip(place).type;
    };
    const values = value.kind === "tuple" && !onFail ? value.items : undefined;
    const [one, two] = targets;
    if (values && one && two && targets.length === 2 && pathText(one) === pathText(values[1] as ast.Expr) && pathText(two) === pathText(values[0] as ast.Expr) && isPath(one) && isPath(two)) {
      const [a, b] = [one, two].map((target) => this.strip(this.targetOf(target))) as [Hir, Hir];
      if (a.type === b.type && !this.solver.isCopy(a.type) && !limitOf(a) && !limitOf(b)) {
        return [this.callHook("_exchange", [a.type], [this.borrow(a, true, one.span), this.borrow(b, true, two.span)], span)];
      }
    }
    const names = targets.map((_, at) => `value ${at + 1}`);
    const kept: Local[] = [];
    const made: Hir[] = [];
    if (values) {
      values.forEach((item, at) => {
        const type = typeOf(targets[at] as ast.Expr);
        const what = `\`${pathText(targets[at] as ast.Expr)}\``;
        const own = type ? this.fit(this.expr(item, type), type, what) : this.settle(this.expr(item));
        if (own.type.kind === "error") failQuietly();
        const local = this.hidden(names[at] as string, own.type, item.span);
        kept.push(local);
        made.push(this.let(local, own, item.span));
      });
    } else {
      const init = this.expr(value);
      const whole = onFail ? this.handled(init, onFail, span) : this.take(this.strip(init));
      const { type } = whole;
      if (type.kind === "error") failQuietly();
      this.rejectWrapped(whole, "several variables need a tuple");
      if (type.kind !== "tuple") fail("E2101", value.span, `several variables need a tuple, but this is \`${showType(type)}\``);
      if (type.items.length !== targets.length) fail("E2101", span, `wrong number of names for \`${showType(type)}\`: expected ${type.items.length}, found ${targets.length}`);
      kept.push(...type.items.map((item, at) => this.hidden(names[at] as string, item, span)));
      made.push({ kind: "unpack", locals: kept, value: whole, type: unitType, span });
    }
    return this.scoped(() => {
      kept.forEach((local, at) => this.scopes.at(-1)?.set(names[at] as string, local));
      const sets = targets.flatMap((target, at) => this.assignment({ kind: "assign", target, op: "=", value: { kind: "name", name: names[at] as string, span: target.span }, span }));
      return [...made, ...sets];
    });
  }

  // The map whose value is written, `counts` of `counts.(word) += 1`.
  private mapIn(base: ast.Expr): Hir | undefined {
    let place = this.strip(this.readTarget(base));
    while (isAdt(place.type, "locked") || (isBoxed(place.type) && !isAdt(place.type, "atomic"))) place = this.unbox(place);
    return isAdt(place.type, "map") && isPlace(place) && place.kind !== "temp" ? place : undefined;
  }

  private changeEntry(stmt: ast.StmtOf<"assign">, map: Hir, at: ast.Expr): Hir[] {
    const { target, op, span, onFail } = stmt;
    const types = map.type.kind === "adt" ? map.type.args : [];
    const [keyType = unitType, type = unitType] = types;
    const what = `\`${pathText(target)}\``;
    const asked = this.strip(this.expr(at, keyType));
    if (asked.type.kind === "error") failQuietly();
    const key = asked.type === keyType ? asked : this.fit(asked, keyType, "a key");
    if (!this.solver.has(keyType, "clone")) {
      fail("E2101", at.span, `a new key is copied into the map, and \`${showType(keyType)}\` cannot be copied: give it away with \`${pathText((target as ast.ExprOf<"at">).base)} set key:own value\``);
    }
    if (op !== "=") {
      if (op !== "+=" && op !== "-=") fail("E2101", span, `the key may be missing, and \`${op}\` has nothing to begin with then: \`+=\` and \`-=\` begin with zero`);
      const start = this.isNumeric(type) || (type.kind === "adt" && type.def.module.isStd && this.solver.hasZero(type)) ? this.zero(type, undefined, what, span) : undefined;
      if (!start) fail("E2101", span, `\`${op}\` works with numbers, but ${what} is \`${showType(type)}\`; to change a value of another type, take it with \`get_or_add\``);
      return this.change(stmt, this.strip(this.callHook("_map_slot", types, [this.borrow(map, true, target.span), this.borrow(key, false), start], span)));
    }
    const init = this.expr(stmt.value, type);
    const value = onFail ? this.handled(init, onFail, span) : init;
    const own = value.type.kind === "never" ? value : this.fit(value, type, what);
    if (own.type.kind === "never") return [own];
    const kept = this.hidden("value", type, span);
    const args = [this.borrow(map, true, target.span), this.borrow(key, false), this.take(readLocal(kept, span))];
    return [this.let(kept, own, span), this.callHook("_map_write", types, args, span)];
  }

  private change(stmt: ast.StmtOf<"assign">, place: Hir): Hir[] {
    const { target, op, span, onFail } = stmt;
    const what = `\`${pathText(target)}\``;
    const isRebound = place.kind === "local" && place.type.kind === "ref" && !place.type.isMut && op === "=" && !this.isCaptured(place.local) && !isAdt(place.type.to, "atomic");
    let real = isRebound ? place : this.strip(place);
    while (isAdt(real.type, "locked") || (isBoxed(real.type) && (op !== "=" || isGuarded(real.type.args[0])) && !isAdt(real.type, "atomic"))) {
      real = this.unbox(real);
    }
    if (isAdt(real.type, "atomic")) return this.atomicChange(stmt, real, what);
    real = this.placed(real);
    const { type } = real;
    if (type.kind === "error") failQuietly();
    // `hero = hero with hp: 5` changes the fields in place.
    const { value: written } = stmt;
    if (op === "=" && !onFail && written.kind === "seq" && isPath(target) && pathText(written.head) === pathText(target) && this.isWith(type, written.args)) {
      this.expectMutable(real, target.span);
      const { lets, changes } = this.changesOf(real, written.args.slice(1), span);
      return [...lets, ...changes.map(({ index, value }): Hir => ({ kind: "assign", place: { kind: "field", base: real, variant: 0, index, type: value.type, span }, value, type: unitType, span }))];
    }
    const early: Hir[] = [];
    const steady = op === "=" ? real : this.steady(real, early);
    const limit = limitOf(steady);
    // `pos.x = speed` of a `vec2`.
    const isOfLibrary = steady.kind === "field" && steady.base.type.kind === "adt" && steady.base.type.def.module.isStd;
    let value: Hir;
    if (op === "=") {
      const found = onFail ? this.handled(this.expr(stmt.value, type), onFail, span) : this.expr(stmt.value, type);
      const init = isOfLibrary ? this.soften(found, type) : found;
      value = init.type.kind === "never" ? init : this.fitTo(init, type, what, place);
    } else {
      if (onFail) fail("E1101", onFail.span, `\`on_fail\` cannot go under \`${op}\`: first get the value on its own line`);
      const isMath = this.isNumeric(type) || type.kind === "adt";
      let right = this.strip(this.hinted(stmt.value, isMath ? type : undefined));
      if (!this.isNumeric(type) && !(type.kind === "adt" && type.def.module.isStd && type.def.lang !== "str") && !this.methodsNamed(type, op.slice(0, 1))) {
        const add = isAdt(type, "str") || isAdt(type, "list") ? `; to append, use \`${pathText(target)} add …\`` : signAdvice(type, op.slice(0, 1));
        fail("E2101", span, `\`${op}\` works with numbers, but ${what} is \`${showType(type)}\`${add}`);
      }
      if (right.type.kind === "error") failQuietly();
      if (isOfLibrary) right = this.soften(right, type);
      if (isNumber(type) && isNumber(right.type) && right.type !== type) this.fit(right, type, what);
      // The element is held while the sum is computed, and the value may ask the same list for something.
      if (early.some((one) => one.kind === "let" && one.init?.kind === "call") && right.kind !== "int" && right.kind !== "float") {
        const by = this.hidden("by", right.type, right.span);
        early.unshift(this.let(by, this.take(right), right.span));
        right = readLocal(by, right.span);
      }
      // A number times a vector is a vector, and there is no room for it here.
      value = this.fit(this.mathOf(op.slice(0, 1) as ast.ArithOp, steady, right, span), type, what);
    }
    this.expectMutable(steady, target.span);
    if (value.type.kind === "never") return [value];
    return [...early, { kind: "assign", place: steady, value: limited(value, limit, what), type: unitType, span }];
  }

  // One step for all the other tasks; no permission to change is needed, that is what the type is for.
  private atomicChange(stmt: ast.StmtOf<"assign">, cell: Hir, what: string): Hir[] {
    const { op, span, onFail } = stmt;
    const [type = unitType] = cell.type.kind === "adt" ? cell.type.args : [];
    if (op !== "=" && type.kind !== "int") fail("E2101", span, `\`${op}\` works with numbers, but ${what} is \`${showType(type)}\``);
    const wanted = this.expr(stmt.value, type);
    const value = this.fit(onFail ? this.handled(wanted, onFail, span) : wanted, type, what);
    if (value.type.kind === "never") return [value];
    const limit = limitOf(cell);
    if (limit && op === "=") return [this.callHook("_atomic_write", [type], [this.borrow(cell, false), limited(value, limit, what)], span)];
    if (limit) return this.limitedChange(op, cell, type, value, limit, what, span);
    const change = { "=": "_atomic_write", "+=": "_atomic_plus", "-=": "_atomic_minus", "*=": "_atomic_times", "/=": "_atomic_over", "%=": "_atomic_rest" }[op];
    return [this.callHook(change, [type], [this.borrow(cell, false), value], span)];
  }

  // The new value depends on the old one in more than one step: it is put in only if the old one has not changed since.
  private limitedChange(op: string, cell: Hir, type: Type, by: Hir, limit: Limit, what: string, span: Span): Hir[] {
    const added = this.hidden("by", type, span);
    const old = this.hidden("old", type, span);
    const made = this.hidden("made", type, span);
    const read = (local: Local): Hir => this.take(readLocal(local, span));
    const change = this.loop(span, (labels) => {
      const math: Hir = { kind: "math", op: op.slice(0, 1) as ast.ArithOp, left: read(old), right: read(added), type, span };
      const swapped = this.callHook("_atomic_replace", [type], [this.borrow(cell, false), read(old), read(made)], span);
      return [
        this.let(old, this.callHook("_atomic_read", [type], [this.borrow(cell, false)], span), span),
        this.let(made, limited(math, limit, what), span),
        { kind: "if", cond: swapped, then: leave(labels.end, undefined, span), type: unitType, span },
      ];
    });
    return [this.let(added, by, span), change];
  }

  private fitTo(value: Hir, type: Type, what: string, place: Hir): Hir {
    const line = place.kind === "local" ? ` (line ${place.local.span.line})` : "";
    return this.fit(value, type, `${what}${line}`);
  }

  // The variable whose part the target is, and whether anybody has read it so far.
  private rootOf(target: ast.Expr): [Local | undefined, boolean] {
    let base = target;
    while (base.kind === "field" || base.kind === "index") base = base.base;
    const local = base.kind === "name" ? this.lookup(base.name) : undefined;
    return local && local !== "broken" ? [local, local.isRead] : [undefined, false];
  }

  private targetOf(target: ast.Expr): Hir {
    if (target.kind === "name") {
      const { name, span } = target;
      const known = this.lookup(name);
      const wasRead = known && known !== "broken" ? known.isRead : false;
      const place = this.use(name, span);
      if (place) {
        if (known && known !== "broken") this.captured.delete(known);
        // Writing to a variable is not a use of its value, unless it stands for another one, as what a lock gives does.
        const isOther = place.type.kind === "ref" || isAdt(place.type, "locked");
        if (!isOther && known && known !== "broken") known.isRead = wasRead;
        return place;
      }
      const def = this.program.names.find(this.module, name);
      if (def?.kind === "const") fail("E3002", span, `\`${name}\` cannot be changed: it is a module constant`);
      this.asksVariable(name, true);
      if (def) this.failUnknown(name, span, `${describeDef(def, name)}: only a variable can be assigned to`);
      this.failUnknown(name, span, `unknown variable \`${name}\`: a declaration has no \`=\`${this.suggestion(name)}`);
    }
    const [root, wasRead] = this.rootOf(target);
    const place = this.readTarget(target);
    if (root && !wasRead && isPartOf(place, root) && !this.program.solver.looksOnDrop(root.type)) root.isRead = false;
    if (isPlace(place) && place.kind !== "temp") return place;
    if (place.type.kind === "error") failQuietly();
    const fixed = this.constantIn(target);
    if (fixed) fail("E3002", target.span, `\`${fixed}\` cannot be changed: it is a module constant`);
    if (place.kind === "call" && place.fn.name === "get" && !place.fn.module.isStd && (target.kind === "index" || target.kind === "at")) {
      const type = showType(derefType((place.args[0] as Hir).type));
      fail("E2101", target.span, `\`${type}\` has no \`set\`, so \`${pathText(target)}\` can only be read: \`fn set self:mut key(…) value(…)\` in \`impl\` writes it`);
    }
    fail("E1101", target.span, "the left side of `=` must be a name, a field or an element");
  }

  private readTarget(target: ast.Expr): Hir {
    this.written = target;
    try {
      return this.expr(target);
    } finally {
      this.written = undefined;
    }
  }

  // Computes the index of a place once, although `+=` both reads and writes it.
  private steady(place: Hir, early: Hir[]): Hir {
    if (place.kind === "field" || place.kind === "deref") return { ...place, base: this.steady(place.base, early) };
    if (place.kind === "call" && (slotNames.has(place.fn.name) || (place.fn.name === "get_mut" && !place.fn.module.isStd))) {
      const slot = this.hidden("slot", place.type, place.span);
      early.push(this.let(slot, place, place.span));
      return readLocal(slot, place.span);
    }
    if (place.kind !== "item") return place;
    const base = this.steady(place.base, early);
    const { index } = place;
    if (index.kind === "int") return { ...place, base };
    const range = intervalOf(index);
    const local = this.newLocal("index", index.type, index.span, { isHidden: true, ...(range && { range }) });
    early.push(this.let(local, index, index.span));
    return { ...place, base, index: this.take(readLocal(local, index.span)) };
  }

  private unpack(stmt: ast.StmtOf<"unpack">): Hir[] {
    const { names, span, onFail } = stmt;
    try {
      const init = this.expr(stmt.value);
      const value = onFail ? this.handled(init, onFail, span) : this.take(this.strip(init));
      const { type } = value;
      if (type.kind === "error") failQuietly();
      this.rejectWrapped(value, "unpacking needs a tuple");
      if (type.kind !== "tuple") fail("E2101", stmt.value.span, `unpacking needs a tuple, but this is \`${showType(type)}\``);
      if (type.items.length !== names.length) {
        fail("E2101", span, `wrong number of names for \`${showType(type)}\`: expected ${type.items.length}, found ${names.length}`);
      }
      const locals = names.map((name, at) => {
        if (name.name === "_") return undefined;
        const local = this.declare(name, type.items[at] ?? unitType, { isSecret: isSecret(value) });
        if (!name.name.startsWith("_")) this.declared.push(local);
        return local;
      });
      return [{ kind: "unpack", locals, value, type: unitType, span }];
    } catch (error) {
      if (error instanceof DiagError) for (const name of names) this.declareBroken(name);
      throw error;
    }
  }

  // A card that is busy for seconds is taken away from the program, so a loop has to have an end that is known.
  private expectEnd(what: string, span: Span): void {
    if (this.isShader) fail("E6001", span, `a shader has no ${what}: a loop needs a known end, as in \`for i in 0..15\`; to leave early use \`break\``);
  }

  private forStmt(stmt: ast.StmtOf<"for">): Hir {
    const { iter, span } = stmt;
    const [mark, extra] = iter.kind === "marked" ? iter.markers : [];
    const isMarked = mark && !extra && ["own", "ref", "mut"].includes(mark.name);
    const source = iter.kind === "marked" && isMarked ? iter.base : iter;
    const read = this.program.attempt(() => this.forSource(stmt, source, isMarked ? mark.name : undefined));
    if (read) return read;
    // The body is still checked when the header is wrong.
    for (const name of stmt.bindings.flatMap((one) => one.parts ?? one.name)) this.declareBroken(name);
    return this.loop(span, (loop) => [this.nextLabel(loop, this.block(stmt.body, span)), leave(loop.end, undefined, span)]);
  }

  private forSource(stmt: ast.StmtOf<"for">, source: ast.Expr, mark: string | undefined): Hir {
    const { bindings, span } = stmt;
    const back = mark ? undefined : reversedRange(source);
    if (source.kind === "range" || back) {
      if (bindings[2]) fail("E2101", bindings[2].name.span, manyNames);
      const [from, to] = this.rangeOf(back ?? (source as ast.ExprOf<"range">));
      const isOpen = (back ?? (source as ast.ExprOf<"range">)).isOpen === true;
      // `(0..9).reverse` gives whole numbers of the ordinary size.
      if (back) return this.counter(stmt, this.fit(from, intType, "a range end"), this.fit(to, intType, "a range end"), true, isOpen);
      return this.counter(stmt, from, to, false, isOpen);
    }
    const asked = this.strip(this.expr(source));
    const isOwned = mark === "own" || bindings.some(({ marker }) => marker?.name === "own");
    // `for note in shelf.lock.notes`: the lock has no name either and is held as long as the loop goes on.
    const made: Hir[] = [];
    const place = isOwned ? asked : this.keepRoot(asked, made);
    const loop = this.loopFrom(stmt, source, place, mark, isOwned);
    return made.length > 0 ? blockOf([...made, loop], undefined, span) : loop;
  }

  private loopFrom(stmt: ast.StmtOf<"for">, source: ast.Expr, place: Hir, mark: string | undefined, isOwned: boolean): Hir {
    const { span } = stmt;
    if (isOwned || !isBoxed(place.type) || isAdt(place.type, "atomic")) return this.loopOver(stmt, source, place, mark, isOwned);
    if (isPlace(place)) return this.loopOver(stmt, source, this.unboxAll(place), mark, false);
    // A box that nobody has named lives as long as the loop.
    const kept = this.keeper("box", place, span);
    return blockOf([this.let(kept, place, span), this.loopOver(stmt, source, this.unboxAll(readLocal(kept, span)), mark, false)], undefined, span);
  }

  private unboxAll(place: Hir): Hir {
    let inner = place;
    while (isBoxed(inner.type) && !isAdt(inner.type, "atomic")) inner = this.unbox(inner);
    return inner;
  }

  private loopOver(stmt: ast.StmtOf<"for">, source: ast.Expr, place: Hir, mark: string | undefined, isOwned: boolean): Hir {
    const { span } = stmt;
    const { type } = place;
    if (type.kind === "error") failQuietly();
    const spelled = this.spelledItems(place);
    if (spelled) return this.spelledLoop(stmt, place, spelled, mark && source.span);
    this.rejectList(place, source.span);
    this.rejectWrapped(place, "a loop needs the value itself");
    this.expectNames(stmt.bindings, type, isOwned);
    if (isAdt(type, "range")) {
      const kept = this.hidden("range", type, span);
      const part = (at: number): Hir => this.take(this.partOf(kept, at, intType, span));
      return blockOf([this.let(kept, this.take(place), span), this.counter(stmt, part(0), part(1), false)], undefined, span);
    }
    if (isOwned && this.methodsNamed(type, "_drain")) return this.ownLoop(stmt, place);
    if (this.methodsNamed(type, "_iter_len")) return this.indexLoop(stmt, place, mark);
    if (this.methodsNamed(type, "_iter")) {
      const walk = (hir: Hir): Hir => this.pullLoop(stmt, this.callMethod({ name: "_iter", isSafe: false, receiver: { hir }, args: [], span }, span));
      if (isPlace(place)) return walk(place);
      // What nobody has named lives as long as the loop.
      const kept = this.keeper("items", place, span);
      return blockOf([this.let(kept, place, span), walk(readLocal(kept, span))], undefined, span);
    }
    // A generator that has a name is asked where it lies, so what a loop leaves in it can be taken later.
    if (isAdt(type, "gen") && !isOwned && isPlace(place)) return this.pullLoop(stmt, this.borrow(place, true, source.span));
    if (this.methodsNamed(type, "_next")) return this.pullLoop(stmt, this.take(place));
    fail("E2101", source.span, `\`${showType(type)}\` cannot be looped over`);
  }

  // Three names go over a grid and over nothing else, and two would leave it unclear what the number stands for.
  private expectNames([first, second, third]: ast.Binding[], type: Type, isOwned: boolean): void {
    if (!isAdt(type, "grid")) {
      if (third) fail("E2101", third.name.span, manyNames);
    } else if (second && !third) {
      fail("E2101", (first ?? second).name.span, "a grid gives a cell with its place or alone: `for x, y, cell in field` or `for cell in field`");
    } else if (third && isOwned) {
      fail("E2101", third.name.span, "a grid that is given away hands out its cells without their places: `for cell in field:own`");
    }
  }

  private rangeOf(range: ast.ExprOf<"range">): [Hir, Hir] {
    const from = this.settle(this.expr(range.from));
    const to = this.settle(this.expr(range.to, from.type));
    const wide = range.from.kind === "int" && to.type.kind === "int" ? this.settle(this.expr(range.from, to.type)) : from;
    for (const side of [wide, to]) if (side.type.kind !== "int") this.mismatch(side, intType, "a range end");
    return wide.type === to.type ? [wide, to] : [this.fit(wide, intType, "a range end"), this.fit(to, intType, "a range end")];
  }

  private loopLocal(binding: ast.Binding | undefined, type: Type, more: NewLocal = {}): Local | undefined {
    if (!binding || binding.name.name === "_") return undefined;
    return this.declare(binding.name, type, more);
  }

  // Both bounds are included, so the end is tested before the step: the counter never leaves the range. `isOpen`: `to`
  // itself is not a part of it, and the last number is known only once there is one, since `n - 1` may not fit the type.
  private counter(stmt: ast.StmtOf<"for">, from: Hir, to: Hir, isBack: boolean, isOpen = false): Hir {
    const { bindings, span } = stmt;
    const [first, second] = bindings;
    if (first?.marker) fail("E1101", first.marker.span, "a loop counter has no markers");
    const taken = second ?? first;
    if (taken?.parts) fail("E2101", taken.name.span, "a range gives one number at a time, and there is nothing to take apart: `for i in 0..10`");
    const { type } = from;
    const last = isOpen ? beforeOf(to) : to;
    const low = intervalOf(from);
    const high = intervalOf(last);
    if (this.isShader && !(low && high && high.max - low.min < longestLoop)) {
      fail("E6001", span, `in a shader the bounds of a loop are known in advance: \`for i in 0..15\` or a parameter with a bound, \`count(i32)<0..16>\`; at most ${longestLoop} iterations`);
    }
    const start = this.hidden("from", type, span);
    const end = this.hidden("to", type, span);
    const item = second ?? first;
    const isWritten = item !== undefined && writes(stmt.body, item.name.name);
    const range = low && high && !isWritten && low.min <= high.max ? { min: low.min, max: high.max } : undefined;
    const read = (local: Local): Hir => this.take(readLocal(local, span));
    const one = (of: Type): Hir => ({ kind: "int", value: 1n, type: of, span });
    const counter = this.hidden("counter", type, span);
    const index = second && first ? this.loopLocal(first, intType) : undefined;
    const stride = stmt.step && this.strideOf(stmt.step, type);
    // Nothing but a plain loop can tell which iteration it is by the counter alone.
    const turn = index && (stride || isBack) ? this.hidden("turn", intType, span) : undefined;
    const by = stride && this.hidden("step", type, span);
    const pace = (): Hir => (by ? read(by) : one(type));
    // A narrow number may be too small for the distance between two others.
    const isNarrow = type.kind === "int" && type.bits < 64;
    const wide = (local: Local): Hir => (isNarrow ? { kind: "convert", arg: read(local), type: intType, span } : read(local));
    const { min: least, max: most } = type.kind === "int" ? intRange(type) : { min: 0n, max: 0n };
    // The distance between a negative number and a positive one may be more than the type holds.
    const isNear = least === 0n || (low !== undefined && (low.min >= 0n || (high !== undefined && high.max - low.min <= most)));
    const offset: Hir = { kind: "math", op: "-", left: wide(counter), right: wide(start), isProved: true, type: isNarrow ? intType : type, span };
    const loop = this.loop(span, (loop) => {
      const local = this.loopLocal(item, type, range ? { range } : {});
      const lets: Hir[] = [];
      if (index && turn) lets.push(this.let(index, read(turn), span));
      else if (index) lets.push(this.let(index, offset.type === intType ? offset : { kind: "convert", arg: offset, type: intType, span }, span));
      if (local) lets.push(this.let(local, read(counter), span));
      const body = this.nextLabel(loop, blockOf([...lets, this.block(stmt.body, span)], undefined, span));
      const math = (op: "+" | "-", left: Hir, right: Hir): Hir => ({ kind: "math", op, left, right, isProved: true, type: left.type, span });
      const when = (op: ast.CompareOp, left: Hir, right: Hir): Hir => ({ kind: "compare", op, left, right, type: boolType, span });
      const stop = (cond: Hir): Hir => ({ kind: "if", cond, then: leave(loop.end, undefined, span), type: unitType, span });
      const last = isBack ? start : end;
      const moved = math(isBack ? "-" : "+", read(counter), pace());
      const left = isBack ? math("-", read(counter), read(start)) : math("-", read(end), read(counter));
      let isDone = stop(when("==", read(counter), read(last)));
      if (by) {
        isDone = stop(when("<", left, read(by)));
        // One step towards zero always fits, and so does one step back from zero: the lowest number is further from it than
        // the greatest, so there the distance would not fit.
        if (!isNear) {
          const isFar: Hir = when(isBack ? ">=" : "<", read(counter), { kind: "int", value: 0n, type, span });
          isDone = { kind: "if", cond: isFar, then: stop(when(isBack ? "<" : ">", moved, read(last))), else: isDone, type: unitType, span };
        }
      }
      const set = (local: Local, value: Hir): Hir => ({ kind: "assign", place: readLocal(local, span), value, type: unitType, span });
      return [body, isDone, set(counter, moved), ...(turn ? [set(turn, math("+", read(turn), one(intType)))] : [])];
    });
    const edge = isOpen ? this.hidden("limit", type, span) : end;
    const isAny: Hir = { kind: "compare", op: isOpen ? "<" : "<=", left: read(start), right: read(edge), type: boolType, span };
    const zero: Hir = { kind: "int", value: 0n, type: intType, span };
    const closed = isOpen ? [this.let(end, { kind: "math", op: "-", left: read(edge), right: one(type), isProved: true, type, span }, span)] : [];
    const run = blockOf([...closed, this.let(counter, read(isBack ? end : start), span), ...(turn ? [this.let(turn, zero, span)] : []), loop], undefined, span);
    const guarded: Hir = { kind: "if", cond: isAny, then: run, type: unitType, span };
    const bounds = [this.let(start, from, span), this.let(edge, to, span), ...(by && stride ? [this.let(by, stride, span), ...this.expectStep(by, stride)] : [])];
    return { kind: "block", body: [...bounds, guarded], type: unitType, span };
  }

  private expectStep(by: Local, stride: Hir): Hir[] {
    const { type, span } = stride;
    const known = intervalOf(stride);
    if (known && known.min >= 1n) return [];
    const isBad: Hir = { kind: "compare", op: "<", left: this.take(readLocal(by, span)), right: { kind: "int", value: 1n, type, span }, type: boolType, span };
    return [{ kind: "if", cond: isBad, then: { kind: "trap", reason: "the step of a loop is less than 1", type: neverType, span }, type: unitType, span }];
  }

  private strideOf(step: ast.Expr, type: Type): Hir {
    const { span } = step;
    const value = this.fit(this.expr(step, type), type, "the step of a loop");
    if (value.type.kind === "error") failQuietly();
    const known = intervalOf(value);
    if (known && known.max < 1n) fail("E2201", span, "the step of a loop is 1 or more; to count down write `for i in (0..100).reverse step 10`");
    return value;
  }

  // `list item in items` in `ui`: only the rows that are seen.
  protected rowsLoop(items: { bindings: ast.Binding[]; iter: ast.Expr }, body: ast.Stmt[], rows: Rows, span: Span): Hir {
    const stmt: ast.StmtOf<"for"> = { kind: "for", ...items, body, span };
    const [, , third] = items.bindings;
    if (third) fail("E2101", third.name.span, "`list` shows one line after another: `list row in field.rows`");
    if (items.iter.kind === "range") {
      const [from, to] = this.rangeOf(items.iter);
      const wide: Hir = to.type === intType ? to : { kind: "convert", arg: to, type: intType, span: to.span };
      return this.rowsOfRange(stmt, [from, items.iter.isOpen ? beforeOf(wide) : to], rows);
    }
    const place = this.strip(this.expr(items.iter));
    if (place.type.kind === "error") failQuietly();
    this.expectNames(items.bindings, place.type, false);
    if (!this.methodsNamed(place.type, "_iter_len")) fail("E2101", items.iter.span, `\`list\` shows a list, an array, a map or a range, but this is \`${showType(place.type)}\``);
    return this.indexLoop(stmt, place, undefined, rows);
  }

  // `list n in 1..count`: the rows are counted from zero, the number is made from the row.
  private rowsOfRange(stmt: ast.StmtOf<"for">, [from, to]: [Hir, Hir], rows: Rows): Hir {
    const { bindings, span } = stmt;
    const [first, second] = bindings;
    if (first?.marker) fail("E1101", first.marker.span, "a loop counter has no markers");
    const wide = (side: Hir): Hir => (side.type === intType ? side : { kind: "convert", arg: side, type: intType, span });
    const read = (local: Local): Hir => this.take(readLocal(local, span));
    const math = (op: "+" | "-", left: Hir, right: Hir, isProved: boolean): Hir => ({ kind: "math", op, left, right, isProved, type: intType, span });
    const one: Hir = { kind: "int", value: 1n, type: intType, span };
    const [start, end, at, size] = ["from", "to", "at", "size"].map((name) => this.hidden(name, intType, span)) as [Local, Local, Local, Local];
    const count = math("+", math("-", read(end), read(start), false), one, false);
    const loop = this.loop(span, (loop) => {
      const enter = rows.enter(read(at));
      const lets = [this.let(this.hidden("row", enter.type, span), enter, span)];
      const index = second ? this.loopLocal(first, intType) : undefined;
      if (index) lets.push(this.let(index, read(at), span));
      const number = this.loopLocal(second ?? first, intType);
      if (number) lets.push(this.let(number, math("+", read(start), read(at), true), span));
      const body = this.nextLabel(loop, blockOf([...lets, this.block(stmt.body, span)], undefined, span));
      const isMore: Hir = { kind: "compare", op: "<", left: read(at), right: read(size), type: boolType, span };
      const next: Hir = { kind: "assign", place: readLocal(at, span), value: math("+", read(at), one, true), type: unitType, span };
      return [{ kind: "if", cond: isMore, then: blockOf([body, next], undefined, span), else: leave(loop.end, undefined, span), type: unitType, span }];
    });
    const early = [this.let(start, wide(from), span), this.let(end, wide(to), span), this.let(at, rows.from(count), span), this.let(size, rows.to(), span)];
    return { kind: "block", body: [...early, loop], type: unitType, span };
  }

  // Lists, arrays, sets and maps are walked by position; the borrow keeps them from changing meanwhile.
  private indexLoop(stmt: ast.StmtOf<"for">, place: Hir, mark: string | undefined, rows?: Rows): Hir {
    const { bindings, span } = stmt;
    const [first, second, third] = bindings;
    const { type } = place;
    // The pairs of a map or of a pool: what stands first is no number.
    const hasKeys = this.methodsNamed(type, "_key_at") !== undefined;
    if (isAdt(type, "map") && !second) fail("E2101", span, "a map gives pairs: for key, value in scores");
    const item = bindings.at(-1);
    const isMut = item?.marker?.name === "mut" || mark === "mut";
    const [marked] = bindings.slice(0, -1).flatMap(({ marker }) => marker ?? []);
    if (marked) fail("E1101", marked.span, hasKeys ? "a key cannot be changed" : "the number has no markers");
    const isHidden = isSecret(place);
    const early: Hir[] = [];
    let owner = place;
    if (!isPlace(place) || (!isMut && unalignedField(place))) {
      const kept = this.keeper("items", place, span);
      early.push(this.let(kept, this.take(place), span));
      owner = readLocal(kept, span);
    }
    const view = this.newLocal("view", refOf(type, isMut), span, { isHidden: true, isWalk: true });
    // `for x in rows get key or []`: the list made on the way lives as long as the loop.
    // A loop leaves the length of a list as it is, so the bound of the list may not mind.
    const look = this.keepTemps(this.borrow(owner, isMut, owner.span, true), early);
    early.push(this.let(view, look, span));
    const call = (name: string, args: Hir[]): Hir =>
      this.callMethod(
        {
          name,
          isSafe: false,
          receiver: { hir: readLocal(view, span) },
          args: args.map((hir) => ({ value: { kind: "unit", span }, hir })),
          span,
        },
        span,
      );
    const size = this.hidden("size", intType, span);
    const at = this.hidden("at", intType, span);
    const position = (): Hir => this.take(readLocal(at, span));
    const zero = (): Hir => ({ kind: "int", value: 0n, type: intType, span });
    if (rows) early.push(this.let(at, rows.from(call("_iter_len", [])), span), this.let(size, rows.to(), span));
    else early.push(this.let(size, call("_iter_len", []), span), this.let(at, zero(), span));
    // Where the items lie is asked once if the type can tell.
    let itemAt = (): Hir => call(isMut ? "_iter_at_mut" : "_iter_at", [position()]);
    if (this.methodsNamed(type, "_iter_data")) {
      const start = call("_iter_data", []);
      const data = this.hidden("data", start.type, span);
      early.push(this.let(data, start, span));
      itemAt = () => call(isMut ? "_iter_from_mut" : "_iter_from", [this.take(readLocal(data, span)), position()]);
    }
    const cells = third && { across: this.hidden("across", intType, span), down: this.hidden("down", intType, span), wide: this.hidden("wide", intType, span) };
    if (cells) early.push(this.let(cells.wide, call("width", []), span), this.let(cells.down, zero(), span));
    const loop = this.loop(span, (loop) => {
      const lets: Hir[] = [];
      if (rows) {
        const enter = rows.enter(position());
        lets.push(this.let(this.hidden("row", enter.type, span), enter, span));
      }
      const bind = (binding: ast.Binding | undefined, value: () => Hir, isPart: boolean): void => {
        if (!binding || binding.name.name === "_") return;
        if (binding.parts) {
          lets.push(...this.takeApart(binding, value(), isMut, isHidden));
          return;
        }
        const hir = this.settleItem(value(), binding.marker);
        const local = this.declare(binding.name, hir.type, { isSecret: isPart && isHidden });
        lets.push(this.let(local, hir, span));
      };
      const plus = (local: Local): Hir => {
        const one: Hir = { kind: "int", value: 1n, type: intType, span };
        const step: Hir = { kind: "math", op: "+", left: this.take(readLocal(local, span)), right: one, isProved: true, type: intType, span };
        return { kind: "assign", place: readLocal(local, span), value: step, type: unitType, span };
      };
      const less = (local: Local, end: Local): Hir => ({ kind: "compare", op: "<", left: this.take(readLocal(local, span)), right: this.take(readLocal(end, span)), type: boolType, span });
      if (cells) {
        const { across, down, wide } = cells;
        // A row after a row, so that nothing is asked of a cell but whether the row is over.
        bind(first, () => this.take(readLocal(across, span)), false);
        bind(second, () => this.take(readLocal(down, span)), false);
        bind(third, itemAt, true);
        const cell = this.nextLabel(loop, blockOf([...lets, this.block(stmt.body, span)], undefined, span));
        const isOver = this.newLabel(unitType);
        const step: Hir = { kind: "if", cond: less(across, wide), then: blockOf([cell, plus(across), plus(at)], undefined, span), else: leave(isOver, undefined, span), type: unitType, span };
        const row: Hir = { kind: "loop", body: { kind: "block", body: [step], type: unitType, span }, type: neverType, span };
        const round = blockOf([this.let(across, zero(), span), { kind: "label", label: isOver, body: row, type: unitType, span }, plus(down)], undefined, span);
        return [{ kind: "if", cond: less(at, size), then: round, else: leave(loop.end, undefined, span), type: unitType, span }];
      }
      if (second) bind(first, () => (hasKeys ? call("_key_at", [position()]) : position()), hasKeys);
      bind(item, itemAt, true);
      const body = this.nextLabel(loop, blockOf([...lets, this.block(stmt.body, span)], undefined, span));
      const round = blockOf([body, plus(at)], undefined, span);
      return [{ kind: "if", cond: less(at, size), then: round, else: leave(loop.end, undefined, span), type: unitType, span }];
    });
    return { kind: "block", body: [...early, loop], type: unitType, span };
  }

  // `for tone in COLORS` in a shader.
  private spelledLoop(stmt: ast.StmtOf<"for">, place: Hir, items: Hir[], marked: Span | "" | undefined): Hir {
    const { bindings, span } = stmt;
    const [first, second] = bindings;
    const item = second ?? first;
    const marker = (first?.marker ?? second?.marker)?.span ?? marked;
    if (marker) fail("E1101", marker, "the items of a constant are only read: no marker is needed here");
    if (item?.parts) fail("E2101", item.name.span, "a shader has no tuples: keep a struct in the list, or two lists");
    const at = this.hidden("at", intType, span);
    const position = (): Hir => this.take(readLocal(at, span));
    const whole = (value: number): Hir => ({ kind: "int", value: BigInt(value), type: intType, span });
    const loop = this.loop(span, (loop) => {
      const lets: Hir[] = [];
      const index = second && this.loopLocal(first, intType);
      if (index) lets.push(this.let(index, position(), span));
      if (item && item.name.name !== "_") {
        const value = this.spelledAt(place, items, position(), span);
        lets.push(this.let(this.declare(item.name, value.type), value, span));
      }
      const body = this.nextLabel(loop, blockOf([...lets, this.block(stmt.body, span)], undefined, span));
      const isMore: Hir = { kind: "compare", op: "<", left: position(), right: whole(items.length), type: boolType, span };
      const step: Hir = { kind: "math", op: "+", left: position(), right: whole(1), isProved: true, type: intType, span };
      const next: Hir = { kind: "assign", place: readLocal(at, span), value: step, type: unitType, span };
      return [{ kind: "if", cond: isMore, then: blockOf([body, next], undefined, span), else: leave(loop.end, undefined, span), type: unitType, span }];
    });
    return { kind: "block", body: [this.let(at, whole(0), span), loop], type: unitType, span };
  }

  // `for (name, age) in people`: the item stays where it is, and every name is one part of it.
  private takeApart(binding: ast.Binding, item: Hir, isMut: boolean, isHidden: boolean): Hir[] {
    const { name: whole, parts = [] } = binding;
    const kept = this.hidden("item", item.type, whole.span);
    const types = this.partTypes(binding, item.type);
    const lets = [this.let(kept, item, whole.span)];
    for (const [at, name] of parts.entries()) {
      if (name.name === "_") continue;
      const part = this.settleItem(this.borrow(this.partOf(kept, at, types[at] ?? unitType, name.span), isMut), undefined);
      lets.push(this.let(this.declare(name, part.type, { isSecret: isHidden }), part, name.span));
    }
    return lets;
  }

  private partTypes({ name, parts = [] }: ast.Binding, item: Type): Type[] {
    let type = item;
    while (type.kind === "ref") type = type.to;
    if (type.kind === "error") failQuietly();
    if (type.kind !== "tuple") fail("E2101", name.span, `\`${name.name}\` takes a tuple apart, but every item here is \`${showType(type)}\``);
    if (type.items.length !== parts.length) {
      fail("E2101", name.span, `wrong number of names for \`${showType(type)}\`: expected ${type.items.length}, found ${parts.length}`);
    }
    return type.items;
  }

  private settleItem(item: Hir, marker: ast.Marker | undefined): Hir {
    return marker?.name === "ref" || (item.type.kind === "ref" && item.type.isMut) ? item : this.settle(item);
  }

  private ownLoop(stmt: ast.StmtOf<"for">, place: Hir): Hir {
    const { span } = stmt;
    const receiver = { hir: this.take(place), mark: "own" };
    return this.pullLoop(stmt, this.callMethod({ name: "_drain", isSafe: false, receiver, args: [], span }, span));
  }

  // Takes values from `next` until there are none.
  private pullLoop(stmt: ast.StmtOf<"for">, source: Hir): Hir {
    const { bindings, span } = stmt;
    const [first, second] = bindings;
    const iterator = this.keeper("iterator", source, span);
    const isHidden = isSecret(source);
    const count = this.hidden("at", intType, span);
    const early = [this.let(iterator, source, span)];
    const pull = this.callMethod({ name: "_next", isSafe: false, receiver: { hir: readLocal(iterator, span) }, args: [], span }, span);
    const [item] = pull.type.kind === "adt" && isOption(pull.type) ? pull.type.args : [];
    if (!item) fail("E2101", span, `the \`next\` of \`${showType(source.type)}\` must return an option`);
    const isPair = isAdt(source.type, "map_drain") && item.kind === "tuple";
    if (second && !isPair) early.push(this.let(count, { kind: "int", value: 0n, type: intType, span }, span));
    const loop = this.loop(span, (loop) => {
      const bound = this.hidden("item", item, span);
      const lets: Hir[] = [];
      if (second && isPair && item.kind === "tuple") {
        const locals = [first, second].map((binding, at) => this.loopLocal(binding, item.items[at] ?? unitType, { isSecret: isHidden }));
        lets.push({ kind: "unpack", locals, value: this.take(readLocal(bound, span)), type: unitType, span });
      } else {
        if (second) {
          const position = this.take(readLocal(count, span));
          const index = this.loopLocal(first, intType);
          if (index) lets.push(this.let(index, position, span));
          const one: Hir = { kind: "int", value: 1n, type: intType, span };
          const step: Hir = { kind: "math", op: "+", left: position, right: one, isProved: true, type: intType, span };
          lets.push({ kind: "assign", place: readLocal(count, span), value: step, type: unitType, span });
        }
        const last = second ?? first;
        if (last?.parts && item.kind === "tuple") {
          const types = this.partTypes(last, item);
          const locals = last.parts.map((name, at) => this.loopLocal({ name }, types[at] ?? unitType, { isSecret: isHidden }));
          lets.push({ kind: "unpack", locals, value: this.take(readLocal(bound, span)), type: unitType, span });
        } else if (last?.parts) {
          lets.push(...this.takeApart(last, this.take(readLocal(bound, span)), false, isHidden));
        } else {
          const local = this.loopLocal(last, item, { isSecret: isHidden });
          if (local) lets.push(this.let(local, this.take(readLocal(bound, span)), span));
        }
      }
      const body = this.nextLabel(loop, blockOf([...lets, this.block(stmt.body, span)], undefined, span));
      const mode = this.solver.isCopy(item) ? "copy" : "own";
      const pattern = { kind: "bind" as const, local: bound, mode: mode as "copy" | "own", type: item, span };
      return [
        {
          kind: "match",
          subject: pull,
          isOwn: true,
          arms: [
            { pattern: { kind: "variant", variant: 0, fields: [pattern], type: pull.type, span }, body, span },
            { pattern: { kind: "any", type: pull.type, span }, body: leave(loop.end, undefined, span), span },
          ],
          type: unitType,
          span,
        },
      ];
    });
    return { kind: "block", body: [...early, loop], type: unitType, span };
  }

  finish(value: Hir, span: Span): Hir {
    const { owner } = this;
    const whole: Hir = owner.isSafe ? { kind: "make", variant: 0, fields: [value], type: owner.ret, span } : value;
    return { kind: "ret", value: whole, type: neverType, span };
  }

  // A line with `break`, `next`, `ret` or `fail`, also after `or`.
  leaving({ word, value, span }: ast.ExprOf<"leave">): Hir {
    if (word === "break" || word === "next") {
      const loop = this.loops.at(-1);
      if (!loop) fail("E1101", span, `\`${word}\` outside of a loop${this.deferDepth > 0 ? ": `defer` cannot be left to the loop" : ""}`);
      return leave(word === "break" ? loop.end : loop.next, undefined, span);
    }
    if (this.owner.isValue) fail("E1101", span, `\`${word}\` has nothing to leave here: ${this.owner.name === "lambda" ? "the lambda" : this.owner.name} is one value; give a value after \`or\``);
    if (word === "fail" && value) return this.failStmt({ kind: "fail", value, span });
    return this.ret({ kind: "ret", values: value ? [value] : [], span });
  }

  private ret(stmt: ast.StmtOf<"ret">): Hir {
    const { values, span } = stmt;
    const { owner } = this;
    if (this.deferDepth > 0) fail("E1101", span, "`ret` is not allowed in `defer`");
    if (owner.ret.kind === "never") fail("E2101", span, `\`${owner.name}\` is declared \`-> never\`, so it has no \`ret\`: it stops the program or calls what does`);
    if (owner.answers) return this.answer(stmt);
    if (owner.end) {
      if (values[0]) fail("E2101", values[0].span, `\`ret\` in \`${owner.name}\` only ends that and takes no value`);
      return leave(owner.end, undefined, span);
    }
    const finish = (value: Hir): Hir => this.finish(value, span);
    if (owner.gives && values[0]) fail("E2101", values[0].span, `\`${owner.name}\` gives its values out with \`yield\`, so \`ret\` only ends it and takes no value`);
    const [pair] = values;
    if (pair?.kind === "seq" && pair.head.kind === "int") fail("E1101", pair.span, "`ret` with a response body only goes in a `server` route");
    const [first, ...more] = values;
    if (!first) {
      owner.isOpen = false;
      if (owner.isMain) return finish({ kind: "int", value: 0n, type: intType, span });
      if (owner.ok !== unitType) fail("E2101", span, `\`${owner.name}\` returns \`${showType(owner.ok)}\`: \`ret\` needs a value`);
      return finish(unitAt(span));
    }
    if (owner.isMain) {
      const code = this.value(first, intType, "the exit code in `main`");
      const known = intervalOf(code);
      if (known && (known.max < 0n || known.min > exitMax)) {
        fail("E2101", first.span, `an exit code is from 0 to ${exitMax}, but this is ${known.min}`);
      }
      return finish(code);
    }
    const what = `the result of \`${owner.name}\``;
    const expr: ast.Expr = more.length > 0 ? { kind: "tuple", items: values, span } : first;
    if (owner.isOpen) {
      const value = this.settle(this.expr(expr));
      if (value.type.kind === "never" || value.type.kind === "error") return value;
      owner.isOpen = false;
      owner.ok = value.type;
      owner.ret = value.type;
      return finish(value);
    }
    if (owner.ok === unitType) {
      const extra = this.expr(first);
      if (extra.type === unitType) return blockOf([extra, finish(unitAt(span))], undefined, span);
      if (extra.type.kind === "never" || extra.type.kind === "error") return extra;
      fail("E2101", first.span, `\`${owner.name}\` returns nothing: \`ret\` takes no value`);
    }
    const value = this.value(expr, owner.ok, what, owner.limit);
    if (value.type.kind === "never") return value;
    // `ret err x` in a function that is not `:safe`.
    if (this.undos.length === 0 || owner.isSafe || !isResult(owner.ret)) return finish(value);
    const [ok = unitType] = owner.ret.args;
    const good = this.splitFail(value, (error) => this.leaveWith(error ?? this.missingError(span), span), ok, span);
    return finish({ kind: "make", variant: 0, fields: [good], type: owner.ret, span });
  }

  // `yield n` is `if _yield (some n)` with `ret` below: the answer says that nobody is going to ask any more.
  private giveOut({ values, span }: ast.StmtOf<"yield">): Hir {
    const { gives, name } = this.owner;
    if (this.deferDepth > 0) fail("E1101", span, "`yield` is not allowed in `defer`");
    if (!gives) {
      if (this.owner.isMain || this.owner.isTest || !this.fn) fail("E1101", span, `\`yield\` goes in a function whose result is a \`gen<…>\`, and not in ${name === "lambda" ? "a lambda" : `\`${name}\``}`);
      if (name !== this.fn.name) fail("E1101", span, `\`yield\` belongs to the function itself, and this is ${name === "lambda" ? "a lambda" : `\`${name}\``} inside of it`);
      const [first] = values;
      const known = first && values.length === 1 ? this.quietly(() => this.settle(this.expr(first)).type) : undefined;
      fail("E2101", span, `\`yield\` gives values out one by one, so the result of \`${name}\` is a \`gen\`: \`-> gen<${known ? showType(known) : "int"}>\``);
    }
    const [first, ...more] = values;
    if (!first) failQuietly();
    const expr: ast.Expr = more.length > 0 ? { kind: "tuple", items: values, span } : first;
    const value = this.value(expr, gives, "the value of `yield`");
    if (value.type.kind === "never" || value.type.kind === "error") return value;
    const some: Hir = { kind: "make", variant: 0, fields: [value], type: this.program.langType("option", gives), span };
    return this.leaveIf(this.callHook("_yield", [gives], [some], span), span);
  }

  private leaveIf(cond: Hir, span: Span): Hir {
    return { kind: "if", cond, then: this.finish(unitAt(span), span), type: unitType, span };
  }

  // A function with `yield` does nothing until somebody asks for the first value.
  generator(stmts: ast.Stmt[], locals: Local[], span: Span): Body {
    const start = this.leaveIf(this.callHook("_gen_start", [], [], span), span);
    const body = this.checkBody(stmts, locals, span);
    return { ...body, value: blockOf([start], body.value, span) };
  }

  private failStmt(stmt: ast.StmtOf<"fail">): Hir {
    const { span } = stmt;
    const { owner } = this;
    if (this.deferDepth > 0) fail("E1101", span, "`fail` is not allowed in `defer`");
    if (!owner.isSafe && !owner.isMain) fail("E1101", span, `\`fail\` works inside \`fn:safe\`, but \`${owner.name}\` is not declared as \`fn:safe\``);
    const errorType = this.program.langType("error");
    const hir = this.expr(stmt.value);
    const place = this.strip(hir);
    const error =
      place.type === errorType || !isAdt(place.type, "str")
        ? this.fit(hir, errorType, "fail")
        : this.callHook("_custom", [], [this.fit(hir, place.type, "fail")], span);
    return owner.isMain ? this.endMain(error, span) : this.leaveWith(error, span);
  }

  // The value of a constant is computed once and repeated where it is used.
  constValue(value: Const): Hir {
    if (value.value === "failed") failQuietly();
    if (value.value === "busy") fail("E2001", value.span, `constant \`${value.name}\` depends on itself`);
    if (value.value) return value.value;
    value.value = "busy";
    const { decl } = value;
    const read = (): Hir | undefined => {
      const inner = checkerOf(this.program, value.module, `the constant \`${value.name}\``);
      inner.buildDepth = 1;
      const stmts = inner.statement(decl);
      const last = stmts.pop();
      if (last?.kind !== "let" || !last.init) return undefined;
      const { known } = last.local;
      if (known?.kind === "static") return derefOf(known);
      return known ?? this.program.evaluate(blockOf(stmts, last.init, value.span), value.module);
    };
    const found = this.program.settled(() => this.program.attempt(read));
    value.value = found ?? "failed";
    if (!found) failQuietly();
    return found;
  }

  defaultOf(value: ast.Expr, type: Type, limit: Limit | undefined, owner: Module, what: string): Hir {
    const { defaults } = this.program;
    const state = defaults.get(value);
    if (state === "failed") failQuietly();
    if (state === "busy") fail("E2001", value.span, "the default value depends on itself");
    defaults.set(value, "busy");
    try {
      const hir = checkerOf(this.program, owner, what).value(value, type, what, limit);
      defaults.delete(value);
      return hir;
    } catch (error) {
      defaults.set(value, "failed");
      throw error;
    }
  }

  // In a component a variable that nobody reads is most likely an element that was not understood.
  private failElement({ name, span }: Local, near: string): never {
    if (name === near) fail("E7001", span, `\`${name}\` is a variable here: elements stand in the tree itself, not in the code of a handler, a lambda or a canvas`);
    fail("E7001", span, `there is no element \`${name}\`; did you mean \`${near}\`? If it is a variable, it is never read`);
  }

  warnUnread(): void {
    const callees = this.callees();
    for (const local of this.declared) {
      const def = this.module.scope.get(local.name);
      if (local.isRead || (def?.kind === "const" && def.const.isRead && def.span === local.span)) continue;
      const element = this.fn?.decl?.isUi ? elementLike(local.name) : undefined;
      if (element) {
        this.program.attempt(() => this.failElement(local, element));
        continue;
      }
      const habit = this.meant.get(local) ?? (this.module.isStd || !isAction(local.name) ? undefined : statementAdvice(local.name));
      if (habit) {
        this.program.attempt(() => fail("E1101", local.span, habit));
        continue;
      }
      const near = callees.includes(local.name) ? undefined : closestName(local.name, callees);
      const there = this.module.isStd ? undefined : this.program.names.elsewhere(this.module, local.name, "fn");
      const advice = there ? `the function of the module is called \`${there}\`` : near ? `did you mean to call \`${near}\`?` : "remove it or start its name with `_`";
      const message = `variable \`${local.name}\` is never read: ${advice}`;
      const { program, module } = this;
      (module.isStd ? program.stdWarnings : program.warnings).push({ code: "W2001", span: local.span, message });
    }
  }

  // `test "damage" hp(int)<0..100>`: the library makes the values, others each time.
  // What the last expression of a `bench` gives has to be made, or the optimizer takes the work away.
  private keepValue(body: Hir): void {
    const last = body.kind === "block" ? body.body.at(-1) : undefined;
    if (body.kind !== "block" || !last || ["unit", "never", "error"].includes(last.type.kind)) return;
    const lent = this.borrow(last, false);
    if (lent.type.kind !== "ref") return;
    body.body[body.body.length - 1] = this.callIn("std/core/_bench", "_bench_keep", [lent.type.to], [lent], last.span);
  }

  checkTries({ params, body, span, isBench, isInstant }: ast.TestDecl): Body {
    const lets = params.map((param, at) => this.tried(param, at, params.length));
    const { value, ...rest } = this.checkBody(body, [], span);
    if (isBench) this.keepValue(value);
    if (lets.length === 0 && !isInstant) return { ...rest, value };
    // While a smaller example is looked for, some values are only a step on the way.
    const run: Hir = { kind: "if", cond: this.callIn("std/core/_tries", isInstant ? "_try_ready_instant" : "_try_ready", [], [], span), then: blockOf([], value, span), type: unitType, span };
    return { ...rest, value: blockOf(lets, run, span) };
  }

  private tried(param: ast.Param, at: number, of: number): Hir {
    const { name, constraint, markers, span } = param;
    const [marker] = markers;
    if (marker) fail("E1101", marker.span, `a value that a test makes has no markers, but this is \`:${marker.name}\``);
    if (param.default) fail("E1101", param.default.span, `the test makes the value itself, so only a bound is given: \`${name.name}(int)<0..100>\``);
    const type = this.program.names.type(param.type, this.types);
    const limit = this.program.readLimit(constraint, new Set(), type, this.module, name.span);
    const value = this.triedValue(type, limit, name.name, at, of, span);
    const local = this.declare(name, type, { ...(limit && { limit }), isFixed: true });
    if (!name.name.startsWith("_")) this.declared.push(local);
    return this.let(local, value, span);
  }

  private triedValue(type: Type, limit: Limit | undefined, name: string, at: number, of: number, span: Span): Hir {
    const str = this.program.langType("str");
    const text = (value: string): Hir => this.borrow({ kind: "str", text: value, type: str, span }, false);
    const whole = (value: number): Hir => ({ kind: "int", value: BigInt(value), type: intType, span });
    const make = (kind: string, types: Type[], more: Hir[], path = "_tries"): Hir => this.callIn(`std/core/${path}`, `_try_${kind}`, types, [whole(at), whole(of), text(name), ...more], span);
    if (type.kind === "int") {
      const { min, max } = intRange(type);
      const ends = [limit?.min ?? min, limit?.max ?? max].map((value): Hir => ({ kind: "int", value: unitsOf(value), type, span }));
      return make("int", [type], ends);
    }
    if (type.kind === "float") {
      // Far enough from the largest number for a sum not to be infinity.
      const most = type.bits === 32 ? 1e30 : 1e300;
      const ends = [limit?.min ?? -most, limit?.max ?? most].map((value): Hir => ({ kind: "float", value: Number(value), type, span }));
      return make("float", [type], ends);
    }
    if (isExact(type)) {
      const kind = isFx(type) ? "fx" : "decimal";
      const ends = ([["low", limit?.min], ["high", limit?.max]] as const).map(([name, end]) =>
        typeof end === "object" ? exactAt(end, type, span) : this.callIn(`std/core/_${kind}_tried`, `_try_${kind}_${name}`, [], [], span),
      );
      return make(kind, [], ends, `_${kind}_tried`);
    }
    const lengths = (): Hir[] => [whole(Number(limit?.min ?? 0)), whole(Number(limit?.max ?? -1))];
    if (isAdt(type, "str")) {
      if (limit?.values) return make("word", [], [text(limit.values.join(" "))]);
      return limit ? make("sized", [], lengths()) : make("str", [], []);
    }
    if (type.kind === "error") failQuietly();
    const wrong = whyNotMade(type, this.module, (key) => this.program.solver.has(key, "hash") && this.program.solver.has(key, "eq"));
    if (wrong) fail("E2101", span, wrong);
    return limit ? make("items", [type], lengths()) : make("value", [type], []);
  }

  checkBody(stmts: ast.Stmt[], params: Local[], span: Span): Body {
    const body = this.body(stmts, this.owner.isMain ? unitType : this.owner.ret, span);
    this.warnUnread();
    const { fn } = this;
    const value = fn?.markers.has("profile") ? this.profiled(body, { name: nameOf(fn), isFn: true, span: fn.span }) : body;
    return { params, value, frame: this.frame };
  }
}

export function checkerOf(program: Program, module: Module, name: string): Checker {
  const owner: Owner = { name, ok: unitType, ret: unitType, isSafe: false, isMain: false, isValue: true };
  return new Checker(program, module, { module, params: new Map<string, TypeParam>() }, owner);
}

// The caller leaves the value out and does not see it, so it may not depend on when the call is made.
function checkDefault(program: Program, module: Module, value: ast.Expr, { name, type, limit }: ParamDef): void {
  const what = `the default of parameter \`${name}\``;
  const hir = checkerOf(program, module, what).value(value, type, what, limit);
  program.defaultValues.push({ module, value: hir });
  // A function is no value that a program can keep ready, and with a type parameter it is not known yet what to compute.
  const isConstant = isKnown(hir) || type.kind === "fn" || isGeneric(type) || module.isStd;
  if (!isConstant) program.evaluate(hir, module);
}

// The defaults of the fields, whether or not anything leaves these fields out.
export function checkFields(program: Program, adt: Adt): void {
  for (const { fields } of adt.variants) {
    for (const { name, type, limit, default: value } of fields) {
      const what = `the default of field \`${name}\``;
      if (!value) continue;
      const hir = program.attempt(() => checkerOf(program, adt.module, what).value(value, type, what, limit));
      if (hir) program.defaultValues.push({ module: adt.module, value: hir });
    }
  }
}

export function checkFn(program: Program, fn: Fn): void {
  const { decl } = fn;
  if (!decl || fn.state) return;
  fn.state = "busy";
  const before = program.diags.length;
  program.settled(() => readFn(program, fn, decl));
  fn.state = program.diags.length > before ? "failed" : "done";
}

function readFn(program: Program, fn: Fn, decl: ast.FnDecl): void {
  const { module, owner } = fn;
  const params = new Map(fn.typeParams.map((param): [string, TypeParam] => [param.name, param]));
  const self = owner?.kind === "impl" ? owner.impl.self : owner?.kind === "trait" ? paramOf(owner.trait.self) : undefined;
  const gives = fn.isGen && isAdt(fn.ok, "gen") ? fn.ok.args[0] : undefined;
  const checker = new Checker(
    program,
    module,
    { module, params, ...(self && { self }) },
    gives
      ? { name: fn.name, ok: unitType, ret: unitType, isSafe: false, isMain: false, gives }
      : { name: fn.name, ok: fn.ok, ret: fn.ret, isSafe: fn.isSafe, isMain: false, ...(fn.retLimit && { limit: fn.retLimit }) },
    fn,
  );
  if (gives && fn.markers.has("profile")) program.attempt(() => fail("E1101", fn.span, `\`:profile\` measures one call, and \`${fn.name}\` works bit by bit after it: put \`profile "…"\` around the loop that asks for the values`));
  if (gives && fn.markers.has("inline") && !module.isStd) {
    program.attempt(() => fail("E1101", fn.span, `\`${fn.name}\` works bit by bit after the call, so it cannot be copied into the place of the call: take \`:inline\` off`));
  }
  if (gives && fn.isSafe) {
    program.attempt(() => fail("E1101", fn.span, `\`${fn.name}\` gives its values out later, when the call is over, so it cannot be \`:safe\`: give the errors out too, \`-> gen<result<${showType(gives)}, Error>>\``));
  }
  const locals = fn.params.map((param) =>
    checker.declare({ name: param.name, span: param.span }, param.passed, { ...(param.limit && { limit: param.limit }), isShadow: true }),
  );
  for (const param of fn.params) {
    const value = param.default;
    if (value) program.attempt(() => checkDefault(program, module, value, param));
  }
  if (fn.markers.has("shader") && !module.isStd) Object.assign(checker.owner, { isUncounted: true });
  if (decl.isUi) checker.startTree();
  const body = program.attempt(() => (gives ? checker.generator(decl.body, locals, fn.span) : checker.checkBody(decl.body, locals, fn.span)));
  // What the library has for shaders is known to compiler/src/shader; its body only says that it is not for the processor.
  if (body) fn[fn.markers.has("shader") && !module.isStd ? "shader" : "body"] = body;
}

export function checkMain(program: Program, module: Module): Body | undefined {
  const { main, mainSpan } = module.ast;
  const span = mainSpan ?? main[0]?.span ?? { file: module.file, line: 1, col: 1, len: 1 };
  const owner: Owner = { name: "main", ok: intType, ret: intType, isSafe: false, isMain: true };
  const checker = (): Checker => new Checker(program, module, { module, params: new Map<string, TypeParam>() }, { ...owner });
  return program.settled(() => program.attempt(() => checker().checkBody(main, [], span)));
}

export function checkTest(program: Program, module: Module, test: ast.TestDecl): Body | undefined {
  return program.settled(() => {
    const checker = checkerOf(program, module, `test \`${test.title}\``);
    Object.assign(checker.owner, { isTest: true, isValue: false, isUncounted: true });
    return program.attempt(() => checker.checkTries(test));
  });
}

// `World.update` for a function in `impl World`, `Shape.describe` for one that has its body in the contract.
function nameOf({ name, owner }: Fn): string {
  if (owner?.kind === "trait") return `${owner.trait.name}.${name}`;
  return owner?.kind === "impl" ? `${showType(owner.impl.self)}.${name}` : name;
}

function isKnown(hir: Hir): boolean {
  return ["int", "float", "bool", "str", "static"].includes(hir.kind);
}

function derefOf(hir: Hir): Hir {
  return hir.type.kind === "ref" ? { kind: "deref", base: hir, type: hir.type.to, span: hir.span } : hir;
}

// The range in `(0..9).reverse` and `(0..9) reverse`.
function reversedRange(expr: ast.Expr): ast.ExprOf<"range"> | undefined {
  const isWord = (one: ast.Expr | undefined): boolean => one?.kind === "name" && one.name === "reverse";
  if (expr.kind === "field" && expr.name.name === "reverse" && expr.base.kind === "range") return expr.base;
  if (expr.kind !== "seq" || expr.head.kind !== "range" || expr.args.length !== 1) return undefined;
  return isWord(expr.args[0]?.value) && !expr.args[0]?.tag ? expr.head : undefined;
}

// `shop.hero`: names all the way.
const isPath = (expr: ast.Expr): boolean => expr.kind === "name" || (expr.kind === "field" && isPath(expr.base));

// Whether the statements may change the variable: `i = …`, `i:mut`, `capture [i:mut]`. A method that changes it is
// found out later, by `expectMutable`.
function writes(node: unknown, name: string): boolean {
  if (typeof node !== "object" || node === null) return false;
  if (Array.isArray(node)) return node.some((part) => writes(part, name));
  const part = node as { kind?: string; target?: unknown; base?: unknown; markers?: ast.Marker[]; name?: ast.Ident; marker?: ast.Marker };
  const isName = (one: unknown): boolean => {
    const expr = one as { kind?: string; name?: unknown } | undefined;
    return expr?.kind === "name" && expr.name === name;
  };
  if (part.kind === "assign" && isName(part.target)) return true;
  if (part.kind === "marked" && isName(part.base) && part.markers?.some((marker) => marker.name === "mut")) return true;
  if (part.marker?.name === "mut" && part.name?.name === name) return true;
  return Object.entries(part).some(([key, value]) => key !== "span" && writes(value, name));
}
