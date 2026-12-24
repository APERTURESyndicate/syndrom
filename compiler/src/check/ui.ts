import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { acrossWords, alongWords, elements, ownWords, type ElementShape, type ValueKind } from "../parse/elements.ts";
import { hash64, hotName } from "../llvm/hot.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Fn } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { derefType, floatOf, intType, isAdt, showType, unitType, type Type } from "../sema/types.ts";
import { splitMark, type CallArg } from "./calls.ts";
import { Commands } from "./cli.ts";
import { blockOf, readLocal, type Owner } from "./cx.ts";
import { bind, when, whole } from "./frames.ts";

// `ui`: a component is a function that runs once a frame. Every element becomes calls of the hooks `_ui_…` in
// std/core/_ui_*.synd: they write the element down, and those that end with an answer tell whether something has happened to it,
// so that a handler is ordinary code in its own place.

const f32Type = floatOf(32);
// What `_ui_input` and `_ui_modal` answer with.
const changed = 1n;
const submitted = 2n;
const isOpen = 1n;
const closed = 2n;
// What is named so many times under one parent. The library itself takes the smaller numbers.
const mostAlike = 2 ** 20;
// Above the numbers of the elements.
const numberOf = (name: string): number => 256 + Number(BigInt.asUintN(31, hash64(name)));

const wordsOf: Partial<Record<ValueKind, { words: string[]; hook: string }>> = {
  across: { words: acrossWords, hook: "align" },
  along: { words: alongWords, hook: "justify" },
  own: { words: ownWords, hook: "align_self" },
};
// The hook that has the variable of the element.
const placeHooks: Readonly<Record<string, string>> = {
  checkbox: "toggle",
  switch: "toggle",
  slider: "slide",
  input: "input",
  text_area: "input",
  select: "choose",
  tabs: "choose",
};

type Element = ast.StmtOf<"element">;
// What stands around the rows that a list draws.
export type Rows = { from: (size: Hir) => Hir; to: () => Hir; enter: (at: Hir) => Hir };

export abstract class Interfaces extends Commands {
  // How many elements of a kind, or components of a name, the parent has already.
  private sites = new Map<number, number>();

  protected abstract rowsLoop(items: { bindings: ast.Binding[]; iter: ast.Expr }, body: ast.Stmt[], rows: Rows, span: Span): Hir;

  // The body of a component follows.
  startTree(): void {
    this.timedIn = this.frame;
  }

  protected elementStmt(stmt: Element): Hir {
    this.expectTree(stmt.span, `\`${stmt.name.name}\``);
    const shape = elements.get(stmt.name.name);
    if (!shape) throw new Error(`ui: no element ${stmt.name.name}`);
    return this.scoped(() => blockOf([...this.open(stmt, shape), ...this.inner(stmt, shape), ...this.tip(stmt)], undefined, stmt.span));
  }

  private tip({ tip, span }: Element): Hir[] {
    return tip ? [this.insides(tip, span)] : [];
  }

  // Elements are written down in their order, so nothing else may run between them.
  private expectTree(span: Span, what: string): void {
    if (this.frame.parent || this.deferDepth > 0) fail("E7001", span, `${what} is drawn only in the component itself: not inside \`task\`, a lambda or \`defer\``);
  }

  // The element itself with everything that stands on its line, except for the variable that it changes.
  private open(stmt: Element, shape: ElementShape): Hir[] {
    const { name, tags, values, span } = stmt;
    const made = [this.begin(this.siteOf(shape.kind), shape.kind, tags.find((tag) => tag.name.name === "key")?.value, "begin", name.span)];
    values.forEach((value, at) => {
      const kind = shape.values[at]?.kind;
      if (kind === "text") made.push(this.tag("text", value, `the text of \`${name.name}\``));
      if (kind === "number") made.push(this.tag("value", value, `the value of \`${name.name}\``));
      if (kind === "picture") made.push(this.tag("picture", value, `the image of \`${name.name}\``));
    });
    for (const tag of tags) {
      const { name: word, value } = tag;
      const kind = shape.tags[word.name];
      const known = kind && wordsOf[kind];
      if (word.name === "key" || (stmt.items && word.name === "row")) continue;
      const read = (): Hir => (known ? this.chosen(word, value, known) : this.tag(word.name, value, `tag \`${word.name}\``));
      const hir = this.program.attempt(read);
      if (hir) made.push(hir);
    }
    if (made.length === 0) throw new Error(`ui: nothing at line ${span.line}`);
    return made;
  }

