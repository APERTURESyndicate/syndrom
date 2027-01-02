import { DiagError, type Diag, type Span } from "../diag.ts";
import { mostDeep, type Inspect, type Token } from "../lex/token.ts";
import type {
  AliasDecl,
  AssignOp,
  Binding,
  EnumDecl,
  Expr,
  ExprOf,
  ExternDecl,
  Field,
  FnDecl,
  FnHead,
  GenericParam,
  Ident,
  ImplDecl,
  Item,
  Marker,
  MatchArm,
  OnFail,
  Param,
  Pattern,
  Program,
  Reading,
  SelectArm,
  ServerPart,
  Stmt,
  StmtOf,
  StructDecl,
  TraitDecl,
  UseDecl,
} from "./ast.ts";
import { isCli, readCli } from "./cli.ts";
import { fail, isKw, isOp, notValue, findOuter, source } from "./cursor.ts";
import { statementAdvice } from "../habits.ts";
import { ExprParser, failTaskName, parseExpr } from "./expr.ts";
import { buildLines, type Line } from "./lines.ts";
import { stepAt, strangeOpener } from "./openers.ts";
import { isSecondName } from "./second-name.ts";
import { expectElement, isTreeLine, isUi, readDrawUi, readTreeLine } from "./ui.ts";

const assignOps = new Set<string>(["=", "+=", "-=", "*=", "/=", "%="] satisfies AssignOp[]);
// Markers that only a declaration has; `name:const 5` cannot be a call.
export const declMarkers: ReadonlySet<string> = new Set(
  "pub const var shadow input words map set atomic strict clamp wrap regex sql secret comptime".split(" "),
);
// In `!typed` files the names of the basic types are reserved: `int num 5`.
const typedNames = new Set(
  "int float bool str i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 list map set array buf option result chan".split(" "),
);
// What a branch of a `match` with a value may do instead of giving one.
const exitWords = ["ret", "fail", "recover", "break", "next"];
// The signs that a type of one's own can give a meaning to.
export const ownSigns = ["+", "-", "*", "/", "%"];
const itemWords = ["use", "fn", "struct", "enum", "trait", "impl", "extern", "test", "main"];

// `bench "name"` with lines below. `bench` is a name like any other everywhere else.
export function isBenchLine({ tokens, children }: Line): boolean {
  const [word, title] = tokens;
  return word?.kind === "id" && word.text === "bench" && title?.kind === "str" && children.length > 0;
}

// The number in `repeat 3` with lines below it, a loop of other languages. `repeat Hero` with fields is a variable.
function repeated({ tokens, children }: Line): string | undefined {
  const [first, count, times] = tokens;
  const below = children[0]?.tokens[0];
  if (first?.text !== "repeat" || !count?.spaceBefore || !below || tokens.length > 3 || (times && times.text !== "times")) return undefined;
  const isName = count.kind === "id" && !/^[_\p{Lu}]/u.test(count.text);
  if (!isName && count.kind !== "int") return undefined;
  return isOp(below, "|") || below.text === "on_fail" ? undefined : count.text;
}

// `else if` goes on with the chain, so that this one mistake does not leave the next `else` without its `if`.
function isElseIf(line: Line | undefined): boolean {
  return isKw(line?.tokens[0], "else") && isKw(line?.tokens[1], "if");
}

export function isOnFail(line: Line | undefined): line is Line {
  return isKw(line?.tokens[0], "on_fail");
}

// `assert n < 5 "too big"`: the message needs a comma, or it would be an argument.
function rejectMessage(tokens: Token[]): void {
  const [first] = tokens;
  const [before, last] = tokens.slice(-2);
  const isOperand = before && (["id", "int", "float", "str"].includes(before.kind) || isOp(before, ")", "]")) && !["has", "starts", "ends", "matches"].includes(before.text);
  if (last?.kind !== "str" || !last.spaceBefore || !isOperand) return;
  const inner = tokens.slice(0, -1);
  const isCompared = findOuter(inner, (token) => isOp(token, "==", "!=", "<", ">", "<=", ">=")) >= 0;
  const isGroup = isOp(first, "(") && findOuter(inner.slice(1), (token) => isOp(token, ")")) === inner.length - 2;
  if (!isCompared && !isGroup && !isOp(first, "!")) return;
  fail("E1101", last.span, "the message of `assert` goes after a comma: `assert n < 5, \"too big\"`");
}

// `frame dt`, but not a collection or a structure with this name: `frame words`, `frame Rect`.
function isFrame(tokens: Token[]): boolean {
  const [, name, more] = tokens;
  return !more && name?.kind === "id" && !/^\p{Lu}/u.test(name.text) && !["words", "map", "set"].includes(name.text);
}

// What a value can be written into.
function isPlace(expr: Expr): boolean {
  return expr.kind === "name" || ((expr.kind === "field" || expr.kind === "index" || expr.kind === "at") && isPlace(expr.base));
}

function isStage(line: Line): boolean {
  return isOp(line.tokens[0], "|");
}

class Parser {
  readonly diags: Diag[] = [];
  private readonly directives = new Set<string>();
  private unsafeSpan: Span | undefined;
  // The file has `use std/ui`.
  private hasUi = false;
  // Neither `main` nor `!script`: lines that run may stand at the top.
  private isOpen = false;
  // The names whose first line at the top has been `x = 5`: the next one changes them.
  private readonly begun = new Set<string>();
  // The structs and enums that the file declares.
  private readonly ownTypes = new Set<string>();
  // The lines stand under `ui`, where `row gap 8` is an element.
  private isTree = false;
  // How deep the lines being read stand.
  private deep = 0;

  constructor(private readonly file: string) {}

  run(lines: Line[], inspects: Inspect[]): Program {
    const { directives, file } = this;
    let at = 0;
    for (; lines[at]?.tokens[0]?.kind === "directive"; at++) {
      const line = lines[at];
      if (!line) break;
      for (const token of line.tokens) {
        if (token.kind === "directive") {
          directives.add(token.text.slice(1));
          if (token.text === "!unsafe") this.unsafeSpan ??= token.span;
        } else {
          this.attempt(() => fail("E1101", token.span, `unexpected \`${token.text}\` in the directive line`));
          break;
        }
      }
      this.rejectChildren(line.children);
    }
    const isScript = directives.has("script");
    this.hasUi = lines.some(({ tokens }) => isKw(tokens[0], "use") && source(tokens.slice(1)).split(" ")[0] === "std/ui");
    for (const { tokens } of lines) {
      const name = isKw(tokens[0], "struct", "enum") ? tokens.find((token) => token.kind === "id" && token.spaceBefore) : undefined;
      if (name) this.ownTypes.add(name.text);
    }
    const program: Program = { file, directives, ...(this.unsafeSpan && { unsafeSpan: this.unsafeSpan }), isScript, items: [], main: [], consts: [], inspects };
    this.isOpen = !isScript && !lines.some(({ tokens }) => isKw(tokens[0], "main"));
    while (at < lines.length) at = this.readTopLine(lines, at, program);
    if (this.diags.length > 0) throw new DiagError(this.diags);
    return program;
  }

  // Reads the lines of a block whose kind only the checker knows.
  readBlock(lines: Line[]): Stmt[] {
    const body: Stmt[] = [];
    if (!this.goDeeper(lines, 1)) return body;
    for (let at = 0; at < lines.length; ) at = this.readStatement(lines, at, body);
    this.deep--;
    return body;
  }

  private goDeeper([first]: Line[], levels: number): boolean {
    if (this.deep + levels > mostDeep) {
      if (first) this.attempt(() => fail("E1101", first.span, `blocks go no more than ${mostDeep} levels deep: move a part of them into a function`));
      return false;
    }
    this.deep += levels;
    return true;
  }

  readTree(lines: Line[]): Stmt[] {
    return this.readAs(true, lines);
  }

  readCode(lines: Line[]): Stmt[] {
    return this.readAs(false, lines);
  }

  private readAs(isTree: boolean, lines: Line[]): Stmt[] {
    const before = this.isTree;
    this.isTree = isTree;
    const body = this.readBlock(lines);
    this.isTree = before;
    return body;
  }

