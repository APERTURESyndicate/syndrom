import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Variant } from "../sema/defs.ts";
import type { Hir, Local } from "../sema/hir.ts";
import { isOption } from "../sema/solve.ts";
import { boolType, intRange, intType, isAdt, isExact, neverType, showBorder, showType, unitType, type Limit, type Type } from "../sema/types.ts";
import { blockOf, failQuietly, leave, readLocal } from "./cx.ts";
import { exactValueOf } from "./limits.ts";
import { Matches } from "./match.ts";

const library = "std/cli";
const reserved = ["--help", "-h", "--version"];
const shortForm = /^-[^-\s=\d.]$/u;
const longForm = /^--[^\s=]+$/u;

type Item = {
  source: ast.CliItem;
  // How often a value may be given: once, at most once, any number of times.
  shape: "one" | "option" | "list";
  // The type of the variable and that of one value.
  type: Type;
  inner: Type;
  limit?: Limit;
  // An enum of bare names is read as one of these words.
  variants?: Variant[];
  // What the variable gets when nothing is typed; without it the argument is required.
  start?: { value: Hir; text: string };
};

// What one `run` sees: the lines of the program itself, then those of its command.
type Level = { name: string; note: string; block: ast.CliBlock; sources: ast.CliItem[]; items: (Item | undefined)[] };

// The description and what the library has read, in hidden variables of `main`.
type Source = { spec: Local; found: Local };

// `cli`: the block becomes a description for `std/cli` and the typed variables of every `run`.
export abstract class Commands extends Matches {
  protected abstract limitTest(local: Local, limit: Limit, span: Span): Hir;

  cliStmt(stmt: ast.StmtOf<"cli">): Hir {
    const { span, commands } = stmt;
    this.expectEntry(stmt);
    const before = this.program.diags.length;
    const root: Level = { name: stmt.name.name, note: "", block: stmt, sources: stmt.items, items: this.items(stmt, []) };
    const levels = [root, ...commands.map((command) => this.command(command, root))];
    this.checkCommands(stmt);
    const rivals = levels.map((level) => this.rivals(level));
    const source = (): Source => ({ spec: this.hidden("spec", unitType, span), found: this.hidden("found", this.program.langType("_clifound"), span) });
    // The bodies are checked even under a line with a mistake.
    if (this.program.diags.length > before) {
      this.runs(levels, source(), span);
      failQuietly();
    }
    const description = this.program.evaluate(this.describe(stmt, levels, rivals), this.module);
    if (description.kind !== "deref") throw new Error("cli: the description is not in the program");
    const spec = this.hidden("spec", description.base.type, span);
    const { found } = source();
    const read = this.callCli("_cli_read", [], [this.take(readLocal(spec, span))], span);
    const start: Hir[] = [
      { kind: "let", local: spec, init: description.base, type: unitType, span },
      { kind: "let", local: found, init: read, type: unitType, span },
    ];
    return blockOf([...start, this.runs(levels, { spec, found }, span)], undefined, span);
  }

  private expectEntry(stmt: ast.StmtOf<"cli">): void {
    const { main, isScript } = this.module.ast;
    if (!main.includes(stmt)) fail("E7001", stmt.span, "a `cli` block goes right in `main` or `!script`, not inside another block or in a function");
    const first = main.find((other) => other.kind === "cli");
    if (first !== stmt) fail("E7001", stmt.span, `a second \`cli\` block: the first one is on line ${first?.span.line}`);
    if (!isScript) return;
    const isConst = (other: ast.Stmt): boolean => other.kind === "decl" && other.markers.some((marker) => marker.name === "const");
    const odd = main.find((other) => other !== stmt && !isConst(other));
    if (odd) this.program.attempt(() => fail("E7001", odd.span, "a `!script` with a `cli` block has no other statements: move the line into `run`"));
  }

  private checkCommands({ commands, items, run, span }: ast.StmtOf<"cli">): void {
    const refuse = (place: Span, message: string, code = "E7001"): void => void this.program.attempt(() => fail(code, place, message));
    const seen = new Map<string, ast.CliCommand>();
    for (const command of commands) {
      const { name } = command.name;
      const known = seen.get(name);
      if (known) refuse(command.name.span, `command \`${name}\` is already on line ${known.span.line}`, "E2001");
      if (!/^[^\s-]\S*$/u.test(name)) refuse(command.name.span, "a command name is one word and does not start with `-`");
      if (!command.run) refuse(command.span, `command \`${name}\` has no \`run\``);
      seen.set(name, command);
    }
    if (commands.length === 0 && !run) refuse(span, "the `cli` block has no `run`: what should the program do?");
    const arg = commands.length > 0 ? items.find((item) => item.kind === "arg") : undefined;
    if (arg) refuse(arg.span, "there can be no arguments next to commands: the first word is the command name, move `arg` into the command");
  }