  // The place in the tree and not in the text: a component `:hot` that is written anew keeps what its elements remember.
  private siteOf(what: number): bigint {
    const count = this.sites.get(what) ?? 0;
    this.sites.set(what, count + 1);
    return BigInt(what * mostAlike + count);
  }

  // `key` is a number or a text; without it the place in the tree is enough.
  private begin(site: bigint, kind: number | undefined, key: ast.Expr | undefined, hook: string, span: Span): Hir {
    const args = [...(kind === undefined ? [] : [whole(BigInt(kind), span)]), whole(site, span)];
    if (!key) return this.uiCall(hook, args, span);
    const value = this.settle(this.expr(key));
    const type = derefType(value.type);
    if (type.kind === "int") return this.uiCall(`${hook}_int`, [...args, this.fit(value, intType, "key")], span);
    if (isAdt(type, "str")) return this.uiCall(`${hook}_str`, [...args, this.borrow(value, false)], span);
    fail("E2101", key.span, `\`key\` is a number or a string, but this is \`${showType(type)}\`: "{…}" will do`);
  }

  // The type of the value is that of the parameter; numbers of any kind are fine where a length is expected.
  private tag(name: string, value: ast.Expr, what: string): Hir {
    const fn = this.program.langFn(`_ui_tag_${name}`);
    const [param] = fn.params;
    if (!param) throw new Error(`ui: _ui_tag_${name} takes nothing`);
    if (param.passing === "ref") return this.callFns([fn], { name: what, isSafe: false, args: [splitMark({ value })], span: value.span });
    const hir = param.type === f32Type ? this.length(value, what) : this.value(value, param.type, what);
    return { kind: "call", fn, typeArgs: [], args: [hir], type: unitType, span: value.span };
  }

  private length(value: ast.Expr, what: string): Hir {
    const hir = this.settle(this.expr(value, f32Type));
    const type = derefType(hir.type);
    if (type.kind === "int") return this.uiCall("of_int", [this.fit(hir, intType, what)], value.span);
    if (type.kind === "float" && type.bits === 64) return this.uiCall("of_float", [this.fit(hir, type, what)], value.span);
    return this.fit(hir, f32Type, what);
  }

