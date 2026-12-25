import type { Token } from "../lex/token.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Binding, Expr, Ident, Stmt, StmtOf, UiEvent, UiTag } from "./ast.ts";
import { fail, isKw, isOp } from "./cursor.ts";
import { elementLike, elements, uiEvents, type ElementShape } from "./elements.ts";
import { ExprParser, parseExpr } from "./expr.ts";
import type { Line } from "./lines.ts";

// What the tree needs from the parser of statements.
export type TreeReader = {
  attempt<T>(read: () => T): T | undefined;
  rejectChildren(lines: Line[]): void;
  // Code of a handler: the names of elements mean nothing there.
  readCode(lines: Line[]): Stmt[];
  readTree(lines: Line[]): Stmt[];
};

const assignments = ["=", "+=", "-=", "*=", "/=", "%="];
const isEventWord = (token: Token | undefined): boolean => token?.kind === "id" && token.text.startsWith("on_");

// `ui Name`, `ui:pub Name` with a block below. In a file without std/ui it is a component only when elements stand below,
// so that `ui` stays a name like any other.
export function isUi({ tokens, children }: Line, isUsed: boolean): boolean {
  const [word, next] = tokens;
  if (word?.kind !== "id" || word.text !== "ui" || !next) return false;
  if (isOp(next, ":") ? next.spaceBefore : next.kind !== "id" || !next.spaceBefore) return false;
  return isUsed || children.some((child) => isTreeLine(child));
}

// Whether the line is an element and not code: `row gap 8`, but `row = 5`, `row.x` and `row(int) 5` are code.
export function isTreeLine({ tokens }: Line): boolean {
  const [word, next] = tokens;
  if (!word) return false;
  if (isComponent(tokens)) return true;
  if (!elements.has(word.text)) return false;
  if (word.kind === "kw") return word.text === "select" && next !== undefined;
  return word.kind === "id" && (!next || (next.spaceBefore && !isOp(next, ...assignments, ",")));
}

// `Inspector world` and `panels.Inspector world`: types are not called on a line of their own, so it can only be a component.
function isComponent(tokens: Token[]): boolean {
  let at = 0;
  while (tokens[at]?.kind === "id" && isOp(tokens[at + 1], ".") && tokens[at + 2]?.spaceBefore === false) at += 2;
  const [name, next] = [tokens[at], tokens[at + 1]];
  if (name?.kind !== "id" || !/^\p{Lu}/u.test(name.text)) return false;
  return !next || (next.spaceBefore ? !isOp(next, ...assignments, ",") : isOp(next, ":", "<"));
}

// `lable "x" bold true` would be a variable and a strange error about it. Tags and lines below show what was meant.
export function expectElement({ tokens, children }: Line): void {
  const [word, next] = tokens;
  if (word?.kind !== "id" || elements.has(word.text) || (next && (!next.spaceBefore || isOp(next, ...assignments, ",")))) return;
  const near = elementLike(word.text);
  const shape = near && elements.get(near);
  if (!shape) return;
  const isTag = (token: Token, at: number): boolean => token.kind === "id" && at > 0 && isOuter(tokens, at) && (Object.hasOwn(shape.tags, token.text) || shape.events.includes(token.text)) && tokens[at + 1]?.spaceBefore === true && tokens[at + 1]?.kind !== "op";
  if (tokens.some(isTag) || (children.length > 0 && (!next || next.kind === "str"))) fail("E7001", word.span, `there is no element \`${word.text}\`; did you mean \`${near}\`?`);
}

export function readTreeLine(line: Line, reader: TreeReader): Stmt | undefined {
  const [word] = line.tokens;
  const shape = word && elements.get(word.text);
  if (!word || !shape || isComponent(line.tokens)) return readComponent(line, reader);
  const name: Ident = { name: word.text, span: word.span };
  const read = reader.attempt(() => new ElementParser(name, shape, line).read());
  const below = readBelow(name, shape, line, reader);
  if (!read) return undefined;
  const all = [...read.events, ...below.events];
  const again = all.find(({ event }, at) => all.findIndex((one) => one.event.name === event.name) < at);
  if (again) reader.attempt(() => fail("E7001", again.span, `the handler \`${again.event.name}\` of \`${name.name}\` is repeated`));
  return { kind: "element", name, ...read, ...below, events: all, span: line.span };
}

