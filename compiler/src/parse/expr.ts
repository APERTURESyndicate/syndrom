import type { Span } from "../diag.ts";
import type { Token } from "../lex/token.ts";
import { isBareType, type Arg, type BinaryOp, type Constraint, type Expr, type ExprOf, type Ident, type Marker, type Param, type RetType, type Shape, type TypeExpr } from "./ast.ts";
import { Cursor, fail, isKw, isOp, joinSpans, notValue, findOuter, source, isShowing } from "./cursor.ts";

const levels = { or: 1, and: 2, compare: 3, sum: 5, product: 6 } as const;
const binaryLevels = new Map<string, number>([
  ["or", levels.or],
  ["and", levels.and],
  ...["==", "!=", "<", ">", "<=", ">=", "in", "!in", "!has"].map((op): [string, number] => [op, levels.compare]),
  ["+", levels.sum],
  ["-", levels.sum],
  ["*", levels.product],
  ["/", levels.product],
  ["%", levels.product],
]);
const wordOperators = new Set(["has", "starts", "ends", "matches"]);
const valueWords = ["true", "false", "none", "unit", "fn", "await", "task"];

// What a call may start with; any other value has to be in brackets for that.
const maxInt = 2n ** 63n - 1n;
const receivers = new Set<Expr["kind"]>(["name", "field", "index", "at", "slice", "generic", "marked", "list", "str"]);

const isSign = (token: Token): boolean =>
  token.kind === "op" ? !isOp(token, "(", "[") : binaryLevels.has(token.text) || wordOperators.has(token.text);

// `Cell` in `Cell 1 0`.
const isMaking = (token: Token | undefined): boolean => token?.kind === "id" && /^[A-Z]/.test(token.text);

// `!= n "no"`: where a value begins right after a name, with no operator behind it; the end when there is no such.
function valueAfterName(rest: Token[]): number {
  let depth = 0;
  let found = rest.length;
  for (const [at, token] of rest.entries()) {
    if (depth === 0 && found === rest.length && at > 1 && rest[at - 1]?.kind === "id" && token.spaceBefore && !isSign(token)) found = at;
    else if (depth === 0 && at > found && token.spaceBefore && isSign(token)) return rest.length;
    if (isOp(token, "(", "[")) depth++;
    if (isOp(token, ")", "]")) depth--;
  }
  return found;
}

// `== 2 "two"`: where the right side of an operator ends and one more argument of the call begins. After a name nobody
// can tell: `== size "a"` may be a call.
function endOfOperand(rest: Token[]): number {
  let depth = 0;
  for (const [at, token] of rest.entries()) {
    const before = rest[at - 1];
    const isEnd = before && (["int", "float", "str"].includes(before.kind) || isOp(before, ")", "]") || isKw(before, "true", "false", "none"));
    if (depth === 0 && isEnd && token.spaceBefore && !isSign(token)) return at;
    // `a: n * m b: 1`: a name with a colon begins the next argument.
    if (depth === 0 && at > 1 && token.kind === "id" && token.spaceBefore && isOp(rest[at + 1], ":") && !rest[at + 1]?.spaceBefore && rest[at + 2]?.spaceBefore) return at;
    if (isOp(token, "(", "[")) depth++;
    if (isOp(token, ")", "]")) depth--;
  }
  return rest.length;
}

// Methods that people write after a whole expression.
const limiters = new Set(["max", "min", "clamp"]);

const aboutCell = "a cell of a grid has two numbers, and they go together: `field has (x, y)`";

// `v is V.A`: a call of a method that nobody has.
function aboutIs({ args }: ExprOf<"seq">): string {
  const word = args[0]?.value;
  return word?.kind === "name" && word.name === "is" ? "; a comparison is written `==`" : "";
}

function isPrefixSign(token: Token | undefined): boolean {
  return isOp(token, "-", "!");
}

const maxDigits = 100;
const maxWidth = 1000;
const shapeForm = /^([<>])?(0(?=[1-9]))?([1-9]\d*)?(?:([xXb])|(,)?(?:\.(\d+))?)$/;

export class ExprParser extends Cursor {
  // A lambda whose body is the block under the line; the statement parser fills it in.
  openLambda: ExprOf<"lambda"> | undefined;
  // A `match` that gives a value: its branches are the lines below.
  openMatch: ExprOf<"match"> | undefined;
  // How deep in the line the lambda stands.
  openDeep = 0;
  // Calls that stand in brackets of their own.
  private readonly grouped = new WeakSet<Expr>();
  // Inside `filter <…>` a glued `>` closes the filter.
  private angles = 0;

  // The whole right side, condition, brackets or `{…}`: the only place where a call needs no grouping.
  readWhole(): Expr {
    const first = this.readChoice(true);
    const sign = this.peek();
    if (!sign || !isOp(sign, "|")) return first;
    if (first.kind === "choice" && !this.grouped.has(first)) fail("E1101", sign.span, "`|` after a choice: put the choice in parentheses, `(a if ready else b) | …`");
    const stages: Expr[] = [];
    while (this.takeOp("|")) stages.push(this.readStage());
    return { kind: "pipe", source: first, stages, span: joinSpans(first.span, this.lastSpan()) };
  }