  private command(command: ast.CliCommand, root: Level): Level {
    const note = this.program.attempt(() => this.textAtBuild(command.note, "description")) ?? "";
    const sources = [...root.sources, ...command.items];
    return { name: command.name.name, note, block: command, sources, items: [...root.items, ...this.items(command, root.items)] };
  }

  // A line with a mistake leaves an empty place: the names of the others are still known in `run`.
  private items(block: ast.CliBlock, outer: Level["items"]): Level["items"] {
    const names = new Map<string, Span>();
    const keys = new Map<string, Span>();
    const take = (known: Map<string, Span>, name: string, span: Span, what: string): void => {
      const other = known.get(name);
      if (other) fail("E2001", span, `${what} is already on line ${other.line}`);
      known.set(name, span);
    };
    const add = (source: ast.CliItem): void => {
      take(names, source.name.name, source.name.span, `name \`${source.name.name}\``);
      for (const key of keysOf(source)) take(keys, key.name, key.span, `option \`${key.name}\``);
    };
    for (const item of outer) if (item) this.program.attempt(() => add(item.source));
    let last: Item | undefined;
    return block.items.map((source) =>
      this.program.attempt(() => {
        add(source);
        const item = this.item(source);
        if (source.kind === "arg") {
          if (last?.shape === "list") fail("E7001", source.span, `\`${last.source.name.name}\` takes all the remaining words, so no argument can come after it`);
          if (last?.start && !item.start) fail("E7001", source.span, `a required argument comes after the optional \`${last.source.name.name}\``);
          last = item;
        }
        return item;
      }),
    );
  }

  private item(source: ast.CliItem): Item {
    checkKeys(source);
    const type = this.program.names.type(source.type, this.types);
    if (type.kind === "error") failQuietly();
    const shape = isOption(type) ? "option" : isAdt(type, "list") ? "list" : "one";
    const inner = shape !== "one" && type.kind === "adt" ? (type.args[0] ?? type) : type;
    const isRead = this.solver.has(inner, "parse");
    const variants = isRead ? undefined : namesOf(inner);
    if (!isRead && !variants) {
      const known = "int, float, bool, str, an enum of plain names, your own type with the Parse contract, and option or list of these";
      fail("E2101", source.type.span, `\`${showType(type)}\` cannot be read from the command line; these can: ${known}`);
    }
    const limit = this.program.readLimit(source.constraint, new Set(), inner, this.module, source.name.span);
    const item: Item = { source, shape, type, inner, ...(limit && { limit }), ...(variants && { variants }) };
    const start = this.startOf(item);
    return { ...item, ...(start && { start }) };
  }

  private startOf(item: Item): Item["start"] {
    const { source, shape, type, inner, limit } = item;
    const { name, default: given, span } = source;
    const what = `the default value of \`${name.name}\``;
    if (!given) {
      if (shape === "option") return { value: this.none(type, span), text: "" };
      if (source.kind === "arg") return undefined;
      if (shape === "list") return { value: this.collection("list", inner, [], span), text: "" };
      if (type === boolType) return { value: { kind: "bool", value: false, type, span }, text: "" };
      fail("E7001", span, `option \`${name.name}\` needs a default value; if it may be absent, its type is \`option<${showType(type)}>\``);
    }
    if (shape === "option") {
      if (given.kind !== "none") fail("E7001", given.span, `an option can only default to \`none\`; for another value write \`${name.name}(${showType(inner)})\``);
      return { value: this.none(type, span), text: "" };
    }
    if (shape === "one") return this.constant(given, item, what);
    if (given.kind !== "list") fail("E7001", given.span, "a list defaults to a list in brackets: []");
    const texts = given.items.map((one) => this.constant(one, item, what).text);
    return { value: this.value(given, type, what), text: texts.length > 0 ? `[${texts.join(", ")}]` : "" };
  }