function readComponent(line: Line, reader: TreeReader): Stmt | undefined {
  const { tokens, span, children } = line;
  const [child] = children;
  if (child) reader.attempt(() => fail("E7001", child.span, "the component has no nested elements: everything it needs is passed as parameters"));
  const keyAt = tokens.findLastIndex((token, at) => at > 0 && token.kind === "id" && token.text === "key" && isOuter(tokens, at) && tokens[at + 1]?.spaceBefore);
  return reader.attempt(() => {
    const call = parseExpr(keyAt < 0 ? tokens : tokens.slice(0, keyAt), span);
    if (keyAt < 0) return { kind: "component", call, span };
    const parser = new ExprParser(tokens.slice(keyAt + 1), span);
    const key = parser.readAtomSlot();
    parser.expectEnd();
    return { kind: "component", call, key, span };
  });
}

function isOuter(tokens: Token[], at: number): boolean {
  let depth = 0;
  for (const token of tokens.slice(0, at)) {
    if (isOp(token, "(", "[")) depth++;
    else if (isOp(token, ")", "]")) depth--;
  }
  return depth === 0;
}

type ElementHead = Pick<StmtOf<"element">, "values" | "tags" | "events" | "items">;

class ElementParser {
  private readonly parser: ExprParser;

  constructor(
    private readonly name: Ident,
    private readonly shape: ElementShape,
    line: Line,
  ) {
    this.parser = new ExprParser(line.tokens.slice(1), name.span);
  }

  read(): ElementHead {
    const { name, shape } = this;
    const items = name.name === "list" ? this.readItems() : undefined;
    const values = shape.values.map(({ name: what, kind }) => this.readValue(what, kind === "name"));
    const tags: UiTag[] = [];
    const events: UiEvent[] = [];
    const seen = new Set<string>();
    let isLastEvent = false;
    while (!this.parser.atEnd()) {
      const word = this.readTagWord(tags.length + events.length === 0, isLastEvent);
      isLastEvent = isEventName(word);
      if (seen.has(word.name)) fail("E7001", word.span, `tag \`${word.name}\` of \`${name.name}\` is repeated`);
      seen.add(word.name);
      if (this.parser.atEnd()) fail("E7001", word.span, `${isEventName(word) ? "a function or a call in parentheses" : "the value"} is expected after \`${word.name}\``);
      const value = this.parser.readAtomSlot();
      if (isEventName(word)) events.push({ event: word, act: value, span: word.span });
      else tags.push({ name: word, value });
    }
    const lost = shape.required?.find((tag) => !seen.has(tag));
    if (lost) fail("E7001", name.span, `\`${name.name}\` is missing the tag \`${lost}\`; write it as: ${shape.shape}`);
    return { values, tags, events, ...(items && { items }) };
  }

  private readTagWord(isFirst: boolean, isAfterEvent: boolean): Ident {
    const { parser, name, shape } = this;
    const token = parser.skip();
    const known = [...Object.keys(shape.tags), ...shape.events];
    if (token.kind === "id" && known.includes(token.text)) {
      const next = parser.peek();
      if (next && !next.spaceBefore) fail("E7001", next.span, `a space is needed after the tag \`${token.text}\`: \`${token.text} value\``);
      return { name: token.text, span: token.span };
    }
    const near = token.kind === "id" ? closestName(token.text, known) : undefined;
    if (isAfterEvent && !near) fail("E7001", token.span, `\`${name.name}\` has no tag \`${token.text}\`; if it is an argument of the handler, put the call in parentheses: on_click (save item)`);
    if (token.kind !== "id" && isFirst) fail("E7001", token.span, `\`${name.name}\` has an extra value: \`${token.text}\`; write it as: ${shape.shape}`);
    fail("E7001", token.span, `\`${name.name}\` has no tag \`${token.text}\`; ${near ? `did you mean \`${near}\`?` : `there are: ${known.join(", ")}`}`);
  }

  private readValue(what: string, isName: boolean): Expr {
    const { parser, name, shape } = this;
    const [token, next] = [parser.peek(), parser.peek(1)];
    const isTag = token?.kind === "id" && Object.hasOwn(shape.tags, token.text) && next?.spaceBefore !== false && next !== undefined;
    if (!token || isTag) fail("E7001", token?.span ?? name.span, `\`${name.name}\` is missing a value (${what}); write it as: ${shape.shape}`);
    if (!isName) return parser.readAtomSlot();
    const given = parser.readIdent(`a name is expected after \`${name.name}\`: ${shape.shape}`);
    return { kind: "name", ...given };
  }

  // `item in items` and `i, item in items`.
  private readItems(): { bindings: Binding[]; iter: Expr } {
    const { parser, shape } = this;
    const message = `a list is written \`${shape.shape}\``;
    const bindings: Binding[] = [];
    if (parser.atEnd()) fail("E7001", this.name.span, message);
    do bindings.push({ name: parser.readIdent(message) });
    while (bindings.length < 2 && parser.takeOp(","));
    if (!isKw(parser.peek(), "in") || !parser.peek(1)) fail("E7001", parser.peek()?.span ?? parser.lastSpan(), message);
    parser.skip();
    // Whatever goes through a loop goes here too: `0..(count - 1)`, `names sorted`. It lasts until the first tag.
    const rest = parser.rest();
    const end = rest.findIndex((token, at) => at > 0 && token.kind === "id" && token.spaceBefore && Object.hasOwn(shape.tags, token.text) && isOuter(rest, at));
    const own = end < 0 ? rest : rest.slice(0, end);
    own.forEach(() => parser.skip());
    return { bindings, iter: parseExpr(own, this.name.span) };
  }
}