  // `cream if isOwned else dim`, `"-" if n < 0 else "+" if n > 0 else ""`.
  private readChoice(isWhole: boolean, from?: number): Expr {
    const start = this.pos;
    const then = this.readBinary(levels.or, isWhole, from);
    const word = this.peek();
    if (!word || !isKw(word, "if")) return then;
    if (!this.groupRest().some((token) => isKw(token, "else"))) {
      fail("E1101", word.span, "a choice of two has both values: `a if ready else b`; what is done only sometimes goes under a line with `if`");
    }
    if (this.isOpenCall(then)) this.failBeforeIf(start, word);
    this.pos++;
    const cond = this.readBinary(levels.or, true);
    const next = this.peek();
    if (!next || !isKw(next, "else")) fail("E1101", next?.span ?? word.span, "`else` is expected after the condition: `a if ready else b`");
    this.pos++;
    if (this.atEnd()) fail("E1101", next.span, "a value is expected after `else`");
    const other = this.inside(() => this.readChoice(false, start));
    return { kind: "choice", cond, then, other, span: joinSpans(then.span, other.span) };
  }

  // The right side of a line that may have more lines below.
  readRight(): Expr {
    const word = this.peek();
    if (!isKw(word, "match")) return this.readWhole();
    this.skip();
    if (this.atEnd()) fail("E1101", word.span, "a value is expected after `match`");
    const subject = this.readWhole();
    this.expectEnd();
    this.openMatch = { kind: "match", subject, arms: [], span: joinSpans(word.span, subject.span) };
    return this.openMatch;
  }

  // After `ret`: `200 "pong"` is an answer of a server, its status goes first.
  readResult(): Expr {
    const [status, body] = [this.peek(), this.peek(1)];
    const isPair = status?.kind === "int" && body && (body.kind !== "op" ? !isKw(body, "or", "and", "if") : isOp(body, "(", "["));
    if (!isPair) return this.readRight();
    const head = this.readAtomSlot();
    const value = this.readAtomSlot();
    return { kind: "seq", head, args: [{ value }], span: joinSpans(head.span, value.span) };
  }

  readStage(): Expr {
    const name = this.peek();
    if (name?.kind !== "id") fail("E1101", name?.span ?? this.lastSpan(), "a stage name is expected after `|`: filter, map, take …");
    const stage = this.readOperand();
    const next = this.peek();
    if (next && this.binaryLevel(next) !== undefined) {
      fail("E1101", next.span, `\`${next.text}\` after a pipeline stage: put the pipeline in parentheses`);
    }
    return stage;
  }

  // One value in a place where a call must be grouped.
  readAtomSlot(): Expr {
    return this.readPrefixed(() => this.readAtom());
  }

  // `x(int)<0..100>:mut 5`; the cursor stands at the name.
  readParam(): Param {
    const open = this.peek();
    if (open && isOp(open, "(")) fail("E1101", open.span, "the name first, then its type right against it: `value(int)`; there are no parentheses around them all");
    if (open && isOp(open, "*", ".", "..", "..<")) fail("E1101", open.span, "a list passes any number of values: args(list<int>)");
    if (open && isOp(open, "=>")) fail("E1101", open.span, "the body of a function goes on the lines below, indented with a Tab");
    const name = this.readIdent("a parameter `name(type)` or `->` is expected");
    if (!isOp(this.peek(), "(") || !this.isGlued()) {
      fail("E1101", name.span, `parameter \`${name.name}\` needs a type right against it: \`${name.name}(int)\``);
    }
    const from = this.pos;
    const { type, constraint } = this.readParenType();
    const markers = this.readMarkers();
    this.rejectEquals(`${name.name}${source(this.tokens.slice(from, this.pos))}`);
    const next = this.peek();
    const hasDefault = next !== undefined && !isOp(next, "->", "=>", ",") && !this.isTypedName();
    const value = hasDefault ? this.readAtomSlot() : undefined;
    return {
      name,
      type,
      ...(constraint && { constraint }),
      markers,
      ...(value && { default: value }),
      span: name.span,
    };
  }

  // `(type)` with the limit after it.
  readParenType(): { type: TypeExpr; constraint?: Constraint } {
    this.skip();
    const type = this.readType();
    const inner = isOp(this.peek(), "<") ? this.readConstraint() : undefined;
    if (inner) fail("E1101", inner.span, "a bound goes after the parenthesis: hp(int)<0..100>");
    const sign = this.peek();
    if (sign && isOp(sign, "[")) fail("E1101", sign.span, "type parameters go in `<…>`: list<int>");
    this.expectOp(")", "`)` is expected after the type");
    if (!isOp(this.peek(), "<") || !this.isGlued()) return { type };
    return { type, constraint: this.readConstraint() };
  }

  readConstraint(): Constraint {
    const open = this.skip();
    const first = this.peek();
    const isKey = isOp(this.peek(1), ":");
    const close = (): Span => {
      const end = this.expectOp(">", "`<` is not closed: `>` is expected");
      return joinSpans(open.span, end.span);
    };
    if (isKey && first?.text === "enum") {
      this.pos += 2;
      const values: Ident[] = [];
      do values.push(this.readIdent("names separated by commas are expected in `enum:`"));
      while (this.takeOp(","));
      return { kind: "enum", values, span: close() };
    }
    if (isKey) {
      const limits: { min?: Expr; max?: Expr } = {};
      do {
        const key = this.peek();
        if ((key?.text !== "min" && key?.text !== "max") || !isOp(this.peek(1), ":")) {
          fail("E1101", key?.span ?? this.lastSpan(), "a bound only has min:, max: and enum:");
        }
        if (limits[key.text]) fail("E1101", key.span, `\`${key.text}:\` is repeated`);
        this.pos += 2;
        limits[key.text] = this.readBinary(levels.sum, false);
      } while (this.takeOp(","));
      return { kind: "range", ...limits, span: close() };
    }
    const min = this.readBinary(levels.sum, false);
    const sign = this.peek();
    if (isOp(sign, "..<")) fail("E1101", sign.span, "both ends are part of a bound: `<0..99>`");
    this.expectOp("..", "a bound is written <0..100>, <min:0, max:100> or <enum: a, b>");
    const max = this.readBinary(levels.sum, false);
    return { kind: "range", min, max, span: close() };
  }

