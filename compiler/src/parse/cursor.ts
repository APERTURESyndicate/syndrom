import { DiagError, type Span } from "../diag.ts";
import { mostDeep, type Token } from "../lex/token.ts";
import type { Binding, Ident, Marker, TypeArg, TypeExpr } from "./ast.ts";

export function fail(code: string, span: Span, message: string): never {
  throw new DiagError([{ code, span, message }]);
}

// The narrowed type is an intersection on purpose: `token is Token` would rule out every token when false.
export function isOp(token: Token | undefined, ...texts: string[]): token is Token & { kind: "op" } {
  return token?.kind === "op" && texts.includes(token.text);
}

export function isKw(token: Token | undefined, ...words: string[]): token is Token & { kind: "kw" } {
  return token?.kind === "kw" && words.includes(token.text);
}

export const notValue = (word: string): string =>
  word === "match"
    ? "`match` gives a value only on the right side of a line, as in `word match n` with the branches below: put it into a variable first"
    : `\`${word}\` does not start a value: a choice of two is written \`a ${word} ready else b\``;

export function source(tokens: Token[]): string {
  return tokens.map((token, i) => (i > 0 && token.spaceBefore ? ` ${token.text}` : token.text)).join("");
}

// The words that write values down and give nothing back.
export const isShowing = (word: string | undefined): boolean => word === "print" || word === "dbg";

export function joinSpans(from: Span, to: Span): Span {
  // A span cannot cross lines, so an expression continued in brackets keeps the span of its start.
  return from.line === to.line ? { ...from, len: to.col + to.len - from.col } : from;
}

// What stands in place of a type in other languages.
const typeAdvice = new Map([
  ["(", ": a tuple is `(int, str)`"],
  ["fn", ": a function is `func<int, bool>`, with its result last"],
  ["[", ": a list is `list<int>`"],
  ["*", ": an address is `ptr<int>`"],
]);

// The index of the first token on the outer level that passes the test.
export function findOuter(tokens: Token[], test: (token: Token) => boolean): number {
  let depth = 0;
  return tokens.findIndex((token) => {
    if (depth === 0 && test(token)) return true;
    if (isOp(token, "(", "[")) depth++;
    else if (isOp(token, ")", "]")) depth--;
    return false;
  });
}

// Reads the tokens of one line; types and markers are read here because expressions contain them too.
export class Cursor {
  protected pos = 0;
  // Where the value begins, after the name that it is given to.
  private valueAt = 0;
  // How deep the place being read lies, and how many levels there are in what has been read around it.
  protected deep = 0;
  protected tall = 0;

  constructor(
    protected readonly tokens: Token[],
    // Where to point when the tokens have run out before the first one was read.
    protected readonly after: Span,
  ) {}

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  // Reads what stands one level deeper.
  protected inside<T>(read: () => T): T {
    if (this.deep >= mostDeep) this.failDeep();
    const outer = this.tall;
    this.tall = 0;
    this.deep++;
    const got = read();
    this.deep--;
    this.grow();
    this.tall = Math.max(this.tall, outer);
    return got;
  }

  // What has been read becomes a part of the next thing: `a + b` of `a + b + c`.
  protected grow(): void {
    if (++this.tall > mostDeep) this.failDeep();
  }

  private failDeep(): never {
    fail("E1101", this.peek()?.span ?? this.lastSpan(), `an expression goes no more than ${mostDeep} levels deep, and every operator in a row is a level: put a part of it into a variable`);
  }

  // The code stands in `{…}` of a string.
  isInText = false;

  startValue(): void {
    this.valueAt = this.pos;
  }

  atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  lastSpan(): Span {
    return this.tokens[Math.min(this.pos, this.tokens.length) - 1]?.span ?? this.after;
  }

  rest(): Token[] {
    return this.tokens.slice(this.pos);
  }

  // Whether the next token stands right after the previous one.
  isGlued(offset = 0): boolean {
    return this.peek(offset)?.spaceBefore === false;
  }