  attempt<T>(read: () => T): T | undefined {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      this.diags.push(...error.diags.slice(0, 1));
      return undefined;
    }
  }

  rejectChildren(lines: Line[]): void {
    const [child] = lines;
    if (child) this.attempt(() => fail("E1001", child.span, "an indented line without a line that opens it"));
  }

  // `ret Game` and `game = Game` with the fields below: only a declaration builds a value of a block.
  private rejectFields(lines: Line[]): void {
    const [child] = lines;
    if (child) {
      this.attempt(() => fail("E1101", child.span, "fields and elements on the lines below only come with a declaration: collect the value in a variable (`game Game`, fields below) and write its name here"));
    }
  }

  private readTopLine(lines: Line[], at: number, program: Program): number {
    const line = lines[at];
    if (!line) return at + 1;
    const first = line.tokens[0];
    if (isKw(first, "main")) {
      this.readMain(line, program);
      return at + 1;
    }
    if (isKw(first, ...itemWords) || isBenchLine(line) || this.isAlias(line, program.isScript)) {
      const item = this.readItem(line);
      if (item) program.items.push(item);
      return at + 1;
    }
    if (isUi(line, this.hasUi)) {
      const ui = this.readUi(line);
      if (ui) program.items.push(ui);
      return at + 1;
    }
    if (program.isScript || !first) return this.readStatement(lines, at, program.main);
    const from = this.diags.length;
    const advice = statementAdvice(first.text);
    const { length } = line.tokens;
    // `def f(a)`, `class Hero` with lines below, `import os`: a constant would have a value and nothing else.
    const isImport = ["import", "include", "require"].includes(first.text);
    const isNamed = isKw(line.tokens[1], ...itemWords) || (line.tokens[1]?.kind === "id" && (length > 2 || line.children.length > 0));
    if (advice && first.kind === "id" && length > 1 && (isImport || isNamed)) {
      this.attempt(() => fail("E1101", first.span, advice));
      return at + 1;
    }
    const body: Stmt[] = [];
    const next = this.readStatement(lines, at, body);
    const [stmt] = body;
    if (stmt?.kind === "decl" && stmt.isTemp) {
      this.attempt(() => fail("E1101", line.span, `a temporary variable lives in a block such as \`if\` or \`while\`: a module constant is written \`${stmt.name.name} …\``));
      return next;
    }
    const isBare = stmt?.kind === "line" && !stmt.init && stmt.block.length === 0;
    if (stmt?.kind === "decl" || (stmt?.kind === "line" && !isBare)) program.consts.push(stmt);
    else if (stmt && this.diags.length === from) {
      const isKnown = program.consts.some((one) => (one.kind === "decl" ? one.name : one.kind === "line" ? one.head : undefined)?.name === first.text);
      const isValue = stmt.kind === "assign" && stmt.op === "=" && stmt.target.kind === "name" && !(this.isOpen && isKnown) && !this.begun.has(first.text);
      if (isValue) this.begun.add(first.text);
      if (this.isOpen && !isValue) {
        program.loose ??= line.span;
        program.consts.push(stmt);
        return next;
      }
      if (this.isOpen) this.attempt(() => fail("E1101", line.span, `a variable is declared without \`=\`: \`${first.text} ${source(line.tokens.slice(2))}\``));
      if (this.isOpen) return next;
      const why = isValue ? `a module constant is written without \`=\`: \`${first.text} ${source(line.tokens.slice(2))}\`` : "statements outside of `fn` and `main`: move them into `main`";
      this.attempt(() => fail("E1101", line.span, why));
    }
    return next;
  }

  // Only a script may have a line `type make Hero` at the top: `type` is a variable there, and `make` a function.
  private isAlias(line: Line, isScript: boolean): boolean {
    const [first, name] = line.tokens;
    if (!isScript && first?.kind === "id" && first.text === "type" && name?.kind === "id" && line.tokens.length > 2) return true;
    return isSecondName(line, (one) => this.ownTypes.has(one));
  }

  private readMain(line: Line, program: Program): void {
    const isSecond = program.mainSpan !== undefined;
    const read = this.readOpener(line, () => {
      if (program.isScript) fail("E1101", line.span, "a `!script` needs no `main` block: write the statements without it");
      if (isSecond) fail("E1101", line.span, "a second `main` block");
      const [, sign] = line.tokens;
      if (sign && isOp(sign, "(")) fail("E1101", sign.span, "`main` is written without parentheses, and the program arguments are in `args`");
      new ExprParser(line.tokens.slice(1), line.span).expectEnd();
      return true;
    });
    program.mainSpan = line.span;
    if (read.head) program.main = read.body;
  }

  private readItem(line: Line): Item | undefined {
    const [word] = line.tokens;
    switch (word?.text) {
      case "use":
        return this.attempt(() => {
          const decl = this.readUse(line);
          this.rejectChildren(line.children);
          return decl;
        });
      case "fn":
        return this.readFn(line);
      case "struct":
        return this.readStruct(line);
      case "enum":
        return this.readEnum(line);
      case "trait":
        return this.readTrait(line);
      case "impl":
        return this.readImpl(line);
      case "extern":
        return this.readExtern(line);
      case "type":
        return this.readAlias(line);
      case "bench":
      case "test": {
        const isBench = word.text === "bench";
        const read = this.readOpener(line, () => {
          const cursor = new ExprParser(line.tokens.slice(1), line.span);
          const markers = cursor.readMarkers();
          const has = (wanted: string): boolean => markers.some(({ name }) => name === wanted);
          const odd = markers.find(({ name, args }) => (name !== "isolated" && name !== "instant") || args.length > 0);
          if (odd) fail("E1101", odd.span, `a test only has the markers \`:isolated\`, for a separate empty folder, and \`:instant\`, where waiting takes no time, but this is \`:${odd.name}\``);
          const title = cursor.atEnd() ? undefined : cursor.skip();
          const [part, more] = title?.parts ?? [];
          if (title?.kind !== "str" || more || part?.kind === "expr") {
            fail("E1101", title?.span ?? line.span, 'a test is written `test "name"`');
          }
          if (isBench && !cursor.atEnd()) fail("E1101", line.span, "a `bench` takes no values: write them in its body");
          const params: Param[] = [];
          while (!cursor.atEnd()) params.push(cursor.readParam());
          return { title: part?.text ?? "", isIsolated: has("isolated"), isInstant: has("instant"), params };
        });
        return read.head && { kind: "test", isBench, ...read.head, body: read.body, span: line.span };
      }
    }
    return undefined;
  }

  private readUse(line: Line): UseDecl {
    const words = line.tokens.slice(1);
    const asAt = words.findIndex((token) => isKw(token, "as"));
    const path = asAt < 0 ? words : words.slice(0, asAt);
    const [first] = path;
    if (!first) fail("E1101", line.span, "a module path is expected after `use`");
    const gap = path.slice(1).find((token) => token.spaceBefore);
    if (gap) fail("E1101", gap.span, "a module path has no spaces; `as` gives another name");
    const decl: UseDecl = { kind: "use", path: source(path), span: line.span };
    if (asAt < 0) return decl;
    const parser = new ExprParser(words.slice(asAt + 1), words[asAt]?.span ?? line.span);
    const alias = parser.readIdent("a name is expected after `as`");
    parser.expectEnd();
    return { ...decl, alias };
  }

  private readGenerics(parser: ExprParser): GenericParam[] {
    if (!isOp(parser.peek(), "<") || !parser.isGlued()) return [];
    const open = parser.skip();
    const params: GenericParam[] = [];
    do {
      const name = parser.readIdent("a type parameter name is expected in `<…>`");
      const bounds = [];
      if (parser.takeOp(":")) {
        do bounds.push(parser.readType());
        while (parser.takeOp("+"));
      }
      params.push({ name, bounds });
    } while (parser.takeOp(","));
    if (!parser.takeOp(">")) fail("E1101", parser.peek()?.span ?? open.span, "`<` is not closed: `>` is expected");
    return params;
  }

  // `fn + self other(Money) -> Money`: what the sign does with a type of one's own.
  private readSign(parser: ExprParser, inImpl: boolean): Ident | undefined {
    const sign = parser.peek();
    if (sign?.kind !== "op") return undefined;
    const { text, span } = sign;
    if (["==", "!=", "<", "<=", ">", ">="].includes(text)) {
      const [contract, head] = text.endsWith("=") && !/[<>]/.test(text) ? ["Eq", "fn eq self:ref other(Self):ref -> bool"] : ["Ord", "fn cmp self:ref other(Self):ref -> int"];
      fail("E1101", span, `\`${text}\` comes from the contract \`${contract}\`: \`impl ${contract} for Type\` with \`${head}\``);
    }
    if (!ownSigns.includes(text)) return undefined;
    if (!inImpl) fail("E1101", span, `\`${text}\` belongs to a type: write it in \`impl Type\``);
    parser.skip();
    return { name: text, span };
  }

  private readFnHead(line: Line, inImpl = false): FnHead {
    const parser = new ExprParser(line.tokens.slice(1), line.span);
    const markers = parser.readMarkers();
    // Others call a public function through its module, `audio.loop`, and there a reserved word is a name like any other.
    const isPub = markers.some((marker) => marker.name === "pub");
    const name = this.readSign(parser, inImpl) ?? parser.readIdent("a function name is expected after `fn`", isPub);
    const generics = this.readGenerics(parser);
    const params: Param[] = [];
    let hasDefault = false;
    while (!parser.atEnd() && !isOp(parser.peek(), "->")) {
      if (params.length === 0 && generics.length === 0 && isOp(parser.peek(), "(") && parser.isGlued()) {
        fail("E1101", parser.lastSpan(), `parameters are separated by spaces, without parentheses around them all: \`fn ${name.name} a(int) b(int)\``);
      }
      const isSelf = parser.peek()?.text === "self" && !parser.isTypedName();
      const param = isSelf ? this.readSelf(parser) : parser.readParam();
      if (isSelf && params.length > 0) fail("E1101", param.span, "`self` is always the first parameter");
      if (param.default) hasDefault = true;
      else if (hasDefault) {
        fail("E1101", param.span, `after a parameter with a default, \`${param.name.name}\` needs a default too`);
      }
      params.push(param);
    }
    const hasRet = parser.takeOp("->");
    const nothing = parser.peek();
    if (hasRet && nothing && ["void", "none", "None"].includes(nothing.text)) {
      fail("E1101", nothing.span, "a function that returns nothing is written without `->`");
    }
    const ret = hasRet ? parser.readRetType() : undefined;
    const sign = parser.peek();
    if (sign && isOp(sign, "=", "=>")) fail("E1101", sign.span, "the body of a function goes on the lines below, indented with a Tab");
    parser.expectEnd();
    return { kind: "fn", name, markers, generics, params, ...(ret && { ret }), span: line.span };
  }

  private readSelf(parser: ExprParser): Param {
    const name = parser.readIdent("self");
    const markers = parser.readMarkers();
    const type = { kind: "name" as const, path: [{ name: "Self", span: name.span }], args: [], span: name.span };
    return { name, type, markers, span: name.span };
  }

  private readFn(line: Line, inImpl = false): FnDecl | undefined {
    const { head, body } = this.readOpener(line, () => this.readFnHead(line, inImpl));
    return head && { ...head, body };
  }

  private readUi(line: Line): FnDecl | undefined {
    const head = this.attempt((): FnHead => {
      const read = this.readFnHead(line);
      const { name, ret } = read;
      if (ret) fail("E7001", ret.type.span, "a component returns nothing: it draws elements");
      if (!/^\p{Lu}/u.test(name.name)) fail("E7001", name.span, `a component name starts with an upper-case letter: \`ui ${name.name.charAt(0).toUpperCase()}${name.name.slice(1)}\``);
      if (line.children.length === 0) fail("E1101", line.span, "a block without a body: an empty body is written `pass`");
      return read;
    });
    const body = this.readTree(line.children);
    return head && { ...head, body, isUi: true };
  }

  // A body of `struct`, `enum` and the like: every line is read on its own.
  private readMembers<T>(line: Line, empty: string, read: (child: Line) => T): T[] {
    if (line.children.length === 0) this.attempt(() => fail("E1101", line.span, empty));
    const members: T[] = [];
    for (const child of line.children) {
      if (isKw(child.tokens[0], "pass") && child.tokens.length === 1 && line.children.length === 1) continue;
      const member = this.attempt(() => ({ value: read(child) }));
      if (member) members.push(member.value);
    }
    return members;
  }

  private readTypeHead(line: Line, what: string): Pick<StructDecl, "markers" | "name" | "generics" | "span"> {
    const parser = new ExprParser(line.tokens.slice(1), line.span);
    const markers = parser.readMarkers();
    const name = parser.readIdent(`a name is expected after \`${what}\``);
    const generics = this.readGenerics(parser);
    const extra = parser.peek();
    if (extra && (isOp(extra, ":") || ["extends", "implements"].includes(extra.text))) {
      fail("E1101", extra.span, "there is no inheritance: a `trait` describes shared behaviour, and `impl Contract for Type` provides it");
    }
    parser.expectEnd();
    return { markers, name, generics, span: line.span };
  }

  private readStruct(line: Line): StructDecl | undefined {
    const head = this.attempt(() => this.readTypeHead(line, "struct"));
    const fields = this.readMembers(line, "the struct has no fields: a field is written `name(type)`", (child): Field => {
      this.rejectChildren(child.children);
      const parser = new ExprParser(child.tokens, child.span);
      const [word] = child.tokens;
      if (isKw(word, "fn")) fail("E1101", child.span, "functions are not written inside a struct but next to it, `fn show it(Type)`; those shared by several types go in `trait` and `impl`");
      const name = parser.readIdent("a field is written `name(type)`");
      if (!isOp(parser.peek(), "(") || !parser.isGlued()) {
        fail("E1101", name.span, `field \`${name.name}\` needs a type right against it: \`${name.name}(int)\``);
      }
      const { type, constraint } = parser.readParenType();
      const markers = parser.readMarkers();
      parser.rejectEquals(`${name.name}${source(child.tokens.slice(1, child.tokens.length - parser.rest().length))}`);
      const value = parser.atEnd() ? undefined : parser.readWhole();
      parser.expectEnd();
      return { name, type, ...(constraint && { constraint }), markers, ...(value && { default: value }), span: child.span };
    });
    return head && this.opened({ kind: "struct", ...head, fields });
  }

  // `struct:pub Point`: the other files see the struct and every field of it, but for a field with `:private`.
  private opened(it: StructDecl): StructDecl {
    const title = it.name.name;
    const marked = (markers: Marker[], word: string): Marker | undefined => markers.find(({ name }) => name === word);
    const without = (markers: Marker[], odd: Marker | undefined): Marker[] => markers.filter((one) => one !== odd);
    const open = marked(it.markers, "open");
    if (open) this.attempt(() => fail("E1101", open.span, `there is no \`:open\`: \`struct:pub ${title}\` opens the fields too`));
    const isOpen = open !== undefined || marked(it.markers, "pub") !== undefined;
    const fields = it.fields.map((field): Field => {
      const [pub, closed] = [marked(field.markers, "pub"), marked(field.markers, "private")];
      if (pub) this.attempt(() => fail("E1101", pub.span, `a field has no \`:pub\`: \`struct:pub ${title}\` opens them all, and \`:private\` closes one`));
      if (closed && !isOpen) this.attempt(() => fail("E1101", closed.span, `a struct without \`:pub\` is closed to the other files as a whole: \`:private\` is for a field of \`struct:pub ${title}\``));
      return { ...field, markers: without(field.markers, pub) };
    });
    return { ...it, markers: open ? [{ ...open, name: "pub" }, ...without(it.markers, open)] : it.markers, fields };
  }

  private readAlias(line: Line): AliasDecl | undefined {
    this.rejectChildren(line.children);
    return this.attempt(() => {
      const parser = new ExprParser(line.tokens.slice(1), line.span);
      const markers = parser.readMarkers();
      const name = parser.readIdent("a second name of a type is written `type Act func<int, bool>`");
      const generics = this.readGenerics(parser);
      const [bound] = generics.flatMap(({ bounds }) => bounds);
      if (bound) fail("E1101", bound.span, "a second name only hands its parameters on, so they have no contracts here: those of the type itself hold");
      const sign = parser.peek();
      if (sign && isOp(sign, "=")) fail("E1101", sign.span, `a second name of a type is written without \`=\`: \`type ${name.name} ${source(parser.rest().slice(1))}\``);
      const type = parser.readType();
      if (parser.isConstraint()) fail("E1101", parser.peek()?.span ?? line.span, `a bound \`<…>\` is not a part of a type and goes on a field, a parameter or a variable: \`value(${name.name})<1..5>\``);
      parser.expectEnd();
      return { kind: "alias", name, markers, generics, type, span: line.span };
    });
  }

  private readEnum(line: Line): EnumDecl | undefined {
    const head = this.attempt(() => this.readTypeHead(line, "enum"));
    const variants = this.readMembers(line, "the enum has no variants", (child) => {
      this.rejectChildren(child.children);
      const parser = new ExprParser(child.tokens, child.span);
      const name = parser.readIdent("a variant is written `Name field(type)`");
      const sign = parser.peek();
      if (sign && isOp(sign, ",")) fail("E1101", sign.span, "variants go one per line, without commas");
      if (sign && isOp(sign, "=")) fail("E1101", sign.span, "a variant has no number: a function with `match` turns it into one");
      if (sign && isOp(sign, "(") && parser.isGlued()) fail("E1101", sign.span, `the value of a variant has a name: \`${name.name} value(int)\``);
      const params: Param[] = [];
      while (!parser.atEnd()) params.push(parser.readParam());
      return { name, params, span: child.span };
    });
    const open = head?.markers.find(({ name }) => name === "open");
    if (open) this.attempt(() => fail("E1101", open.span, `\`enum:pub ${head?.name.name}\` is enough: what is in an enum is seen wherever the enum is`));
    return head && { kind: "enum", ...head, markers: head.markers.filter((one) => one !== open), variants };
  }

  private rejectBody([first]: Line[]): void {
    if (first) this.attempt(() => fail("E1101", first.span, "only the signature of the function goes here, without a body"));
  }

  private readTrait(line: Line): TraitDecl | undefined {
    const head = this.attempt(() => this.readTypeHead(line, "trait"));
    const methods = this.readMembers(line, "the contract has no functions", (child): TraitDecl["methods"][number] | undefined => {
      if (!isKw(child.tokens[0], "fn")) fail("E1101", child.span, "a contract holds only functions: fn name self:ref");
      return child.children.length > 0 ? this.readFn(child) : this.readFnHead(child);
    });
    return head && { kind: "trait", ...head, methods: methods.filter((one) => one !== undefined) };
  }

  private readImpl(line: Line): ImplDecl | undefined {
    const head = this.attempt(() => {
      const parser = new ExprParser(line.tokens.slice(1), line.span);
      const generics = this.readGenerics(parser);
      const first = parser.readType();
      const target = isKw(parser.peek(), "for") ? (parser.skip(), parser.readType()) : undefined;
      parser.expectEnd();
      return target ? { generics, trait: first, type: target } : { generics, type: first };
    });
    const methods: FnDecl[] = [];
    for (const child of line.children) {
      if (isKw(child.tokens[0], "pass") && child.tokens.length === 1) continue;
      if (isKw(child.tokens[0], "fn")) {
        const method = this.readFn(child, true);
        if (method) methods.push(method);
      } else this.attempt(() => fail("E1101", child.span, "only functions go in `impl`"));
    }
    return head && { kind: "impl", ...head, methods, span: line.span };
  }

  private readExtern(line: Line): ExternDecl | undefined {
    const head = this.attempt(() => {
      const [, abi, library, extra] = line.tokens;
      const text = (token: Token | undefined): string | undefined => {
        const [part, more] = token?.parts ?? [];
        return token?.kind === "str" && part?.kind === "text" && !more ? part.text : undefined;
      };
      const isHost = abi?.kind === "id" && abi.text === "host";
      const name = isHost ? "host" : text(abi);
      if (name === "host" && !(isHost && text(library))) fail("E1101", library?.span ?? abi?.span ?? line.span, 'the functions of a game are written `extern host "game"`');
      // It goes into the module and into the code that is written for the game.
      if (isHost && !/^[A-Za-z][\w.-]*$/.test(text(library) ?? "")) fail("E1101", library?.span ?? line.span, "the name of a game begins with a letter, and letters, digits, `_`, `-` and `.` follow");
      if (name === undefined) fail("E1101", abi?.span ?? line.span, 'external functions are written `extern "c" "user32.dll"`');
      if (extra) fail("E1101", extra.span, `unexpected \`${extra.text}\` in the line`);
      return { abi: name, ...(library && { library: text(library) ?? "" }) };
    });
    const fns = this.readMembers(line, "`extern` has no functions", (child) => {
      this.rejectBody(child.children);
      if (!isKw(child.tokens[0], "fn")) fail("E1101", child.span, "`extern` holds only signatures: fn name a(i32) -> i32");
      return this.readFnHead(child);
    });
    return head && { kind: "extern", ...head, fns, span: line.span };
  }

  // The body is read even under a broken header, so that its own errors are reported in the same run.
  readOpener<T>(line: Line, readHead: () => T): { head: T | undefined; body: Stmt[] } {
    const head = this.attempt(readHead);
    if (head !== undefined && line.children.length === 0) {
      this.attempt(() => fail("E1101", line.span, "a block without a body: an empty body is written `pass`"));
    }
    return { head, body: this.readBlock(line.children) };
  }

  // Returns the index of the line after the statement: `if` takes its `elif`/`else` lines with it.
  private readStatement(lines: Line[], at: number, into: Stmt[]): number {
    const line = lines[at];
    if (!line) return at + 1;
    const [first] = line.tokens;
    if (!first) {
      this.attempt(() => fail("E1001", line.children[0]?.span ?? line.span, "an indented line without a line that opens it"));
      return at + 1;
    }
    if (isKw(first, "if")) return this.readIf(lines, at, into);
    const from = this.diags.length;
    const isElement = this.isTree && isTreeLine(line);
    if (this.isTree && !isElement) this.attempt(() => expectElement(line));
    if (this.diags.length > from) return at + 1;
    const stmt = isElement ? readTreeLine(line, this) : first.kind === "kw" ? this.readWordStmt(line, first) : this.readIdStmt(line, first);
    // A statement read with a mistake is dropped, but only its own mistake is reported.
    if (stmt && this.diags.length === from) into.push(stmt);
    else if (stmt && "body" in stmt) into.push(stmt);
    return at + 1;
  }

  private readIdStmt(line: Line, first: Token): Stmt | undefined {
    if (isCli(line)) return readCli(line, this);
    if (this.hasUi && first.text === "draw_ui" && line.tokens[1]?.spaceBefore) return readDrawUi(line, this);
    if (isSecondName(line, () => true)) {
      this.attempt(() => fail("E1101", line.span, "a second name of a type stands outside of functions, next to `struct`"));
      return undefined;
    }
    const count = repeated(line);
    if (count) {
      this.attempt(() => fail("E1101", first.span, `Syndrom has no \`repeat\`: a loop with a known number of rounds is \`for _ in 1..${count}\``));
      return undefined;
    }
    return this.readBlockCall(line, first) ?? this.readServer(line, first) ?? this.readNameStmt(line, first);
  }

  // What stands after `if`, `elif` and `while`: a condition, or `:hero team.0`, a value that may be absent with a name.
  private readCond(tokens: Token[], word: Token): { name?: Ident; cond: Expr } {
    if (!isOp(tokens[0], ":")) return { cond: this.readValue(tokens, word) };
    const parser = new ExprParser(tokens.slice(1), word.span);
    const name = parser.readIdent(`a value with a name is written \`${word.text} :hero team.0\``);
    parser.rejectEquals(`:${name.name}`);
    if (parser.atEnd()) fail("E1101", name.span, `a value is expected after \`:${name.name}\``);
    const cond = parser.readWhole();
    parser.expectEnd();
    return { name, cond };
  }

  private readIf(lines: Line[], at: number, into: Stmt[]): number {
    const arms: StmtOf<"if">["arms"] = [];
    let elseBody: Stmt[] | undefined;
    let next = at;
    let line = lines[next];
    // Each `elif` stands inside of the one before it.
    const outer = this.deep;
    while (line) {
      const current = line;
      const [first] = current.tokens;
      if (!first) break;
      if (next > at && ++this.deep >= mostDeep) {
        this.attempt(() => fail("E1101", first.span, `there are no more than ${mostDeep} branches of \`elif\` in a row: \`match\` takes any number of them`));
        while (isKw(lines[next]?.tokens[0], "elif")) next++;
        this.deep = outer;
        break;
      }
      const read = this.readOpener(current, () => {
        if (isElseIf(current)) fail("E1101", first.span, "`else if` is written as one word: `elif`");
        return this.readCond(current.tokens.slice(1), first);
      });
      if (read.head) arms.push({ ...read.head, body: read.body });
      line = lines[++next];
      if (!isKw(line?.tokens[0], "elif") && !isElseIf(line)) break;
    }
    const last = lines[next];
    if (last && isKw(last.tokens[0], "else")) {
      const read = this.readOpener(last, () => {
        new ExprParser(last.tokens.slice(1), last.span).expectEnd();
        return true;
      });
      elseBody = read.body;
      next++;
    }
    this.deep = outer;
    const span = lines[at]?.span;
    if (span) into.push({ kind: "if", arms, ...(elseBody && { else: elseBody }), span });
    return next;
  }

  // `every 1000`, `profile "shadows"` and `fs.watch "src" event` with a block below; without one they are names like any other.
  private readBlockCall(line: Line, first: Token): Stmt | undefined {
    const { tokens, children } = line;
    const [under] = children;
    if (tokens.length < 2 || !under || isStage(under) || children.every(isOnFail)) return undefined;
    if (first.text === "every" && !isOnFail(under)) return this.readEvery(line, first);
    if (first.text === "undo" && !isOnFail(under) && /^\p{Ll}/u.test(tokens[1]?.text ?? "")) return this.readUndo(line);
    if (first.text === "profile" && tokens[1]?.kind === "str") return this.readProfile(line);
    if (first.text === "fixed_step") return this.readFixedStep(line);
    if (first.text === "frame" && isFrame(tokens)) return this.readFrame(line);
    return isOp(tokens[1], ".") && tokens[2]?.text === "watch" ? this.readWatch(line) : undefined;
  }

  private readEvery(line: Line, first: Token): Stmt | undefined {
    const { head, body } = this.readOpener(line, () => this.readValue(line.tokens.slice(1), first));
    return head && { kind: "every", time: head, body, span: line.span };
  }

  private readUndo(line: Line): Stmt | undefined {
    const { head, body } = this.readOpener(line, () => {
      const parser = new ExprParser(line.tokens.slice(1), line.span);
      const places: Expr[] = [];
      do places.push(parser.readAtomSlot());
      while (parser.takeOp(","));
      parser.expectEnd();
      return places;
    });
    return head && { kind: "undo", places: head, body, span: line.span };
  }

  private readFrame(line: Line): Stmt | undefined {
    const { head, body } = this.readOpener(line, () => new ExprParser(line.tokens.slice(1), line.span).readIdent("a frame is written `frame dt`"));
    return head && { kind: "frame", name: head, body, span: line.span };
  }

  private readFixedStep(line: Line): Stmt | undefined {
    const { tokens, span } = line;
    const { head, body } = this.readOpener(line, () => {
      const name = tokens.at(-1);
      if (tokens.length < 3 || name?.kind !== "id") fail("E1101", span, "a step is written `fixed_step 60 dt`");
      return { rate: parseExpr(tokens.slice(1, -1), span), name: { name: name.text, span: name.span } };
    });
    return head && { kind: "fixed_step", ...head, body, span };
  }

  // `server 8080` with routes below; without them it is a name like any other.
  private readServer(line: Line, first: Token): Stmt | undefined {
    const { tokens, children, span } = line;
    const isPart = (child: Line): boolean => ["route", "before", "static"].includes(child.tokens[0]?.text ?? "");
    if (first.text !== "server" || !children.some(isPart)) return undefined;
    const { block, onFail } = this.readTail(children);
    const parts = block.flatMap((child) => this.attempt(() => this.readServerPart(child, isPart(child))) ?? []);
    const call = this.attempt(() => parseExpr(tokens, span));
    if (!call) return undefined;
    const { head, args } = call.kind === "seq" ? call : { head: call, args: [] };
    const markers = head.kind === "marked" ? head.markers : [];
    return { kind: "server", markers, args, parts, ...(onFail && { onFail }), span };
  }

  private readServerPart(line: Line, isPart: boolean): ServerPart {
    const { tokens, span } = line;
    const [word] = tokens;
    if (isPart && word?.text === "static") return this.readFolder(line, word);
    const { head, body } = this.readOpener(line, (): Omit<ServerPart, "body" | "span"> => {
      if (!isPart || !word) fail("E1101", span, "only `route`, `before`, `static` and `on_fail` go in `server`");
      const parser = new ExprParser(tokens.slice(1), word.span);
      const readName = (): { name?: Ident } => (parser.atEnd() ? {} : { name: parser.readIdent(`a name for the request is expected after ${word.text}: \`req\``) });
      let part: Omit<ServerPart, "body" | "span">;
      if (word.text === "before") part = readName();
      else {
        const shape = 'a route is written `route get "/path" req`';
        const method = parser.readIdent(shape);
        if (parser.atEnd()) fail("E1101", method.span, shape);
        part = { route: { method, path: parser.readAtomSlot() }, ...readName() };
      }
      parser.expectEnd();
      return part;
    });
    if (!head) throw new DiagError([]);
    return { ...head, body, span };
  }

  private readFolder({ tokens, children, span }: Line, word: Token): ServerPart {
    const shape = 'a folder is served as `static "/assets" "public"`';
    if (children.length > 0) fail("E1101", span, `${shape}: it has no block`);
    const parser = new ExprParser(tokens.slice(1), word.span);
    if (parser.atEnd()) fail("E1101", span, shape);
    const address = parser.readAtomSlot();
    if (parser.atEnd()) fail("E1101", span, shape);
    const source = parser.readAtomSlot();
    parser.expectEnd();
    return { files: { address, source }, body: [], span };
  }

  private readProfile(line: Line): Stmt | undefined {
    const { head, body } = this.readOpener(line, () => {
      const parser = new ExprParser(line.tokens.slice(1), line.span);
      const name = parser.readWhole();
      parser.expectEnd();
      const parts = name.kind === "str" ? name.parts : [];
      const [part, more] = parts;
      if (more || !part || !("text" in part)) fail("E1101", name.span, "the name of a `profile` is a non-empty string without interpolation: it is needed at build time");
      return part.text;
    });
    return head === undefined ? undefined : { kind: "profile", name: head, body, span: line.span };
  }

  private readWatch(line: Line): Stmt | undefined {
    const { tokens, children, span } = line;
    const [handler, extra] = children.filter(isOnFail);
    if (extra) this.attempt(() => fail("E1101", extra.span, "`fs.watch` has one `on_fail` handler"));
    const head = this.attempt(() => {
      const name = tokens.at(-1);
      if (tokens.length < 5 || name?.kind !== "id") fail("E1101", span, 'watching is written `fs.watch "folder" event`');
      const module = parseExpr(tokens.slice(0, 1), span);
      return { module, path: parseExpr(tokens.slice(3, -1), span), event: { name: name.text, span: name.span } };
    });
    const body = this.readBlock(children.filter((child) => !isOnFail(child)));
    const onFail = handler && this.readOnFail(handler);
    return head && { kind: "watch", ...head, body, ...(onFail && { onFail }), span };
  }

  private readValue(tokens: Token[], after: Token): Expr {
    if (tokens.length === 0) fail("E1101", after.span, `a value is expected after \`${after.text}\``);
    return parseExpr(tokens, after.span);
  }

  // Splits the block of a line into stages, entries and the handler.
  private readTail(lines: Line[]): { stages: Expr[]; block: Line[]; onFail?: OnFail } {
    const [handler, extra] = lines.filter(isOnFail);
    if (extra) this.attempt(() => fail("E1101", extra.span, "a call has one `on_fail` handler"));
    const stages = lines.filter(isStage).flatMap((line) => this.attempt(() => this.readStages(line)) ?? []);
    const block = lines.filter((line) => !isStage(line) && !isKw(line.tokens[0], "on_fail"));
    if (stages[0] && block[0]) {
      const [odd] = block;
      this.attempt(() => fail("E1101", odd.span, "another line stands between the stages of the pipeline"));
    }
    const onFail = handler && this.readOnFail(handler);
    return { stages, block, ...(onFail && { onFail }) };
  }

  private readOnFail(line: Line): OnFail | undefined {
    const { head, body } = this.readOpener(line, () => {
      const parser = new ExprParser(line.tokens.slice(1), line.span);
      const error = parser.readIdent("a handler is written `on_fail err`");
      parser.expectEnd();
      return error;
    });
    return head && { error: head, body, span: line.span };
  }

  // Only the handler may stand under the line.
  private readHandler(line: Line): { onFail?: OnFail } {
    const { block, onFail } = this.readTail(line.children.filter((child) => !isStage(child)));
    this.rejectChildren(line.children.filter(isStage));
    this.rejectFields(block);
    return onFail ? { onFail } : {};
  }

  private readStages(line: Line): Expr[] {
    const parser = new ExprParser(line.tokens, line.span);
    const stages: Expr[] = [];
    while (parser.takeOp("|")) stages.push(parser.readStage());
    parser.expectEnd();
    if (!this.fillOpen(parser, line)) this.rejectChildren(line.children);
    return stages;
  }

  private readWordStmt(line: Line, first: Token): Stmt | undefined {
    const { tokens, span } = line;
    const word = first.text;
    const rest = tokens.slice(1);
    const plain = <T>(read: () => T): T | undefined => {
      const result = this.attempt(read);
      this.rejectChildren(line.children);
      return result;
    };
    switch (word) {
      case "elif":
      case "else":
        this.readOpener(line, () => fail("E1101", span, `\`${word}\` without an \`if\``));
        return undefined;
      case "while": {
        const { head, body } = this.readOpener(line, () => this.readCond(rest, first));
        return head && { kind: "while", ...head, body, span };
      }
      case "loop":
      case "unsafe": {
        const { head, body } = this.readOpener(line, () => this.readBare(rest, span));
        return head && { kind: word, body, span };
      }
      case "for": {
        const { head, body } = this.readOpener(line, () => this.readForHead(rest, first));
        return head && { kind: "for", ...head, body, span };
      }
      case "match":
        return this.readMatch(line, first);
      case "select":
        return this.readSelect(line, first);
      case "ret":
      case "yield":
        return this.withLambda(line, () => {
          if (rest.length === 0) {
            if (word === "yield") fail("E1101", span, "`yield` gives a value out: `yield n`");
            return { stmt: { kind: word, values: [], span } };
          }
          const parser = new ExprParser(rest, first.span);
          const values = [parser.readResult()];
          while (parser.takeOp(",")) values.push(parser.readWhole());
          parser.expectEnd();
          return { stmt: { kind: word, values, span }, parser };
        });
      case "fail":
      case "recover":
        return plain(() => ({ kind: word, value: this.readValue(rest, first), span }));
      case "assert":
        return plain(() => {
          rejectMessage(rest);
          if (rest.length === 0) return { kind: word, value: this.readValue(rest, first), span };
          const parser = new ExprParser(rest, first.span);
          const value = parser.readWhole();
          const message = parser.takeOp(",") ? parser.readWhole() : undefined;
          parser.expectEnd();
          return { kind: word, value, ...(message && { message }), span };
        });
      case "break":
      case "next":
      case "pass":
        return plain(() => {
          this.readBare(rest, span);
          return { kind: word, span };
        });
      case "defer": {
        if (rest.length === 0) {
          const { body } = this.readOpener(line, () => true);
          return { kind: "defer", body, span };
        }
        return plain(() => {
          const expr = parseExpr(rest, first.span);
          return { kind: "defer", body: [{ kind: "expr", expr, block: [], span: expr.span }], span };
        });
      }
      case "task": {
        const { head, body } = this.readOpener(line, () => {
          const parser = new ExprParser(rest, span);
          const markers = parser.readMarkers();
          if (parser.isTaskName(markers)) failTaskName(first.span);
          parser.expectEnd("`task` with a call goes in a declaration, `job task load_data`; on its own line it takes a block");
          return markers;
        });
        return head && { kind: "task", markers: head, body, span };
      }
      case "on":
        return this.readOn(line);
      case "await":
        return this.attempt(() => ({ kind: "expr", expr: parseExpr(tokens, span), block: [], ...this.readHandler(line), span }));
      case "on_fail":
        this.readOpener(line, () => fail("E1101", span, "`on_fail` goes below the line with the call, one Tab deeper"));
        return undefined;
    }
    if (itemWords.includes(word)) {
      this.attempt(() => fail("E1101", span, `\`${word}\` only goes at the top level, without indentation`));
      return undefined;
    }
    return plain(() => fail("E1101", first.span, `a line cannot start with \`${word}\`: it is a reserved word`));
  }

  private readBare(tokens: Token[], after: Span): true {
    new ExprParser(tokens, after).expectEnd();
    return true;
  }

  private readForHead(tokens: Token[], word: Token): { bindings: Binding[]; iter: Expr; step?: Expr } {
    const shape = "a loop is written `for i in 0..10` or `for item in items`";
    const parser = new ExprParser(tokens, word.span);
    const [colon] = tokens;
    if (isOp(colon, ":")) fail("E1101", colon.span, "a loop variable is there only in the loop anyway, so it has no colon: `for i in 0..10`");
    const bindings = parser.readBindings(shape);
    const link = parser.peek();
    if (!isKw(link, "in")) fail("E1101", link?.span ?? parser.lastSpan(), shape);
    parser.skip();
    if (parser.atEnd()) fail("E1101", link.span, shape);
    const own = tokens.slice(tokens.indexOf(link) + 1);
    const at = stepAt(own);
    const by = at === undefined ? undefined : own[at];
    if (!by) return { bindings, iter: parseExpr(own, link.span) };
    const iter = parseExpr(own.slice(0, at), link.span);
    const rest = own.slice(own.indexOf(by) + 1);
    if (rest.length === 0) fail("E1101", by.span, "a number is expected after `step`: `for i in 0..100 step 10`");
    return { bindings, iter, step: parseExpr(rest, by.span) };
  }

  private readMatch(line: Line, word: Token): Stmt | undefined {
    const subject = this.attempt(() => this.readValue(line.tokens.slice(1), word));
    const arms = this.readArms(line, false);
    return subject && { kind: "match", subject, arms, span: line.span };
  }

  // The branches of a `match` that gives a value.
  private fillMatch(match: ExprOf<"match">, line: Line): void {
    match.arms = this.readArms(line, true);
  }

  private readArms(line: Line, isValue: boolean): MatchArm[] {
    if (!this.goDeeper(line.children, 1)) return [];
    const arms = this.readMembers(line, "`match` has no branches", (child) => this.readArm(child, isValue));
    this.deep--;
    return arms;
  }

  // `1, 2 -> …` has two patterns.
  private readPattern(tokens: Token[], after: Token): Pattern {
    const or = tokens[findOuter(tokens, (token) => isOp(token, "|") || isKw(token, "or"))];
    if (or) fail("E1101", or.span, "several patterns of one branch are separated by commas: `1, 2 -> …`");
    const patterns: Pattern[] = [];
    for (let rest = tokens, before = after; ; ) {
      const end = findOuter(rest, (token) => isOp(token, ","));
      const own = end < 0 ? rest : rest.slice(0, end);
      const [first] = own;
      const last = own.at(-1);
      if (!first || !last) fail("E1101", before.span, "a pattern is expected next to the comma: `1, 2 -> …`");
      const span = { ...first.span, len: last.span.col + last.span.len - first.span.col };
      patterns.push(first.text === "_" && own.length === 1 ? { kind: "wild", span } : { kind: "expr", expr: parseExpr(own, first.span), span });
      const comma = rest[end];
      if (end < 0 || !comma) break;
      rest = rest.slice(end + 1);
      before = comma;
    }
    const [only, more] = patterns;
    if (only && !more) return only;
    const [from, to] = [tokens[0] ?? after, tokens.at(-1) ?? after];
    return { kind: "either", patterns, span: { ...from.span, len: to.span.col + to.span.len - from.span.col } };
  }

  private readArm(line: Line, isValue = false): MatchArm {
    const { tokens, span } = line;
    const arrowAt = findOuter(tokens, (token) => isOp(token, "->"));
    const head = arrowAt < 0 ? tokens : tokens.slice(0, arrowAt);
    const guardAt = findOuter(head, (token) => isKw(token, "if"));
    const shape = guardAt < 0 ? head : head.slice(0, guardAt);
    const [first] = shape;
    if (!first) fail("E1101", span, "a branch is written `pattern -> action`");
    if (isValue && isKw(first, "on_fail")) fail("E1101", first.span, "`match` with a value has no `on_fail`: handle the error in the branch or before `match`");
    const pattern = this.readPattern(shape, first);
    const guardWord = head[guardAt];
    const guard = guardAt < 0 || !guardWord ? undefined : this.readValue(head.slice(guardAt + 1), guardWord);
    const action = tokens.slice(arrowAt + 1);
    // `some x ->` with the block below reads like `some x` with it.
    if (arrowAt < 0 || (action.length === 0 && line.children.length > 0)) {
      if (isValue) fail("E1101", span, "a branch of `match` that gives a value is one line: `pattern -> value`");
      if (line.children.length === 0) fail("E1101", span, "the branch has no body: `-> action` or a block on the line below");
      return { pattern, ...(guard && { guard }), body: this.readBlock(line.children), span };
    }
    const [start] = action;
    if (!start) fail("E1101", tokens[arrowAt]?.span ?? span, "an action is expected after `->`");
    const last = action.at(-1) ?? start;
    const body: Stmt[] = [];
    const own: Line = { tokens: action, children: line.children, span: { ...start.span, len: last.span.col + last.span.len - start.span.col } };
    if (isValue && !isKw(start, ...exitWords)) body.push(this.readArmValue(own, start));
    else this.readStatement([own], 0, body);
    return { pattern, ...(guard && { guard }), body, span };
  }

  // The value of a branch may be another `match` or a lambda with its lines below.
  private readArmValue(line: Line, first: Token): Stmt {
    const parser = new ExprParser(line.tokens, first.span);
    const expr = parser.readRight();
    parser.expectEnd();
    if (!this.fillOpen(parser, line)) this.rejectChildren(line.children);
    return { kind: "expr", expr, block: [], span: line.span };
  }

  private readSelect(line: Line, word: Token): Stmt | undefined {
    this.attempt(() => this.readBare(line.tokens.slice(1), word.span));
    const arms = this.readMembers(line, "`select` has no branches", (child): SelectArm => {
      const [on] = child.tokens;
      if (!isKw(on, "on")) fail("E1101", child.span, "a `select` branch is written `on channel.recv name`");
      const head = this.readEvent(child, "a channel is expected after `on`: on channel.recv name");
      const { body } = this.readOpener(child, () => true);
      return { ...head, body, span: child.span };
    });
    return { kind: "select", arms, span: line.span };
  }

  // `on sock.message msg` with a block below.
  private readOn(line: Line): Stmt | undefined {
    const { head, body } = this.readOpener(line, () => this.readEvent(line, "an event is expected after `on`: on socket.message text"));
    return head && { kind: "on", ...head, body, span: line.span };
  }

  // What stands after `on`: the event and the name for what comes with it.
  private readEvent(line: Line, shape: string): { event: Expr; name?: Ident } {
    const parser = new ExprParser(line.tokens.slice(1), line.tokens[0]?.span ?? line.span);
    if (parser.atEnd()) fail("E1101", line.tokens[0]?.span ?? line.span, shape);
    const event = parser.readStage();
    parser.expectEnd();
    if (event.kind !== "seq") return { event };
    const [arg] = event.args;
    const isTimeout = event.head.kind === "name" && event.head.name === "timeout";
    if (isTimeout || event.args.length !== 1 || arg?.value.kind !== "name") return { event };
    return { event: event.head, name: { name: arg.value.name, span: arg.value.span } };
  }

  // A lambda at the end of the line may have its body below, and a `match` has its branches there.
  private withLambda(line: Line, read: () => { stmt: Stmt; parser?: ExprParser }): Stmt | undefined {
    const result = this.attempt(read);
    if (!result?.parser || !this.fillOpen(result.parser, line)) this.rejectFields(line.children);
    return result?.stmt;
  }

  // Gives the lines below to what the line has left open; false when they belong to nothing yet.
  private fillOpen({ openLambda, openMatch, openDeep }: ExprParser, line: Line): boolean {
    if (openLambda) this.fillLambda(openLambda, openDeep, line);
    else if (openMatch) this.fillMatch(openMatch, line);
    return openLambda !== undefined || openMatch !== undefined;
  }

  private fillLambda(lambda: ExprOf<"lambda">, deep: number, line: Line): void {
    if (line.children.length === 0) {
      this.attempt(() => fail("E1101", lambda.span, "the lambda has no body: `=> expression` or a block on the line below"));
    }
    if (!this.goDeeper(line.children, deep)) return;
    lambda.body = this.readCode(line.children);
    this.deep -= deep;
  }

  // A line that starts with a name or a value.
  private readNameStmt(line: Line, first: Token): Stmt | undefined {
    const { tokens } = line;
    if (isOp(first, ":")) return this.readTemp(line, first);
    const assignAt = findOuter(tokens, (token) => token.kind === "op" && assignOps.has(token.text));
    if (assignAt >= 0) {
      const read = this.attempt(() => this.readAssign(line, assignAt));
      if (!read) return undefined;
      const { stmt, parser } = read;
      return this.fillOpen(parser, line) ? stmt : { ...stmt, ...this.readHandler(line) };
    }
    if (first.kind !== "id") {
      const canStart = first.kind === "str" || isOp(first, "(", "[");
      if (canStart) return this.readExprStmt(line);
      const isComment = (isOp(first, "/") && isOp(line.tokens[1], "*")) || (isOp(first, "-") && isOp(line.tokens[1], "-"));
      const why = isOp(first, "!") ? "directives go at the start of the file, before the first line of code" : isComment ? "a comment starts with `//`" : `a line cannot start with \`${first.text}\``;
      this.attempt(() => fail("E1101", first.span, why));
      this.readTail(line.children);
      return undefined;
    }
    const strange = strangeOpener(line);
    if (strange) {
      this.attempt(() => fail("E1101", first.span, strange));
      return undefined;
    }
    if (isOp(tokens[1], ",")) return this.readUnpack(line);
    if (this.directives.has("typed") && typedNames.has(first.text)) return this.readTypedDecl(line);
    return this.readDeclOrCall(line, first);
  }

  // `:time 5`: a variable that is there only until the end of its block.
  private readTemp(line: Line, colon: Token): Stmt | undefined {
    const parser = new ExprParser(line.tokens.slice(1), colon.span);
    const read = this.attempt(() => {
      const isTyped = parser.isTypedName();
      const name = parser.readIdent("a temporary variable is written `:name value`");
      parser.rejectEquals(`:${name.name}`);
      return { name, typed: isTyped ? parser.readParenType() : {} };
    });
    if (!read) {
      this.readTail(line.children);
      return undefined;
    }
    const stmt = this.readDecl(line, read.name, parser, read.typed);
    if (stmt) stmt.isTemp = true;
    return stmt;
  }

  private readAssign(line: Line, at: number): { stmt: StmtOf<"assign">; parser: ExprParser } {
    const { tokens, span } = line;
    const op = tokens[at];
    if (!op) throw new Error("readAssign: no operator");
    const left = tokens.slice(0, at);
    if (left.length === 0) fail("E1101", op.span, `a name is needed to the left of \`${op.text}\``);
    if (findOuter(left, (token) => isOp(token, ",")) >= 0) return this.readManyAssign(line, left, op, tokens.slice(at + 1));
    const value = source(tokens.slice(at + 1));
    const [first, colon, type] = left;
    if (first?.kind === "id" && isOp(colon, ":") && (!type || (type.spaceBefore && left.length === 3))) {
      const name = type ? `${first.text}(${type.text})` : first.text;
      fail("E1101", colon.span, `a declaration has no \`${type ? "=" : ":="}\`: \`${name} ${value}\``);
    }
    const typed = new ExprParser(left, op.span);
    if (typed.isTypedName() && left[2]?.kind === "id") {
      typed.skip();
      typed.readParenType();
      fail("E1101", op.span, `a declaration has no \`=\`: \`${source(left)} ${value}\``);
    }
    const target = parseExpr(left, op.span);
    if (!isPlace(target)) {
      if (target.kind === "seq" && target.head.kind === "name") {
        const [first, second] = target.args.map((arg) => (arg.value.kind === "name" ? arg.value.name : undefined));
        const { name } = target.head;
        let shape = "name value";
        if (first !== undefined && second === undefined) {
          if (["let", "var", "const", "auto"].includes(name) || typedNames.has(name)) shape = `${first} ${value}`;
          else if (typedNames.has(first)) shape = `${name}(${first}) ${value}`;
        }
        fail("E1101", op.span, `a declaration has no \`=\`: \`${shape}\``);
      }
      fail("E1101", op.span, `a name, a field or an element is needed to the left of \`${op.text}\``);
    }
    if (at === tokens.length - 1) fail("E1101", op.span, `a value is expected after \`${op.text}\``);
    const parser = new ExprParser(tokens.slice(at + 1), op.span);
    const stmt: StmtOf<"assign"> = { kind: "assign", target, op: op.text as AssignOp, value: parser.readRight(), span };
    parser.expectEnd();
    return { stmt, parser };
  }

  // `a, b = b, a` and `w, h = get_size`
  private readManyAssign({ span }: Line, left: Token[], op: Token, right: Token[]): { stmt: StmtOf<"assign">; parser: ExprParser } {
    if (op.text !== "=") fail("E1101", op.span, `\`${op.text}\` changes one variable at a time`);
    const readAll = (parser: ExprParser): Expr[] => {
      const items = [parser.readWhole()];
      while (parser.takeOp(",")) items.push(parser.readWhole());
      return items;
    };
    const names = new ExprParser(left, op.span);
    const targets = readAll(names);
    names.expectEnd();
    const odd = targets.find((one) => !isPlace(one));
    if (odd) fail("E1101", odd.span, "a name, a field or an element is needed to the left of `=`");
    if (right.length === 0) fail("E1101", op.span, "a value is expected after `=`");
    const parser = new ExprParser(right, op.span);
    const values = readAll(parser);
    parser.expectEnd();
    const [first, second] = values;
    if (!first) throw new Error("readManyAssign: no value");
    if (second && values.length !== targets.length) fail("E1101", op.span, `the two sides of \`=\` differ: ${targets.length} on the left and ${values.length} on the right`);
    const value: Expr = second ? { kind: "tuple", items: values, span: first.span } : first;
    return { stmt: { kind: "assign", target: { kind: "tuple", items: targets, span }, op: "=", value, span }, parser };
  }

  // `w, h get_size`
  private readUnpack(line: Line): Stmt | undefined {
    return this.attempt(() => {
      const parser = new ExprParser(line.tokens, line.span);
      const names: Ident[] = [];
      do names.push(parser.readIdent("unpacking is written `w, h get_size`"));
      while (parser.takeOp(","));
      parser.startValue();
      const word = parser.peek();
      if (isKw(word, "match")) fail("E1101", word.span, `several names cannot be taken from a \`match\`: give its value one name, as in \`all ${source(parser.rest())}\`, and take it apart on a line of its own: \`${names.map(({ name }) => name).join(", ")} all\``);
      const value = parser.readWhole();
      parser.expectEnd();
      return { kind: "unpack", names, value, ...this.readHandler(line), span: line.span };
    });
  }

  // `int<0..100> hp 90`
  private readTypedDecl(line: Line): Stmt | undefined {
    const tail = this.readTail(line.children);
    return this.attempt(() => {
      const parser = new ExprParser(line.tokens, line.span);
      const type = parser.readType();
      const constraint = isOp(parser.peek(), "<") ? parser.readConstraint() : undefined;
      const name = parser.readIdent("in `!typed` a declaration is written `int num 5`");
      const markers = parser.readMarkers();
      parser.startValue();
      const init = parser.atEnd() ? undefined : parser.readWhole();
      parser.expectEnd();
      const value = init && this.addStages(init, tail.stages);
      const { block, onFail } = tail;
      return {
        kind: "decl",
        name,
        type,
        ...(constraint && { constraint }),
        markers,
        ...(value && { init: value }),
        block,
        ...(onFail && { onFail }),
        span: line.span,
      };
    });
  }

  private addStages(first: Expr, stages: Expr[]): Expr {
    if (stages.length === 0) return first;
    const source = first.kind === "pipe" ? first.source : first;
    const before = first.kind === "pipe" ? first.stages : [];
    return { kind: "pipe", source, stages: [...before, ...stages], span: first.span };
  }

  private readDeclOrCall(line: Line, first: Token): Stmt | undefined {
    const { tokens, span } = line;
    const parser = new ExprParser(tokens, span);
    const name: Ident = { name: first.text, span: first.span };
    if (parser.isTypedName()) {
      const typed = this.attempt(() => {
        parser.skip();
        try {
          return parser.readParenType();
        } catch (error) {
          // `add(1, 2)` is a call from another language, and that is the mistake to report.
          const comma = findOuter(tokens.slice(2), (token) => isOp(token, ",", ")"));
          const isValue = tokens[2]?.kind !== "id" && !isKw(tokens[2], "unit", "task");
          if (isValue || isOp(tokens[2 + comma], ",")) parseExpr(tokens, span);
          throw error;
        }
      });
      if (!typed) {
        this.readTail(line.children);
        return undefined;
      }
      return this.readDecl(line, name, parser, typed);
    }
    if (isOp(tokens[1], ":") && tokens[1]?.spaceBefore === false && declMarkers.has(tokens[2]?.text ?? "")) {
      parser.skip();
      return this.readDecl(line, name, parser, {});
    }
    // `a.b`, `f<int>`, `f:safe`: only a call begins like this.
    const second = tokens[1];
    if (second?.kind === "op" && !second.spaceBefore) return this.readExprStmt(line);
    // `word if ready` with the values below: said at once, before the lines below are taken for something else.
    if (second && isKw(second, "if")) this.attempt(() => fail("E1101", second.span, notValue("if")));
    return this.readAmbiguous(line, name);
  }

  private readDecl(
    line: Line,
    name: Ident,
    parser: ExprParser,
    typed: Pick<StmtOf<"decl">, "type" | "constraint">,
  ): StmtOf<"decl"> | undefined {
    const stmt = this.attempt((): StmtOf<"decl"> => {
      const markers = parser.readMarkers();
      this.rejectTypeAfterMarkers(name, markers, parser.rest());
      parser.startValue();
      const init = parser.atEnd() ? undefined : parser.readRight();
      parser.expectEnd();
      return { kind: "decl", name, ...typed, markers, ...(init && { init }), block: [], span: line.span };
    });
    if (stmt && this.fillOpen(parser, line)) return stmt;
    const { stages, block, onFail } = this.readTail(line.children);
    if (!stmt) return undefined;
    stmt.block = block;
    if (onFail) stmt.onFail = onFail;
    if (stages.length > 0) {
      const { init } = stmt;
      if (!init) this.attempt(() => fail("E1101", line.span, "the pipeline has no source"));
      else stmt.init = this.addStages(init, stages);
    }
    return stmt;
  }

  // `SIZE:const(f32) 40.0`
  private rejectTypeAfterMarkers({ name }: Ident, markers: StmtOf<"decl">["markers"], tokens: Token[]): void {
    const [open, type] = tokens;
    if (!isOp(open, "(") || open?.spaceBefore || type?.kind !== "id" || !(typedNames.has(type.text) || /^[A-Z]/.test(type.text))) return;
    const inside = tokens.slice(1);
    const end = findOuter(inside, (token) => isOp(token, ")"));
    if (end < 0 || end === inside.length - 1) return;
    const marks = markers.map((marker) => `:${marker.name}`).join("");
    fail("E1101", type.span, `the type goes right after the name, before the markers: \`${name}(${source(inside.slice(0, end))})${marks} ${source(inside.slice(end + 1))}\``);
  }

  // `(c, d) (3, 4)`
  private rejectNamesInParens({ tokens, ...line }: Line): void {
    const inside = tokens.slice(1);
    const end = isOp(tokens[0], "(") ? findOuter(inside, (token) => isOp(token, ")")) : -1;
    if (end < 3 || end === inside.length - 1 || isOp(inside[end + 1], ".") || inside[end + 1]?.spaceBefore === false) return;
    if (!inside.slice(0, end).every((token, at) => (at % 2 === 0 ? token.kind === "id" : isOp(token, ",")))) return;
    fail("E1101", inside[0]?.span ?? line.span, `names go without parentheses: \`${source(inside.slice(0, end))} ${source(inside.slice(end + 1))}\``);
  }

  private readExprStmt(line: Line): Stmt | undefined {
    const parser = new ExprParser(line.tokens, line.span);
    const expr = this.attempt(() => {
      this.rejectNamesInParens(line);
      const whole = parser.readWhole();
      parser.expectEnd();
      return whole;
    });
    if (expr && parser.openLambda) {
      this.fillLambda(parser.openLambda, parser.openDeep, line);
      return { kind: "expr", expr, block: [], span: line.span };
    }
    const { stages, block, onFail } = this.readTail(line.children);
    if (!expr) return undefined;
    return { kind: "expr", expr: this.addStages(expr, stages), block, ...(onFail && { onFail }), span: line.span };
  }

  private readAmbiguous(line: Line, name: Ident): Stmt | undefined {
    const { tokens, span } = line;
    const read = (part: Token[]): { reading: Reading<Expr>; lambda?: ExprOf<"lambda">; match?: ExprOf<"match">; deep?: number } => {
      try {
        const parser = new ExprParser(part, name.span);
        const ok = part === tokens ? parser.readWhole() : parser.readRight();
        parser.expectEnd();
        return { reading: { ok }, ...(parser.openLambda && { lambda: parser.openLambda }), ...(parser.openMatch && { match: parser.openMatch }), deep: parser.openDeep };
      } catch (error) {
        if (!(error instanceof DiagError)) throw error;
        return { reading: { error } };
      }
    };
    const call = read(tokens);
    const init = tokens.length > 1 ? read(tokens.slice(1)) : undefined;
    if (init?.match) {
      this.fillMatch(init.match, line);
      return { kind: "line", head: name, init: init.reading, call: call.reading, block: [], span };
    }
    const lambda = init?.lambda ?? call.lambda;
    if (lambda) {
      this.fillLambda(lambda, Math.max(init?.deep ?? 0, call.deep ?? 0), line);
      if (call.lambda) call.lambda.body = lambda.body;
      return { kind: "line", head: name, ...(init && { init: init.reading }), call: call.reading, block: [], span };
    }
    const { stages, block, onFail } = this.readTail(line.children);
    if (stages.length > 0) {
      for (const one of [call, init]) {
        if (!one || !("ok" in one.reading)) continue;
        one.reading = { ok: this.addStages(one.reading.ok, stages) };
      }
    }
    return {
      kind: "line",
      head: name,
      ...(init && { init: init.reading }),
      call: call.reading,
      block,
      ...(onFail && { onFail }),
      span,
    };
  }
}

