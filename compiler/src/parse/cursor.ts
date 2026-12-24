import { DiagError, type Span } from "../diag.ts";
import type { Token } from "../lex/token.ts";
import type { Ident, Marker, TypeArg, TypeExpr } from "./ast.ts";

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

export const notValue = (word: string): string => `\`${word}\` is an action, not a value: declare the variable first and assign to it in the branches`;

export function source(tokens: Token[]): string {
  return tokens.map((token, i) => (i > 0 && token.spaceBefore ? ` ${token.text}` : token.text)).join("");
}

export function joinSpans(from: Span, to: Span): Span {
  // A span cannot cross lines, so an expression continued in brackets keeps the span of its start.
  return from.line === to.line ? { ...from, len: to.col + to.len - from.col } : from;
}

// What stands in place of a type in other languages.
const typeAdvice = new Map([
  ["(", ": a tuple is `tuple<int, str>`"],
  ["[", ": a list is `list<int>`"],
  ["*", ": an address is `ptr<int>`"],
]);

// Reads the tokens of one line; types and markers are read here because expressions contain them too.
export class Cursor {
  protected pos = 0;

  constructor(
    protected readonly tokens: Token[],
    // Where to point when the tokens have run out before the first one was read.
    protected readonly after: Span,
  ) {}

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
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

  expectEnd(message?: string): void {
    const extra = this.peek();
    if (!extra) return;
    const before = this.tokens[this.pos - 1];
    const next = this.peek(1);
    if (isOp(extra, ":") && before?.kind === "id" && next?.kind === "id") {
      fail("E1101", extra.span, `a type goes in parentheses: \`${before.text}(${next.text})\``);
    }
    if (isOp(extra, ":") && next?.kind === "int") {
      fail("E1101", extra.span, "there is no format after `:`: `pad_left` sets the width and `format_float` the digits after the point, both in std/text");
    }
    if (isOp(extra, ":") && !next) fail("E1101", extra.span, "no colon goes before a block: a block is indentation");
    if (isOp(extra, ".") && !extra.spaceBefore && next?.kind === "id" && before && !message) {
      fail("E1101", extra.span, `a method of such a value is written with parentheses: \`(${before.text === "]" ? "[…]" : before.text}).${next.text}\``);
    }
    // Only a name may stand right before a dot.
    const isLiteral = before && (["int", "float", "str"].includes(before.kind) || isOp(before, "]"));
    if (!message && isOp(extra, ".") && before?.kind === "int" && next?.kind !== "id") fail("E1101", extra.span, "a float has digits on both sides of the point: 1.0");
    if (!message && isOp(extra, ".") && isLiteral) fail("E1101", extra.span, 'a value before `.` goes in parentheses: ("abc").len');
    if (isOp(extra, ",") && this.tokens[0]?.text === "print") fail("E1101", extra.span, '`print` prints one value: print "{a} {b}"');
    if (isOp(extra, "=")) fail("E1101", extra.span, "`==` checks equality");
    if (isOp(extra, "=>", "->") && !message) fail("E1101", extra.span, "a lambda is written `fn x(int) => x * 2`");
    if (isOp(extra, "!") && !extra.spaceBefore && before?.kind === "id") fail("E1101", extra.span, "`!` is not written after a name");
    if (extra.text === "as" && next?.kind === "id") fail("E1101", extra.span, `converting to another type is a method: \`x.to_${next.text}\``);
    if (isKw(extra, "if")) fail("E1101", extra.span, notValue("if"));
    if (isKw(extra, "in")) fail("E1101", extra.span, "`has` checks whether a value is in a list: `xs has x`");
    if (extra.kind === "str" && !extra.spaceBefore && before?.kind === "id") {
      fail("E1101", before.span, `no letter is needed before a string: \`{x}\` values go into any string`);
    }
    const word = extra.kind === "kw" ? " is a reserved word and cannot be a name" : "";
    fail("E1101", extra.span, message ?? `unexpected \`${extra.text}\` in the line${word}`);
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
    return isOp(this.peek(), ":") && this.isGlued() && (name?.kind === "id" || name?.kind === "kw") && this.isGlued(1);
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
    const token = this.peek();
    if (token?.kind === "id" && (token.text === "ref" || token.text === "mut") && !isOp(this.peek(1), ",", ")", ">")) {
      this.pos++;
      const to = this.readType();
      return { kind: "ref", to, isMut: token.text === "mut", span: joinSpans(token.span, to.span) };
    }
    const isWord = token?.kind === "id" || isKw(token, "unit", "task");
    if (!isWord) fail("E1101", token?.span ?? this.lastSpan(), `a type name is expected${typeAdvice.get(token?.text ?? "") ?? ""}`);
    this.pos++;
    const path: Ident[] = [{ name: token.text, span: token.span }];
    while (isOp(this.peek(), ".") && this.isGlued()) {
      this.pos++;
      path.push(this.readIdent("a type name is expected after `.`"));
    }
    const args = isOp(this.peek(), "<") && this.isGlued() && !this.isConstraint() ? this.readTypeArgs() : [];
    return { kind: "name", path, args, span: joinSpans(token.span, this.lastSpan()) };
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
      } else if (depth === 0 && isOp(token, "..")) return true;
    }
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
      const why = this.isConstraint() ? "a bound `<…>` goes on a variable, field or parameter, not inside a type" : `\`<\` is not closed: \`>\` is expected${advice}`;
      fail("E1101", this.peek()?.span ?? open.span, why);
    }
    return args;
  }
}