  // After `->`: `int`, `int<0..100>`, `T:ref<xs>`, `int, int`.
  readRetType(): RetType {
    const start = this.pos;
    const type = this.readType();
    if (type.kind === "ref" && this.isMarker() && ["ref", "mut"].includes(this.peek(1)?.text ?? "")) {
      this.readMarkers();
      fail("E1101", type.span, `the marker makes the result a reference by itself: \`-> ${source(this.tokens.slice(start + 1, this.pos))}\``);
    }
    if (isOp(this.peek(), "<") && this.isGlued()) {
      return { type, constraint: this.readConstraint(), markers: this.readMarkers() };
    }
    const markers = this.readMarkers();
    if (!isOp(this.peek(), ",")) return { type, markers };
    const items = [type];
    while (this.takeOp(",")) items.push(this.readType());
    return { type: { kind: "tuple", items, span: joinSpans(type.span, this.lastSpan()) }, markers };
  }

  private take(): Token {
    const token = this.peek();
    if (token) {
      this.pos++;
      return token;
    }
    const last = this.lastSpan();
    const word = this.tokens.at(-1)?.text;
    fail("E1101", last, word === undefined ? "a value is expected" : `a value is expected after \`${word}\``);
  }

  private binaryLevel(token: Token | undefined): number | undefined {
    if (!token) return undefined;
    if (token.kind === "op") {
      if (this.angles > 0 && token.text === ">" && !token.spaceBefore) return undefined;
      return binaryLevels.get(token.text);
    }
    if (token.kind === "kw") return binaryLevels.get(token.text);
    return this.isWordOperator(token) ? levels.compare : undefined;
  }

  // `has`, `starts`, `ends` and `matches` are ordinary names unless a value stands on both sides.
  private isWordOperator(token: Token): boolean {
    if (token.kind !== "id" || !wordOperators.has(token.text) || !token.spaceBefore || this.pos === 0) return false;
    const next = this.tokens[this.tokens.indexOf(token) + 1];
    return next !== undefined && next.spaceBefore && !isOp(next, "|", ")", "]", ",", ">", "<") && this.binaryNext(next);
  }

  private binaryNext(token: Token): boolean {
    return token.kind !== "op" || isOp(token, "(", "[", "-", "!");
  }

  // `from` is where the left side of the operator before this expression begins.
  private readBinary(minLevel: number, isWhole: boolean, from?: number): Expr {
    const outer = this.tall;
    this.tall = 0;
    const made = this.readChain(minLevel, isWhole, from);
    this.tall = Math.max(this.tall, outer);
    return made;
  }

  // A call without parentheses around it, `f x` or `!f x`.
  private isOpenCall(expr: Expr): boolean {
    return !this.grouped.has(expr) && (expr.kind === "seq" || (expr.kind === "unary" && this.isOpenCall(expr.arg)));
  }

  private readChain(minLevel: number, isWhole: boolean, from?: number): Expr {
    const start = this.pos;
    let left = this.readPrefixed(() => this.readOperand());
    // `!is_ready n` asks the call.
    if (isWhole && left.kind === "unary" && left.op === "!" && !this.grouped.has(left) && this.startsArg()) {
      const arg = this.readArgs(left.arg);
      left = { ...left, arg, span: joinSpans(left.span, arg.span) };
    }
    if (this.isOpenCall(left)) {
      const next = this.peek();
      if (!isWhole) {
        fail("E1101", left.span, `a call inside an expression goes in parentheses: ${this.waysToGroup(start, from)}${left.kind === "seq" ? aboutIs(left) : ""}${this.tokens[start - 1]?.text === "has" ? `; ${aboutCell}` : ""}`);
      }
      // A call ends at `and` and `or`; what `print` gives has nothing to do with either.
      const isEnd = next?.text === "or" || (next?.text === "and" && !isShowing(this.tokens[start]?.text));
      const isBinary = this.binaryLevel(next) !== undefined && !isEnd;
      if (next && (isBinary || isOp(next, "..", "..<"))) this.failUngrouped(start, next);
    }
    const sign = this.peek();
    if (left.kind === "unary" && left.op === "!" && !this.grouped.has(left) && sign && (isKw(sign, "in") || (sign.text === "has" && this.isWordOperator(sign)))) {
      const item = this.sourceFrom(start + 1);
      fail("E1101", left.span, `\`!\` goes with the word: \`${item} !${sign.text} …\``);
    }
    if (left.kind === "unary" && !this.grouped.has(left) && this.startsArg()) {
      const call = source([...this.tokens.slice(start + 1, this.pos), ...this.groupRest()]);
      fail("E1101", left.span, `a call after \`${left.op}\` goes in parentheses: \`${left.op}(${call})\``);
    }
    for (;;) {
      const op = this.peek();
      if (op && isOp(op, "..", "..<")) {
        if (minLevel > levels.compare + 1) return left;
        this.pos++;
        const sign = this.peek();
        if (sign && isOp(sign, "=") && !sign.spaceBefore) fail("E1101", sign.span, "both ends are part of a range: 0..9; without the last one it is 0..<10");
        const to = this.readBinary(levels.sum, false);
        this.grow();
        left = { kind: "range", from: left, to, ...(op.text === "..<" && { isOpen: true as const }), span: joinSpans(left.span, to.span) };
        const again = this.peek();
        if (isOp(again, "..", "..<")) fail("E1101", again.span, "a range is two numbers: a..b");
        continue;
      }
      const level = this.binaryLevel(op);
      if (!op || level === undefined || level < minLevel) return left;
      this.pos++;
      const next = this.peek();
      if (next && (!op.spaceBefore || !next.spaceBefore)) {
        const isTwice = isOp(next, op.text) && !next.spaceBefore;
        if (isTwice && isOp(op, "+", "-")) fail("E1101", op.span, `\`${op.text}=\` changes a number by one: \`a ${op.text}= 1\``);
        if (isTwice && isOp(op, "*")) fail("E1101", op.span, "a power is written `x pow y`");
        fail("E1101", op.span, `the binary \`${op.text}\` is separated by spaces on both sides: \`a ${op.text} b\``);
      }
      const isLeaving = op.text === "or" && isKw(next, "break", "next", "ret", "fail");
      const right = isLeaving ? this.readLeave() : this.readBinary(level + 1, op.text === "and" || op.text === "or", start);
      this.grow();
      left = { kind: "binary", op: op.text as BinaryOp, left, right, span: joinSpans(left.span, right.span) };
      const chained = this.peek();
      if (op.text === "has" && chained && this.startsArg()) fail("E1101", chained.span, `\`has\` asks about one value; ${aboutCell}`);
      if (level === levels.compare && chained && this.binaryLevel(chained) === levels.compare) {
        fail("E1101", chained.span, "comparisons do not chain: write `a < b and b < c`");
      }
    }
  }