  skip(): Token {
    const token = this.tokens[this.pos];
    if (!token) throw new Error("Cursor: no more tokens");
    this.pos++;
    return token;
  }

  takeOp(...texts: string[]): Token | undefined {
    return isOp(this.peek(), ...texts) ? this.skip() : undefined;
  }

  expectOp(text: string, message: string): Token {
    const token = this.takeOp(text);
    if (!token) fail("E1101", this.peek()?.span ?? this.lastSpan(), message);
    return token;
  }

  readIdent(message: string, isReservedFine = false): Ident {
    const token = this.peek();
    if (token?.kind !== "id" && !(isReservedFine && token?.kind === "kw")) {
      const reserved = token?.kind === "kw" ? `: \`${token.text}\` is a reserved word` : "";
      fail("E1101", token?.span ?? this.lastSpan(), message + reserved);
    }
    this.pos++;
    return { name: token.text, span: token.span };
  }

  // The variables of a loop: `item`, `i, item`, `(name, age)`, `i, (name, age)` and, over a grid, `x, y, cell`.
  readBindings(shape: string): Binding[] {
    const all = [this.readBinding(shape)];
    while (all.length < 3 && this.takeOp(",")) {
      const before = all.at(-1);
      if (before?.parts) fail("E1101", before.name.span, "only the item is taken apart, and it goes last: `for at, (name, age) in people`");
      all.push(this.readBinding(shape));
    }
    return all;
  }

  private readBinding(shape: string): Binding {
    const open = this.takeOp("(");
    if (!open) {
      const name = this.readIdent(shape);
      const [marker, extra] = this.readMarkers();
      if (extra) fail("E1101", extra.span, "a loop variable has one marker");
      return { name, ...(marker && { marker }) };
    }
    const from = this.pos;
    const parts: Ident[] = [];
    do {
      const token = this.peek();
      if (token?.kind === "id") parts.push(this.readIdent(shape));
    } while (this.takeOp(","));
    const close = this.takeOp(")");
    if (!close || parts.length < 2) fail("E1101", open.span, "a loop has no parentheses: `for i in 0..10`; they only take a tuple apart: `for (name, age) in people`");
    const marker = this.peek();
    if (marker && isOp(marker, ":")) fail("E1101", marker.span, "a marker goes with what the loop walks: `for (name, age) in people:mut`");
    return { name: { name: source(this.tokens.slice(from - 1, this.pos)), span: joinSpans(open.span, close.span) }, parts };
  }

  // `count - 1 max 0`: a method takes what stands right before it, and that cannot be a number.
  protected rejectAfterNumber(extra: Token): void {
    const before = this.tokens[this.pos - 1];
    if (extra.kind !== "id" || !this.peek(1) || (before?.kind !== "int" && before?.kind !== "float")) return;
    let from = this.pos;
    for (let depth = 0; from > this.valueAt; from--) {
      const token = this.tokens[from - 1];
      if (isOp(token, ")", "]")) depth++;
      else if ((isOp(token, "(", "[") && depth-- === 0) || (depth === 0 && isOp(token, ","))) break;
    }
    fail("E1101", extra.span, `a method does not go right after a number: \`(${source(this.tokens.slice(from, this.pos))}) ${extra.text} …\``);
  }

