import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Fn, Module } from "../sema/defs.ts";
import type { Frame, Hir, Local } from "../sema/hir.ts";
import { adtOf, boolType, floatOf, floatType, intType, neverType, unitType, type Type } from "../sema/types.ts";
import type { Bound } from "./calls.ts";
import { blockOf, leave, readLocal, type Loop } from "./cx.ts";
import { Servers } from "./server.ts";

// The loop of a window: `frame` is the loop, and all `on` and `fixed_step` above it in the same block, up to the
// `frame` before it, are its parts. The hooks are in std/gpu.synd and start with `_gpu_`.

const library = "std/gpu";

type Given = "x" | "y" | "width" | "height" | "text" | "key";
type WindowEvent = {
  // The number in std/os/window_win64.synd.
  kind: number;
  shape: string;
  // What the first word chooses among.
  choice?: "key" | "button";
  given: Given[];
};

const windowEvents: Readonly<Record<string, WindowEvent>> = {
  key_press: { kind: 1, shape: '`on key_press "Escape"` or `on key_press key`', choice: "key", given: [] },
  key_repeat: { kind: 2, shape: '`on key_repeat "Left"` or `on key_repeat key`', choice: "key", given: [] },
  key_release: { kind: 3, shape: '`on key_release "Space"` or `on key_release key`', choice: "key", given: [] },
  mouse_click: { kind: 4, shape: "on mouse_click left x y", choice: "button", given: ["x", "y"] },
  mouse_release: { kind: 5, shape: "on mouse_release left x y", choice: "button", given: ["x", "y"] },
  mouse_move: { kind: 6, shape: "on mouse_move x y", given: ["x", "y"] },
  mouse_wheel: { kind: 7, shape: "on mouse_wheel dy", given: ["y"] },
  text_input: { kind: 8, shape: "on text_input text", given: ["text"] },
  resize: { kind: 9, shape: "on resize w h", given: ["width", "height"] },
  close: { kind: 10, shape: "on close", given: [] },
};
const anyCode = -1n;
// They read or write files on the spot; other functions that wait are marked with `:cut`.
const slowCalls = new Set(["read_file", "read_bytes", "write_file", "write_bytes", "save", "_save_synx", "_save_json", "load_texture"]);
const f32Type = floatOf(32);

// Parameters of std/gpu that take a name from a list, the list in std/gpu.synd, `A=65 B=66 …`, and what a message calls it.
const namedInputs = {
  key: { list: "_GPU_KEYS", what: "key" },
  button: { list: "_GPU_BUTTONS", what: "mouse button" },
  align: { list: "_GPU_ALIGNS", what: "align" },
  anchor: { list: "_GPU_ANCHORS", what: "anchor" },
} as const;
type Named = keyof typeof namedInputs;
const isNamed = (name: string): name is Named => Object.hasOwn(namedInputs, name);

type On = ast.StmtOf<"on">;
// All that one loop consists of. `errors` is `on gpu.error err`.
export type GameLoop = { kind: "game"; frame: ast.StmtOf<"frame">; steps: ast.StmtOf<"fixed_step">[]; events: On[]; errors?: On; span: Span };

// The word after `on` when it is not an event of some value.
function eventWord({ event }: On): ast.Ident | undefined {
  const head = event.kind === "seq" ? event.head : event;
  return head.kind === "name" ? { name: head.name, span: head.span } : undefined;
}

export abstract class Frames extends Servers {
  // The function in whose `frame` or `fixed_step` we are; a task in there has a frame of its own.
  protected timedIn: Frame | undefined;
  // The part of the loop that draws nothing, `on` or `fixed_step`, and the function that it stands in.
  protected loopPart: { name: string; frame: Frame } | undefined;

  // Puts every loop together; a block without them stays as it is.
  protected gather(stmts: ast.Stmt[]): (ast.Stmt | GameLoop)[] {
    const last = stmts.findLastIndex(({ kind }) => kind === "frame");
    if (last < 0) return stmts;
    const made: (ast.Stmt | GameLoop)[] = [];
    let parts: ast.Stmt[] = [];
    stmts.forEach((stmt, at) => {
      if (stmt.kind === "frame") {
        made.push(this.loopOf(stmt, parts));
        parts = [];
      } else if (at < last && (stmt.kind === "fixed_step" || (stmt.kind === "on" && (eventWord(stmt) || this.isErrorOf(stmt))))) parts.push(stmt);
      else made.push(stmt);
    });
    return made;
  }