  // `xs get 0 or next`, `find id or ret 404 "no such"`: what stands after `ret` and `fail` goes on to the end of the group.
  private readLeave(): Expr {
    const { text, span } = this.take();
    const word = text as ExprOf<"leave">["word"];
    const next = this.peek();
    const isBare = !next || isOp(next, ")", "]", ",", "|") || isKw(next, "if", "else");
    if (word === "break" || word === "next") {
      if (next && !isBare) fail("E1101", next.span, `nothing goes after \`${word}\`: it only leaves the ${word === "break" ? "loop" : "step of the loop"}`);
      return { kind: "leave", word, span };
    }
    if (isBare) {
      if (word === "fail") fail("E1101", span, "a value is expected after `fail`");
      return { kind: "leave", word, span };
    }
    if (isKw(next, "match")) fail("E1101", next.span, notValue("match"));
    const value = word === "ret" ? this.readResult() : this.readWhole();
    return { kind: "leave", word, value, span: joinSpans(span, value.span) };
  }

  private readPrefixed(readPrimary: () => Expr): Expr {
    const sign = this.peek();
    if (!sign || !isPrefixSign(sign)) return readPrimary();
    this.pos++;
    const next = this.peek();
    if (next?.spaceBefore) {
      const glued = `${sign.text}${next.text}`;
      const example = sign.text === "-" ? ` (in a declaration: \`x ${glued}\`)` : "";
      fail("E1101", sign.span, `\`${sign.text}\` is written right against the value: \`${glued}\`${example}`);
    }
    if (sign.text === "-" && next?.unit === undefined) {
      if (next?.value !== undefined) {
        this.pos++;
        return { kind: "int", value: -next.value, span: joinSpans(sign.span, next.span) };
      }
      if (next?.float !== undefined) {
        this.pos++;
        const text = `-${next.text}`;
        return { kind: "float", value: -next.float, text, span: joinSpans(sign.span, next.span) };
      }
    }
    if (!next) this.take();
    const arg = this.inside(() => this.readPrefixed(() => this.readAtom()));
    return { kind: "unary", op: sign.text as "-" | "!", arg, span: joinSpans(sign.span, arg.span) };
  }

  // An atom with the values that stand after it.
  private readOperand(): Expr {
    return this.readArgs(this.readAtom());
  }

  private readArgs(head: Expr): Expr {
    if (!receivers.has(head.kind) && !this.grouped.has(head)) return head;
    if (!this.startsArg()) return head;
    const args: Arg[] = [];
    const isLooked = head.kind === "name" && head.name === "dbg";
    while (this.startsArg()) {
      const from = this.pos;
      const arg = this.readArg();
      const within = this.grouped.has(arg.value) ? 1 : 0;
      args.push(isLooked ? { ...arg, text: source(this.tokens.slice(from + within, this.pos - within)) } : arg);
    }
    const isGrouped = this.grouped.has(head);
    return { kind: "seq", head, args, ...(isGrouped && { isGrouped }), span: joinSpans(head.span, this.lastSpan()) };
  }

  private readArg(): Arg {
    const token = this.peek();
    if (isOp(token, "<")) return { value: this.readAngle() };
    if (token?.kind === "id" && isOp(this.peek(1), ":") && this.isGlued(1) && this.peek(2)?.spaceBefore) {
      this.pos += 2;
      return { tag: { name: token.text, span: token.span }, value: this.readAtomSlot() };
    }
    return { value: this.readAtomSlot() };
  }

  private readAngle(): Expr {
    const open = this.skip();
    this.angles++;
    const body = this.readBinary(levels.or, true);
    this.angles--;
    const close = this.expectOp(">", "`<` is not closed: in a filter `>` stands right against the condition, and a comparison needs spaces: a < b");
    return { kind: "angle", body, span: joinSpans(open.span, close.span) };
  }

