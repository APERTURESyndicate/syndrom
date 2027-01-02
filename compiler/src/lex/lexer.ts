import { DiagError, type Diag, type Span } from "../diag.ts";
import { mostDeep, reservedWords, unitSuffixes, type Inspect, type StrPart, type Token, type TokenKind } from "./token.ts";

// `fn paint tone(str)<enum: dark, light>`.
const limitWords = new Set(["min", "max", "enum"]);
// `!has` and `!in` are signs of their own.
const deniedWords = new Set(["has", "in"]);
const blockOpeners = new Set(["main", "fn", "if", "elif", "else", "while", "loop", "for", "match", "unsafe"]);
const directives = new Set(["script", "typed", "no_autoconst", "unsafe"]);
const longOps = new Set(["..", "->", "=>", "==", "!=", "<=", ">=", "+=", "-=", "*=", "/=", "%="]);
const shortOps = new Set("+ - * / % = < > ! ( ) [ ] | : , .".split(" "));
// How the signs of other languages are written here.
const foreignSigns: ReadonlyMap<string, string> = new Map([
  ["&&", "\"and\" is written as a word: `a and b`"],
  ["||", "\"or\" is written as a word: `a or b`"],
  ["{", "a block is written with indentation, and a map is `name:map` with `key -> value` lines below it"],
  ["}", "a block ends where its indentation ends"],
  [";", "a statement ends where its line ends"],
  ["'", "a string is written in double quotes"],
  ["#", "a comment starts with `//`"],
  ["&", "\"and\" is written `and`, and a reference is the `:ref` marker"],
  ["?", "a choice of two is `a if ready else b`, and a value that may be absent is `option<int>`"],
  ["@", "markers after a word set its properties: `fn:safe name`"],
  ["`", "a string is written in double quotes, and values in it as `{x}`"],
  ["$", "`{x}` puts a value into a string"],
  ["^", "a power is written `x pow y`, bit operations are `bit_xor` and others in std/math"],
  ["~", "bit operations are `bit_not` and others in std/math"],
]);
const closers: Record<string, string> = { "(": ")", "[": "]" };
const simpleEscapes = new Map([
  ["\\", "\\"],
  ['"', '"'],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const idStart = /^[\p{XID_Start}_]$/u;
const idContinue = /^\p{XID_Continue}$/u;
const digit = /^[0-9]$/;
const numberForms = String.raw`(?:0x[0-9a-fA-F]+(?:_[0-9a-fA-F]+)*|0b[01]+(?:_[01]+)*|[0-9]+(?:_[0-9]+)*)`;
const wholeNumber = new RegExp(`^${numberForms}$`);
const unitNumber = new RegExp(`^(${numberForms})_([a-z]+)$`);

// `500ms` and `24_hours`.
function unitAdvice(text: string): string {
  const [, digits, line, unit = ""] = /^(\d+(?:_\d+)*)(_?)([a-z]+)$/.exec(text) ?? [];
  if (line === "" && unitSuffixes.has(unit)) return `: a unit is separated with \`_\`, as in \`${digits}_${unit}\``;
  if (unit === "f" && line === "") return `: a float is written \`${digits}.0\`, and the digits after the point in a text are \`{x:.${digits}}\``;
  return line ? ": the units are ns, us, ms, s, min, h, d and kb, mb, gb" : "";
}
const decimalNumber = /^[0-9]+(?:_[0-9]+)*(?:\.[0-9]+(?:_[0-9]+)*)?(?:[eE][+-]?[0-9]+(?:_[0-9]+)*)?$/;
// The largest u64; whether a number fits its own type is for the checker.
const intLimit = 2n ** 64n - 1n;

type LineStart = { line: number; lineStart: number };
// Where a text part of a string begins.
type PartStart = { pos: number; span: Span };

// Unwinds out of the token being read; `resumeAt` is set when the reader has already skipped past it.
class LexFail extends Error {
  constructor(
    readonly diag: Diag,
    readonly resumeAt?: number,
  ) {
    super(diag.message);
  }
}

class Lexer {
  private readonly chars: string[];
  private readonly tokens: Token[] = [];
  private readonly inspects: Inspect[] = [];
  private readonly diags: Diag[] = [];
  private readonly parens: { sign: string; span: Span }[] = [];
  // The open `{` of the interpolations being read, each with the tokens inside it so far.
  private braces: { span: Span; tokens: Token[] }[] = [];
  // Index of the first token of the current line; a line continued in brackets is still the same one.
  private lineHead = 0;
  private pos = 0;
  private line = 1;
  private lineStart = 0;
  private level = 0;
  private codeSeen = false;
  private readonly seenDirectives = new Set<string>();

  constructor(
    private readonly file: string,
    src: string,
  ) {
    this.chars = Array.from(src);
    if (this.chars[0] === "\uFEFF") this.pos = this.lineStart = 1;
  }

  run(): { tokens: Token[]; inspects: Inspect[] } {
    while (this.pos < this.chars.length) this.readLine();
    for (const { sign, span } of this.parens) this.report(this.diag("E1101", span, `\`${sign}\` is not closed`));
    if (this.diags.length > 0) throw new DiagError(this.diags);
    this.closeBlocks(0);
    this.push("eof", this.pos, "", true);
    return { tokens: this.tokens, inspects: this.inspects };
  }

  private peek(offset = 0): string {
    return this.chars[this.pos + offset] ?? "";
  }

  private startsWith(text: string): boolean {
    for (let i = 0; i < text.length; i++) if (this.peek(i) !== text[i]) return false;
    return true;
  }

  private isLineEnd(): boolean {
    return this.pos >= this.chars.length || this.peek() === "\n" || this.startsWith("\r\n");
  }

  private isComment(): boolean {
    return this.peek() === "#" || this.startsWith("//");
  }

  private skipBlanks(): boolean {
    const start = this.pos;
    while (this.peek() === " " || this.peek() === "\t") this.pos++;
    return this.pos > start;
  }

  private span(start: number, end = this.pos): Span {
    return { file: this.file, line: this.line, col: start - this.lineStart + 1, len: end - start };
  }

  // The span of a token that began on the line `from` and may have ended on a later one: it covers the first line only.
  private spanFrom(start: number, from: LineStart): Span {
    let end = start;
    while (end < this.pos && this.chars[end] !== "\n" && this.chars[end] !== "\r") end++;
    return { file: this.file, line: from.line, col: start - from.lineStart + 1, len: end - start };
  }

  private diag(code: string, span: Span, message: string): Diag {
    return { code, span, message };
  }

  private fail(code: string, span: Span, message: string, resumeAt?: number): never {
    throw new LexFail(this.diag(code, span, message), resumeAt);
  }

  private report(diag: Diag): void {
    if (!this.diags.some((d) => d.span.line === diag.span.line)) this.diags.push(diag);
  }

  private push(kind: TokenKind, start: number, text: string, spaceBefore: boolean): void {
    this.tokens.push({ kind, text, span: this.span(start), spaceBefore });
  }

  private closeBlocks(level: number): void {
    for (; this.level > level; this.level--) this.push("dedent", this.pos, "", true);
  }

  private readLine(): void {
    const indentStart = this.pos;
    this.skipBlanks();
    if (this.isLineEnd() || this.isComment()) {
      this.readInspect();
      this.finishLine();
      return;
    }
    this.applyIndent(indentStart);
    if (this.parens.length === 0) this.lineHead = this.tokens.length;

    const header =
      !this.codeSeen && this.pos === indentStart && this.parens.length === 0 && this.isDirectiveStart();
    if (!header) this.codeSeen = true;

    let spaceBefore = true;
    let end = this.pos;
    while (!this.isLineEnd() && !this.isComment()) {
      const start = this.pos;
      const from = { line: this.line, lineStart: this.lineStart };
      try {
        const token = header && this.isDirectiveStart() ? this.readDirective() : this.readToken(spaceBefore);
        this.tokens.push(token);
        if (token.kind === "op") this.trackParen(token.text, token.span);
      } catch (error) {
        if (!(error instanceof LexFail)) throw error;
        this.report(error.diag);
        // Inside `{…}` the resume point is in the middle of the outer string, so that string is skipped whole.
        const resumeAt = this.braces.length > 0 ? undefined : error.resumeAt;
        this.pos = resumeAt ?? start;
        if (resumeAt === undefined) Object.assign(this, from);
        this.braces = [];
        this.skipRest();
        break;
      }
      end = this.pos;
      spaceBefore = this.skipBlanks();
    }
    if (this.parens.length === 0) this.tokens.push({ kind: "nl", text: "", span: this.span(end, end), spaceBefore });
    this.finishLine();
  }

  // `//? check name` stands on a line of its own.
  private readInspect(): void {
    if (!this.startsWith("//?")) return;
    let end = this.pos;
    while (end < this.chars.length && this.chars[end] !== "\n") end++;
    const text = this.chars.slice(this.pos, end).join("").trimEnd();
    const name = /^\/\/\?\s*check\s+(\S+)$/u.exec(text)?.[1];
    if (name === undefined) return;
    const span = this.span(this.pos, this.pos + Array.from(text).length);
    this.inspects.push({ name: name.normalize("NFC"), span });
  }

  private finishLine(): void {
    for (; !this.isLineEnd(); this.pos++) {
      if (this.peek() === "\r") this.report(this.diag("E1001", this.span(this.pos, this.pos + 1), "a lone `\\r`"));
    }
    if (this.peek() === "\r") this.pos++;
    if (this.peek() === "\n") this.nextLine();
  }

  private nextLine(): void {
    this.pos++;
    this.line++;
    this.lineStart = this.pos;
  }

  // A line with a broken indent stays on the current level.
  private applyIndent(start: number): void {
    const indent = this.chars.slice(start, this.pos);
    const space = indent.indexOf(" ");
    if (space >= 0) {
      const at = start + space;
      this.report(this.diag("E1001", this.span(at, at + 1), "a space at the start of a line: indent with Tab only"));
      return;
    }
    if (this.parens.length > 0) return;
    if (indent.length > this.level + 1) {
      this.report(this.diag("E1001", this.span(start), "the indentation is more than one Tab deeper than the previous one"));
    } else if (indent.length > this.level) {
      this.level = indent.length;
      this.push("indent", start, "", true);
    } else {
      this.closeBlocks(indent.length);
    }
  }

  private trackParen(sign: string, span: Span): void {
    if (closers[sign] !== undefined) {
      this.parens.push({ sign, span });
    } else if (sign === ")" || sign === "]") {
      const open = this.parens.pop();
      if (open && closers[open.sign] !== sign) {
        const message = `\`${open.sign}\` is closed by \`${closers[open.sign]}\`, not by \`${sign}\``;
        this.report(this.diag("E1101", span, message));
      }
    }
  }

  private isDirectiveStart(): boolean {
    return this.peek() === "!" && idStart.test(this.peek(1)) && !deniedWords.has(this.wordAt(this.pos + 1));
  }

  private wordAt(start: number): string {
    let end = start;
    while (idContinue.test(this.chars[end] ?? "")) end++;
    return this.chars.slice(start, end).join("");
  }

  private readDirective(): Token {
    const start = this.pos;
    const name = this.wordAt(start + 1);
    this.pos = start + 1 + Array.from(name).length;
    const text = `!${name}`;
    if (!directives.has(name)) this.fail("E1101", this.span(start), `unknown directive \`${text}\``);
    if (this.seenDirectives.has(name)) this.fail("E1101", this.span(start), `directive \`${text}\` is repeated`);
    this.seenDirectives.add(name);
    return { kind: "directive", text, span: this.span(start), spaceBefore: true };
  }

  private readToken(spaceBefore: boolean): Token {
    const c = this.peek();
    if (idStart.test(c)) return this.readWord(spaceBefore);
    if (digit.test(c)) return this.readNumber(spaceBefore);
    if (c === '"') return this.readString(spaceBefore);
    return this.readOperator(spaceBefore);
  }

  private isAfterDot(spaceBefore: boolean): boolean {
    const last = (this.braces.at(-1)?.tokens ?? this.tokens).at(-1);
    return !spaceBefore && last?.kind === "op" && last.text === ".";
  }

  private readWord(spaceBefore: boolean): Token {
    const start = this.pos;
    // A word after the dot of a path is a name even when it is reserved: `x.next`.
    const isField = this.isAfterDot(spaceBefore);
    const source = this.wordAt(start);
    this.pos += Array.from(source).length;
    const text = source.normalize("NFC");
    if (text === "raw" && !isField) {
      const wordEnd = this.pos;
      this.skipBlanks();
      if (this.peek() === '"') return this.readRawString(start, spaceBefore);
      this.pos = wordEnd;
    }
    return { kind: reservedWords.has(text) && !isField ? "kw" : "id", text, span: this.span(start), spaceBefore };
  }

  private readRawString(start: number, spaceBefore: boolean): Token {
    const quote = this.pos;
    const isTriple = this.startsWith('"""');
    const from = { line: this.line, lineStart: this.lineStart };
    this.pos += isTriple ? 3 : 1;
    const first = this.mark();
    let text = "";
    while (isTriple ? !this.startsWith('"""') : this.peek() !== '"') {
      if (this.pos >= this.chars.length || (!isTriple && this.isLineEnd())) this.failOpenString(quote, from);
      text += this.takeStringChar();
    }
    const parts: StrPart[] = text === "" ? [] : [this.textPart(text, first)];
    this.pos += isTriple ? 3 : 1;
    const source = this.chars.slice(start, this.pos).join("");
    return { kind: "str", text: source, span: this.spanFrom(start, from), spaceBefore, isRaw: true, parts };
  }

  private mark(): PartStart {
    return { pos: this.pos, span: this.span(this.pos, this.pos + 1) };
  }

  private textPart(text: string, { pos, span }: PartStart): StrPart {
    return { kind: "text", text, source: this.chars.slice(pos, this.pos).join(""), span };
  }

  // One character of a string that may span lines; a CRLF of the source reads as `\n`.
  private takeStringChar(): string {
    if (this.startsWith("\r\n")) this.pos++;
    const c = this.peek();
    if (c === "\n") this.nextLine();
    else this.pos++;
    return c;
  }

  private failOpenString(quote: number, from: LineStart): never {
    const span = { file: this.file, line: from.line, col: quote - from.lineStart + 1, len: 1 };
    this.fail("E1001", span, "the string is not closed", this.pos);
  }

  private readNumber(spaceBefore: boolean): Token {
    const start = this.pos;
    // After the dot of a path a number is an index: `t.0.1` has two of them.
    const isIndex = this.isAfterDot(spaceBefore);
    let text = this.wordAt(start);
    this.pos += Array.from(text).length;
    if (this.isBased(text)) return { kind: "id", text, span: this.span(start), spaceBefore };
    if (!isIndex && !/^0[xb]/.test(text)) {
      if (this.peek() === "." && digit.test(this.peek(1))) {
        const fraction = this.wordAt(this.pos + 1);
        this.pos += 1 + Array.from(fraction).length;
        text += `.${fraction}`;
      }
      // The word ends at the sign of an exponent: `1e-5` is read as `1e` first.
      const sign = this.peek();
      const exponent = sign === "-" || sign === "+" ? sign + this.wordAt(this.pos + 1) : "";
      if (/[eE]$/.test(text) && decimalNumber.test(text + exponent)) {
        this.pos += exponent.length;
        text += exponent;
      }
    }
    if (wholeNumber.test(text)) return this.intToken(start, text, text, spaceBefore);
    if (decimalNumber.test(text)) {
      const float = Number(text.replaceAll("_", ""));
      if (!Number.isFinite(float)) this.fail("E2101", this.span(start), `number \`${text}\` does not fit in a float`);
      return { kind: "float", text, span: this.span(start), spaceBefore, float };
    }
    const [, digits, unit] = unitNumber.exec(text) ?? [];
    if (digits !== undefined && unit !== undefined && unitSuffixes.has(unit)) {
      return { ...this.intToken(start, text, digits, spaceBefore), unit };
    }
    this.fail("E1001", this.span(start), `invalid number \`${text}\`${unitAdvice(text)}`);
  }

  // `{n:02x}`, `{n:>8b}`: how a number is written in a string.
  private isBased(text: string): boolean {
    if (!/^[0-9]+[xXb]$/.test(text) || this.peek() !== "}") return false;
    const tokens = this.braces.at(-1)?.tokens ?? [];
    const sign = tokens.at(-1)?.text;
    return sign === ":" || ((sign === ">" || sign === "<") && tokens.at(-2)?.text === ":");
  }

  private intToken(start: number, text: string, digits: string, spaceBefore: boolean): Token {
    const value = BigInt(digits.replaceAll("_", ""));
    if (value > intLimit) this.fail("E2101", this.span(start), `number \`${text}\` does not fit in any integer type`);
    return { kind: "int", text, span: this.span(start), spaceBefore, value };
  }

  private readOperator(spaceBefore: boolean): Token {
    const start = this.pos;
    const c = this.peek();
    const pair = c + this.peek(1);
    if (c === ":" && this.isBlockColon()) {
      const isHead = this.tokens[this.lineHead]?.text === "fn" && !this.tokens.slice(this.lineHead).some((token) => token.text === "->");
      const isTyped = isHead && /^:[ \t]+[^ \t/#\r\n]/.test(this.chars.slice(this.pos, this.pos + 80).join(""));
      const message = isTyped
        ? "a type goes in parentheses, `a(int)`, and the type of the result follows an arrow: `fn f a(int) -> int`"
        : "`:` is not needed here: a new line indented with a Tab opens the block";
      this.fail("E1101", this.span(start, start + 1), message);
    }
    let text = c;
    if (c === "!" && deniedWords.has(this.wordAt(start + 1))) text = `!${this.wordAt(start + 1)}`;
    else if (pair === ".." && this.peek(2) === "<") text = "..<";
    else if (longOps.has(pair)) text = pair;
    else if (foreignSigns.has(pair)) this.failSign(pair);
    else if (!shortOps.has(c)) this.failSign(c);
    this.pos += text.length;
    return { kind: "op", text, span: this.span(start), spaceBefore };
  }

  private failSign(sign: string): never {
    const isLoop = sign === ";" && this.tokens[this.lineHead]?.text === "for";
    const advice = isLoop ? "a loop over numbers is `for i in 0..9`, and both ends are part of it" : foreignSigns.get(sign);
    const message = `invalid character \`${sign === "\r" ? "\\r" : sign}\`${advice ? `: ${advice}` : ""}`;
    this.fail("E1001", this.span(this.pos, this.pos + sign.length), message);
  }

  // `if x > 3:` from other languages. A marker is glued to its name: `for item:mut in items`.
  private isBlockColon(): boolean {
    const head = this.tokens[this.lineHead];
    if (this.parens.length > 0 || this.braces.length > 0 || head?.kind !== "kw") return false;
    if (!blockOpeners.has(head.text) || idContinue.test(this.peek(1))) return false;
    // `match load path level: 2` names an argument; the head of a function has none.
    const before = this.tokens.at(-1);
    const isTag = head.text !== "fn" && before?.kind === "id" && this.tokens.length - this.lineHead > 2;
    if (this.tokens.at(-2)?.text === "<" && limitWords.has(before?.text ?? "")) return false;
    const end = this.chars.indexOf("\n", this.pos);
    return !isTag || /^:\s*(\/\/|#|$)/.test(this.chars.slice(this.pos, end < 0 ? undefined : end).join(""));
  }

  private readString(spaceBefore: boolean): Token {
    const start = this.pos;
    const isTriple = this.startsWith('"""');
    if (isTriple && this.braces.length > 0) {
      this.fail("E1101", this.span(start, start + 3), "a multi-line string inside `{…}`");
    }
    const from = { line: this.line, lineStart: this.lineStart };
    this.pos += isTriple ? 3 : 1;
    const parts: StrPart[] = [];
    let chunk = "";
    let first = this.mark();
    const flush = (): void => {
      if (chunk !== "") parts.push(this.textPart(chunk, first));
      chunk = "";
    };
    while (isTriple ? !this.startsWith('"""') : this.peek() !== '"') {
      const c = this.peek();
      if (this.isLineEnd()) {
        if (!isTriple) this.failUnterminated(start);
        if (this.pos >= this.chars.length) this.failOpenString(start, from);
        chunk += this.takeStringChar();
      } else if (c === "\\") {
        chunk += this.readEscape(start, isTriple);
      } else if ((c === "{" || c === "}") && this.peek(1) === c) {
        chunk += c;
        this.pos += 2;
      } else if (c === "{") {
        flush();
        const { span } = this.mark();
        parts.push({ kind: "expr", tokens: this.readInterpolation(), span });
        first = this.mark();
      } else if (c === "}" || c === "\r") {
        const message = c === "}" ? "a lone `}` in a string: write `}}`" : "a lone `\\r`";
        this.fail("E1001", this.span(this.pos, this.pos + 1), message);
      } else {
        chunk += c;
        this.pos++;
      }
    }
    flush();
    this.pos += isTriple ? 3 : 1;
    const text = this.chars.slice(start, this.pos).join("");
    return { kind: "str", text, span: this.spanFrom(start, from), spaceBefore, parts };
  }

  // Inside `{…}` the line ran out while looking for the brace, so the brace is what is reported.
  private failUnterminated(quote: number): never {
    const brace = this.braces.at(-1);
    if (brace) this.fail("E1101", brace.span, "`{` is not closed before the end of the line");
    this.fail("E1001", this.span(quote, quote + 1), "the string is not closed");
  }

  private readEscape(quote: number, isTriple: boolean): string {
    const start = this.pos;
    this.pos++;
    if (this.isLineEnd()) {
      if (!isTriple) this.failUnterminated(quote);
      this.fail("E1001", this.span(start), "a backslash at the end of a line does not continue it: the backslash itself is written `\\\\`");
    }
    const sign = this.peek();
    this.pos++;
    const simple = simpleEscapes.get(sign);
    if (simple !== undefined) return simple;
    if (sign === "u" && this.peek() === "{") {
      this.pos++;
      let hex = "";
      for (; /^[0-9a-fA-F]$/.test(this.peek()); this.pos++) hex += this.peek();
      const code = Number.parseInt(hex, 16);
      const isScalar = code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      if (hex.length <= 6 && isScalar && this.peek() === "}") {
        this.pos++;
        return String.fromCodePoint(code);
      }
    }
    const advice = sign === "u" ? "a character by its number is `\\u{1F600}`" : 'a backslash is written `\\\\`, and a string without escapes is `raw "…"`';
    this.fail("E1001", this.span(start), `invalid escape in a string: ${advice}`);
  }

  private readInterpolation(): Token[] {
    const brace = this.span(this.pos, this.pos + 1);
    if (this.braces.length >= mostDeep) this.fail("E1101", brace, `strings go no more than ${mostDeep} levels deep: put a part of this one into a variable`);
    const tokens: Token[] = [];
    this.braces.push({ span: brace, tokens });
    this.pos++;
    const open: Token[] = [];
    for (;;) {
      const spaceBefore = this.skipBlanks();
      if (this.isLineEnd()) this.fail("E1101", brace, "`{` is not closed before the end of the line");
      if (this.peek() === "}") break;
      if (this.isComment()) {
        this.fail("E1001", this.span(this.pos, this.pos + 1), "a comment inside `{…}` in a string");
      }
      const token = this.readToken(spaceBefore);
      if (token.kind === "op" && closers[token.text] !== undefined) open.push(token);
      else if (token.kind === "op" && (token.text === ")" || token.text === "]")) open.pop();
      tokens.push(token);
    }
    this.pos++;
    if (tokens.length === 0) this.fail("E1101", brace, "an empty `{}` in a string");
    if (open[0]) this.fail("E1101", open[0].span, `\`${open[0].text}\` is not closed`);
    this.braces.pop();
    return tokens;
  }

  // Recovery: drops the rest of the line but keeps the bracket count, so that the lines that follow
  // are not taken for a continuation (or for new statements) by mistake.
  private skipRest(): void {
    while (!this.isLineEnd() && !this.isComment()) {
      if (this.peek() === '"') {
        this.skipString();
        continue;
      }
      this.trackParen(this.peek(), this.span(this.pos, this.pos + 1));
      this.pos++;
    }
  }

  private skipString(): void {
    if (this.startsWith('"""')) {
      this.skipTripleString();
      return;
    }
    if (this.isRawQuote()) {
      this.pos++;
      while (!this.isLineEnd() && this.peek() !== '"') this.pos++;
      if (this.peek() === '"') this.pos++;
      return;
    }
    this.pos++;
    let depth = 0;
    while (!this.isLineEnd()) {
      const c = this.peek();
      if (depth > 0 && c === '"') {
        this.skipString();
        continue;
      }
      this.pos++;
      if (depth === 0) {
        if (c === '"') return;
        if (c === "\\" && !this.isLineEnd()) this.pos++;
        else if (c === "{" && this.peek() === "{") this.pos++;
        else if (c === "{") depth++;
      } else if (c === "}") {
        depth--;
      }
    }
  }

  private isRawQuote(): boolean {
    let end = this.pos;
    while (this.chars[end - 1] === " " || this.chars[end - 1] === "\t") end--;
    return this.chars.slice(end - 3, end).join("") === "raw" && !idContinue.test(this.chars[end - 4] ?? "");
  }

  private skipTripleString(): void {
    this.pos += 3;
    while (this.pos < this.chars.length && !this.startsWith('"""')) {
      if (this.peek() === "\n") this.nextLine();
      else this.pos++;
    }
    this.pos = Math.min(this.pos + 3, this.chars.length);
  }
}

export function lexFile(file: string, src: string): { tokens: Token[]; inspects: Inspect[] } {
  return new Lexer(file, src).run();
}

export function lex(file: string, src: string): Token[] {
  return lexFile(file, src).tokens;
}
