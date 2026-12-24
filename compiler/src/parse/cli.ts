import type { Token } from "../lex/token.ts";
import type { CliBlock, CliCommand, CliItem, Expr, Ident, Stmt, StmtOf } from "./ast.ts";
import { fail, isKw, isOp } from "./cursor.ts";
import { ExprParser } from "./expr.ts";
import type { Line } from "./lines.ts";

// What the block needs from the parser of statements.
export type LineReader = {
  attempt<T>(read: () => T): T | undefined;
  rejectChildren(lines: Line[]): void;
  readOpener<T>(line: Line, readHead: () => T): { head: T | undefined; body: Stmt[] };
};

const cliShape = 'a block is written `cli "name" version "1.0"`';
const itemShapes = {
  arg: 'an argument is written `arg input(str) "description"`, with a default `arg input(str) "a.txt" "description"`',
  flag: 'an option is written `flag out(str) "a.txt" "description"`, with a short name at the end: `short "-o"`',
};
const commandShape = 'a command is written `command "name" "description"`';

// `cli "name"` with a block below; anything else that starts with `cli` is a name like any other.
export function isCli({ tokens, children }: Line): boolean {
  const [word, name] = tokens;
  const under = children[0]?.tokens[0];
  return word?.kind === "id" && word.text === "cli" && name?.kind === "str" && !!under && !isKw(under, "on_fail") && !isOp(under, "|");
}

export function readCli(line: Line, reader: LineReader): StmtOf<"cli"> | undefined {
  const head = reader.attempt(() => readHead(line));
  const commands: CliCommand[] = [];
  const block = readBlock(line, reader, (child) => {
    const command = readCommand(child, reader);
    if (command) commands.push(command);
  });
  return head && { kind: "cli", ...head, ...block, commands, span: line.span };
}

function readHead(line: Line): Pick<StmtOf<"cli">, "name" | "version" | "about"> {
  const parser = new ExprParser(line.tokens.slice(1), line.span);
  const name = readText(parser, cliShape);
  const tags = readTags(parser, ["version", "about"], cliShape);
  const version = tags.get("version");
  if (!version) fail("E7001", line.span, `\`cli\` has no version: ${cliShape}`);
  const about = tags.get("about");
  return { name, version, ...(about && { about }) };
}

// `short "-o" aliases ["--output"]` up to the end of the line.
function readTags(parser: ExprParser, known: string[], shape: string): Map<string, Expr> {
  const tags = new Map<string, Expr>();
  while (!parser.atEnd()) {
    const token = parser.skip();
    if (!known.includes(token.text)) fail("E7001", token.span, `unexpected \`${token.text}\` in the line; ${shape}`);
    if (tags.has(token.text)) fail("E7001", token.span, `\`${token.text}\` is repeated`);
    if (parser.atEnd()) fail("E7001", token.span, `a value is expected after \`${token.text}\``);
    tags.set(token.text, parser.readAtomSlot());
  }
  return tags;
}

// A text that has to be known while the program is built.
function textOf(expr: Expr, shape: string): Ident {
  const [part, more] = expr.kind === "str" ? expr.parts : [];
  if (expr.kind !== "str" || more || (part && !("text" in part))) fail("E7001", expr.span, `a quoted string without interpolation is needed: ${shape}`);
  return { name: part && "text" in part ? part.text : "", span: expr.span };
}

function readText(parser: ExprParser, shape: string): Ident {
  if (parser.atEnd()) fail("E7001", parser.lastSpan(), shape);
  return textOf(parser.readAtomSlot(), shape);
}

function readBlock(line: Line, reader: LineReader, readCommandLine: (child: Line) => void): CliBlock {
  const block: CliBlock = { items: [], exclusive: [] };
  for (const child of line.children) {
    const [word] = child.tokens;
    switch (word?.text) {
      case "arg":
      case "flag": {
        const { text: kind } = word;
        const item = reader.attempt(() => readItem(child, kind as CliItem["kind"]));
        reader.rejectChildren(child.children);
        if (item) block.items.push(item);
        break;
      }
      case "exclusive": {
        const names = reader.attempt(() => readExclusive(child));
        reader.rejectChildren(child.children);
        if (names) block.exclusive.push({ names, span: child.span });
        break;
      }
      case "run": {
        const { head, body } = reader.readOpener(child, () => readRun(child, block));
        if (head) block.run = { body, span: child.span };
        break;
      }
      case "command":
        readCommandLine(child);
        break;
      default:
        reader.attempt(() => fail("E7001", child.span, "a `cli` block takes `arg`, `flag`, `exclusive`, `command` and `run` lines"));
    }
  }
  return block;
}