  private loopOf(frame: ast.StmtOf<"frame">, parts: ast.Stmt[]): GameLoop {
    const steps = parts.filter((part) => part.kind === "fixed_step");
    const heard = parts.filter((part) => part.kind === "on");
    const events = heard.filter((on) => eventWord(on));
    const [errors, extra] = heard.filter((on) => !eventWord(on));
    if (extra) this.program.attempt(() => fail("E7001", extra.span, `one frame has one \`on gpu.error\`: the first one is on line ${errors?.span.line}`));
    return { kind: "game", frame, steps, events, ...(errors && { errors }), span: frame.span };
  }

  // `on gpu.error err`: the event of the module itself.
  private isErrorOf({ event }: On): boolean {
    if (event.kind !== "field" || event.name.name !== "error" || event.base.kind !== "name") return false;
    const def = this.lookup(event.base.name) ? undefined : this.program.names.find(this.module, event.base.name);
    return def?.kind === "module" && def.module.path === library;
  }

  // A part of the loop that has no `frame` below it.
  protected rejectLoose(stmt: On | ast.StmtOf<"fixed_step">): void {
    let name = "fixed_step";
    let advice = "";
    if (stmt.kind === "on") {
      const word = eventWord(stmt);
      if (word) this.eventOf(word);
      else if (!this.isErrorOf(stmt)) return;
      name = `on ${word?.name ?? "gpu.error"}`;
      if (!word) advice = "; for the whole program there is `gpu.on_error`";
    } else this.gpuModule(stmt.span, name);
    fail("E7001", stmt.span, `\`${name}\` is a part of the window loop: below it, in the same block, \`frame dt\` is needed${advice}`);
  }