  // An argument is separated from what precedes it; a sign counts only when glued to its value.
  private startsArg(): boolean {
    const token = this.peek();
    if (!token?.spaceBefore) return false;
    if (isPrefixSign(token)) return this.isGlued(1);
    if (isOp(token, "<")) return this.isGlued(1);
    if (isOp(token, ".")) return this.isGlued(1) && (this.peek(1)?.kind === "id" || this.peek(1)?.kind === "int");
    if (isOp(token, "(", "[")) return true;
    if (token.kind === "id") return !this.isWordOperator(token) && !(token.text === "timeout" && this.isAwaiting);
    return token.kind === "int" || token.kind === "float" || token.kind === "str" || isKw(token, ...valueWords);
  }

  private isAwaiting = false;

  private readAtom(): Expr {
    return this.inside(() => this.readAtomInside());
  }

  private readAtomInside(): Expr {
    const token = this.take();
    const { span } = token;
    switch (token.kind) {
      case "int":
        if (token.value === undefined) break;
        return token.unit === undefined
          ? { kind: "int", value: token.value, span }
          : { kind: "measure", value: token.value, unit: token.unit, span };
      case "float":
        return { kind: "float", value: token.float ?? 0, text: token.text, span };
      case "str": {
        const parts = (token.parts ?? []).map((part) => {
          if (part.kind === "text") return { text: part.text, source: part.source, span: part.span };
          const inner = new ExprParser(part.tokens, span);
          inner.deep = this.deep;
          inner.isInText = true;
          const value = inner.readWhole();
          const expr = inner.readShape(value);
          inner.expectEnd();
          this.tall = Math.max(this.tall, inner.tall);
          return { expr, span: part.span };
        });
        return { kind: "str", parts, isRaw: token.isRaw ?? false, span };
      }
      case "id":
        return this.readPath({ kind: "name", name: token.text, span });
      case "kw":
        return this.readWordValue(token);
      case "op":
        if (token.text === "(") return this.readPath(this.readGroup(token));
        if (token.text === "[") return this.readList(token);
        if (token.text === "." && this.peek()?.kind === "int" && this.isGlued() && !/^(0|[1-9]\d*)$/.test(this.peek()?.text ?? "")) {
          fail("E1101", span, `a float has digits on both sides of the point: 0.${this.peek()?.text}`);
        }
        if (token.text === "." && (this.peek()?.kind === "id" || this.peek()?.kind === "int") && this.isGlued()) {
          const body = this.readPath(this.readStep({ kind: "name", name: "", span }, () => joinSpans(span, this.lastSpan())));
          return { kind: "member", body, span: body.span };
        }
        break;
    }
    fail("E1101", span, `a value is expected, not \`${token.text}\``);
  }

  // `:.2`, `:>8`, `:03`, `:,` and `:x` after a value in a string say how it is written.
  private readShape(value: Expr): Expr {
    const colon = this.peek();
    const rest = this.tokens.slice(this.pos + 1);
    const [first] = rest;
    if (!colon || !isOp(colon, ":") || !first || !(isOp(first, ".", ">", "<", ",") || first.kind === "int" || first.kind === "float" || this.isBased())) return value;
    const text = rest.map((token) => token.text).join("");
    const [whole, sign, zero, width, base, comma, digits] = (rest.some((token) => token.spaceBefore) ? undefined : shapeForm.exec(text)) ?? [];
    if (isOp(first, ".") && (whole === undefined || Number(digits) > maxDigits)) {
      fail("E1101", colon.span, `the digits after the point are written \`{x:.2}\`, from 0 to ${maxDigits}`);
    }
    if (whole === undefined || (sign && !width) || (zero && sign === "<") || Number(width ?? 0) > maxWidth || Number(digits ?? 0) > maxDigits) {
      fail("E1101", colon.span, `how a value is written goes in this order: \`>\` or \`<\` for the side, the width up to ${maxWidth}, \`,\` between the thousands and the digits after the point, as in \`{x:>8}\`, \`{n:03}\`, \`{n:,}\` and \`{x:>10,.2}\`; in place of the last two \`x\`, \`X\` or \`b\` writes an integer in another base, as in \`{n:02x}\``);
    }
    this.pos = this.tokens.length;
    const side = zero ? "zeros" : sign === "<" ? "left" : sign ? "right" : undefined;
    const shape: Shape = { text, ...(side && { side }), ...(width && { width: Number(width) }), isGrouped: comma !== undefined, ...(digits && { digits: Number(digits) }), ...(base && { base: base as "x" | "X" | "b" }) };
    return { kind: "shaped", value, shape, span: value.span };
  }

  // `task.done`, `task:mut` and `task == 5` are written by those who have called a variable so.
  isTaskName(markers: Marker[]): boolean {
    const next = this.peek();
    return (next?.kind === "op" && next.text !== "(") || markers.some(({ name }) => ["ref", "mut", "own"].includes(name));
  }

