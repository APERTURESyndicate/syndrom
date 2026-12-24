import type { Diag, Span } from "../diag.ts";
import type { Token } from "../lex/token.ts";
import type * as ast from "../parse/ast.ts";
import type { Module } from "../sema/defs.ts";
import { mentions, walk } from "./walk.ts";

// What is allowed but looks like a mistake or tells the reader the wrong thing. `synd check` finds what cannot work;
// this is only what a careful colleague would ask about.
// `module` is there when the whole program has been checked.
export type LintFile = { source: string; tokens: Token[]; ast: ast.Program; module?: Module };

type Report = (code: string, span: Span, message: string) => void;

const isPub = (markers: ast.Marker[]): boolean => markers.some(({ name }) => name === "pub" || name === "export");
const isUpper = (name: string): boolean => /^\p{Lu}/u.test(name);

// The lines from the head of a declaration to its end.
function linesOf(item: { span: Span }, source: string[]): [number, number] {
  const from = item.span.line;
  let to = from;
  for (let at = from; at < source.length; at++) {
    const line = source[at] ?? "";
    if (line.trim() !== "" && !line.startsWith("\t")) break;
    to = at + 1;
  }
  return [from, to];
}

type Owned = { item: { span: Span }; name: ast.Ident; markers: ast.Marker[]; what: string; is: string };

// What the lines of `use` say is not a use of it.
function mentionsIn({ tokens, ast: program }: LintFile): Map<string, number[]> {
  const uses = new Set(program.items.flatMap((item) => (item.kind === "use" ? [item.span.line] : [])));
  return mentions(tokens.filter(({ span }) => !uses.has(span.line)));
}

function unusedNames(file: LintFile, report: Report): void {
  const { ast: program, source } = file;
  const found = mentionsIn(file);
  const lines = source.split("\n");
  const owned = program.items.flatMap((item): Owned[] => {
    if (item.kind === "fn") return [{ item, name: item.name, markers: item.markers, what: "function", is: "called" }];
    if (item.kind === "struct" || item.kind === "enum") return [{ item, name: item.name, markers: item.markers, what: "a type", is: "used" }];
    return [];
  });
  const consts = program.consts.flatMap((item): Owned[] => {
    if (item.kind === "decl") return [{ item, name: item.name, markers: item.markers, what: "a constant", is: "used" }];
    return item.kind === "line" ? [{ item, name: item.head, markers: [], what: "a constant", is: "used" }] : [];
  });
  for (const { item, name, markers, what, is } of [...owned, ...consts]) {
    if (isPub(markers) || name.name.startsWith("_")) continue;
    // What names only itself is not used by anybody.
    const [from, to] = linesOf(item, lines);
    const isUsed = (found.get(name.name) ?? []).some((line) => line < from || line > to);
    if (!isUsed) report("W8001", name.span, `${what} \`${name.name}\` is never ${is}: remove it, mark it \`:pub\` or start its name with \`_\``);
  }
}

// A module may also be needed for what it adds to the types of others, and then its name is never said.
function addsToOthers(module: Module): boolean {
  if (module.shared || module.path === "std/gpu") return true;
  const own = new Set(module.ast.items.flatMap((item) => (item.kind === "struct" || item.kind === "enum" ? [item.name.name] : [])));
  return module.ast.items.some((item) => {
    if (item.kind === "trait") return true;
    if (item.kind !== "impl") return false;
    return item.type.kind !== "name" || !own.has(item.type.path.at(-1)?.name ?? "");
  });
}

function unusedModules(file: LintFile, report: Report): void {
  const { ast: program, module } = file;
  const found = mentionsIn(file);
  for (const item of program.items) {
    if (item.kind !== "use") continue;
    const name = item.alias?.name ?? item.path.split("/").at(-1)?.replace(/\.\w+$/, "") ?? "";
    const def = module?.scope.get(name);
    if (def?.kind !== "module" || found.has(name) || addsToOthers(def.module)) continue;
    report("W8001", item.span, `module \`${name}\` is imported, but nothing from it is used`);
  }
}