export function parseProgram(file: string, tokens: Token[], inspects: Inspect[] = []): Program {
  return new Parser(file).run(buildLines(tokens), inspects);
}

// The statements of a block that the checker has recognised as code.
export function parseBlock(file: string, lines: Line[]): Stmt[] {
  const parser = new Parser(file);
  const body = parser.readBlock(lines);
  if (parser.diags.length > 0) throw new DiagError(parser.diags);
  return body;
}

export type Entry =
  | { kind: "item"; value: Expr; span: Span }
  | { kind: "pair"; key: Expr; value: Expr; span: Span }
  | { kind: "field"; name: Ident; value: Expr; span: Span };

// The entries under a declaration: `- value`, `key -> value` or `name value`.
export function parseEntries(lines: Line[]): Entry[] {
  const diags: Diag[] = [];
  const entries: Entry[] = [];
  for (const line of lines) {
    try {
      const [child] = line.children;
      if (child) fail("E1001", child.span, "an indented line without a line that opens it");
      entries.push(readEntry(line));
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      diags.push(...error.diags);
    }
  }
  if (diags.length > 0) throw new DiagError(diags);
  return entries;
}

function readEntry(line: Line): Entry {
  const { tokens, span } = line;
  const [first] = tokens;
  if (!first) fail("E1001", span, "an indented line without a line that opens it");
  const arrowAt = findOuter(tokens, (token) => isOp(token, "->"));
  const arrow = tokens[arrowAt];
  if (arrow) {
    if (arrowAt === 0) fail("E1101", arrow.span, "a key is needed before `->`");
    const value = tokens.slice(arrowAt + 1);
    if (value.length === 0) fail("E1101", arrow.span, "a value is needed after `->`");
    return { kind: "pair", key: parseExpr(tokens.slice(0, arrowAt), span), value: parseExpr(value, arrow.span), span };
  }
  if (isOp(first, "-") && tokens[1]?.spaceBefore) return { kind: "item", value: parseExpr(tokens.slice(1), span), span };
  if (first.kind !== "id") {
    fail("E1101", first.span, "a block of values holds `- item`, `key -> value` or `field value`");
  }
  const rest = tokens.slice(1);
  if (rest.length === 0) fail("E1101", first.span, `field \`${first.text}\` has no value`);
  if (isOp(rest[0], "=", ":")) fail("E1101", rest[0].span, `a space separates a field from its value: \`${first.text} …\``);
  return { kind: "field", name: { name: first.text, span: first.span }, value: parseExpr(rest, first.span), span };
}