  private readWordValue(token: Token): Expr {
    const { span } = token;
    switch (token.text) {
      case "true":
      case "false":
        return { kind: "bool", value: token.text === "true", span };
      case "none":
      case "unit":
        return { kind: token.text, span };
      case "fn":
        return this.readLambda(token);
      case "await": {
        const outer = this.isAwaiting;
        this.isAwaiting = true;
        const task = this.readAtom();
        this.isAwaiting = outer;
        const word = this.peek();
        if (word?.kind !== "id" || word.text !== "timeout") {
          return { kind: "await", task, span: joinSpans(span, task.span) };
        }
        this.pos++;
        const timeout = this.readAtomSlot();
        return { kind: "await", task, timeout, span: joinSpans(span, timeout.span) };
      }
      case "task": {
        const markers = this.readMarkers();
        if (!this.peek() || this.isTaskName(markers)) failTaskName(span);
        const call = this.readOperand();
        return { kind: "task", markers, call, span: joinSpans(span, call.span) };
      }
      case "ret":
      case "fail":
      case "next":
      case "break":
        fail("E1101", span, `\`${token.text}\` is an action, not a value: you can leave from here after \`or\` (\`x xs get 0 or ${token.text}\`), in a \`match\` branch and in \`on_fail\``);
      case "if":
      case "match":
        fail("E1101", span, notValue(token.text));
    }
    fail("E1101", span, `a value is expected, but \`${token.text}\` is a reserved word`);
  }

  private readPath(head: Expr): Expr {
    let base = head;
    const to = (): Span => joinSpans(head.span, this.lastSpan());
    while (this.isGlued()) {
      const sign = this.peek();
      const next = this.peek(1);
      if (isOp(sign, ".") && this.isGlued(1)) {
        this.pos++;
        base = this.readStep(base, to);
        this.grow();
      } else if (isOp(sign, "<") && next && this.isGlued(1) && (base.kind === "name" || base.kind === "field")) {
        base = { kind: "generic", base, args: this.readTypeArgs("; a comparison is written with spaces: a < b"), span: to() };
      } else if (this.isMarker()) {
        base = { kind: "marked", base, markers: this.readMarkers(), span: to() };
      } else {
        this.rejectGlued(base, sign);
        break;
      }
    }
    return base;
  }

  // `f(1, 2)` and `items[0]` from other languages.
  private rejectGlued(base: Expr, sign: Token | undefined): void {
    if (isOp(sign, "!")) fail("E1101", sign.span, "`!` goes before a condition, `!isReady`; a value that may be absent is opened with `or`");
    if (base.kind !== "name" && base.kind !== "field") return;
    const name = base.kind === "name" ? base.name : base.name.name;
    if (isOp(sign, "[") && this.tokens.slice(this.pos).some((token) => isOp(token, "..", "..<", ":"))) {
      fail("E1101", sign.span, `\`take\`, \`skip\` and \`slice\` give a part of a list or string: \`(${name} skip 1)\``);
    }
    if (isOp(sign, "[")) fail("E1101", sign.span, `an index is written with a dot: \`${name}.0\` or \`${name}.(i)\``);
    if (!isOp(sign, "(")) return;
    if (this.peek(1)?.text === "array" && isOp(this.peek(2), "<")) for (let at = 3; this.peek(at) && !isOp(this.peek(at), ")"); at++) this.rejectSizeMath(at);
    const whole = source(this.tokens.slice(0, this.pos));
    if (isOp(this.peek(1), ")")) fail("E1101", sign.span, `no empty parentheses: a call without arguments is written \`${whole}\``);
    const comma = this.tokens.slice(this.pos).find((token) => isOp(token, ",", ")"));
    if (!isOp(comma, ",")) {
      const inner = this.peek(1);
      if (name === "range") fail("E1101", sign.span, "a range is written with two numbers, and both are included: 0..9");
      if (isOp(this.peek(2), ")") && inner?.kind !== "op") {
        fail("E1101", sign.span, `an argument follows a space, without parentheses: \`${name} ${inner?.text ?? "…"}\``);
      }
      fail("E1101", sign.span, `a space is needed between \`${name}\` and \`(\`: \`${name} (…)\``);
    }
    const message =
      isShowing(name)
        ? `\`${name}\` is written without parentheses and commas, and values stand one after another: \`${name} a b\``
        : `arguments are separated by spaces, without parentheses or commas: \`${name} a b\`, and inside an expression \`(${name} a b)\``;
    fail("E1101", sign.span, message);
  }

  // The step after a dot: a name, a number, a string or a computed key.
  private readStep(base: Expr, to: () => Span): Expr {
    const token = this.take();
    if (token.kind === "id") return { kind: "field", base, name: { name: token.text, span: token.span }, span: to() };
    if (token.kind === "int" && token.value !== undefined && token.unit === undefined) {
      const sign = this.peek();
      if (!isOp(sign, "..", "..<")) return this.wholeStep({ kind: "index", base, at: token.value < maxInt ? token.value : maxInt, span: to() });
      this.pos++;
      const from: Expr = { kind: "int", value: token.value, span: token.span };
      const end = this.readAtomSlot();
      return this.wholeStep({ kind: "slice", base, from, to: end, ...(sign.text === "..<" && { isOpen: true as const }), span: to() });
    }
    if (token.kind === "str") {
      this.pos--;
      const key = this.readAtom();
      return this.wholeStep({ kind: "at", base, key, span: to() });
    }
    if (isOp(token, "(")) {
      const key = this.readGroup(token);
      if (key.kind === "range") return this.wholeStep({ kind: "slice", base, from: key.from, to: key.to, ...(key.isOpen && { isOpen: true as const }), span: to() });
      return this.wholeStep({ kind: "at", base, key, span: to() });
    }
    fail("E1101", token.span, "a name, a number, a string or `(…)` is expected after `.`");
  }

  private wholeStep(element: ExprOf<"index" | "at" | "slice">): Expr {
    const sign = this.peek();
    if (isOp(sign, "!") && this.isGlued()) fail("E1101", sign.span, "an element has no `!` after it: `xs.(i)` is the element itself already, and the program stops when there is none");
    return element;
  }