  private eventOf(word: ast.Ident): WindowEvent {
    this.gpuModule(word.span, `the window event \`${word.name}\``);
    const event = Object.hasOwn(windowEvents, word.name) ? windowEvents[word.name] : undefined;
    if (event) return event;
    const near = closestName(word.name, Object.keys(windowEvents));
    fail("E7001", word.span, `a window has no event \`${word.name}\`${near ? `; did you mean \`${near}\`?` : `; there are: ${Object.keys(windowEvents).join(", ")}`}`);
  }

  private gpuModule(span: Span, what: string): Module {
    if (this.module.path === library) return this.module;
    const found = [...this.module.scope.values()].find((def) => def.kind === "module" && def.module.path === library);
    if (found?.kind !== "module") fail("E2001", span, `${what} is a part of std/gpu: add \`use std/gpu\` at the top of the file`);
    found.isUsed = true;
    return found.module;
  }

  private gpuType(gpu: Module, name: string): Type {
    const def = gpu.scope.get(name);
    if (def?.kind !== "adt") throw new Error(`frames: std/gpu has no ${name}`);
    return adtOf(def.adt, []);
  }

  protected gameStmt(game: GameLoop): Hir {
    const { span } = game;
    if (this.isBuildTime) fail("E4001", span, "there are no windows at build time: a `frame` cannot run here");
    const gpu = this.gpuModule(span, "frame");
    return this.scoped(() => {
      const run = this.hidden("run", this.gpuType(gpu, "_GpuLoop"), span);
      const start = [bind(run, this.gpuCall("loop_new", [yes(game.errors !== undefined, span)], span))];
      const clocks = game.steps.map((step) => {
        const clock = this.hidden("steps", this.gpuType(gpu, "_GpuSteps"), step.span);
        start.push(bind(clock, this.gpuCall("steps_new", [this.rateOf(step)], step.span)));
        return { step, clock };
      });
      const turn = this.hidden("turn", intType, span);
      const loop = this.round(span, undefined, (labels) => {
        const isTurn = (value: bigint): Hir => ({ kind: "compare", op: "==", left: this.take(readLocal(turn, span)), right: whole(value, span), type: boolType, span });
        const heard = [
          bind(turn, this.gpuCall("turn", [this.borrow(readLocal(run, span), true)], span)),
          when(isTurn(0n), leave(labels.end, undefined, span)),
          ...(this.hasUi ? [this.callHook("_ui_wake", [], [this.take(readLocal(turn, span))], span)] : []),
          ...this.hearing(game, run, labels),
        ];
        const seen = clocks.map(({ step, clock }) => this.steps(step, clock, run, labels));
        seen.push(this.timed(game.frame, this.gpuCall("loop_dt", [this.borrow(readLocal(run, span), false)], span), labels));
        return [...heard, when(isTurn(1n), blockOf(seen, undefined, span))];
      });
      return blockOf([...start, loop], undefined, span);
    });
  }

  // The interface hears everything first and passes on what it does not need.
  private get hasUi(): boolean {
    return this.program.modules.some((module) => module.isStd && module.path === "std/ui");
  }

  private rateOf({ rate }: ast.StmtOf<"fixed_step">): Hir {
    const value = this.settle(this.expr(rate, floatType));
    const known = value.kind === "int" || value.kind === "float" ? Number(value.value) : 1;
    if (!(known > 0)) fail("E7001", rate.span, "the rate of `fixed_step` is greater than zero: it is the number of steps per second");
    if (value.type.kind !== "int") return this.fit(value, floatType, "fixed_step");
    return this.gpuCall("rate", [this.fit(value, intType, "fixed_step")], rate.span);
  }

  // Everything that has happened since the last frame, in its own order; then failures of the card.
  private hearing({ events, errors, span }: GameLoop, run: Local, outer: Loop): Hir[] {
    const more = [this.borrow(readLocal(run, span), true)];
    const isMore = this.hasUi ? this.callHook("_ui_hear", [], more, span) : this.gpuCall("hear", more, span);
    const heard = this.round(span, isMore, () => events.flatMap((on) => this.program.attempt(() => this.eventArm(on, run, outer)) ?? []));
    if (!errors) return [heard];
    const failed = this.round(errors.span, this.gpuCall("has_error", [], span), () => [
      this.scoped(() => {
        const value = this.gpuCall("next_error", [], errors.span);
        const error = errors.name ? this.declare(errors.name, value.type) : this.hidden("error", value.type, errors.span);
        return blockOf([bind(error, value), this.inside(errors.body, outer, errors.span)], undefined, errors.span);
      }),
    ]);
    return [heard, failed];
  }

  private eventArm(on: On, run: Local, outer: Loop): Hir[] {
    const word = eventWord(on);
    if (!word) return [];
    const { span } = on;
    const event = this.eventOf(word);
    const words = [...(on.event.kind === "seq" ? on.event.args : []).map(({ value }) => value), ...(on.name ? [{ kind: "name", ...on.name } as const] : [])];
    const chosen = event.choice ? words.shift() : undefined;
    if (event.choice && !chosen) fail("E7001", span, `write it as: ${event.shape}`);
    const code = event.choice && chosen ? this.codeOf(event.choice, chosen) : anyCode;
    const names = words.map((one) => (one.kind === "name" ? { name: one.name, span: one.span } : undefined));
    if ((names.length > 0 || !event.choice) && names.length !== event.given.length) fail("E7001", span, `write it as: ${event.shape}`);
    const read = (): Hir => this.borrow(readLocal(run, span), false);
    const cond = this.gpuCall("event_is", [read(), whole(BigInt(event.kind), span), whole(code, span)], span);
    const body = this.scoped(() => {
      const given = names.flatMap((name, at) => {
        const what = event.given[at];
        return name && what ? [{ name, what }] : fail("E7001", words[at]?.span ?? span, `names go here: ${event.shape}`);
      });
      if (code === anyCode && chosen?.kind === "name" && event.choice === "key") given.push({ name: chosen, what: "key" });
      const lets = given.map(({ name, what }) => {
        const value = this.gpuCall(`event_${what}`, [read()], span);
        return bind(this.declare(name, value.type), value);
      });
      return blockOf([...lets, this.undrawn(`on ${word.name}`, () => this.inside(on.body, outer, span))], undefined, span);
    });
    return [when(cond, body)];
  }

  private undrawn<T>(name: string, build: () => T): T {
    const before = this.loopPart;
    this.loopPart = { name, frame: this.frame };
    try {
      return build();
    } finally {
      this.loopPart = before;
    }
  }

  // The number of a key or a button; below zero is any of them.
  private codeOf(choice: "key" | "button", word: ast.Expr): bigint {
    if (choice === "button") {
      if (word.kind !== "name") fail("E7001", word.span, "a mouse event is followed by a button: `on mouse_click left x y`");
      return word.name === "any" ? anyCode : this.inputCode("button", word.name, word.span);
    }
    if (word.kind === "name") return anyCode;
    const text = textOf(word);
    if (text === undefined) fail("E7001", word.span, 'a key is a name in quotes without interpolation, or a variable for it: `on key_press "Escape"`');
    return this.inputCode("key", text, word.span);
  }

  private inputCode(choice: Named, name: string, span: Span): bigint {
    const { list, what } = namedInputs[choice];
    const def = this.gpuModule(span, name).scope.get(list);
    const decl = def?.kind === "const" ? def.const.decl : undefined;
    const text = decl?.kind === "decl" && decl.init ? textOf(decl.init) : undefined;
    if (!text) throw new Error(`frames: no list of names for ${choice}`);
    const codes = new Map(text.split(" ").map((pair) => pair.split("=") as [string, string]));
    const code = codes.get(name);
    if (code !== undefined) return BigInt(code);
    const isSame = (known: string): boolean => known.toLowerCase() === name.toLowerCase();
    const near = [...codes.keys()].find(isSame) ?? closestName(name, [...codes.keys()]);
    const all = choice === "key" ? "key names are listed in docs/std-gpu.md" : `there are: ${[...codes.keys()].join(", ")}`;
    fail("E7001", span, `there is no ${what} \`${name}\`; ${near ? `did you mean \`${near}\`?` : all}`);
  }

  override checkInputNames(fn: Fn, bound: Bound[]): void {
    if (this.module.isStd) return;
    for (const { param, arg } of bound) {
      const text = arg && textOf(arg.value);
      if (text === undefined || !arg) continue;
      if (isNamed(param.name)) this.inputCode(param.name, text, arg.value.span);
    }
  }

  // The steps that this frame owes, one after another.
  private steps(step: ast.StmtOf<"fixed_step">, clock: Local, run: Local, outer: Loop): Hir {
    const { span } = step;
    const own = (isMut: boolean): Hir => this.borrow(readLocal(clock, span), isMut);
    const add = this.gpuCall("steps_add", [own(true), this.borrow(readLocal(run, span), false)], span);
    const each = this.round(span, this.gpuCall("step", [own(true)], span), () => [
      this.undrawn("fixed_step", () => this.timed(step, this.gpuCall("steps_dt", [own(false)], span), outer)),
    ]);
    return blockOf([add, each], undefined, span);
  }

  private timed({ name, body, span }: { name: ast.Ident; body: ast.Stmt[]; span: Span }, value: Hir, outer: Loop): Hir {
    const before = this.timedIn;
    this.timedIn = this.frame;
    try {
      return this.scoped(() => blockOf([bind(this.declare(name, f32Type), value), this.inside(body, outer, span)], undefined, span));
    } finally {
      this.timedIn = before;
    }
  }

  override checkSlow(fn: Fn, name: string, span: Span): void {
    if (this.timedIn !== this.frame || !fn.module.isStd) return;
    const isSlow = fn.module.path === library ? slowCalls.has(fn.name) : (fn.markers.has("cut") && fn.name !== "exit") || slowCalls.has(fn.name);
    if (!isSlow) return;
    const message = `\`${name}\` in a frame holds up the picture until it finishes: move it into a \`task\` or before the loop`;
    this.program.warnings.push({ code: "W7001", span, message });
  }

  // A block of the loop: `next` ends the block and `break` the whole loop.
  private inside(body: ast.Stmt[], outer: Loop, span: Span): Hir {
    const own: Loop = { next: this.newLabel(unitType), end: outer.end };
    this.loops.push(own);
    try {
      const made = this.block(body, span);
      return own.next.isUsed ? { kind: "label", label: own.next, body: made, type: unitType, span } : made;
    } finally {
      this.loops.pop();
    }
  }

  // Repeats while `isMore` holds; without it only `labels.end` ends the loop.
  private round(span: Span, isMore: Hir | undefined, build: (labels: Loop) => Hir[]): Hir {
    const labels: Loop = { next: this.newLabel(unitType), end: this.newLabel(unitType) };
    const made = build(labels);
    const exit = isMore && leave(labels.end, undefined, span);
    const body = exit ? [{ kind: "if", cond: isMore, then: blockOf(made, undefined, span), else: exit, type: unitType, span } satisfies Hir] : made;
    const endless: Hir = { kind: "loop", body: { kind: "block", body, type: unitType, span }, type: neverType, span };
    return { kind: "label", label: labels.end, body: endless, type: unitType, span };
  }

  private gpuCall(name: string, args: Hir[], span: Span): Hir {
    return this.callIn(library, `_gpu_${name}`, [], args, span);
  }
}

export function when(cond: Hir, then: Hir): Hir {
  return { kind: "if", cond, then, type: unitType, span: cond.span };
}

export function bind(local: Local, init: Hir): Hir {
  return { kind: "let", local, init, type: unitType, span: init.span };
}

export function whole(value: bigint, span: Span): Hir {
  return { kind: "int", value, type: intType, span };
}

function yes(value: boolean, span: Span): Hir {
  return { kind: "bool", value, type: boolType, span };
}

// The text of a string without anything put into it.
function textOf(expr: ast.Expr): string | undefined {
  if (expr.kind !== "str") return undefined;
  const texts = expr.parts.map((part) => ("text" in part ? part.text : undefined));
  return texts.includes(undefined) ? undefined : texts.join("");
}