function readRun(line: Line, block: CliBlock): true {
  if (block.run) fail("E7001", line.span, `a second \`run\`: the first one is on line ${block.run.span.line}`);
  new ExprParser(line.tokens.slice(1), line.span).expectEnd("nothing follows `run`: its body is a block on the lines below");
  return true;
}

function readCommand(line: Line, reader: LineReader): CliCommand | undefined {
  const head = reader.attempt(() => {
    const parser = new ExprParser(line.tokens.slice(1), line.span);
    const name = readText(parser, commandShape);
    const note = readNote(parser, commandShape);
    parser.expectEnd();
    return { name, note };
  });
  const block = readBlock(line, reader, (child) => reader.attempt(() => fail("E7001", child.span, "there are no commands inside a command")));
  return head && { ...head, ...block, span: line.span };
}

function readNote(parser: ExprParser, shape: string): Expr {
  if (parser.atEnd()) fail("E7001", parser.lastSpan(), `a description for the help is needed: ${shape}`);
  return expectNote(parser.readAtomSlot(), shape);
}

function expectNote(note: Expr, shape: string): Expr {
  if (note.kind !== "str") fail("E7001", note.span, `a description is a quoted string: ${shape}`);
  return note;
}

function readExclusive(line: Line): Ident[] {
  const parser = new ExprParser(line.tokens.slice(1), line.span);
  const names: Ident[] = [];
  while (!parser.atEnd()) names.push(parser.readIdent("option names follow `exclusive`: exclusive json xml"));
  if (names.length < 2) fail("E7001", line.span, "at least two options can exclude each other: exclusive json xml");
  return names;
}

const isTag = (token: Token | undefined): boolean => token?.kind === "id" && (token.text === "short" || token.text === "aliases");

function readItem(line: Line, kind: CliItem["kind"]): CliItem {
  const shape = itemShapes[kind];
  const parser = new ExprParser(line.tokens.slice(1), line.span);
  const isTyped = parser.isTypedName();
  const name = parser.readIdent(shape);
  if (!isTyped) fail("E7001", name.span, `a type is needed right against the name: \`${name.name}(str)\``);
  const { type, constraint } = parser.readParenType();
  if (parser.isMarker()) fail("E7001", parser.readMarkers()[0]?.span ?? name.span, "arguments and options have no markers");
  const values: Expr[] = [];
  while (!parser.atEnd() && (values.length === 0 || !isTag(parser.peek()))) values.push(parser.readAtomSlot());
  const [first, second, extra] = values;
  if (!first) fail("E7001", line.span, `a description for the help is needed: ${shape}`);
  if (extra) fail("E7001", extra.span, `unexpected value: ${shape}`);
  const note = expectNote(second ?? first, shape);
  if (kind === "arg" && !parser.atEnd()) fail("E7001", parser.peek()?.span ?? line.span, "only a `flag` has a name with a dash: an argument is known by its position");
  const { short, aliases } = readNames(parser, shape);
  return { kind, name, type, ...(constraint && { constraint }), ...(second && { default: first }), note, ...(short && { short }), aliases, span: line.span };
}

function readNames(parser: ExprParser, shape: string): { short?: Ident; aliases: Ident[] } {
  const tags = readTags(parser, ["short", "aliases"], shape);
  const [short, aliases] = [tags.get("short"), tags.get("aliases")];
  if (aliases && aliases.kind !== "list") fail("E7001", aliases.span, 'other names are written as a list: aliases ["--output"]');
  const names = aliases?.items.map((item) => textOf(item, 'aliases ["--output"]')) ?? [];
  return { ...(short && { short: textOf(short, 'short "-o"') }), aliases: names };
}