  private readGroup(open: Token): Expr {
    if (isOp(this.peek(), ")")) fail("E1101", open.span, "empty parentheses `()`");
    const outer = this.angles;
    this.angles = 0;
    const first = this.readWhole();
    const items = [first];
    while (this.takeOp(",")) items.push(this.readWhole());
    this.angles = outer;
    const odd = this.peek();
    if (odd?.text === "step" && first.kind === "range") fail("E1101", odd.span, "`step` goes after the range, with no parentheses around the two: `for i in 0..100 step 10`");
    const before = this.tokens[this.pos - 1];
    const after = this.peek(1);
    if (odd && isOp(odd, ".") && !odd.spaceBefore && before && after?.kind === "id") {
      fail("E1101", odd.span, `a method of such a value is written with parentheses: \`(${before.text === "]" ? "[…]" : before.text}).${after.text}\``);
    }
    if (odd) this.rejectAfterNumber(odd);
    if (isOp(odd, "=>", "->")) fail("E1101", odd.span, "a lambda is written `fn x(int) => x * 2`");
    const close = this.expectOp(")", `unexpected \`${odd?.text ?? ""}\` after the value`);
    if (items.length === 1) {
      this.grouped.add(first);
      return first;
    }
    return { kind: "tuple", items, span: joinSpans(open.span, close.span) };
  }

  private readList(open: Token): Expr {
    const items: Expr[] = [];
    const outer = this.angles;
    this.angles = 0;
    let isPairs: boolean | undefined;
    while (!isOp(this.peek(), "]")) {
      const from = this.peek()?.span ?? open.span;
      items.push(this.readWhole());
      const isPair = this.takeOp("->") !== undefined;
      if (isPair) items.push(this.readWhole());
      if (isPairs !== undefined && isPairs !== isPair) fail("E1101", from, 'brackets hold only values or only pairs: `["Ann" -> 7, "Bob" -> 5]`');
      isPairs = isPair;
      if (!this.takeOp(",")) break;
    }
    this.angles = outer;
    if (isKw(this.peek(), "for")) fail("E1101", this.peek()?.span ?? open.span, "`map` makes a list out of another: xs | map (fn x(int) => x * 2)");
    const close = this.expectOp("]", "the elements of a list are separated by commas, and `]` closes the list");
    return { kind: "list", items, ...(isPairs && { isPairs }), span: joinSpans(open.span, close.span) };
  }

  private readLambda(word: Token): Expr {
    const markers = this.readMarkers();
    for (const { name, span } of markers) if (name !== "safe") fail("E1101", span, "a lambda takes no marker but `:safe`: `fn:safe line`");
    const captures: { name: Ident; marker: Marker }[] = [];
    if (this.peek()?.text === "capture" && isOp(this.peek(1), "[")) {
      this.pos += 2;
      do {
        const name = this.readIdent("a name with a marker is expected in `capture`: [state:mut]");
        const [marker, extra] = this.readMarkers();
        if (!marker || extra) fail("E1101", name.span, `capture \`${name.name}\` needs one marker: \`:ref\`, \`:mut\` or \`:own\``);
        captures.push({ name, marker });
      } while (this.takeOp(","));
      this.expectOp("]", "`]` closes the capture list");
    }
    const params: Param[] = [];
    for (let next = this.peek(); next && !isOp(next, "=>", "->"); next = this.peek()) {
      // In brackets the lines of a block run together, and its first word looks like the default of the parameter.
      if (next.span.line > word.span.line && !this.isTypedName()) fail("E1101", next.span, "a lambda in parentheses has the body `=> expression`; a block goes on the line below, and then the lambda is last in the line and has no parentheses");
      const isBare = next.kind === "id" && !(isOp(this.peek(1), "(") && this.isGlued(1));
      const last = params.at(-1);
      if (next.kind !== "id" && last && isBareType(last.type)) fail("E1101", next.span, `the body of a lambda goes after \`=>\`: \`fn ${last.name.name} => …\``);
      params.push(isBare ? this.readBareParam() : this.readParam());
    }
    const ret = this.takeOp("->") ? this.readRetType() : undefined;
    const node: ExprOf<"lambda"> = { kind: "lambda", isSafe: markers.length > 0, captures, params, ...(ret && { ret }), body: [], span: word.span };
    if (this.takeOp("=>")) {
      const outer = this.angles;
      this.angles = 0;
      node.body = this.readWhole();
      this.angles = outer;
    } else {
      this.expectEnd("the lambda has no body: `=> expression` or a block on the line below");
      this.openLambda = node;
      this.openDeep = this.deep;
    }
    node.span = joinSpans(word.span, this.lastSpan());
    return node;
  }

  // `fn n => n * 2`: whoever takes the lambda knows what `n` is.
  private readBareParam(): Param {
    const name = this.readIdent("a parameter is expected");
    const marker = this.peek();
    if (marker && isOp(marker, ":") && this.isGlued()) fail("E1101", marker.span, `a parameter with a marker needs its type too: \`${name.name}(int):mut\`; without a type it needs no marker`);
    return { name, type: { kind: "name", path: [{ name: "_", span: name.span }], args: [], span: name.span }, markers: [], span: name.span };
  }

  private sourceFrom(start: number): string {
    return source(this.tokens.slice(start, this.pos));
  }