function names({ ast: program }: LintFile, report: Report): void {
  const type = ({ name, span }: ast.Ident, what: string): void => {
    if (!isUpper(name) && !name.startsWith("_")) report("W8002", span, `\`${name}\`: the name of ${what} starts with an upper-case letter`);
  };
  const value = ({ name, span }: ast.Ident, what: string): void => {
    if (isUpper(name)) report("W8002", span, `\`${name}\`: the name of ${what} starts with a lower-case letter, upper case is for types`);
  };
  const fn = ({ name, params, isUi }: { name: ast.Ident; params: ast.Param[]; isUi?: true }): void => {
    // A component is a type to those who write it in a tree.
    if (!isUi) value(name, "a function");
    for (const param of params) value(param.name, "a parameter");
  };
  for (const item of program.items) {
    if (item.kind === "struct") {
      type(item.name, "a type");
      for (const field of item.fields) value(field.name, "a field");
    } else if (item.kind === "enum") {
      type(item.name, "a type");
      for (const variant of item.variants) type(variant.name, "a variant");
    } else if (item.kind === "trait") type(item.name, "a contract");
    else if (item.kind === "fn") fn(item);
    else if (item.kind === "impl") item.methods.forEach(fn);
  }
}

// The text of a part of the tree without places, so that equal code compares equal.
const shape = (node: unknown): string =>
  JSON.stringify(node, (key, value: unknown) => (key === "span" || key === "file" ? undefined : typeof value === "bigint" ? `${value}n` : value));

// Whether the value can be taken twice without anybody noticing.
function isPlain(expr: ast.Expr): boolean {
  if (expr.kind === "name") return true;
  return expr.kind === "field" ? isPlain(expr.base) : false;
}

const sameSides = new Set<ast.BinaryOp>(["==", "!=", "<", ">", "<=", ">=", "-", "/", "%", "and", "or"]);

function expressions({ ast: program }: LintFile, report: Report): void {
  walk([program.items, program.main, program.consts], (node) => {
    if (node["kind"] !== "binary") return;
    const { op, left, right, span } = node as ast.ExprOf<"binary">;
    if (op === "==" || op === "!=") {
      const flag = [left, right].find((side) => side.kind === "bool");
      if (flag?.kind === "bool") {
        const isStraight = flag.value === (op === "==");
        report("W8003", span, `the comparison with \`${flag.value}\` is not needed: ${isStraight ? "write the value itself" : "write `!` before the value"}`);
        return;
      }
    }
    if (sameSides.has(op) && isPlain(left) && shape(left) === shape(right)) report("W8004", span, `both sides of \`${op}\` are the same`);
  });
}

const leaving = new Set(["ret", "fail", "break", "next"]);

function block(body: ast.Stmt[], report: Report): void {
  const at = body.findIndex((stmt) => leaving.has(stmt.kind));
  const after = at >= 0 ? body[at + 1] : undefined;
  if (after) report("W8007", after.span, "this line is never reached: the line above ends the block");
}

// Whether the value is there at once: no call that could wait stands in it.
function isReady(expr: ast.Expr): boolean {
  switch (expr.kind) {
    case "name":
    case "int":
    case "float":
    case "measure":
    case "bool":
    case "none":
    case "unit":
      return true;
    case "str":
      return expr.parts.every((part) => !("expr" in part));
    case "field":
      return isReady(expr.base);
    case "list":
    case "tuple":
      return expr.items.every(isReady);
    case "seq": {
      const { head, args } = expr;
      const only = args[0]?.value;
      if (args.length === 1 && only?.kind === "name" && only.name === "clone") return isReady(head);
      return makes(head) && args.every(({ value }) => isReady(value));
    }
    default:
      return false;
  }
}

// `Player …`, `shop.Item<int> …`, `some …`: a value is put together, nothing is called.
function makes(head: ast.Expr): boolean {
  if (head.kind === "generic") return makes(head.base);
  if (head.kind === "field") return isUpper(head.name.name);
  return head.kind === "name" && (isUpper(head.name) || head.name === "some" || head.name === "ok");
}

// A task belongs to the function it is written in: at the end of the body nobody is left to wait for it.
function lostTasks(body: ast.Stmt[], report: Report): void {
  const last = body.at(-1);
  let at = body.length - (last?.kind === "ret" && last.values.every(isReady) ? 2 : 1);
  for (; at >= 0; at--) {
    const stmt = body[at];
    if (stmt?.kind !== "task" && stmt?.kind !== "every") return;
    report("W8009", stmt.span, `\`${stmt.kind}\` stops when the function ends, and nothing after it waits: start it in the function that goes on, or keep the job (\`job task f x\`)`);
  }
}

const isPass = (body: ast.Stmt[]): boolean => body.every((stmt) => stmt.kind === "pass");