const isEventName = ({ name }: Ident): boolean => uiEvents.has(name);

// The lines under an element: its children, or the code of its handlers.
function readBelow(name: Ident, shape: ElementShape, line: Line, reader: TreeReader): Pick<StmtOf<"element">, "events" | "body" | "tip"> {
  if (shape.hasChildren) return readOwn(name, shape, line.children, reader);
  const isTip = ({ tokens: [word], children }: Line): boolean => word?.text === "tooltip" && children.length > 0;
  const tips = line.children.filter(isTip);
  const below = readOwn(name, shape, line.children.filter((child) => !isTip(child)), reader);
  return tips.length === 0 ? below : { ...below, tip: reader.readTree(tips) };
}

function readOwn(name: Ident, shape: ElementShape, children: Line[], reader: TreeReader): Pick<StmtOf<"element">, "events" | "body"> {
  const isHandler = ({ tokens: [word, next], children: below }: Line): boolean => isEventWord(word) && (below.length > 0 || (uiEvents.has(word?.text ?? "") && next?.spaceBefore === true));
  const named = children.filter(isHandler);
  const rest = children.filter((child) => !isHandler(child));
  const events = named.flatMap((child) => reader.attempt(() => readHandler(name, shape, child, reader)) ?? []);
  const [first] = rest;
  if (!first) return { events, body: [] };
  if (name.name === "canvas") return { events, body: reader.readCode(rest) };
  if (shape.hasChildren) return { events, body: reader.readTree(rest) };
  const [main] = shape.events;
  if (!main) {
    reader.attempt(() => fail("E7001", first.span, `\`${name.name}\` has no nested lines`));
    return { events, body: [] };
  }
  if (named[0]) {
    reader.attempt(() => fail("E7001", first.span, `\`${name.name}\` has both handlers and plain code below it: move the code under \`${main}\``));
    return { events, body: [] };
  }
  return { events: [{ event: { name: main, span: first.span }, body: reader.readCode(rest), span: first.span }], body: [] };
}

function readHandler(name: Ident, shape: ElementShape, { tokens, children, span }: Line, reader: TreeReader): UiEvent {
  const [word] = tokens;
  if (!word) throw new Error("readHandler: an empty line");
  if (!shape.events.includes(word.text)) {
    const near = closestName(word.text, shape.events);
    const known = shape.events.length > 0 ? `there are: ${shape.events.join(", ")}` : "it has no handlers";
    reader.readCode(children);
    fail("E7001", word.span, `\`${name.name}\` has no event \`${word.text}\`; ${near ? `did you mean \`${near}\`?` : known}`);
  }
  const event: Ident = { name: word.text, span: word.span };
  if (children.length === 0) return { event, act: parseExpr(tokens.slice(1), word.span), span };
  const body = reader.readCode(children);
  new ExprParser(tokens.slice(1), word.span).expectEnd(`\`${word.text}\` is followed by a function or by a block on the line below`);
  return { event, body, span };
}

// `draw_ui Inspector world:ref`; `draw_ui Inspector:ref` is a spelling too.
export function readDrawUi(line: Line, reader: TreeReader): Stmt | undefined {
  reader.rejectChildren(line.children);
  return reader.attempt(() => {
    const rest = line.tokens.slice(1);
    if (!isComponent(rest)) fail("E7001", rest[0]?.span ?? line.span, "write it as `draw_ui Name parameters`: a component name starts with an upper-case letter");
    return { kind: "draw_ui", call: parseExpr(rest, line.span), span: line.span };
  });
}
