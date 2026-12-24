import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Catalog, Param } from "../locales/catalog.ts";
import { i18nPath, numberKey } from "../locales/embed.ts";
import { closestName } from "../sema/closest-name.ts";
import type { Fn, Module } from "../sema/defs.ts";
import type { Hir, Local } from "../sema/hir.ts";
import { adtOf, derefType, intType, isAdt, showType, unitType, type Type } from "../sema/types.ts";
import { splitMark, type CallArg } from "./calls.ts";
import { failQuietly, readLocal } from "./cx.ts";
import type { Exprs } from "./expr.ts";

type Given = { tag: ast.Ident; value: CallArg };

export const isMessageCall = (module: Module, name: string): boolean => module.path === i18nPath && (name === "t" || name === "get");

// `i18n.t lang.ui.welcome name "Arthur"`: the key and its parameters are checked here, the library gets their values.
export function translate(cx: Exprs, library: Module, args: ast.Arg[], span: Span): Hir {
  const [first, ...rest] = args;
  if (!first) fail("E2101", span, "`i18n.t` is followed by a translation key: i18n.t lang.ui.play");
  const { catalog, key } = keyOf(cx, first.value);
  const params = paramsOf(cx, catalog, key, first.value.span);
  const given = pairsOf(rest);
  expectParams(params, given, key, span);
  const values = given.map(({ tag, value }) => argOf(cx, library, tag, value, params.find((param) => param.name === tag.name)));
  const locals = params.map((param) => values[given.findIndex(({ tag }) => tag.name === param.name)]?.local);
  const number = cx.program.messages.numbers.get(numberKey(catalog, key));
  if (number === undefined) throw new Error(`translate: ${key} has no number`);
  const list = listOf(cx, library, locals.filter((local) => local !== undefined), span);
  const call = callOf(cx, library, "_i18n_t", [{ kind: "int", value: BigInt(number), type: intType, span }, list], span);
  return withLocals(values, call);
}

// `i18n.get:safe "ui.play" name "Arthur"`: everything but the shape is checked when the program runs.
export function lookUp(cx: Exprs, library: Module, args: ast.Arg[], isSafe: boolean, span: Span): Hir {
  const [first, ...rest] = args;
  if (!first || first.tag) fail("E2101", span, '`i18n.get` is followed by a key string: i18n.get:safe "ui.play"');
  const path = pathOf(cx, first.value);
  if (path && path.keys.length > 0 && catalogOf(cx, path.file)) {
    fail("E2101", first.value.span, `\`i18n.get\` takes the key as a string: \`i18n.get:safe "${path.keys.join(".")}"\`; for a key from the file that is known at build time use \`i18n.t\``);
  }
  const key: CallArg = { value: first.value, hir: cx.expr(first.value) };
  if (key.hir && !isAdt(derefType(key.hir.type), "str")) {
    fail("E2101", first.value.span, `the key of \`i18n.get\` is a string, but this is \`${showType(derefType(key.hir.type))}\``);
  }
  const given = pairsOf(rest);
  expectOnce(given);
  const values = given.map(({ tag, value }) => argOf(cx, library, tag, value));
  const str = cx.program.langType("str");
  const names = cx.collection("list", str, given.map(({ tag }): Hir => ({ kind: "str", text: tag.name, type: str, span: tag.span })), span);
  const list = listOf(cx, library, values.map(({ local }) => local), span);
  const site = [key, { value: unitAt(span), hir: names }, { value: unitAt(span), hir: list }];
  const call = cx.callFns(fnsOf(library, "_i18n_get"), { name: "i18n.get", isSafe, args: site, span });
  return withLocals(values, call);
}

const unitAt = (span: Span): ast.Expr => ({ kind: "unit", span });

function fnsOf(library: Module, name: string): Fn[] {
  const def = library.scope.get(name);
  if (def?.kind !== "fn") throw new Error(`${library.path}: no ${name}`);
  return def.fns;
}