  // The value is known while the program is built: the help shows it.
  private constant(expr: ast.Expr, { source, inner, limit, variants }: Item, what: string): { value: Hir; text: string } {
    const value = this.value(expr, inner, what, limit);
    const known = this.program.evaluate(value, this.module);
    if (variants) return { value, text: expr.kind === "field" ? expr.name.name : "" };
    const isOff = known.kind === "bool" && !known.value && source.kind === "flag";
    return { value, text: isOff ? "" : textOfValue(known) };
  }

  private textAtBuild(expr: ast.Expr, what: string): string {
    const known = this.program.evaluate(this.value(expr, this.program.langType("str"), what), this.module);
    if (known.kind !== "str") throw new Error(`cli: ${what} is not a text`);
    return known.text;
  }

  // The numbers of the flags in every `exclusive`; the groups of the program hold for its commands too.
  private rivals({ block, items }: Level): number[][] {
    const numberOf = ({ name, span }: ast.Ident): number => {
      const at = items.findIndex((item) => item?.source.name.name === name);
      const item = items[at];
      if (item?.source.kind === "flag") return at;
      if (item) fail("E7001", span, `\`${name}\` is an argument, but \`exclusive\` lists options`);
      const near = closestName(name, items.flatMap((one) => (one ? [one.source.name.name] : [])));
      fail("E2001", span, `there is no option \`${name}\` here${near ? `; did you mean \`${near}\`?` : ""}`);
    };
    return block.exclusive.flatMap(({ names }) => {
      const numbers = this.program.attempt(() => {
        const repeat = names.find(({ name }, at) => names.findIndex((other) => other.name === name) !== at);
        if (repeat) fail("E2001", repeat.span, `\`${repeat.name}\` is repeated`);
        return names.map(numberOf);
      });
      return numbers ? [numbers] : [];
    });
  }

  private describe(stmt: ast.StmtOf<"cli">, levels: Level[], rivals: number[][][]): Hir {
    const { span } = stmt;
    const make = (name: string, fields: Hir[]): Hir => ({ kind: "make", variant: 0, fields, type: this.program.langType(name), span });
    const text = (value: string): Hir => ({ kind: "str", text: value, type: this.program.langType("str"), span });
    const flag = (value: boolean): Hir => ({ kind: "bool", value, type: boolType, span });
    const list = (type: Type, values: Hir[]): Hir => this.collection("list", type, values, span);
    const texts = (values: string[]): Hir => list(this.program.langType("str"), values.map(text));
    const numbers = this.program.langType("list", intType);
    const groupsOf = (at: number): number[][] => [...(rivals[0] ?? []), ...(at > 0 ? (rivals[at] ?? []) : [])];
    const describeItem = (item: Item): Hir => {
      const { source, shape, inner, start } = item;
      const choices = choicesOf(item);
      const { wish, bounds } = wishOf(item, choices);
      const isSwitch = source.kind === "flag" && inner === boolType;
      const kind = choices.length > 0 ? choices.join("|") : showType(inner);
      return make("_cliitem", [
        text(source.name.name),
        texts(keysOf(source).map((key) => key.name)),
        text(this.textAtBuild(source.note, "description")),
        text(start?.text ?? ""),
        text(kind),
        text(wish),
        text(bounds),
        texts(choices),
        flag(isSwitch),
        flag(shape === "list"),
        flag(!start),
      ]);
    };
    const commands = levels.map(({ name, note, items, block }, at) => {
      const groups = groupsOf(at).map((group) => list(intType, group.map((number) => this.int(BigInt(number), intType, span))));
      const described = items.flatMap((item) => (item ? [describeItem(item)] : []));
      return make("_clicommand", [text(name), text(note), list(this.program.langType("_cliitem"), described), list(numbers, groups), flag(block.run !== undefined)]);
    });
    const about = stmt.about ? this.textAtBuild(stmt.about, "about") : "";
    return make("_clispec", [text(stmt.name.name), text(this.textAtBuild(stmt.version, "version")), text(about), list(this.program.langType("_clicommand"), commands)]);
  }

  private runs(levels: Level[], source: Source, span: Span): Hir {
    // The variables of the program itself are declared once in every `run`: one that reads them is enough.
    const copies = new Map<Item, Local[]>();
    const bodies = levels.map((level) => this.run(level, source, copies));
    for (const locals of copies.values()) {
      const [first] = locals;
      if (first && locals.some((local) => local.isRead)) first.isRead = true;
      if (first && !first.name.startsWith("_")) this.declared.push(first);
    }
    const last = bodies.pop() ?? blockOf([], undefined, span);
    return bodies.reduceRight((other, then, at): Hir => {
      const number = this.take(this.partOf(source.found, 0, intType, span));
      const cond: Hir = { kind: "compare", op: "==", left: number, right: this.int(BigInt(at), intType, span), type: boolType, span };
      const isEndless = then.type.kind === "never" && other.type.kind === "never";
      return { kind: "if", cond, then, else: other, type: isEndless ? neverType : unitType, span };
    }, last);
  }

  private run({ block, items, sources }: Level, source: Source, copies: Map<Item, Local[]>): Hir {
    const { run } = block;
    if (!run) return blockOf([], undefined, { file: this.module.file, line: 0, col: 0, len: 0 });
    return this.scoped(() => {
      const lets = items.flatMap((item, at) => {
        if (!item) return [];
        const made = this.program.attempt(() => this.variable(item, at, source));
        if (made) copies.set(item, [...(copies.get(item) ?? []), made.local]);
        return made ? [made] : [];
      });
      for (const { name } of sources) this.declareBroken(name);
      return blockOf([...lets, this.armBody(run.body)], undefined, run.span);
    });
  }

  private variable(item: Item, at: number, source: Source): Hir & { kind: "let" } {
    const { name } = item.source;
    const { limit } = item;
    const local = this.declare(name, item.type, limit && item.shape === "one" ? { limit } : {});
    return { kind: "let", local, init: this.whole(item, at, source), type: unitType, span: name.span };
  }

  private whole(item: Item, at: number, source: Source): Hir {
    const { shape, type, start } = item;
    const { span } = item.source.name;
    const int = (value: number): Hir => this.int(BigInt(value), intType, span);
    const count = (): Hir => this.callCli("_cli_count", [], [this.borrow(readLocal(source.found, span), false), int(at)], span);
    const first = (): Hir => this.one(item, at, int(0), source);
    if (!start && shape === "one") return first();
    const given = (): Hir => {
      if (shape === "one") return first();
      if (shape === "option") return { kind: "make", variant: 0, fields: [first()], type, span };
      return this.all(item, at, count(), source);
    };
    if (!start) return given();
    const isEmpty: Hir = { kind: "compare", op: "==", left: count(), right: int(0), type: boolType, span };
    return { kind: "if", cond: isEmpty, then: start.value, else: given(), type, span };
  }

  // The values of a flag that may be repeated and of the last argument.
  private all(item: Item, at: number, count: Hir, source: Source): Hir {
    const { type, inner } = item;
    const { span } = item.source.name;
    const [made, size, index] = [this.hidden("values", type, span), this.hidden("size", intType, span), this.hidden("index", intType, span)];
    const start = (local: Local, init: Hir): Hir => ({ kind: "let", local, init, type: unitType, span });
    const read = (local: Local): Hir => this.take(readLocal(local, span));
    const put = this.callHook("_list_put", [inner], [this.borrow(readLocal(made, span), true), this.one(item, at, read(index), source)], span);
    const next: Hir = { kind: "math", op: "+", left: read(index), right: this.int(1n, intType, span), isProved: true, type: intType, span };
    const step: Hir = { kind: "assign", place: readLocal(index, span), value: next, type: unitType, span };
    const isMore: Hir = { kind: "compare", op: "<", left: read(index), right: read(size), type: boolType, span };
    const end = this.newLabel(unitType);
    const round: Hir = { kind: "if", cond: isMore, then: blockOf([put, step], undefined, span), else: leave(end, undefined, span), type: unitType, span };
    const loop: Hir = { kind: "loop", body: round, type: neverType, span };
    const body: Hir[] = [
      start(size, count),
      start(made, this.callHook("_list_new", [inner], [read(size)], span)),
      start(index, this.int(0n, intType, span)),
      { kind: "label", label: end, body: loop, type: unitType, span },
    ];
    return blockOf(body, read(made), span);
  }

  // One value; when it does not fit, the library says so and ends the program.
  private one(item: Item, at: number, index: Hir, { spec, found }: Source): Hir {
    const { inner, limit, variants } = item;
    const { span } = item.source.name;
    const place = this.hidden("at", intType, span);
    const args = (): Hir[] => [
      this.take(readLocal(spec, span)),
      this.borrow(readLocal(found, span), false),
      this.int(BigInt(at), intType, span),
      this.take(readLocal(place, span)),
    ];
    const body: Hir[] = [{ kind: "let", local: place, init: index, type: unitType, span }];
    if (variants) {
      const number = this.hidden("number", intType, span);
      body.push({ kind: "let", local: number, init: this.callCli("_cli_choice", [], args(), span), type: unitType, span });
      return blockOf(body, this.variantAt(number, variants, inner, span), span);
    }
    if (limit?.values) body.push(this.callCli("_cli_choice", [], args(), span));
    const value = this.callCli("_cli_value", [inner], args(), span);
    if (!limit || limit.values) return blockOf(body, value, span);
    const local = this.hidden("value", inner, span);
    body.push({ kind: "let", local, init: value, type: unitType, span });
    const good = blockOf([], undefined, span);
    body.push({ kind: "if", cond: this.limitTest(local, limit, span), then: good, else: this.callCli("_cli_outside", [], args(), span), type: unitType, span });
    return blockOf(body, this.take(readLocal(local, span)), span);
  }

  private variantAt(number: Local, variants: Variant[], type: Type, span: Span): Hir {
    const makes = variants.map((_, variant): Hir => ({ kind: "make", variant, fields: [], type, span }));
    return makes.reduceRight((other, then, at): Hir => {
      const cond: Hir = { kind: "compare", op: "==", left: this.take(readLocal(number, span)), right: this.int(BigInt(at), intType, span), type: boolType, span };
      return { kind: "if", cond, then, else: other, type, span };
    });
  }

  private callCli(name: string, typeArgs: Type[], args: Hir[], span: Span): Hir {
    return this.callIn(library, name, typeArgs, args, span);
  }
}