  expectEnd(message?: string): void {
    const extra = this.peek();
    if (!extra) return;
    const before = this.tokens[this.pos - 1];
    const next = this.peek(1);
    if (isOp(extra, ":") && before?.kind === "id" && next?.kind === "id") {
      fail("E1101", extra.span, `a type goes in parentheses: \`${before.text}(${next.text})\``);
    }
    if (isOp(extra, ":") && next?.kind === "int") {
      fail("E1101", extra.span, "how wide a value is written is said in a string: `\"{x:>8}\"`");
    }
    if (isOp(extra, ":") && !next) fail("E1101", extra.span, "no colon goes before a block: a block is indentation");
    if (isOp(extra, ".") && !extra.spaceBefore && next?.kind === "id" && before && !message) {
      fail("E1101", extra.span, `a method of such a value is written with parentheses: \`(${before.text === "]" ? "[…]" : before.text}).${next.text}\``);
    }
    // Only a name may stand right before a dot.
    const isLiteral = before && (["int", "float", "str"].includes(before.kind) || isOp(before, "]"));
    if (!message && isOp(extra, ".") && before?.kind === "int" && next?.kind !== "id") fail("E1101", extra.span, "a float has digits on both sides of the point: 1.0");
    if (!message && isOp(extra, ".") && isLiteral) fail("E1101", extra.span, 'a value before `.` goes in parentheses: ("abc").len');
    if (isOp(extra, ",") && isShowing(this.tokens[0]?.text)) fail("E1101", extra.span, `values are printed without commas, one after another: \`${this.tokens[0]?.text} a b\``);
    if (isOp(extra, "=")) fail("E1101", extra.span, "`==` checks equality");
    if (isOp(extra, "=>", "->") && !message) fail("E1101", extra.span, "a lambda is written `fn x(int) => x * 2`");
    if (isOp(extra, "!") && !extra.spaceBefore && before?.kind === "id") fail("E1101", extra.span, "`!` is not written after a name");
    if (extra.text === "as" && next?.kind === "id") fail("E1101", extra.span, `converting to another type is a method: \`x.to_${next.text}\``);
    if (isKw(extra, "if", "match")) fail("E1101", extra.span, notValue(extra.text));
    if (extra.text === "step" && this.tokens.some((token) => isOp(token, "..", "..<"))) fail("E1101", extra.span, "`step` is only in a loop: `for i in 0..100 step 10`");
    if (extra.kind === "str" && !extra.spaceBefore && before?.kind === "id") {
      fail("E1101", before.span, `no letter is needed before a string: \`{x}\` values go into any string`);
    }
    if (message === undefined && extra.text === "on_fail") fail("E1101", extra.span, "`on_fail` goes on the line below the call, one Tab deeper");
    if (message === undefined && extra.kind === "kw") fail("E1101", extra.span, `\`${extra.text}\` is a reserved word and cannot be a name`);
    if (message === undefined) this.rejectAfterNumber(extra);
    fail("E1101", extra.span, message ?? `unexpected \`${extra.text}\` in the line`);
  }

  // `a(int) = 5`, where the value stands without the sign.
  rejectEquals(name: string): void {
    const sign = this.peek();
    if (sign && isOp(sign, "=")) fail("E1101", sign.span, `a value is written without \`=\`: \`${name} ${this.peek(1)?.text ?? "5"}\``);
  }

  // `name(`: a typed name of a declaration, a parameter or a field.
  isTypedName(offset = 0): boolean {
    return this.peek(offset)?.kind === "id" && isOp(this.peek(offset + 1), "(") && this.isGlued(offset + 1);
  }

  isMarker(): boolean {
    const name = this.peek(1);
    return !this.isBased() && isOp(this.peek(), ":") && this.isGlued() && (name?.kind === "id" || name?.kind === "kw") && this.isGlued(1);
  }

  // `{n:x}` ends with how the number is written, not with a marker.
  isBased(): boolean {
    return this.isInText && this.pos + 2 === this.tokens.length && /^[0-9]*[xXb]$/.test(this.peek(1)?.text ?? "");
  }

  readMarkers(): Marker[] {
    const markers: Marker[] = [];
    while (this.isMarker()) {
      const colon = this.skip();
      const word = this.skip();
      const args = isOp(this.peek(), "<") && this.isGlued() ? this.readTypeArgs() : [];
      const span = joinSpans(colon.span, this.lastSpan());
      if (args.length > 0 && !["ref", "mut", "slot", "align"].includes(word.text)) {
        fail("E1101", span, `\`:${word.text}\` does not take \`<…>\`: the type goes with the name, before the markers, as in \`make<int>:${word.text}\``);
      }
      const repeated = markers.find((marker) => marker.name === word.text);
      if (repeated) fail("E1101", span, `marker \`:${word.text}\` is repeated`);
      markers.push({ name: word.text, args, span });
    }
    return markers;
  }