const callOf = (cx: Exprs, library: Module, name: string, args: Hir[], span: Span): Hir =>
  cx.callFns(fnsOf(library, name), { name: "i18n.t", isSafe: false, args: args.map((hir) => ({ value: unitAt(span), hir })), span });

// ---- The key

// The keys written after the name of a file: `lang.ui."sign-in"`.
function pathOf(cx: Exprs, expr: ast.Expr): { file: Module; keys: string[] } | undefined {
  if (expr.kind === "name") {
    const def = cx.lookup(expr.name) ? undefined : cx.program.names.find(cx.module, expr.name);
    return def?.kind === "module" && def.module.data ? { file: def.module, keys: [] } : undefined;
  }
  if (expr.kind !== "field" && expr.kind !== "index" && expr.kind !== "at") return undefined;
  const base = pathOf(cx, expr.base);
  const key = expr.kind === "field" ? expr.name.name : expr.kind === "index" ? String(expr.at) : textOf(expr.key);
  return base && key !== undefined ? { file: base.file, keys: [...base.keys, key] } : undefined;
}

const catalogOf = (cx: Exprs, { data }: Module): Catalog | undefined =>
  cx.program.messages.catalogs.find((one) => one.folder === data?.locales?.folder);

function textOf(expr: ast.Expr): string | undefined {
  if (expr.kind !== "str") return undefined;
  const texts = expr.parts.flatMap((part) => ("text" in part ? [part.text] : []));
  return texts.length === expr.parts.length ? texts.join("") : undefined;
}

function whyNoKey(cx: Exprs, expr: ast.Expr): string {
  let root = expr;
  while (root.kind === "field" || root.kind === "index" || root.kind === "at") root = root.base;
  if (root !== expr && root.kind === "name") {
    if (cx.lookup(root.name)) return `, but \`${root.name}\` is a variable here: rename it`;
    if (!cx.program.names.find(cx.module, root.name)) return `; \`use locales/ru.synx as ${root.name}\` brings the file in`;
  }
  return "; for a key that is only known when the program runs use `i18n.get:safe key`";
}

function keyOf(cx: Exprs, expr: ast.Expr): { catalog: Catalog; key: string } {
  const path = pathOf(cx, expr);
  if (!path || path.keys.length === 0) {
    fail("E2101", expr.span, `\`i18n.t\` takes a key from a locale file: \`i18n.t lang.ui.play\`${whyNoKey(cx, expr)}`);
  }
  const catalog = catalogOf(cx, path.file);
  if (!catalog) fail("E2101", expr.span, `${path.file.path} is not a locale file: translations live in the \`locales\` folder, one file per language`);
  return { catalog, key: path.keys.join(".") };
}

function paramsOf(cx: Exprs, { main, params }: Catalog, key: string, span: Span): Param[] {
  const found = params.get(key);
  if (found) return found;
  if (main.isRefused || main.broken.has(key)) failQuietly();
  const inside = [...params.keys()].filter((name) => name.startsWith(`${key}.`));
  if (main.sections.has(key)) fail("E2101", span, `\`${key}\` is a section, not a message; it has: ${inside.slice(0, 5).join(", ") || "it is empty"}`);
  const near = closestName(key, [...params.keys()]);
  fail("E2001", span, `${main.name} has no key \`${key}\`${near ? `; did you mean \`${near}\`?` : ""}`);
}

// ---- The parameters

// `name "Arthur"` or `name: "Arthur"`.
function pairsOf(args: ast.Arg[]): Given[] {
  const given: Given[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    if (!arg) break;
    if (arg.tag) {
      given.push({ tag: arg.tag, value: splitMark({ value: arg.value }) });
      continue;
    }
    const { value } = arg;
    if (value.kind !== "name") fail("E2101", value.span, 'a value follows the parameter name: i18n.t lang.ui.welcome name "Arthur"');
    const next = args[++at];
    if (!next || next.tag) fail("E2101", value.span, `a value is expected after the parameter name \`${value.name}\``);
    given.push({ tag: { name: value.name, span: value.span }, value: splitMark(next) });
  }
  return given;
}