function namesOf(type: Type): Variant[] | undefined {
  if (type.kind !== "adt" || type.def.kind !== "enum" || type.def.module.isStd) return undefined;
  const { variants } = type.def;
  return variants.length > 0 && variants.every((variant) => variant.fields.length === 0) ? variants : undefined;
}

// What a person types in front of the value: the short name, the name itself, the other ones.
function keysOf({ kind, name, short, aliases }: ast.CliItem): ast.Ident[] {
  if (kind === "arg") return [];
  return [...(short ? [short] : []), { name: `--${name.name}`, span: name.span }, ...aliases];
}

function checkKeys(source: ast.CliItem): void {
  const { short, aliases } = source;
  if (short && !shortForm.test(short.name)) fail("E7001", short.span, 'a short name is a dash and one character that is not a digit: short "-o"');
  const odd = aliases.find(({ name }) => !shortForm.test(name) && !longForm.test(name));
  if (odd) fail("E7001", odd.span, 'other names start with dashes and have no spaces: aliases ["--output"]');
  const taken = keysOf(source).find(({ name }) => reserved.includes(name));
  if (taken) fail("E2001", taken.span, `the name \`${taken.name}\` is taken: the \`cli\` block prints help and version itself`);
}

const choicesOf = ({ limit, variants }: Item): string[] => limit?.values ?? variants?.map((variant) => variant.name) ?? [];