  readType(): TypeExpr {
    return this.inside(() => this.readTypeInside());
  }

  private readTypeInside(): TypeExpr {
    const token = this.peek();
    if (token?.kind === "id" && (token.text === "ref" || token.text === "mut") && !isOp(this.peek(1), ",", ")", ">")) {
      this.pos++;
      const to = this.readType();
      return { kind: "ref", to, isMut: token.text === "mut", span: joinSpans(token.span, to.span) };
    }
    if (isOp(token, "(") && !isOp(this.peek(1), ")")) return this.readTupleType(token);
    const isWord = token?.kind === "id" || isKw(token, "unit", "task");
    if (!isWord) fail("E1101", token?.span ?? this.lastSpan(), `a type name is expected${typeAdvice.get(token?.text ?? "") ?? ""}`);
    this.pos++;
    const next = this.peek();
    if (token.text === "dyn" && next?.kind === "id" && next.spaceBefore) fail("E1101", token.span, `any type with a contract is written \`dyn<${next.text}>\``);
    const path: Ident[] = [{ name: token.text, span: token.span }];
    while (isOp(this.peek(), ".") && this.isGlued()) {
      this.pos++;
      path.push(this.readIdent("a type name is expected after `.`"));
    }
    const args = isOp(this.peek(), "<") && this.isGlued() && !this.isConstraint() ? this.readTypeArgs() : [];
    return { kind: "name", path, args, span: joinSpans(token.span, this.lastSpan()) };
  }

  // `(int, str)` is `tuple<int, str>`.
  private readTupleType(open: Token): TypeExpr {
    this.pos++;
    const items: TypeExpr[] = [];
    do items.push(this.readType());
    while (this.takeOp(","));
    if (!this.takeOp(")") || items.length < 2) fail("E1101", open.span, "parentheses in a type are a tuple of two types or more: `(int, str)`");
    return { kind: "tuple", items, span: joinSpans(open.span, this.lastSpan()) };
  }

  // `<…>` in front of the cursor holds a limit and not type arguments: `<0..100>`, `<min:1>`, `<enum: a>`.
  isConstraint(): boolean {
    if (!isOp(this.peek(), "<")) return false;
    const first = this.peek(1);
    if (isOp(this.peek(2), ":") && first && ["min", "max", "enum"].includes(first.text)) return true;
    for (let at = 1, depth = 0; ; at++) {
      const token = this.peek(at);
      if (!token) return false;
      if (isOp(token, "<", "(", "[")) depth++;
      else if (isOp(token, ">", ")", "]")) {
        if (depth-- === 0) return false;
      } else if (depth === 0 && isOp(token, "..", "..<")) return true;
    }
  }

  // `array<int, W * H>`.
  protected rejectSizeMath(at: number): void {
    const sign = this.peek(at);
    if (isOp(sign, "+", "-", "*", "/", "%")) fail("E1101", sign.span, "a size is one number or one name: name the result, `CELLS:const 4 * 4`, or nest the arrays, `array<array<T, W>, H>`");
  }

  readTypeArgs(advice = ""): TypeArg[] {
    const open = this.skip();
    const args: TypeArg[] = [];
    do {
      const token = this.peek();
      if (token?.kind === "int" && token.value !== undefined) {
        this.pos++;
        args.push({ kind: "value", value: token.value, span: token.span });
      } else {
        args.push({ kind: "type", type: this.readType() });
      }
    } while (this.takeOp(","));
    if (!this.takeOp(">")) {
      this.rejectSizeMath(0);
      const why = this.isConstraint() ? "a bound `<…>` goes on a variable, field or parameter, not inside a type" : `\`<\` is not closed: \`>\` is expected${advice}`;
      fail("E1101", this.peek()?.span ?? open.span, why);
    }
    return args;
  }
}