  // `600.0 * share max 8.0` counts one thing or the other, and only the writer knows which.
  private waysToGroup(start: number, from?: number): string {
    const call = this.sourceFrom(start);
    let depth = 0;
    const word = this.tokens.slice(start, this.pos).findIndex((token, at) => {
      if (isOp(token, "(", "[")) depth++;
      if (isOp(token, ")", "]")) depth--;
      return at > 0 && depth === 0 && token.spaceBefore && limiters.has(token.text);
    });
    if (from === undefined || word < 0) return `\`(${call})\``;
    const left = source(this.tokens.slice(from, start + word));
    return `\`${source(this.tokens.slice(from, start))} (${call})\` or \`(${left}) ${this.sourceFrom(start + word)}\``;
  }

  private failUngrouped(start: number, op: Token): never {
    const word = this.tokens[start];
    if (word?.text === "lambda") fail("E1101", word.span, "a lambda is written `fn x(int) => x * 2`");
    // `Point a.x+b.x`: what stands together was meant together.
    if (!op.spaceBefore && !isOp(op, "..", "..<")) {
      const rest = this.groupRest().slice(1);
      const end = rest.findIndex((token, at) => at > 0 && token.spaceBefore);
      const right = source(end < 0 ? rest : rest.slice(0, end));
      const left = source(this.tokens.slice(this.lastArgStart(start), this.pos));
      fail("E1101", op.span, `\`${op.text}\` is separated by spaces, and an expression in an argument goes in parentheses: \`(${left} ${op.text} ${right})\``);
    }
    const call = this.sourceFrom(start);
    // `Cell 1 0 == Cell 1 0`: a value is made on both sides.
    const right = this.groupRest().slice(1);
    if (isMaking(word) && isMaking(right[0]) && right[1]?.spaceBefore && findOuter(right, isSign) < 0) {
      fail("E1101", op.span, `both values go in parentheses: \`(${call}) ${op.text} (${source(right)})\``);
    }
    const whole = `(${call})${op.spaceBefore ? " " : ""}${source(this.groupRest())}`;
    // The other reading: the operator belongs to the last argument.
    const last = this.lastArgStart(start);
    const rest = this.groupRest();
    const end = endOfOperand(rest);
    const more = rest.slice(end);
    const tail = source([...this.tokens.slice(last, this.pos), ...rest.slice(0, end)]);
    const other = `${source(this.tokens.slice(start, last))} (${tail})${more.length > 0 ? ` ${source(more)}` : ""}`;
    // `expect xs.len == 2 "two"`: what comes after the comparison is one more argument, so nothing else was meant.
    if (more.length > 0) fail("E1101", op.span, `an expression in an argument goes in parentheses: \`${other}\``);
    const isPrint = isShowing(this.tokens[start]?.text);
    // `need a != n "no"`: here nobody knows whether `n` is a function.
    const next = this.pos + valueAfterName(rest);
    if (next < this.pos + rest.length) {
      const front = source(this.tokens.slice(start, last));
      const callee = this.argStart(next, last);
      const [called, all] = [source(this.tokens.slice(callee, next)), source(this.tokens.slice(callee, this.pos + rest.length))];
      const asCall = `\`${front} (${source(this.tokens.slice(last, callee))} (${all}))\``;
      const asArgument = `\`${front} (${source(this.tokens.slice(last, next))}) ${source(this.tokens.slice(next, this.pos + rest.length))}\``;
      const both = isPrint ? asCall : `${asArgument}, or ${asCall} when \`${called}\` is a function`;
      fail("E1101", op.span, `an expression in an argument goes in parentheses: ${both}`);
    }
    // `print a > b`: what `print` gives has nothing to compare.
    if (isPrint) fail("E1101", op.span, `an expression in an argument goes in parentheses: \`${other}\``);
    const ways = `\`${whole}\` or \`${other}\``;
    fail("E1101", op.span, `a call before \`${op.text}\` goes in parentheses: ${ways}`);
  }

  // `say "yes" if ready else "no"`: the choice is an argument, or the call is one of the two values.
  private failBeforeIf(start: number, word: Token): never {
    const last = this.lastArgStart(start);
    const rest = source(this.groupRest());
    const asArgument = `\`${source(this.tokens.slice(start, last))} (${source(this.tokens.slice(last, this.pos))} ${rest})\``;
    const both = isShowing(this.tokens[start]?.text) ? asArgument : `${asArgument} or \`(${this.sourceFrom(start)}) ${rest}\``;
    fail("E1101", word.span, `a choice of two and a call go in parentheses: ${both}`);
  }

  // Tokens from here to the bracket that closes the current group.
  private groupRest(): Token[] {
    let depth = 0;
    let end = this.pos;
    for (; end < this.tokens.length; end++) {
      if (isOp(this.tokens[end], "(", "[")) depth++;
      else if (isOp(this.tokens[end], ")", "]") && depth-- === 0) break;
    }
    return this.tokens.slice(this.pos, end);
  }

  private lastArgStart(start: number): number {
    return this.argStart(this.pos, start);
  }

  // Where the argument that ends before `end` begins.
  private argStart(end: number, start: number): number {
    let at = end - 1;
    for (let depth = 0; at > start; at--) {
      if (isOp(this.tokens[at], ")", "]")) depth++;
      else if (isOp(this.tokens[at], "(", "[")) depth--;
      if (depth === 0 && this.tokens[at]?.spaceBefore) break;
    }
    return at;
  }
}

// Reads the tokens as one value and lets nothing remain after it.
export function failTaskName(span: Span): never {
  fail("E1101", span, "`task` is a reserved word: a call follows it, as in `task load_data`, and a `task` block goes on its own line and has no name; give the variable another name");
}

export function parseExpr(tokens: Token[], after: Span): Expr {
  const parser = new ExprParser(tokens, after);
  const expr = parser.readWhole();
  parser.expectEnd();
  return expr;
}