  private chosen(tag: ast.Ident, value: ast.Expr, { words, hook }: { words: string[]; hook: string }): Hir {
    const name = value.kind === "name" ? value.name : "";
    const at = words.indexOf(name);
    if (at >= 0) return this.uiCall(`tag_${hook}`, [whole(BigInt(at), value.span)], value.span);
    const near = name && closestName(name, words);
    fail("E7001", value.span, `\`${tag.name}\` is followed by one of these words: ${words.join(", ")}${near ? `; did you mean \`${near}\`?` : ""}`);
  }

  // What comes after the line: the variable, the handlers and the children.
  private inner(stmt: Element, shape: ElementShape): Hir[] {
    const { name, span } = stmt;
    switch (name.name) {
      case "list":
        return this.rows(stmt);
      case "canvas":
        return this.drawing(stmt);
      case "modal":
        return this.modal(stmt);
      case "menu":
      case "tooltip":
        return [when(this.uiCall("is_shown", [], span), this.insides(stmt.body, span))];
    }
    const hook = placeHooks[name.name];
    if (hook) return this.changing(stmt, shape, hook);
    const isClicked = name.name === "button" || stmt.events.length > 0;
    const click = isClicked ? this.reacting(stmt, "on_click", this.uiCall("clicked", [], span)) : [];
    return shape.hasChildren ? [...click, this.insides(stmt.body, span)] : click;
  }

  // The answer of the hook is dropped when nobody wants it.
  private reacting(stmt: Element, event: string, answer: Hir): Hir[] {
    const handler = stmt.events.find((one) => one.event.name === event);
    return [handler ? when(answer, this.react(handler)) : answer];
  }

  private changing(stmt: Element, shape: ElementShape, hook: string): Hir[] {
    const { name, values, span } = stmt;
    const args = values.flatMap((value, at) => {
      const kind = shape.values[at]?.kind;
      if (kind === "place") this.expectPlace(name, value, shape);
      return kind === "place" || kind === "options" ? [splitMark({ value })] : [];
    });
    const fns = this.uiHooks(hook);
    const [place] = args;
    if (place) this.expectType(name, place, fns);
    const answer = this.callFns(fns, { name: name.name, isSafe: false, args, span });
    if (hook !== "input") return this.reacting(stmt, "on_change", answer);
    const given = this.hidden("given", intType, span);
    const has = (bit: bigint): Hir => this.uiCall("has", [this.take(readLocal(given, span)), whole(bit, span)], span);
    const heard = stmt.events.map((event) => when(has(event.event.name === "on_change" ? changed : submitted), this.react(event)));
    return heard.length === 0 ? [answer] : [bind(given, answer), ...heard];
  }

  private expectPlace({ name }: ast.Ident, value: ast.Expr, shape: ElementShape): void {
    if (value.kind === "marked" && value.markers.some((marker) => marker.name === "mut")) return;
    if (!["name", "field", "index", "at"].includes(value.kind)) fail("E7001", value.span, `\`${name}\` changes the value, so a \`:mut\` variable goes here; write it as: ${shape.shape}`);
  }

  // Says what the element works with instead of what its hooks take.
  private expectType({ name }: ast.Ident, place: CallArg, fns: Fn[]): void {
    const hir = this.expr(place.value);
    place.hir = hir;
    const type = derefType(hir.type);
    const known = fns.flatMap(({ params: [first] }) => (first ? [derefType(first.type)] : []));
    if (type.kind === "error" || known.some((one) => showType(one) === showType(type))) return;
    fail("E2101", place.value.span, `\`${name}\` changes a variable of type \`${known.map(showType).join(", ")}\`, but this is \`${showType(type)}\``);
  }

  private uiHooks(name: string): Fn[] {
    const def = this.program.prelude.get(`_ui_${name}`);
    if (def?.kind !== "fn") throw new Error(`ui: no function _ui_${name}`);
    return def.fns;
  }

  private insides(body: ast.Stmt[], span: Span): Hir {
    return this.within(this.uiCall("enter", [], span), () => this.block(body, span), span);
  }

  // The guard ends the element on every way out of the block.
  private within(enter: Hir, build: () => Hir, span: Span): Hir {
    const { sites } = this;
    this.sites = new Map();
    try {
      return this.scoped(() => {
        const place = this.hidden("place", enter.type, span);
        return blockOf([bind(place, enter), build()], undefined, span);
      });
    } finally {
      this.sites = sites;
    }
  }

  private modal(stmt: Element): Hir[] {
    const { name, values, span } = stmt;
    const [value] = values;
    const shape = elements.get(name.name);
    if (!value || !shape) throw new Error("ui: a modal without its variable");
    this.expectPlace(name, value, shape);
    const answer = this.callFns(this.uiHooks("modal"), { name: name.name, isSafe: false, args: [splitMark({ value })], span });
    const state = this.hidden("state", intType, span);
    const has = (bit: bigint): Hir => this.uiCall("has", [this.take(readLocal(state, span)), whole(bit, span)], span);
    return [bind(state, answer), ...this.reacting(stmt, "on_close", has(closed)), when(has(isOpen), this.insides(stmt.body, span))];
  }

  private rows(stmt: Element): Hir[] {
    const { items, tags, body, span } = stmt;
    const height = tags.find((tag) => tag.name.name === "row")?.value;
    if (!items || !height) throw new Error("ui: a list without rows");
    const rows: Rows = {
      from: (size) => this.uiCall("rows_from", [size], span),
      to: () => this.uiCall("rows_to", [], span),
      enter: (at) => this.uiCall("enter_row", [at], span),
    };
    const loop = (): Hir => this.rowsLoop(items, body, rows, span);
    return [this.tag("row", height, "the `row` tag"), this.within(this.uiCall("enter", [], span), loop, span)];
  }

  // The block of `canvas` draws right away into a texture of the element.
  private drawing(stmt: Element): Hir[] {
    const { values, body, events, span } = stmt;
    const [name] = values;
    if (body.length === 0) fail("E7001", span, "`canvas` needs a block below it that draws: gpu.draw_circle …");
    if (name?.kind !== "name") throw new Error("ui: a canvas without a name");
    const draw = (): Hir => {
      const size = this.uiCall("canvas_size", [], span);
      const local = this.declare({ name: name.name, span: name.span }, size.type);
      return blockOf([bind(local, size), this.code("canvas", () => this.block(body, span), span)], undefined, span);
    };
    const click = events.length > 0 ? this.reacting(stmt, "on_click", this.uiCall("clicked", [], span)) : [];
    return [...click, when(this.uiCall("canvas_ready", [], span), this.within(this.uiCall("canvas", [], span), draw, span))];
  }

  // `ret` ends only the handler, and nothing in it leaves a loop around the element.
  private react({ event, act, body, span }: ast.UiEvent): Hir {
    const stmts: ast.Stmt[] = act ? [{ kind: "expr", expr: act, block: [], span: act.span }] : (body ?? []);
    const { timedIn } = this;
    this.timedIn = undefined;
    try {
      return this.code(event.name, () => this.block(stmts, span), span);
    } finally {
      this.timedIn = timedIn;
    }
  }

  private code(name: string, build: () => Hir, span: Span): Hir {
    const { owner, loops, handler, undos } = this;
    const end = this.newLabel(unitType);
    const own: Owner = { name, ok: unitType, ret: unitType, isSafe: false, isMain: false, end };
    Object.assign(this, { owner: own, loops: [], handler: undefined, undos: [] });
    try {
      const made = build();
      return end.isUsed ? { kind: "label", label: end, body: made, type: unitType, span } : made;
    } finally {
      Object.assign(this, { owner, loops, handler, undos });
    }
  }

  // `Inspector world` as a line of the tree: its elements go where the line stands, with names of their own.
  protected componentStmt({ call, key, span }: ast.StmtOf<"component">): Hir {
    this.expectTree(span, "component");
    const enter = this.begin(this.siteOf(numberOf(nameOf(targetOf(call).target))), undefined, key, "enter_component", span);
    return this.within(enter, () => this.drawn(call), span);
  }

  protected drawUiStmt({ call, span }: ast.StmtOf<"draw_ui">): Hir {
    if (this.fn?.decl?.isUi) fail("E7001", span, "inside a component another component is written as a plain line: `Name parameters`");
    if (this.loopPart?.frame === this.frame) fail("E7001", span, `\`draw_ui\` draws, so it goes in \`frame\`, not in ${this.loopPart.name}`);
    const where = this.fn ? hotName(this.fn) : `${this.module.path}.${this.owner.name}`;
    const site = this.siteOf(numberOf(`${where} ${nameOf(targetOf(call).target)}`));
    const root = this.hidden("root", this.program.langFn("_ui_draw").ret, span);
    return this.scoped(() => blockOf([bind(root, this.uiCall("draw", [whole(site, span)], span)), this.drawn(call), this.uiCall("draw_end", [this.borrow(readLocal(root, span), true)], span)], undefined, span));
  }

  private drawn(call: ast.Expr): Hir {
    const { target, args } = targetOf(call);
    this.expectComponent(target);
    this.isDrawn = true;
    return this.callTarget({ expr: target, markers: [] }, args, undefined, call.span);
  }

  private expectComponent(head: ast.Expr): void {
    const def = this.pathDef(head);
    const name = nameOf(head);
    if (def?.kind === "fn" && def.fns.every((fn) => fn.decl?.isUi)) return;
    if (def) fail("E7001", head.span, `\`${name}\` is not a component: a component is declared as \`ui ${name}\``);
    const all = [...this.module.scope].flatMap(([known, one]) => (one.kind === "fn" && one.fns.some((fn) => fn.decl?.isUi) ? [known] : []));
    const near = closestName(name, [...all, ...elements.keys()]);
    this.failUnknown(name, head.span, `there is no component \`${name}\`${near ? `; did you mean \`${near}\`?` : ""}`);
  }

  private uiCall(name: string, args: Hir[], span: Span): Hir {
    return this.callHook(`_ui_${name}`, [], args, span);
  }
}

const nameOf = (head: ast.Expr): string => (head.kind === "field" ? head.name.name : head.kind === "name" ? head.name : "…");

// `draw_ui Inspector:ref`: the marker says how the state is passed, and the parameters say it already.
function targetOf(call: ast.Expr): { target: ast.Expr; args: ast.Arg[] } {
  const without = (expr: ast.Expr): ast.Expr => (expr.kind === "marked" && expr.markers.length === 1 && expr.markers[0]?.name === "ref" ? expr.base : expr);
  const bare = without(call);
  const { head, args } = bare.kind === "seq" ? bare : { head: bare, args: [] };
  return { target: without(head), args };
}