function expectOnce(given: Given[]): void {
  given.forEach(({ tag }, at) => {
    if (given.findIndex((one) => one.tag.name === tag.name) < at) fail("E2101", tag.span, `parameter \`${tag.name}\` is given twice`);
  });
}

const examples: Record<Param["type"], string> = { any: '"…"', number: "5", date: "time.now", bool: "true", word: '"…"' };

function expectParams(params: Param[], given: Given[], key: string, span: Span): void {
  const names = params.map((param) => param.name);
  for (const { tag } of given) {
    if (names.includes(tag.name)) continue;
    const left = names.filter((name) => !given.some((one) => one.tag.name === name));
    const near = closestName(tag.name, left);
    const known = names.length > 0 ? `; there are: ${names.join(", ")}` : ": it has no parameters";
    fail("E2101", tag.span, `message \`${key}\` has no parameter \`${tag.name}\`${near ? `; did you mean \`${near}\`?` : known}`);
  }
  expectOnce(given);
  const missing = params.filter(({ name }) => !given.some(({ tag }) => tag.name === name));
  if (missing.length === 0) return;
  const what = missing.length === 1 ? "is missing a parameter" : "is missing parameters";
  fail("E2101", span, `message \`${key}\` ${what}: add \`${missing.map(({ name, type }) => `${name} ${examples[type]}`).join(" ")}\``);
}

const wanted: Record<Exclude<Param["type"], "any" | "word">, string> = { number: "a number", date: "a date, time.DateTime", bool: "bool" };

const isDate = (type: Type): boolean => type.kind === "adt" && type.def.name === "DateTime" && type.def.module.path === "std/time";

function fits(type: Type, param: Param["type"]): boolean {
  if (param === "number") return type.kind === "int" || type.kind === "float";
  if (param === "bool") return type.kind === "bool";
  if (param === "date") return isDate(type);
  return param === "any" || !isDate(type);
}

type Value = { local: Local; init: Hir };

// The value goes into a variable: the arguments are computed in the order in which they are written.
function argOf(cx: Exprs, library: Module, tag: ast.Ident, given: CallArg, param?: Param): Value {
  const { value } = given;
  const hir = cx.expr(value);
  const type = derefType(hir.type);
  if (type.kind === "error") failQuietly();
  cx.rejectWrapped(hir, `parameter \`${tag.name}\` needs the value itself`);
  if (param && !fits(type, param.type)) {
    const need = param.type === "any" || param.type === "word" ? "a string or a number" : wanted[param.type];
    fail("E2101", value.span, `parameter \`${tag.name}\` is ${need}, but this is \`${showType(type)}\``);
  }
  if (!cx.solver.has(type, "display")) fail("E2101", value.span, `parameter \`${tag.name}\` is \`${showType(type)}\`: this type does not implement Display`);
  const init = cx.callFns(fnsOf(library, "_i18n_arg"), { name: tag.name, isSafe: false, args: [{ ...given, hir }], span: value.span });
  return { local: cx.hidden(tag.name, init.type, value.span), init };
}

function listOf(cx: Exprs, library: Module, locals: Local[], span: Span): Hir {
  const def = library.scope.get("_I18nArg");
  if (def?.kind !== "adt") throw new Error(`${library.path}: no _I18nArg`);
  return cx.collection("list", adtOf(def.adt, []), locals.map((local) => cx.take(readLocal(local, span))), span);
}

function withLocals(values: Value[], call: Hir): Hir {
  const { type, span } = call;
  if (values.length === 0) return call;
  const body = values.map(({ local, init }): Hir => ({ kind: "let", local, init, type: unitType, span }));
  return { kind: "block", body, value: call, type, span };
}