// What the value has to be, in words for a person.
function wishOf({ inner, limit }: Item, choices: string[]): { wish: string; bounds: string } {
  if (choices.length > 0) return { wish: "one of:", bounds: choices.join(", ") };
  if (inner === boolType) return { wish: "true or false", bounds: "" };
  if (inner.kind === "float" || (limit && isExact(inner))) return { wish: "a number", bounds: boundsOf(limit) };
  if (limit?.isLength) return { wish: "a text", bounds: `${boundsOf(limit)} characters long` };
  if (inner.kind !== "int") return { wish: "", bounds: "" };
  return { wish: "an integer", bounds: boundsOf(limit ?? (inner === intType ? undefined : intRange(inner))) };
}

function boundsOf(limit: Pick<Limit, "min" | "max"> | undefined): string {
  const { min, max } = limit ?? {};
  if (min !== undefined && max !== undefined) return `from ${showBorder(min)} to ${showBorder(max)}`;
  if (min !== undefined) return `at least ${showBorder(min)}`;
  return max === undefined ? "" : `at most ${showBorder(max)}`;
}

function textOfValue(value: Hir): string {
  if (value.kind === "str") return JSON.stringify(value.text);
  if (value.kind === "float") return Number.isInteger(value.value) ? value.value.toFixed(1) : String(value.value);
  const exact = exactValueOf(value);
  if (exact) return showBorder(exact);
  return value.kind === "int" || value.kind === "bool" ? String(value.value) : "";
}