function branches({ arms, else: other, span }: ast.StmtOf<"if">, report: Report): void {
  const conditions = arms.map(({ cond }) => shape(cond));
  conditions.forEach((cond, at) => {
    const arm = arms[at];
    if (arm && conditions.indexOf(cond) < at) report("W8006", arm.cond.span, "this condition was already checked above: it is never reached");
    if (arm?.cond.kind === "bool") report("W8006", arm.cond.span, "the condition is always the same");
  });
  const bodies = [...arms.map(({ body }) => body), ...(other ? [other] : [])].map(shape);
  if (other && bodies.length > 1 && new Set(bodies).size === 1) report("W8006", span, "all branches do the same thing");
}

function statements({ ast: program }: LintFile, report: Report): void {
  walk([program.items, program.main, program.consts], (node) => {
    for (const value of Object.values(node)) if (isBody(value)) block(value, report);
    const failed = node["onFail"] as ast.OnFail | undefined;
    if (failed && isPass(failed.body)) {
      report("W8005", failed.span, "the error disappears silently: write in the block what to do with it, or explain with `or unit`");
    }
    // A function, a method, a test and a lambda with a block; the heads in a contract have no body.
    const { kind, body } = node;
    if ((kind === "fn" || kind === "test" || kind === "lambda") && Array.isArray(body)) lostTasks(body as ast.Stmt[], report);
    if (node["kind"] === "if") branches(node as ast.StmtOf<"if">, report);
    if (node["kind"] === "while") {
      const { cond } = node as ast.StmtOf<"while">;
      if (cond.kind === "bool") report("W8006", cond.span, cond.value ? "an endless loop is written `loop`" : "this loop never starts");
    }
    if (node["kind"] === "assign") {
      const { target, op, value, span } = node as ast.StmtOf<"assign">;
      if (op === "=" && isPlain(target) && shape(target) === shape(value)) report("W8004", span, "a value is assigned to itself");
    }
  });
  block(program.main, report);
  lostTasks(program.main, report);
}

const statementKinds = new Set(
  (
    "decl line expr assign unpack if while loop for match recover assert defer unsafe task select every undo frame fixed_step server on cli watch profile " +
    "element component draw_ui pass"
  )
    .split(" ")
    .concat([...leaving]),
);
const isBody = (value: unknown): value is ast.Stmt[] =>
  Array.isArray(value) && value.length > 0 && value.every((one) => statementKinds.has((one as ast.Stmt | undefined)?.kind ?? ""));

// `// lint: allow W8001` on the line itself or alone on the line above.
function isAllowed({ code, span }: Diag, lines: string[]): boolean {
  const allows = (line: string | undefined): boolean => /\/\/ lint: allow ([W\d, ]+)/.exec(line ?? "")?.[1]?.split(/[ ,]+/).includes(code) ?? false;
  const above = lines[span.line - 2];
  return allows(lines[span.line - 1]) || (/^\s*\/\//.test(above ?? "") && allows(above));
}

// `7 // 2` of Python: here the rest of the line is a comment.
function lostDivision({ tokens, source }: LintFile, report: Report): void {
  const busy = new Set(tokens.filter(({ kind, text }) => kind === "id" || kind === "int" || kind === "float" || text === ")").map(({ span }) => span.line));
  for (const [at, line] of source.split("\n").entries()) {
    const [before = "", after = "", ...more] = line.split("//");
    if (!busy.has(at + 1) || more.length > 0 || before.includes("#") || !/[\p{L}\d_)]\s*$/u.test(before) || !/^\s*[\d_.]+\s*$/.test(after)) continue;
    const span: Span = { file: tokens[0]?.span.file ?? "", line: at + 1, col: Array.from(before).length + 1, len: 2 };
    report("W8008", span, "`//` starts a comment and the rest of the line is ignored: divide with `/`, which drops the remainder of integers");
  }
}

export function lintFile(file: LintFile): Diag[] {
  const found: Diag[] = [];
  const report: Report = (code, span, message) => void found.push({ code, span, message });
  for (const rule of [unusedNames, unusedModules, names, expressions, statements, lostDivision]) rule(file, report);
  const lines = file.source.split("\n");
  // Both readings of one line say the same.
  const seen = new Set<string>();
  return found.filter((diag) => {
    const key = `${diag.code} ${diag.span.line}:${diag.span.col}`;
    if (seen.has(key) || isAllowed(diag, lines)) return false;
    seen.add(key);
    return true;
  });
}
