import type { Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { functionAdvice, isWord, nativeWord } from "../habits.ts";
import { fail } from "../parse/cursor.ts";
import { declMarkers } from "../parse/parser.ts";
import { closestName, nearHint } from "../sema/closest-name.ts";
import { seesInside } from "../sema/defs.ts";
import { fromRecord } from "./data-file.ts";
import type { Adt, Const, Def, Fn, Module, ParamDef } from "../sema/defs.ts";
import type { CaptureMode, Hir, Local, Pattern } from "../sema/hir.ts";
import { basicTypes, needsUnsafe, type TypeScope } from "../sema/scope.ts";
import { isBoxed, isOption, isResult } from "../sema/solve.ts";
import {
  adtOf,
  arrayOf,
  boolType,
  countOf,
  derefType,
  floatOf,
  floatType,
  fnOf,
  hasPart,
  intRange,
  intType,
  isAdt,
  neverType,
  paramOf,
  refOf,
  showType,
  substitute,
  substOf,
  tupleOf,
  unitType,
  type Limit,
  type Type,
  type TypeOf,
} from "../sema/types.ts";
import { isFlexible, boundAdvice, debugAdvice, memberText, splitMark, type CallArg, type CallSite } from "./calls.ts";
import { blockOf, failQuietly, isPlace, leave, readLocal, toFloat, twins, unitAt, type Owner } from "./cx.ts";
import { intervalOf, limited, limitOf } from "./limits.ts";
import { pathOf } from "./paths.ts";
import { Plugins } from "./plugins.ts";
import { isMessageCall, lookUp, translate } from "./message-call.ts";

const operatorMethods: Record<string, string> = { "+": "_add", "-": "_sub", "*": "_mul", "/": "_div", "%": "_rem" };
const constructors: Record<string, "option" | "result"> = { some: "option", ok: "result", err: "result" };
const timeUnits: Record<string, bigint> = { ns: 1n, us: 1000n, ms: 1_000_000n, s: 1_000_000_000n };
const sizeUnits: Record<string, bigint> = { kb: 1n << 10n, mb: 1n << 20n, gb: 1n << 30n };

type Target = { expr: ast.Expr; types?: ast.TypeArg[]; markers: ast.Marker[] };

type CallMarks = { isSafe: boolean; isPass: boolean };

// Where a function is wanted, the name of a variable with one is its value and not a call.
const isWantedFn = (want: Type | undefined): boolean => want !== undefined && derefType(want).kind === "fn";

// Takes `f<int>:safe` apart.
function unwrapTarget(head: ast.Expr): Target {
  const markers = head.kind === "marked" ? head.markers : [];
  const inner = head.kind === "marked" ? head.base : head;
  return inner.kind === "generic" ? { expr: inner.base, types: inner.args, markers } : { expr: inner, markers };
}

export abstract class Exprs extends Plugins {
  // The statements of a lambda with their own scope.
  abstract body(stmts: ast.Stmt[], ret: Type, span: Span): Hir;
  abstract constValue(value: Const): Hir;
  abstract taskExpr(expr: ast.ExprOf<"task">): Hir;
  abstract matchValue(expr: ast.ExprOf<"match">, want: Type | undefined): Hir;
  abstract choice(expr: ast.ExprOf<"choice">, want: Type | undefined, isHint?: boolean): Hir;
  abstract leaving(expr: ast.ExprOf<"leave">): Hir;

  // One side of an operator: the type of the other one is a hint for literals, not a demand, `tint * (0.5 if isDim else 1.0)`.
  hinted(expr: ast.Expr, want: Type | undefined): Hir {
    return expr.kind === "choice" ? this.choice(expr, want, true) : this.expr(expr, want);
  }
  abstract awaitExpr(expr: ast.ExprOf<"await">): Hir;
  abstract sqlLiteral(expr: ast.ExprOf<"str">): Hir;
  // `fn:shader` named by the processor: the shader with its parameters.
  abstract shaderValue(fn: Fn, site: CallSite): Hir;

  // The value of an expression for a place of the given type.
  value(expr: ast.Expr, want: Type, what: string, limit?: Limit): Hir {
    return limited(this.fit(this.expr(expr, want), want, what), limit, what);
  }

  condition(expr: ast.Expr, what = "a condition"): Hir {
    const hir = this.expr(expr, boolType);
    if (derefType(hir.type) !== boolType && hir.type.kind !== "error") this.rejectWrapped(hir, `${what}: expected \`bool\``);
    return this.fit(hir, boolType, what);
  }

  // The result is a place when the expression names one; whoever uses it decides to copy, move or borrow.
  expr(expr: ast.Expr, want?: Type): Hir {
    const { span } = expr;
    switch (expr.kind) {
      case "int":
        return this.int(expr.value, want && derefType(want), span);
      case "float": {
        const wanted = want && derefType(want);
        const isWanted = wanted?.kind === "float" || (wanted?.kind === "param" && this.solver.has(wanted, "_float"));
        const type = wanted && isWanted ? wanted : this.isShader ? floatOf(32) : floatType;
        const value = type.kind === "float" && type.bits === 32 ? Math.fround(expr.value) : expr.value;
        if (!Number.isFinite(value)) fail("E2101", span, `number \`${expr.text}\` does not fit in \`${showType(type)}\``);
        return { kind: "float", value, type, span };
      }
      case "measure":
        return this.measure(expr.value, expr.unit, span);
      case "bool":
        return { kind: "bool", value: expr.value, type: boolType, span };
      case "unit":
        return unitAt(span);
      case "none":
        return this.none(want && derefType(want), span);
      case "str":
        return want && isAdt(derefType(want), "sqlquery") ? this.sqlLiteral(expr) : this.str(expr);
      case "name":
        return this.named(expr, [], { isSafe: false, isPass: false }, undefined, want);
      case "field":
        return this.callTarget({ expr, markers: [] }, [], want, span);
      case "index": {
        const base = this.expr(expr.base);
        const place = this.strip(base);
        if (place.type.kind === "tuple") return this.tupleItem(place, place.type, expr.at, span);
        return this.elementAt(place, { kind: "int", value: expr.at, type: intType, span }, span);
      }
      case "at": {
        const place = this.strip(this.expr(expr.base));
        const isMap = isAdt(place.type, "map");
        const key = this.expr(expr.key, isMap && place.type.kind === "adt" ? place.type.args[0] : intType);
        if (place.type.kind === "tuple") fail("E2101", span, "a tuple element is picked by number: pair.0");
        return this.elementAt(place, key, span);
      }
      case "slice": {
        const place = this.strip(this.expr(expr.base));
        const from = this.settle(this.expr(expr.from, intType));
        const to = this.settle(this.expr(expr.to, intType));
        const args: CallArg[] = [from, to].map((hir, at) => ({ value: at === 0 ? expr.from : expr.to, hir }));
        return this.callMethod({ name: "span", isSafe: false, receiver: { hir: place }, args, span }, span);
      }
      case "generic":
      case "marked":
        return this.marked(expr, want);
      case "seq":
        if (expr.isGrouped && (expr.head.kind === "field" || expr.head.kind === "marked" || this.asksNothing(expr.head))) {
          const value = this.expr(expr.head);
          if (derefType(value.type).kind !== "fn") return this.receiverCall(value, undefined, expr.args, want, span);
        }
        return this.callTarget(unwrapTarget(expr.head), expr.args, want, span);
      case "unary":
        return this.unary(expr, want);
      case "binary":
        return this.binary(expr, want);
      case "range": {
        const from = this.value(expr.from, intType, "a range end");
        const to = this.value(expr.to, intType, "a range end");
        return { kind: "make", variant: 0, fields: [from, to], type: this.program.langType("range"), span };
      }
      case "list":
        return this.list(expr, want && derefType(want));
      case "tuple": {
        const wanted = want && derefType(want);
        const wants = wanted?.kind === "tuple" && wanted.items.length === expr.items.length ? wanted.items : [];
        const fields = expr.items.map((item, at) => {
          const wish = wants[at];
          return wish ? this.value(item, wish, `element ${at}`) : this.expectValue(this.settle(this.expr(item)), "a tuple element");
        });
        return { kind: "make", variant: 0, fields, type: tupleOf(fields.map((field) => field.type)), span };
      }
      case "lambda":
        return this.lambda(expr, want);
      case "angle":
        return this.angle(expr, want);
      case "member":
        return this.memberFn(expr, want);
      case "fixed":
        fail("E1101", expr.span, `\`:.${expr.digits}\` makes text out of a number, so it goes only into an ordinary string`);
      case "pipe":
        return this.pipe(expr);
      case "match":
        return this.matchValue(expr, want);
      case "leave":
        return this.leaving(expr);
      case "choice":
        return this.choice(expr, want);
      case "await":
        return this.awaitExpr(expr);
      case "task":
        return this.taskExpr(expr);
    }
  }

  expectValue(hir: Hir, what: string): Hir {
    if (hir.type === unitType) fail("E2101", hir.span, `${what}: expected a value, but this is \`unit\`: the function returns nothing`);
    return hir;
  }

  int(value: bigint, want: Type | undefined, span: Span): Hir {
    // In the standard library: the literal fits every number the parameter can stand for.
    if (want?.kind === "param" && this.isNumeric(want) && value <= 127n) return { kind: "int", value, type: want, span };
    if (want?.kind === "float") {
      const float = want.bits === 32 ? Math.fround(Number(value)) : Number(value);
      if (BigInt(float) !== value) fail("E2101", span, `number \`${value}\` cannot be represented exactly in \`${showType(want)}\``);
      return { kind: "float", value: float, type: want, span };
    }
    const type = want?.kind === "int" ? want : (intType as TypeOf<"int">);
    const { min, max } = intRange(type);
    if (value < min || value > max) {
      fail("E2101", span, `number \`${value}\` does not fit in \`${showType(type)}\`: allowed from ${min} to ${max}`);
    }
    return { kind: "int", value, type, span };
  }

  private measure(value: bigint, unit: string, span: Span): Hir {
    const size = sizeUnits[unit];
    if (size !== undefined) return this.int(value * size, intType, span);
    const ns = this.int(value * (timeUnits[unit] ?? 1n), intType, span);
    return { kind: "make", variant: 0, fields: [ns], type: this.program.langType("duration"), span };
  }

  none(want: Type | undefined, span: Span): Hir {
    if (!want || !isOption(want) || hasPart(want, (part) => part.kind === "error")) {
      fail("E2101", span, "the type of `none` cannot be inferred: declare it explicitly, for example `x(option<int>) none`");
    }
    return { kind: "make", variant: 1, fields: [], type: want, span };
  }

  callHook(name: string, typeArgs: Type[], args: Hir[], span: Span): Hir {
    return callOf(this.program.langFn(name), typeArgs, args, span);
  }

  // The same for a module of the library outside the prelude.
  callIn(module: string, name: string, typeArgs: Type[], args: Hir[], span: Span): Hir {
    return callOf(this.program.stdFn(module, name), typeArgs, args, span);
  }

  // Builds a string, a list and the like in a hidden variable.
  private build(type: Type, make: Hir, fill: (into: () => Hir) => Hir[], span: Span): Hir {
    const local = this.hidden("literal", type, span);
    const into = (): Hir => ({ kind: "ref", place: readLocal(local, span), isMut: true, type: refOf(type, true), span });
    const init: Hir = { kind: "let", local, init: make, type: unitType, span };
    return { kind: "block", body: [init, ...fill(into)], value: this.take(readLocal(local, span)), type, span };
  }

  private str(expr: ast.ExprOf<"str">): Hir {
    const { span } = expr;
    const type = this.program.langType("str");
    const text = (part: string): Hir => ({ kind: "str", text: part, type, span });
    if (expr.parts.every((part) => "text" in part)) return text(expr.parts.map((part) => ("text" in part ? part.text : "")).join(""));
    const size: Hir = { kind: "int", value: BigInt(expr.parts.length * 16), type: intType, span };
    const display = this.solver.trait("display").methods.get("fmt");
    if (!display) throw new Error("str: Display has no fmt");
    const hidden = this.secretsIn();
    return this.build(
      type,
      this.callHook("_str_new", [], [size], span),
      (into) =>
        expr.parts.map((part): Hir => {
          if ("text" in part) return this.callHook("_str_put", [], [into(), this.borrow(text(part.text), false)], span);
          const { expr: value } = part;
          const own = this.expr(value.kind === "fixed" ? value.value : value);
          const hir = hidden(own);
          const place = this.strip(hir);
          if (place.type.kind === "error") failQuietly();
          if (value.kind === "fixed" && hir === own) return this.fixedPart(place, value.digits, into());
          this.rejectWrapped(place, "`{…}` needs the value itself");
          this.expectValue(place, "`{…}`");
          if (!this.solver.has(place.type, "display")) {
            const how = boundAdvice(place.type, "Display") || debugAdvice(this.solver, place.type);
            fail("E2101", span, `\`{…}\` has a \`${showType(place.type)}\` in it: this type does not implement Display${how}`);
          }
          const args = [this.borrow(place, false), into()];
          return { kind: "call", fn: display, typeArgs: [place.type], args, type: unitType, span };
        }),
      span,
    );
  }

  private fixedPart(place: Hir, digits: number, into: Hir): Hir {
    const { type, span } = place;
    this.rejectWrapped(place, "`{…}` needs the value itself");
    if (type.kind !== "float") {
      const why = type.kind === "int" ? ", which has no digits after the point" : "";
      fail("E2101", span, `\`:.${digits}\` is for a \`float\`, but this is \`${showType(type)}\`${why}`);
    }
    const count: Hir = { kind: "int", value: BigInt(digits), type: intType, span };
    return this.callIn("std/text", "_put_float", [], [into, this.fit(place, floatType, "`{…}`"), count], span);
  }

  list(expr: ast.ExprOf<"list">, want: Type | undefined): Hir {
    const { items, span } = expr;
    if (want?.kind === "array") {
      const { size, item } = want;
      if (size.kind === "count" && size.value !== BigInt(items.length)) {
        fail("E2101", span, `wrong number of elements for ${showType(want)}: expected ${size.value}, found ${items.length}`);
      }
      const isKnown = !hasPart(item, (part) => part.kind === "error");
      const fields = isKnown ? items.map((value, at) => this.value(value, item, `element ${at}`)) : this.sameTyped(items, span);
      const type = isKnown ? item : (fields[0]?.type ?? unitType);
      return { kind: "make", variant: 0, fields, type: arrayOf(type, countOf(BigInt(items.length))), span };
    }
    const lang = ["set", "buf"].find((name) => want && isAdt(want, name)) ?? "list";
    let item = want?.kind === "adt" && want.def.lang === lang ? want.args[0] : undefined;
    if (item && hasPart(item, (part) => part.kind === "error")) item = undefined;
    const values = item ? items.map((value, at) => this.value(value, item as Type, `element ${at}`)) : this.sameTyped(items, span);
    const type = item ?? values[0]?.type;
    if (!type && want && isAdt(want, "map")) fail("E2101", span, `\`[]\` is a list, and an empty map is only its type: \`name(${showType(want)})\` in a declaration, \`(${showType(want)})\` elsewhere`);
    if (!type) fail("E2101", span, "the type of an empty list cannot be inferred: declare it explicitly, for example `xs(list<int>) []`");
    return this.collection(lang, type, values, span);
  }

  collection(lang: string, item: Type, values: Hir[], span: Span): Hir {
    if (lang === "set") this.expectKey(item, span);
    const size: Hir = { kind: "int", value: BigInt(values.length), type: intType, span };
    const make = this.callHook(`_${lang}_new`, [item], [size], span);
    if (values.length === 0) return make;
    return this.build(
      this.program.langType(lang, item),
      make,
      (into) => values.map((value) => this.callHook(`_${lang}_put`, [item], [into(), value], span)),
      span,
    );
  }

  expectKey(type: Type, span: Span): void {
    const missing = ["eq", "hash"].find((lang) => !this.solver.has(type, lang));
    if (!missing) return;
    const why = type.kind === "float" ? ": floats cannot be keys" : "";
    fail("E2101", span, `key \`${showType(type)}\` does not implement \`${this.solver.trait(missing).name}\`${why}`);
  }

  // Elements without a prescribed type: the first one that is not a bare literal decides.
  private sameTyped(items: ast.Expr[], span: Span): Hir[] {
    const main = items.find((item) => !isFlexible(item)) ?? items.find(hasFloat) ?? items[0];
    if (!main) return [];
    const first = this.expectValue(this.settle(this.expr(main)), "a list element");
    if (first.type.kind === "ref") fail("E3002", span, "a list owns its elements: put a copy in with `… clone`");
    const from = items.indexOf(main);
    return items.map((item, at) => (at === from ? first : this.value(item, first.type, `element ${at} (the type of the list comes from element ${from})`)));
  }

  private tupleItem(place: Hir, type: TypeOf<"tuple">, at: bigint, span: Span): Hir {
    const item = type.items[Number(at)];
    if (!item) fail("E2201", span, `\`${showType(type)}\` has no element ${at}: the last one is ${type.items.length - 1}`);
    return { kind: "field", base: isPlace(place) ? place : this.temp(place), index: Number(at), variant: 0, type: item, span };
  }

  // `items.(i)`: a place when the index is proved, otherwise an option.
  elementAt(place: Hir, key: Hir, span: Span): Hir {
    const { type } = place;
    if (type.kind === "error" || key.type.kind === "error") failQuietly();
    // `names.0` of a `shared<list<str>>` is an item of the list inside.
    if (isBoxed(type) && !isAdt(type, "atomic") && !this.methodsNamed(type, "get")) return this.elementAt(this.unbox(place), key, span);
    if (type.kind === "array" && derefType(key.type).kind === "int") {
      const index = this.fit(key, intType, "an index");
      const known = intervalOf(index);
      if (known && type.size.kind === "count") {
        const last = type.size.value - 1n;
        if (known.min > last || known.max < 0n) {
          fail("E2201", span, `index ${known.min === known.max ? known.min : `${known.min}..${known.max}`} is out of bounds: the array has 0..${last}`);
        }
        if (known.min >= 0n && known.max <= last) {
          return { kind: "item", base: isPlace(place) ? place : this.temp(place), index, type: type.item, span };
        }
      }
    }
    const args: CallArg[] = [{ value: { kind: "unit", span }, hir: key }];
    this.rejectWrapped(place, "indexing needs the value itself");
    if (!this.methodsNamed(type, "get")) fail("E2101", span, `\`${showType(type)}\` has no elements`);
    return this.callMethod({ name: "get", isSafe: false, receiver: { hir: place }, args, span }, span);
  }

  private marked(expr: ast.ExprOf<"marked"> | ast.ExprOf<"generic">, want: Type | undefined): Hir {
    const target = unwrapTarget(expr);
    const [mark, extra] = target.markers;
    if (!mark || !["ref", "mut", "own"].includes(mark.name)) return this.callTarget(target, [], want, expr.span);
    if (extra) fail("E1101", extra.span, "only one marker goes here: `:ref`, `:mut` or `:own`");
    const inner = this.expr(target.expr, want);
    if (mark.name === "own") return this.take(this.strip(inner));
    return this.borrow(inner, mark.name === "mut", expr.span);
  }

  protected marksOf(markers: ast.Marker[]): CallMarks {
    const odd = markers.find((marker) => marker.name !== "safe" && marker.name !== "pass");
    if (odd && basicTypes.has(odd.name)) fail("E1101", odd.span, `the type goes in parentheses right after the name: \`x(${odd.name})\``);
    if (odd?.name === "debug") fail("E1101", odd.span, "calls have no `:debug` marker: `print` shows a value of a `:debug` type anyway");
    if (odd && ["mut", "ref", "own"].includes(odd.name)) fail("E1101", odd.span, `\`:${odd.name}\` goes after the value it is about, not after the name: \`x value:${odd.name}\``);
    if (odd) fail("E1101", odd.span, `calls have no \`:${odd.name}\` marker${nearHint(odd.name, ["safe", "pass", "mut", "ref", "own", ...declMarkers], ":")}`);
    const has = (name: string): boolean => markers.some((marker) => marker.name === name);
    return { isSafe: has("safe"), isPass: has("pass") };
  }

  // A call, a constructor, a field or a method — whatever the names in front of the arguments mean.
  callTarget(target: Target, args: ast.Arg[], want: Type | undefined, span: Span): Hir {
    const { expr, types, markers } = target;
    const [mark] = markers;
    if (mark && ["ref", "mut", "own"].includes(mark.name)) {
      return this.receiverCall(this.expr(expr), mark.name, args, want, span);
    }
    const from = markers.find((marker) => marker.name === "from" || marker.name === "from_json");
    if (from) return this.fromData(target, from, args, span);
    const marks = this.marksOf(markers);
    const wanted = marks.isPass ? want && this.resultOf(want) : want;
    let result: Hir;
    if (expr.kind === "name") result = this.named(expr, args, marks, types, wanted, span);
    else if (expr.kind === "field") result = this.member(expr, args, marks, types, wanted, span);
    else {
      // `items.0:pass` and `(f x):pass` take the value out of what stands there.
      const isValue = marks.isPass && !marks.isSafe && args.length === 0;
      if (types || (markers.length > 0 && !isValue)) fail("E1101", span, "markers and type parameters go on the function name");
      result = this.receiverCall(this.expr(expr), undefined, args, wanted, span);
    }
    return marks.isPass ? this.unwrapPass(result, span) : result;
  }

  // `User:from_json:safe text` and `Player:from:safe data`.
  private fromData({ expr, types, markers }: Target, from: ast.Marker, args: ast.Arg[], span: Span): Hir {
    const type = this.readType(expr, types, from, span);
    const marks = this.marksOf(markers.filter((one) => one !== from));
    const [record] = args;
    const known = from.name === "from" && record && args.length === 1 ? this.pathDef(record.value) : undefined;
    if (known?.kind === "module" && known.module.data) {
      if (marks.isSafe || marks.isPass) fail("E1101", span, "this record is checked at build time and cannot fail here: remove `:safe`");
      return fromRecord(this.program, known.module, type, this.module, span);
    }
    const fn = this.program.langFn(from.name === "from" ? "_read_data" : "_read_json");
    const name = type.kind === "adt" ? type.def.name : showType(type);
    const site: CallSite = { name: `${name}:${from.name}`, explicit: [type], isSafe: marks.isSafe || marks.isPass, args: args.map(splitMark), span };
    const result = this.callFns([fn], site);
    return marks.isPass ? this.unwrapPass(result, span) : result;
  }

  // What stands before `:from`: a type of the program, or `T:Synx` in a function for any type.
  private readType(expr: ast.Expr, types: Target["types"], from: ast.Marker, span: Span): Type {
    const own = this.namedType(expr);
    if (own?.kind === "param" && !types) return own;
    const def = this.pathDef(expr);
    if (def?.kind !== "adt") fail("E1101", from.span, `\`:${from.name}\` goes on your own type: \`User:${from.name}:safe …\``);
    const { adt } = def;
    const marker = from.name === "from" ? "synx" : "json";
    // Those of the library say it by a contract, `list<User>` too.
    if (!adt.lang && !adt.markers.has(marker)) fail("E2101", from.span, `\`${adt.name}\` cannot be read from ${marker.toUpperCase()}: mark the type as \`${adt.kind}:${marker} ${adt.name}\``);
    const explicit = types ? this.explicit(types) : [];
    if (explicit.length !== adt.params.length) {
      fail("E2101", span, `wrong number of type parameters for \`${adt.name}\`: expected ${adt.params.length}, found ${explicit.length}`);
    }
    return adtOf(adt, explicit);
  }

  // `items add x`: the method stands after its receiver.
  private receiverCall(hir: Hir, mark: string | undefined, args: ast.Arg[], want: Type | undefined, span: Span): Hir {
    const [first, ...rest] = args;
    if (!first) return hir;
    const target = unwrapTarget(first.value);
    if (target.expr.kind === "name") this.expectOpen(this.strip(hir).type, target.expr.name, first.value.span);
    if ((first.value.kind === "unary" && first.value.op === "-") || (first.value.kind === "int" && first.value.value < 0n)) {
      fail("E1101", first.value.span, "subtraction needs spaces on both sides: a - 1");
    }
    if (first.value.kind === "member") this.failMember(first.value);
    if (first.tag || target.expr.kind !== "name") {
      fail("E1101", first.value.span, `an operation name is expected after a value of type \`${showType(derefType(hir.type))}\`: items add x`);
    }
    const marks = this.marksOf(target.markers);
    const { name } = target.expr;
    if (this.isWith(this.strip(hir).type, args)) return this.changedCopy(hir, mark, rest, span);
    const site: CallSite & { receiver: { hir: Hir; mark?: string } } = {
      name,
      ...(target.types && { explicit: this.explicit(target.types) }),
      isSafe: marks.isSafe,
      receiver: { hir, ...(mark !== undefined && { mark }) },
      args: rest.map(splitMark),
      ...(want && !marks.isPass && { want }),
      span,
    };
    const result = this.callMethod(site, first.value.span);
    return marks.isPass ? this.unwrapPass(result, span) : result;
  }

  // `hero with hp: 40`; a method of that name comes first.
  isWith(type: Type, [word]: ast.Arg[]): boolean {
    if (word?.value.kind !== "name" || word.value.name !== "with" || word.tag) return false;
    return type.kind === "adt" && type.def.kind === "struct" && !type.def.lang && !this.methodsNamed(type, "with");
  }

  private changedCopy(hir: Hir, mark: string | undefined, args: ast.Arg[], span: Span): Hir {
    const place = this.strip(hir);
    const { type } = place;
    if (mark && mark !== "own") fail("E1101", span, `\`with\` makes a copy and changes nothing else, so \`:${mark}\` is not needed`);
    const { lets, changes } = this.changesOf(place, args, span);
    const isGiven = mark === "own" || !isPlace(place) || place.kind === "temp";
    const isOwnClone = this.solver.implsOf(this.solver.trait("clone"), type).length > 0;
    if (!isGiven && !this.solver.has(type, "clone")) {
      fail("E2101", span, `\`with\` makes a copy, but \`${showType(type)}\` cannot be copied: change the field itself, or give the value away with \`:own\``);
    }
    if (type.kind !== "adt") throw new Error("changedCopy: not a struct");
    const fieldAt = (base: Hir, index: number, own: Type): Hir => ({ kind: "field", base, variant: 0, index, type: own, span });
    if (!isGiven && !isOwnClone) {
      const subst = substOf(type.def.params, type.args);
      // What is replaced is not copied for nothing.
      const fields = (type.def.variants[0]?.fields ?? []).map((field, index) => {
        const change = changes.find((one) => one.index === index);
        return change ? change.value : this.cloneOf(fieldAt(place, index, substitute(field.type, subst)), span);
      });
      return blockOf(lets, { kind: "make", variant: 0, fields, type, span }, span);
    }
    const copy = this.keeper("copy", place, span);
    const start: Hir = { kind: "let", local: copy, init: isGiven ? this.take(place) : this.cloneOf(place, span), type: unitType, span };
    const sets = changes.map(({ index, value }): Hir => ({ kind: "assign", place: fieldAt(readLocal(copy, span), index, value.type), value, type: unitType, span }));
    return blockOf([...lets, start, ...sets], this.take(readLocal(copy, span)), span);
  }

  // The new values are ready before anything is copied or changed.
  changesOf(place: Hir, args: ast.Arg[], span: Span): { lets: Hir[]; changes: { index: number; value: Hir }[] } {
    if (args.length === 0) fail("E1101", span, "`with` needs the fields that change: `hero with hp: 40`");
    const { type } = place;
    const lets: Hir[] = [];
    const seen = new Set<string>();
    const changes = args.map(({ tag, value: expr }) => {
      if (!tag) fail("E1101", expr.span, "after `with` every value has the name of its field: `hero with hp: 40`");
      const { name } = tag;
      const found = this.fieldOf(type, name);
      if (!found) {
        const near = nearHint(name, type.kind === "adt" ? (type.def.variants[0]?.fields.map((field) => field.name) ?? []) : []);
        fail("E2001", tag.span, `\`${showType(type)}\` has no field \`${name}\`${near}`);
      }
      if (!this.fieldPlace(place, name, span)) fail("E2001", tag.span, `field \`${name}\` is private to its module: open it with the \`:pub\` marker`);
      if (seen.has(name)) fail("E2001", tag.span, `\`${name}\` is already given in this call`);
      seen.add(name);
      const value = this.value(expr, found.type, `field \`${name}\``, found.field.limit);
      if (value.type.kind === "error") failQuietly();
      const kept = this.hidden(name, found.type, span);
      lets.push({ kind: "let", local: kept, init: value, type: unitType, span });
      return { index: found.index, value: this.take(readLocal(kept, span)) };
    });
    return { lets, changes };
  }

  private explicit(types: ast.TypeArg[]): Type[] {
    return types.map((type) => this.program.names.typeArg(type, this.types));
  }

  // The field of the element inside `filter <age >= 18>`.
  private elementField(name: string, span: Span): Hir | undefined {
    const { element } = this;
    if (!element || name === element.name) return undefined;
    const found = this.fieldOf(derefType(element.type), name);
    if (!found) return undefined;
    if (this.lookup(name)) fail("E2001", span, `\`${name}\` is both a field of the element and a variable: write \`x.${name}\` or rename the variable`);
    return this.fieldPlace(this.strip(readLocal(element, span)), name, span);
  }

  named(
    expr: ast.ExprOf<"name">,
    args: ast.Arg[],
    marks: CallMarks,
    types: ast.TypeArg[] | undefined,
    want: Type | undefined,
    span: Span = expr.span,
  ): Hir {
    const { name } = expr;
    const value = this.elementField(name, expr.span) ?? this.use(name, expr.span);
    if (value) {
      if (types) fail("E1101", span, `\`${name}\` is a variable and takes no type parameters`);
      if (marks.isSafe) fail("E1101", span, `\`${name}\` is a variable: the \`:safe\` marker goes on a function`);
      const { type } = this.strip(value);
      if (type.kind === "fn" && (args.length > 0 || !isWantedFn(want))) return this.invoke(value, type, args, name, span);
      return this.receiverCall(value, undefined, args, want, span);
    }
    const kind = constructors[name];
    if (kind) return this.wrapper(name, kind, args, want, span);
    const def = this.program.names.find(this.module, name) ?? (name.endsWith("_response") ? this.net?.scope.get(name) : undefined) ?? this.shaderName(name);
    if (def) return this.useDef(def, name, args, marks, types, want, span);
    if (args.length > 0 && needsUnsafe(this.module, name)) this.failUnsafe(name, expr.span);
    if (args.length > 0 && isWord(name)) fail("E1101", expr.span, `Syndrom has no \`${name}\`: ${functionAdvice(name)}`);
    // `len xs` is `xs.len`.
    const [first, ...rest] = args;
    if (first && !first.tag && (basicTypes.has(name) || this.solver.isMethodName(name))) {
      const { value: inner, mark } = splitMark(first);
      const hir = this.expr(inner);
      const { type } = this.strip(hir);
      if (type.kind === "error") failQuietly();
      this.expectOpen(type, name, expr.span);
      if (this.methodsNamed(type, name) || (isBoxed(type) && this.methodsNamed(this.unbox(this.strip(hir)).type, name))) {
        const site = {
          name,
          ...(types && { explicit: this.explicit(types) }),
          isSafe: marks.isSafe,
          receiver: { hir, ...(mark && { mark: mark.name }) },
          args: rest.map(splitMark),
          ...(want && { want }),
          span,
        };
        return this.callMethod(site, expr.span);
      }
      const asField = inner.kind === "name" ? this.fieldOf(type, inner.name) : undefined;
      if (!asField && this.solver.methodNames(type).length > 0 && basicTypes.has(name)) {
        fail("E2001", expr.span, `\`${name}\` is a type, not a function: to convert, use \`to_${name}\``);
      }
    }
    const other = nativeWord(name);
    if (other) fail("E1101", expr.span, `\`${name}\` is written \`${other}\` in Syndrom`);
    // `nme upper`: a variable that is asked for something, and not a function.
    const asked = first && unwrapTarget(first.value).expr;
    const isFn = asked && !(asked.kind === "name" && this.solver.isMethodName(asked.name));
    this.failUnknown(name, expr.span, `${isFn ? "unknown function" : "unknown name"} \`${name}\`${this.keyAdvice(name, want) ?? this.suggestion(name)}`);
  }

  // `heroes sort_by hp`: a field of the item stands where a function of the item is wanted.
  private keyAdvice(name: string, want: Type | undefined): string | undefined {
    const wanted = want && derefType(want);
    const item = wanted?.kind === "fn" && wanted.params.length === 1 && wanted.params[0] && derefType(wanted.params[0]);
    return item && this.fieldOf(item, name) ? `; a field of every element is written with a dot: \`.${name}\`` : undefined;
  }

  private useDef(
    def: Def,
    name: string,
    args: ast.Arg[],
    marks: CallMarks,
    types: ast.TypeArg[] | undefined,
    want: Type | undefined,
    span: Span,
  ): Hir {
    const explicit = types && this.explicit(types);
    switch (def.kind) {
      case "fn": {
        // Its header had a mistake, which is reported there.
        if (def.fns.length === 0) failQuietly();
        if (def.fns.some((fn) => fn.decl?.isUi)) this.expectDrawn(name, span);
        const wanted = want && derefType(want);
        const [shader] = def.fns;
        if (shader?.markers.has("shader") && !this.isShader) return this.shaderValue(shader, { name, isSafe: marks.isSafe, args: args.map(splitMark), span });
        if (args.length === 0 && wanted?.kind === "fn" && def.fns.every((fn) => fn.params.length === wanted.params.length)) {
          return this.fnValue(def.fns, wanted, name, span);
        }
        const site: CallSite = {
          name,
          ...(explicit && { explicit }),
          isSafe: marks.isSafe,
          args: args.map(splitMark),
          ...(want && { want }),
          span,
        };
        return this.callUnsafe(def.fns, site);
      }
      case "adt":
        if (marks.isSafe) fail("E1101", span, `\`${name}\` is a type: the \`:safe\` marker is not needed here`);
        if (def.adt.kind === "enum") {
          const [variant] = def.adt.variants;
          fail("E2101", span, `\`${name}\` is an enum: pick a variant, for example \`${name}.${variant?.name ?? "Name"}\``);
        }
        if (def.adt.module.isStd && def.adt.module !== this.module) {
          // `box x`: a closed type of the library is made by its `new`.
          const makers = this.staticsOf(def.adt, "new");
          if (explicit && explicit.length !== def.adt.params.length) {
            fail("E2101", span, `wrong number of type parameters for \`${name}\`: expected ${def.adt.params.length}, found ${explicit.length}`);
          }
          const on = explicit && adtOf(def.adt, explicit);
          const site: CallSite = { name, ...(on && { on }), isSafe: false, args: args.map(splitMark), ...(want && { want }), span };
          if (makers.length > 0) return this.callFns(makers, site);
          // `(map<str, int>)` is an empty one: it has no literal of its own.
          if (on && args.length === 0 && this.solver.hasZero(on)) return this.zero(on, undefined, name, span);
        }
        return this.construct(def.adt, 0, name, explicit, args.map(splitMark), want, span);
      case "const": {
        // The value was read where it is declared, but a mistake with it is here.
        const hir = { ...this.constValue(def.const), span };
        def.const.isRead = true;
        return this.receiverCall(hir, undefined, args, want, span);
      }
      case "default": {
        const { field, module } = def;
        if (!field.default) throw new Error("useDef: a default without a value");
        return this.defaultOf(field.default, want ?? field.type, field.limit, module, `the default of field \`${field.name}\``);
      }
      case "closed":
        fail("E4001", span, `\`${name}\` ${def.why}`);
      case "alias":
      case "trait":
        fail("E2101", span, `\`${name}\` is ${def.kind === "trait" ? "a contract" : "a type"}, but a value is expected here`);
      case "module":
        if (def.module.data) fail("E2101", span, `\`${name}\` is a record from a SYNX file: write \`${name}.key\` or read it into your own type with \`Type:from ${name}\``);
        fail("E2101", span, `\`${name}\` is a module: write \`${name}.name\` to use something from it, and give the variable another name`);
    }
  }

  // A component writes elements down, so somebody has to be there who draws them.
  private expectDrawn(name: string, span: Span): void {
    if (!this.isDrawn) fail("E7001", span, `\`${name}\` is a ui component: \`draw_ui ${name}\` draws it, and inside another component it goes on its own line`);
    this.isDrawn = false;
  }

  // Foreign and unchecked functions are called only in an unsafe block.
  private callUnsafe(fns: Fn[], site: CallSite): Hir {
    const isUnsafe = fns.some((fn) => (fn.extern && fn.extern.abi !== "hlsl") || fn.markers.has("unsafe"));
    if (isUnsafe && this.unsafeDepth === 0 && !this.module.isStd) {
      this.failUnsafe(site.name, site.span);
    }
    return this.logCall(fns, site) ?? this.callFns(fns, site);
  }

  private failUnsafe(name: string, span: Span): never {
    const how = this.module.allowsUnsafe ? "inside an `unsafe` block" : "in a module with `!unsafe`, inside an `unsafe` block";
    fail("E1101", span, `\`${name}\` is an unsafe function: call it ${how}`);
  }

  private wrapper(name: string, kind: "option" | "result", args: ast.Arg[], want: Type | undefined, span: Span): Hir {
    const [arg, extra] = args;
    const wanted = want && derefType(want);
    const known = wanted && isAdt(wanted, kind) ? wanted : undefined;
    if (extra || arg?.tag) fail("E1101", span, `\`${name}\` takes one value`);
    const at = name === "err" ? 1 : 0;
    const wish = known?.args[at];
    const isOpen = !wish || hasPart(wish, (part) => part.kind === "error");
    let field: Hir;
    if (!arg) {
      if (name !== "ok" || (wish && wish !== unitType)) fail("E1101", span, `\`${name}\` needs a value: \`${name} x\``);
      field = unitAt(span);
    } else {
      const { value, mark } = splitMark(arg);
      const hir = this.expr(value, wish);
      const inner = mark && mark.name !== "own" ? this.borrow(hir, mark.name === "mut") : hir;
      field = isOpen ? this.settle(inner) : this.fit(inner, wish, `\`${name}\``);
    }
    if (kind === "option") return { kind: "make", variant: 0, fields: [field], type: this.program.langType("option", field.type), span };
    const other = known?.args[1 - at];
    if (!other) {
      if (name === "ok") {
        const type = this.program.langType("result", field.type, this.program.langType("error"));
        return { kind: "make", variant: 0, fields: [field], type, span };
      }
      fail("E2101", span, "the success type of `err` cannot be inferred: declare it explicitly, for example `r(result<int, Error>) err e`");
    }
    const type = this.program.langType("result", ...(at === 0 ? [field.type, other] : [other, field.type]));
    return { kind: "make", variant: at, fields: [field], type, span };
  }

  private readonly makers = new Map<string, Fn>();

  construct(
    adt: Adt,
    variant: number,
    name: string,
    explicit: Type[] | undefined,
    args: CallArg[],
    want: Type | undefined,
    span: Span,
  ): Hir {
    if (adt.lang === "range" && !this.module.isStd) fail("E1101", span, "a range is written with two numbers, and both are included: 0..9");
    const maker = this.makerOf(adt, variant);
    const isForeign = !seesInside(this.module, adt.module);
    const fields = adt.variants[variant]?.fields ?? [];
    if (isForeign && adt.kind === "struct") {
      const closed = args.map((arg, at) => (arg.tag ? fields.find((field) => field.name === arg.tag?.name) : fields[at]));
      const odd = closed.find((field) => field && !field.isPub);
      if (odd || (adt.module.isStd && fields.every((field) => !field.isPub))) {
        const what = odd ? `field \`${odd.name}\` is private` : "its fields are private";
        if (adt.lang === "str") fail("E2001", span, 'to make a string from a value, put it in braces: "{x}", or use `x.to_str`');
        fail("E2001", span, `\`${name}\` is created by the functions of its module: ${what}`);
      }
    }
    for (const { tag } of args) {
      if (!tag || fields.some((field) => field.name === tag.name)) continue;
      const near = closestName(tag.name, fields.map((field) => field.name));
      fail("E2001", tag.span, `\`${name}\` has no field \`${tag.name}\`${near ? `; did you mean \`${near}\`?` : ""}`);
    }
    const site: CallSite = { name, ...(explicit && { explicit }), isSafe: false, args, ...(want && { want }), span };
    const call = this.callFns([maker], site);
    if (call.kind !== "call") throw new Error("construct: not a call");
    return { kind: "make", variant, fields: call.args, type: call.type, span };
  }

  // A constructor is checked like a function whose parameters are the fields.
  private makerOf(adt: Adt, variant: number): Fn {
    const key = `${adt.id}.${variant}`;
    const known = this.makers.get(key);
    if (known) return known;
    const shape = adt.variants[variant];
    if (!shape) throw new Error(`makerOf: ${adt.name} has no variant ${variant}`);
    const type = adtOf(adt, adt.params.map(paramOf));
    const params = shape.fields.map((field): ParamDef => {
      const { name, limit, isRequired, span } = field;
      const hasZero = adt.kind === "struct" && !isRequired && !field.default && this.hasZero(field.type);
      const base = { name, type: field.type, passed: field.type, passing: "own" as const, isMarked: false, span };
      return { ...base, ...(limit && { limit }), ...(field.default && { default: field.default }), ...(hasZero && { hasZero }) };
    });
    const maker: Fn = {
      id: this.program.newId(),
      name: shape.name,
      module: adt.module,
      typeParams: adt.params,
      ownParams: adt.params.length,
      params,
      hasSelf: false,
      ret: type,
      ok: type,
      isSafe: false,
      markers: new Set(),
      makes: { adt, variant },
      span: shape.span,
    };
    this.makers.set(key, maker);
    return maker;
  }

  hasZero(type: Type): boolean {
    return this.isNumeric(type) || this.solver.hasZero(type);
  }

  zero(type: Type, limit: Limit | undefined, what: string, span: Span): Hir {
    const checked = (hir: Hir): Hir => {
      const value = limited(hir, limit, what);
      if (value.kind !== "limit") return value;
      fail("E2201", span, `${what}: the default value does not satisfy the bound, give it explicitly`);
    };
    if (type.kind === "int") return checked({ kind: "int", value: 0n, type, span });
    if (type.kind === "float") return checked({ kind: "float", value: 0, type, span });
    if (type === boolType) return { kind: "bool", value: false, type, span };
    if (type === unitType) return unitAt(span);
    if (isAdt(type, "str")) return checked({ kind: "str", text: "", type, span });
    if (isOption(type)) return this.none(type, span);
    if (this.solver.has(type, "default")) {
      const fn = this.solver.trait("default").methods.get("default");
      if (!fn) throw new Error("zero: Default has no default");
      return { kind: "call", fn, typeArgs: [type], args: [], type, span };
    }
    if (type.kind === "adt" && type.def.kind === "struct" && this.hasZero(type)) {
      return this.construct(type.def, 0, type.def.name, type.args, [], type, span);
    }
    if (type.kind === "error") failQuietly();
    fail("E2101", span, `${what}: type \`${showType(type)}\` has no default value, give it explicitly`);
  }

  private fieldPlace(place: Hir, name: string, span: Span): Hir | undefined {
    const found = this.fieldOf(place.type, name);
    if (!found || place.type.kind !== "adt") return undefined;
    const { module } = place.type.def;
    const isVisible = found.field.isPub || seesInside(this.module, module);
    if (!isVisible) return undefined;
    const base = isPlace(place) ? place : this.temp(place);
    return { kind: "field", base, index: found.index, variant: 0, type: found.type, span };
  }

  namesFn(expr: ast.Expr): boolean {
    const def = this.pathDef(expr);
    return def?.kind === "fn" && def.fns.length > 0 && def.fns.every((fn) => fn.params.length > 0);
  }

  beginsCall(expr: ast.Expr): string | undefined {
    if (expr.kind === "marked") return this.beginsCall(expr.base);
    if (expr.kind !== "name" || this.lookup(expr.name)) return undefined;
    const def = this.pathDef(expr);
    return !def || def.kind === "fn" ? expr.name : undefined;
  }

  // `(words) len`: a function without parameters in parentheses is called, and what follows concerns its answer.
  private asksNothing(expr: ast.Expr): boolean {
    const def = expr.kind === "name" ? this.pathDef(expr) : undefined;
    return def?.kind === "fn" && def.fns.length > 0 && def.fns.every((fn) => fn.params.length === 0);
  }

  private staticsOf(adt: Adt, name: string): Fn[] {
    const self = adtOf(adt, adt.params.map(paramOf));
    return this.solver.methodsOf(self, name).flatMap(({ fn }) => (fn.hasSelf ? [] : [fn]));
  }

  // `T`, `Self` and `int` in front of a function of a contract: `T.default`.
  private namedType(expr: ast.Expr): Type | undefined {
    if (expr.kind !== "name" || this.lookup(expr.name)) return undefined;
    if (expr.name === "Self") return this.types.self;
    const param = this.types.params.get(expr.name);
    return param ? paramOf(param) : basicTypes.get(expr.name);
  }

  private callOfType(on: Type, site: CallSite, span: Span): Hir {
    const own = this.solver.methodsOf(on, site.name).map(({ fn }) => fn);
    const fns = [...own, ...this.solver.traitMethods(on, site.name)].filter((fn) => !fn.hasSelf);
    if (fns.length === 0) fail("E2001", span, `type \`${showType(on)}\` has no function \`${site.name}\``);
    return this.callFns(fns, { ...site, on });
  }

  // The module or the type that a path names, if it is not a value.
  pathDef(expr: ast.Expr): Def | undefined {
    if (expr.kind === "generic") return this.pathDef(expr.base);
    if (expr.kind === "name") {
      if (this.lookup(expr.name) || (this.element && this.fieldOf(derefType(this.element.type), expr.name))) return undefined;
      return this.program.names.find(this.module, expr.name);
    }
    if (expr.kind !== "field") return undefined;
    const def = this.pathDef(expr.base);
    return def?.kind === "module" ? this.program.names.member(def.module, expr.name, this.module) : undefined;
  }

  private member(
    expr: ast.ExprOf<"field">,
    args: ast.Arg[],
    marks: CallMarks,
    types: ast.TypeArg[] | undefined,
    want: Type | undefined,
    span: Span,
  ): Hir {
    const { name } = expr.name;
    const def = this.pathDef(expr.base);
    if (def?.kind === "module") {
      if (isMessageCall(def.module, name)) return this.message(def.module, name, args, marks, span);
      const inner = this.program.names.member(def.module, expr.name, this.module);
      return this.useDef(inner, pathOf(expr), args, marks, types, want, span);
    }
    if (def?.kind === "adt") return this.typeMember(def.adt, expr, args, marks, types, want, span);
    if (def?.kind === "trait") {
      const fn = def.trait.methods.get(name);
      const [self, ...rest] = args;
      if (!fn) fail("E2001", expr.name.span, `contract \`${def.trait.name}\` has no function \`${name}\``);
      if (!self) fail("E2101", span, `the value itself goes as the first argument of \`${pathOf(expr)}\``);
      const { value, mark } = splitMark(self);
      return this.callMethod(
        {
          name,
          isSafe: marks.isSafe,
          receiver: { hir: this.expr(value), ...(mark && { mark: mark.name }) },
          contract: def.trait,
          args: rest.map(splitMark),
          ...(want && { want }),
          span,
        },
        expr.name.span,
      );
    }
    const on = this.namedType(expr.base);
    if (on) {
      const site: CallSite = {
        name,
        ...(types && { explicit: this.explicit(types) }),
        isSafe: marks.isSafe,
        args: args.map(splitMark),
        ...(want && { want }),
        span,
      };
      return this.callOfType(on, site, expr.name.span);
    }
    const base = this.expr(expr.base);
    let place = this.strip(base);
    if (place.type.kind === "error") failQuietly();
    this.expectOpen(place.type, name, expr.name.span);
    while (isBoxed(place.type) && !this.methodsNamed(place.type, name) && !this.fieldPlace(place, name, span)) place = this.unbox(place);
    const field = this.fieldPlace(place, name, span);
    if (field) {
      if (types || marks.isSafe) fail("E1101", span, `\`${name}\` is a field: markers and type parameters are not needed here`);
      // The name of a field with a function calls it everywhere but on the left of `=`.
      if (field.type.kind === "fn" && expr !== this.written && (args.length > 0 || !isWantedFn(want))) return this.invoke(field, field.type, args, name, span);
      return this.receiverCall(field, undefined, args, want, span);
    }
    if (!this.methodsNamed(place.type, name) && this.fieldOf(place.type, name)) {
      fail("E2001", expr.name.span, `field \`${name}\` is private to its module: open it with the \`:pub\` marker`);
    }
    return this.callMethod(
      {
        name,
        ...(types && { explicit: this.explicit(types) }),
        isSafe: marks.isSafe,
        receiver: { hir: base },
        args: args.map(splitMark),
        ...(want && { want }),
        span,
      },
      expr.name.span,
    );
  }

  private message(library: Module, name: string, args: ast.Arg[], marks: CallMarks, span: Span): Hir {
    if (name === "get") return lookUp(this, library, args, marks.isSafe, span);
    if (marks.isSafe || marks.isPass) fail("E1101", span, "`i18n.t` is checked at build time and returns no error: remove the marker");
    return translate(this, library, args, span);
  }

  // `Event.Message "x"`, `Error.Custom "x"`.
  private typeMember(
    adt: Adt,
    expr: ast.ExprOf<"field">,
    args: ast.Arg[],
    marks: CallMarks,
    types: ast.TypeArg[] | undefined,
    want: Type | undefined,
    span: Span,
  ): Hir {
    const { name } = expr.name;
    const typeArgs = expr.base.kind === "generic" ? this.explicit(expr.base.args) : undefined;
    const variant = adt.kind === "enum" ? adt.variants.findIndex((one) => one.name === name) : -1;
    if (variant >= 0) {
      if (types || marks.isSafe) fail("E1101", span, `\`${adt.name}.${name}\` is a variant: markers are not needed here`);
      return this.construct(adt, variant, `${adt.name}.${name}`, typeArgs, args.map(splitMark), want, span);
    }
    const statics = this.staticsOf(adt, name);
    if (statics.length > 0) {
      const site = { name: `${adt.name}.${name}`, isSafe: marks.isSafe, args: args.map(splitMark), ...(want && { want }), span };
      return this.callFns(statics, site);
    }
    // `Settings.default`: a function of a contract that the type implements.
    if (adt.params.length === 0) {
      const on = adtOf(adt, []);
      if (this.solver.traitMethods(on, name).some((fn) => !fn.hasSelf)) {
        return this.callOfType(on, { name, isSafe: marks.isSafe, args: args.map(splitMark), ...(want && { want }), span }, span);
      }
    }
    const near = closestName(name, adt.kind === "enum" ? adt.variants.map((one) => one.name) : []);
    fail("E2001", expr.name.span, `\`${adt.name}\` has no \`${name}\`${near ? `; did you mean \`${near}\`?` : ""}`);
  }

  // Calls a value of a function type.
  invoke(callee: Hir, type: TypeOf<"fn">, args: ast.Arg[], name: string, span: Span): Hir {
    const tag = args.find((arg) => arg.tag)?.tag;
    if (tag) fail("E1101", tag.span, `\`${name}\` is a variable with a function in it, and its arguments have no names: give them in order`);
    if (args.length !== type.params.length) {
      fail("E2101", span, `wrong number of arguments for \`${name}\`: expected ${type.params.length}, found ${args.length}`);
    }
    const rechecks: Hir[] = [];
    const values = args.map((arg, at): Hir => {
      const { value, mark } = splitMark(arg);
      const want = type.params[at] ?? unitType;
      const given = this.expr(value, derefType(want));
      const hir = mark?.name === "mut" ? this.roomIn(given, derefType(want)) : given;
      const limit = mark?.name === "mut" ? limitOf(this.strip(hir)) : undefined;
      // The type of a function says nothing about limits.
      if (limit && want === refOf(derefType(hir.type), true)) return this.lend(this.strip(hir), limit, rechecks);
      if (mark?.name === "mut") return this.fit(this.borrow(hir, true), want, `argument ${at + 1}`);
      if (want.kind === "ref" && want.isMut) fail("E1101", hir.span, `argument ${at + 1} is changed by the function: it needs the \`:mut\` marker`);
      return this.fit(hir, want, `argument ${at + 1}`);
    });
    return this.recheck({ kind: "invoke", callee: this.borrow(callee, false), args: values, type: type.ret, span }, rechecks);
  }

  // A named function where a value of a function type is wanted.
  private fnValue(fns: Fn[], want: TypeOf<"fn">, name: string, span: Span): Hir {
    const [only] = fns;
    if (fns.length === 1 && only?.origins) {
      fail("E3002", span, `\`${name}\` returns a reference to its parameter: such a function cannot be passed as a value`);
    }
    const kept = fns.length === 1 && only ? this.solver.keptParam(only) : undefined;
    if (kept) {
      fail("E3002", span, `\`${name}\` may keep a reference to \`${kept.name}\` in \`${kept.keeper}\`, which the type of the function does not show: such a function cannot be passed as a value`);
    }
    if (fns.length === 1 && only && only.typeParams.length === 0) {
      const type = fnOf(only.params.map((param) => param.passed), only.ret);
      // Whoever calls it knows only the type, so a function with limits is called through one that checks them.
      if (type === want && !only.params.some((param) => param.limit)) return { kind: "fnValue", fn: only, typeArgs: [], type, span };
    }
    const owner: Owner = { name, ok: want.ret, ret: want.ret, isSafe: false, isMain: false };
    const { result, frame } = this.inFrame(owner, new Map(), () => {
      const params = want.params.map((type, at) => this.hidden(`arg${at}`, type, span));
      const args = params.map((param): CallArg => {
        const isOwn = param.type.kind !== "ref" && !this.solver.isCopy(param.type);
        const isChanged = param.type.kind === "ref" && param.type.isMut;
        const mark: ast.Marker = { name: isOwn ? "own" : "mut", args: [], span };
        return { value: { kind: "unit", span }, hir: readLocal(param, span), ...((isOwn || isChanged) && { mark }) };
      });
      const call = this.callFns(fns, { name, isSafe: false, args, span });
      return { params, body: want.ret.kind === "error" ? call : this.fit(call, want.ret, `the result of \`${name}\``) };
    });
    return { kind: "closure", frame, params: result.params, body: result.body, type: fnOf(want.params, result.body.type), span };
  }

  lambda(expr: ast.ExprOf<"lambda">, want: Type | undefined): Hir {
    const { span } = expr;
    const wanted = want && derefType(want);
    const shape = wanted?.kind === "fn" ? wanted : undefined;
    if (shape && shape.params.length !== expr.params.length) {
      fail("E2101", span, `a function with these parameters is expected here: ${shape.params.length}, but the lambda has ${expr.params.length}`);
    }
    const asked = new Map<Local, { mode: CaptureMode; span: Span }>();
    for (const { name, marker } of expr.captures) {
      const local = this.lookup(name.name);
      if (local === "broken") failQuietly();
      if (!local) this.failUnknown(name.name, name.span, `unknown name \`${name.name}\` in \`capture\``);
      if (!["ref", "mut", "own"].includes(marker.name)) fail("E1101", marker.span, "a capture is `:ref`, `:mut` or `:own`");
      asked.set(local, { mode: marker.name as CaptureMode, span: name.span });
    }
    const scope: TypeScope = this.types;
    const declared = expr.ret && this.program.names.type(expr.ret.type, scope);
    const known = shape && !hasPart(shape.ret, (part) => part.kind === "error") ? shape.ret : undefined;
    const isBlock = Array.isArray(expr.body);
    const ret = declared ?? known ?? (isBlock ? unitType : undefined);
    const owner: Owner = { name: "lambda", ok: ret ?? unitType, ret: ret ?? unitType, isSafe: false, isMain: false, isValue: !Array.isArray(expr.body) };
    const { result, frame } = this.inFrame(owner, asked, () => {
      const prologue: Hir[] = [];
      // What is written in `capture` goes into the closure even if the body does not name it.
      for (const [local, { span: at }] of asked) this.reach(local, at);
      const params = expr.params.map((param, at) => this.lambdaParam(param, shape?.params[at], prologue));
      const inner = this.lambdaBody(expr.body, ret, span);
      return { params, body: prologue.length > 0 ? blockOf(prologue, inner, span) : inner };
    });
    const bodyType = result.body.type.kind === "never" ? (ret ?? unitType) : (ret ?? result.body.type);
    if (bodyType.kind === "ref") fail("E3002", span, "the lambda returns a reference: return a copy with `… clone`");
    const type = fnOf(result.params.map((param) => param.type), bodyType);
    return { kind: "closure", frame, params: result.params, body: result.body, type, span };
  }

  private lambdaBody(body: ast.Expr | ast.Stmt[], ret: Type | undefined, span: Span): Hir {
    if (Array.isArray(body)) return this.body(body, ret ?? unitType, span);
    if (ret === unitType) {
      const hir = this.expr(body);
      this.rejectWrapped(hir, "the error of the lambda gets lost");
      return blockOf([hir], undefined, span);
    }
    return ret ? this.value(body, ret, "the result of the lambda") : this.settle(this.expr(body));
  }

  private lambdaParam(param: ast.Param, want: Type | undefined, prologue: Hir[]): Local {
    const { span } = param;
    const type = this.program.names.type(param.type, this.types);
    const mark = param.markers.find((marker) => ["ref", "mut", "own"].includes(marker.name))?.name;
    const natural = mark === "mut" ? refOf(type, true) : mark === "ref" ? refOf(type, false) : type;
    const passed = mark || this.solver.isCopy(type) || type.kind === "ref" ? natural : refOf(type, false);
    if (!want || want === passed || hasPart(want, (part) => part.kind === "error")) return this.declare(param.name, passed);
    if (want === type && !mark) return this.declare(param.name, type);
    const isCopied = want.kind === "ref" && want.to === type && this.solver.isCopy(type);
    if (!isCopied) {
      // The same type passed in another way.
      if (derefType(want) === derefType(type)) {
        const written = (own: Type, mode: string): string => `\`${param.name.name}(${showType(own)})${mode && `:${mode}`}\``;
        const mode = want.kind !== "ref" ? "" : want.isMut ? "mut" : "ref";
        fail("E2101", param.type.span, `parameter ${written(derefType(want), mode)} is expected, found ${written(type, mark ?? "")}`);
      }
      fail("E2101", param.type.span, `parameter \`${param.name.name}\`: expected \`${showType(derefType(want))}\`, found \`${showType(type)}\``);
    }
    const outer = this.hidden(param.name.name, want, span);
    const init = this.take(this.strip(readLocal(outer, span)));
    prologue.push({ kind: "let", local: this.declare(param.name, type), init, type: unitType, span });
    return outer;
  }

  // `<x.age >= 18>`: a function of the element `x`, whose fields are visible by their names.
  private angle(expr: ast.ExprOf<"angle">, want: Type | undefined): Hir {
    const { span } = expr;
    const wanted = want && derefType(want);
    const [param] = wanted?.kind === "fn" ? wanted.params : [];
    if (wanted?.kind !== "fn" || !param || wanted.params.length !== 1) {
      fail("E1101", span, "a condition in `<…>` only goes after `filter`, `find` and similar operations");
    }
    const owner: Owner = { name: "the filter", ok: boolType, ret: boolType, isSafe: false, isMain: false, isValue: true };
    const { result, frame } = this.inFrame(owner, new Map(), () => {
      const element = this.hidden("x", param, span);
      this.scopes.at(-1)?.set("x", element);
      this.element = element;
      const isFilter = wanted.ret.kind === "bool";
      const what = isFilter ? "the filter condition" : `\`<…>\` holds a condition; to get another value use a lambda: \`fn x(${showType(derefType(param))}) => …\``;
      return { element, body: this.condition(expr.body, what) };
    });
    return { kind: "closure", frame, params: [result.element], body: result.body, type: fnOf([param], boolType), span };
  }

  // `.hp`: what a path gives for the value. A part that is not copied by itself is cloned: the answer belongs to nobody
  // else.
  private memberFn(expr: ast.ExprOf<"member">, want: Type | undefined): Hir {
    const { body, span } = expr;
    const text = memberText(expr);
    const wanted = want && derefType(want);
    const [param] = wanted?.kind === "fn" ? wanted.params : [];
    if (wanted?.kind !== "fn" || !param || wanted.params.length !== 1) this.failMember(expr);
    const known = hasPart(wanted.ret, (part) => part.kind === "error") ? undefined : wanted.ret;
    const owner: Owner = { name: `\`${text}\``, ok: known ?? unitType, ret: known ?? unitType, isSafe: false, isMain: false, isValue: true };
    const { result, frame } = this.inFrame(owner, new Map(), () => {
      const element = this.hidden("", param, span);
      this.scopes.at(-1)?.set("", element);
      const hir = this.expr(body, known);
      const place = this.strip(hir);
      const isKept = isPlace(place) && place.kind !== "temp" && !this.solver.isCopy(place.type);
      const own = isKept && this.solver.has(place.type, "clone") ? this.cloneOf(place, span) : hir;
      if (known === unitType) return { element, body: blockOf([own], undefined, span) };
      return { element, body: known ? this.fit(own, known, `\`${text}\``) : this.settle(own) };
    });
    const { type } = result.body;
    if (type.kind === "ref") fail("E3002", span, `\`${text}\` gives a reference: write a lambda that returns a copy with \`… clone\``);
    return { kind: "closure", frame, params: [result.element], body: result.body, type: fnOf([param], known ?? type), span };
  }

  private pipe(expr: ast.ExprOf<"pipe">): Hir {
    const source = splitMark({ value: expr.source });
    let value = this.expr(source.value);
    let mark = source.mark?.name;
    for (const stage of expr.stages) {
      const head = stage.kind === "seq" ? stage.head : stage;
      const args = stage.kind === "seq" ? stage.args : [];
      const target = unwrapTarget(head);
      if (target.expr.kind !== "name") fail("E1101", stage.span, "a stage name is expected after `|`: filter, map, take …");
      const marks = this.marksOf(target.markers);
      const { name } = target.expr;
      // Stages that change a list in place work on a copy in a pipeline.
      const staged = this.methodsNamed(this.strip(value).type, `_${name}`) ? `_${name}` : name;
      const site: CallSite & { receiver: { hir: Hir; mark?: string } } = {
        name: staged,
        ...(target.types && { explicit: this.explicit(target.types) }),
        isSafe: marks.isSafe,
        receiver: { hir: value, ...(mark !== undefined && { mark }) },
        args: args.map(splitMark),
        span: stage.span,
      };
      const next = this.callMethod(site, head.span);
      value = marks.isPass ? this.unwrapPass(next, stage.span) : next;
      mark = undefined;
    }
    return { ...value, span: expr.span };
  }

  private unary(expr: ast.ExprOf<"unary">, want: Type | undefined): Hir {
    const { op, span } = expr;
    if (op === "!") return { kind: "not", arg: this.condition(expr.arg, "the operand of `!`"), type: boolType, span };
    const place = this.bare(this.hinted(expr.arg, want));
    const { type } = place;
    if (type.kind === "error") failQuietly();
    if (type.kind === "adt" && this.methodsNamed(type, "_neg")) {
      return this.callMethod({ name: "_neg", isSafe: false, receiver: { hir: place }, args: [], span }, span);
    }
    if (!this.isNumeric(type)) this.failOperand("-", place);
    if (type.kind === "int" && !type.isSigned) fail("E2101", span, `\`${showType(type)}\` has no sign: \`-\` cannot be applied`);
    return { kind: "negate", arg: this.take(place), type, span };
  }

  private failOperand(op: string, hir: Hir): never {
    this.rejectWrapped(hir, `\`${op}\` needs the value itself`);
    const type = derefType(hir.type);
    let advice = "";
    if (op === "+" && isAdt(type, "str")) advice = '; interpolation joins texts: "{a}{b}"';
    if (op === "+" && isAdt(type, "list")) advice = "; `add` appends to a list: `xs add 5` or `xs add ys:own`";
    fail("E2101", hir.span, `\`${op}\` works with numbers, but this is \`${showType(type)}\`${advice}`);
  }

  // Both sides of an operator; a literal takes the type of the other side.
  private pair(expr: ast.ExprOf<"binary">, want: Type | undefined): [Hir, Hir] {
    const { left, right } = expr;
    const isLeftFree = isFlexible(left);
    if (isLeftFree && !isFlexible(right)) {
      const second = this.bare(this.hinted(right, want));
      return [this.bare(this.hinted(left, second.type)), second];
    }
    const wish = isLeftFree ? (want ?? (hasFloat(left) || hasFloat(right) ? floatType : undefined)) : want;
    const first = this.bare(this.hinted(left, wish));
    return [first, this.bare(this.hinted(right, first.type))];
  }

  // Brings two numbers to the wider of their types.
  private join(left: Hir, right: Hir, op: string, span: Span): [Hir, Hir] {
    if (left.type === right.type) return [this.take(left), this.take(right)];
    if (this.isNumeric(left.type) && left.type.kind === right.type.kind) {
      if (this.isWider(right.type, left.type)) return [this.fit(left, right.type, `\`${op}\``), this.take(right)];
      if (this.isWider(left.type, right.type)) return [this.take(left), this.fit(right, left.type, `\`${op}\``)];
    }
    const isMixed = this.isNumeric(left.type) && this.isNumeric(right.type) && left.type.kind !== right.type.kind;
    const advice = isMixed ? `; convert the integer explicitly: ${toFloat(left.type.kind === "float" ? left.type : right.type)}` : twins(left.type, right.type);
    const pair = `\`${showType(left.type)}\` and \`${showType(right.type)}\``;
    fail("E2101", span, `\`${op}\` works with values of one type, but this is ${pair}${advice}`);
  }

  private isWider(to: Type, from: Type): boolean {
    if (to.kind === "float" && from.kind === "float") return to.bits > from.bits;
    if (to.kind !== "int" || from.kind !== "int") return false;
    return to.bits > from.bits && (to.isSigned || !from.isSigned);
  }

  private binary(expr: ast.ExprOf<"binary">, want: Type | undefined): Hir {
    const { op, span } = expr;
    switch (op) {
      case "and": {
        const left = this.condition(expr.left, "an operand of `and`");
        return { kind: "both", left, right: this.condition(expr.right, "an operand of `and`"), type: boolType, span };
      }
      case "or":
        return this.orElse(expr, want);
      case "has":
      case "!has":
      case "starts":
      case "ends":
      case "matches": {
        const name = op === "!has" ? "has" : op;
        const receiver = { hir: this.expr(expr.left) };
        const args = [splitMark({ value: expr.right })];
        const found = this.callMethod({ name, isSafe: false, receiver, args, span }, span);
        return op === "!has" ? { kind: "not", arg: found, type: boolType, span } : found;
      }
      case "in":
      case "!in": {
        const found = expr.right.kind === "range" ? this.isWithin(expr, expr.right) : this.isAmong(expr);
        return op === "!in" ? { kind: "not", arg: found, type: boolType, span } : found;
      }
      case "+":
      case "-":
      case "*":
      case "/":
      case "%":
        return this.math(op, expr, want && this.isNumeric(derefType(want)) ? derefType(want) : undefined);
      default:
        return this.compare(op, expr);
    }
  }

  // `x in 1..50` is `x >= 1 and x <= 50`, but `x` is computed once.
  private isWithin(expr: ast.ExprOf<"binary">, { from, to }: ast.ExprOf<"range">): Hir {
    const { span } = expr;
    const sides = [expr.left, from, to];
    const lead = sides.find((side) => !isFlexible(side));
    const known = lead && this.bare(this.expr(lead));
    const wish = known?.type ?? (sides.some(hasFloat) ? floatType : undefined);
    const [left, low, high] = sides.map((side) => (side === lead && known ? known : this.bare(this.hinted(side, wish)))) as [Hir, Hir, Hir];
    for (const side of [left, low, high]) {
      if (side.type.kind === "error") failQuietly();
      if (this.isNumeric(side.type)) continue;
      this.rejectWrapped(side, "`in` needs the value itself");
      fail("E2101", side.span, `\`in\` with a range works with numbers, but this is \`${showType(side.type)}\``);
    }
    const early: Hir[] = [];
    let item = left;
    if (!isCalm(left)) {
      const once = this.hidden("item", left.type, span);
      early.push({ kind: "let", local: once, init: this.take(left), type: unitType, span });
      item = readLocal(once, span);
    }
    const compare = (op: ast.CompareOp, side: Hir): Hir => {
      const [a, b] = this.join(item, side, "in", span);
      return { kind: "compare", op, left: a, right: b, type: boolType, span };
    };
    const both: Hir = { kind: "both", left: compare(">=", low), right: compare("<=", high), type: boolType, span };
    return early.length > 0 ? blockOf(early, both, span) : both;
  }

  // `x in xs` is `xs has x`, but `x` is still computed first.
  private isAmong({ left, right, span }: ast.ExprOf<"binary">): Hir {
    const early: Hir[] = [];
    let item = splitMark({ value: left });
    if (!isPlain(left)) {
      const value = this.expr(left);
      if (value.type.kind === "error") failQuietly();
      const once = this.hidden("item", value.type, span);
      early.push({ kind: "let", local: once, init: this.take(value), type: unitType, span });
      item = { value: left, hir: readLocal(once, span) };
    }
    const hir = this.expr(right);
    const { type } = this.strip(hir);
    if (type.kind === "error") failQuietly();
    if (!isBoxed(type) && !this.methodsNamed(type, "has")) {
      this.rejectWrapped(hir, "`in` needs the value itself");
      fail("E2101", right.span, `\`in\` looks into a list, a map, a set, a text or a range, but this is \`${showType(type)}\``);
    }
    const found = this.callMethod({ name: "has", isSafe: false, receiver: { hir }, args: [item], span }, span);
    return early.length > 0 ? blockOf(early, found, span) : found;
  }

  private math(op: ast.ArithOp, expr: ast.ExprOf<"binary">, want: Type | undefined): Hir {
    const { span } = expr;
    const [left, right] = this.pair(expr, want);
    if (left.type.kind === "error" || right.type.kind === "error") failQuietly();
    return this.mathOf(op, left, right, span);
  }

  mathOf(op: ast.ArithOp, left: Hir, right: Hir, span: Span): Hir {
    const method = operatorMethods[op] ?? "";
    if (left.type.kind === "adt" && this.methodsNamed(left.type, method)) {
      const args: CallArg[] = [{ value: { kind: "unit", span }, hir: right }];
      return this.callMethod({ name: method, isSafe: false, receiver: { hir: left }, args, span }, span);
    }
    if (op === "*" && this.isNumeric(left.type) && this.scales(right.type)) return this.scaled(left, right, span);
    for (const side of [left, right]) if (!this.isNumeric(side.type)) this.failOperand(op, side);
    const [a, b] = this.join(left, right, op, span);
    return { kind: "math", op, left: a, right: b, type: a.type, span };
  }

  // Whether a number may stand on either side of its `*`, as with vectors.
  private scales(type: Type): boolean {
    if (type.kind !== "adt") return false;
    return this.methodsNamed(type, "_mul")?.some((fn) => fn.params[1] !== undefined && this.isNumeric(fn.params[1].type)) ?? false;
  }

  // `2.0 * v` is `v * 2.0`, but what stands on the left is still computed first.
  private scaled(left: Hir, right: Hir, span: Span): Hir {
    if (this.isShader || left.kind === "float" || left.kind === "int") return this.mathOf("*", right, left, span);
    const by = this.hidden("by", left.type, span);
    const init: Hir = { kind: "let", local: by, init: this.take(left), type: unitType, span };
    const value = this.mathOf("*", right, readLocal(by, span), span);
    return { kind: "block", body: [init], value, type: value.type, span };
  }

  private compare(op: ast.CompareOp, expr: ast.ExprOf<"binary">): Hir {
    const { span } = expr;
    const [left, right] = this.pair(expr, undefined);
    if (left.type.kind === "error" || right.type.kind === "error") failQuietly();
    const isEquality = op === "==" || op === "!=";
    const isPlain = (type: Type): boolean => this.isNumeric(type) || (isEquality && type === boolType);
    if (isPlain(left.type) && isPlain(right.type)) {
      const [a, b] = this.join(left, right, op, span);
      return { kind: "compare", op, left: a, right: b, type: boolType, span };
    }
    if (left.type !== right.type) {
      for (const side of [left, right]) this.rejectWrapped(side, `\`${op}\` needs the value itself`);
      this.join(left, right, op, span);
    }
    const trait = this.solver.trait(isEquality ? "eq" : "ord");
    if (left.type === unitType || !this.solver.has(left.type, trait)) {
      const why = left.type === unitType ? "`unit` values cannot be compared" : `\`${showType(left.type)}\` does not implement \`${trait.name}\`${boundAdvice(left.type, trait.name)}`;
      fail("E2101", span, `\`${op}\` cannot be applied: ${why}`);
    }
    const fn = trait.methods.get(isEquality ? "eq" : "cmp");
    if (!fn) throw new Error(`compare: ${trait.name} has no function`);
    const args = [this.borrow(left, false), this.borrow(right, false)];
    const call: Hir = { kind: "call", fn, typeArgs: [left.type], args, type: fn.ret, span };
    if (op === "==") return call;
    if (op === "!=") return { kind: "not", arg: call, type: boolType, span };
    return { kind: "compare", op, left: call, right: { kind: "int", value: 0n, type: intType, span }, type: boolType, span };
  }

  // The two cases of an option or a result; the good one gets the value inside.
  private split(subject: Hir, good: (value: Hir) => Hir, bad: (error: Hir | undefined) => Hir, type: Type, span: Span): Hir {
    const { type: whole } = subject;
    if (whole.kind !== "adt") throw new Error("split: not an option or a result");
    const [value = unitType, error] = whole.args;
    const isFree = (part: Type): boolean => part === unitType;
    const bind = (part: Type, name: string): { pattern: Pattern; hir: Hir } => {
      const local = this.hidden(name, part, span);
      const mode = this.solver.isCopy(part) ? "copy" : "own";
      return { pattern: { kind: "bind", local, mode, type: part, span }, hir: this.take(readLocal(local, span)) };
    };
    const okPart = bind(value, "value");
    const errPart = error && bind(error, "error");
    const field = (pattern: Pattern, variant: number): Pattern => ({ kind: "variant", variant, fields: [pattern], type: whole, span });
    const okBody = good(isFree(value) ? unitAt(span) : okPart.hir);
    const badBody = bad(errPart?.hir);
    const none: Pattern = { kind: "variant", variant: 1, fields: [], type: whole, span };
    return {
      kind: "match",
      subject,
      isOwn: true,
      arms: [
        { pattern: field(okPart.pattern, 0), body: okBody, span },
        { pattern: errPart ? field(errPart.pattern, 1) : none, body: badBody, span },
      ],
      type,
      span,
    };
  }

  // Lazy `or`: the right side is computed only when there is no value.
  private beforeOr(expr: ast.Expr, want: Type | undefined): Hir {
    const before = this.isBeforeOr;
    this.isBeforeOr = expr.kind === "seq";
    try {
      return this.expr(expr, want);
    } finally {
      this.isBeforeOr = before;
    }
  }

  private orElse(expr: ast.ExprOf<"binary">, want: Type | undefined): Hir {
    const { span } = expr;
    const silent = this.silentCall(expr.left);
    if (silent) {
      fail("E2101", expr.left.span, `\`or\` applies to the whole call of \`${silent}\`, which returns nothing: put the value in parentheses together with \`or\`: \`${silent} (… or …)\``);
    }
    const isBoolWanted = want === undefined || derefType(want) === boolType;
    const hint = want && !isBoolWanted && !isFlexible(expr.left) ? this.wrapWish(expr.left, want) : undefined;
    const left = this.beforeOr(expr.left, hint);
    const type = derefType(left.type);
    if (type.kind === "error") failQuietly();
    if (!isOption(type) && !isResult(type)) {
      if (type !== boolType) {
        fail("E2101", left.span, `the left side of \`or\` is a bool, option or result, but this is \`${showType(type)}\``);
      }
      if (expr.right.kind === "leave") {
        const { word } = expr.right;
        fail("E2101", expr.right.span, `\`or ${word}\` goes after a value that may be absent, but this is a \`bool\`: write a line with \`if\` and \`${word}\` under it`);
      }
      const right = this.condition(expr.right, "an operand of `or`");
      return { kind: "either", left: this.take(this.strip(left)), right, type: boolType, span };
    }
    const subject = this.take(this.strip(left));
    const [inner = unitType] = type.args;
    // `items."x" or "none"`: the wanted value decides whether a copied element is meant.
    const other = this.expr(expr.right, derefType(inner));
    if (inner.kind === "unit" && !["unit", "never", "error"].includes(other.type.kind)) {
      const plain = subject.kind === "block" ? subject.value : subject;
      const isPlugin = plain?.kind === "call" && plain.fn.name === "_call_unit";
      const hint = isPlugin ? `: the type of a plugin's answer goes on the call itself: \`mod.call<${showType(other.type)}>:safe …\`` : "";
      fail("E2101", other.span, `the call on the left of \`or\` answers nothing, but the fallback value is \`${showType(other.type)}\`${hint}`);
    }
    const isLoose = inner.kind === "ref" && this.solver.isCopy(inner.to);
    const result = isLoose ? derefType(inner) : inner;
    const fallback = other.type.kind === "never" ? other : this.fit(other, result, "the fallback value");
    return this.split(subject, (value) => this.fit(value, result, "the value"), () => fallback, result, span);
  }

  // `print (find x)` in `print (find x) or 0`: a call of a function without a result.
  private silentCall(expr: ast.Expr): string | undefined {
    if (expr.kind !== "seq") return undefined;
    const target = unwrapTarget(expr.head);
    const def = target.markers.length === 0 ? this.pathDef(target.expr) : undefined;
    const isSilent = def?.kind === "fn" && def.fns.length > 0 && def.fns.every((fn) => !fn.isSafe && fn.ok.kind === "unit");
    return isSilent ? pathOf(target.expr) : undefined;
  }

  private wrapWish(left: ast.Expr, want: Type): Type | undefined {
    if (hasPart(want, (part) => part.kind === "error")) return undefined;
    const head = left.kind === "seq" ? left.head : left;
    const isSafe = head.kind === "marked" && head.markers.some((marker) => marker.name === "safe");
    return isSafe ? this.resultOf(want) : this.program.langType("option", want);
  }

  private resultOf(type: Type): Type {
    return this.program.langType("result", type, this.program.langType("error"));
  }

  // `:pass`: gives the value inside or returns the error from the function.
  unwrapPass(hir: Hir, span: Span): Hir {
    const type = derefType(hir.type);
    if (type.kind === "error") failQuietly();
    if (!isOption(type) && !isResult(type)) {
      fail("E1101", span, `\`:pass\` works with result and option, but this is \`${showType(type)}\``);
    }
    if (this.deferDepth > 0) fail("E1101", span, "`:pass` is not allowed in `defer`: handle the error right there with `or` or `on_fail`");
    const { owner } = this;
    const outer = owner.ret;
    if (owner.isTest) {
      const [value = unitType, kind] = type.args;
      if (kind && kind !== this.program.langType("error")) fail("E2101", span, `in a test \`:pass\` takes an Error, but this is \`${showType(kind)}\`: handle it with \`match\``);
      const wrong = (found: Hir | undefined): Hir => this.callHook("_fail_test", [], [found ?? this.missingError(span)], span);
      return this.split(this.take(this.strip(hir)), (inner) => inner, wrong, value, span);
    }
    if (!isResult(outer)) {
      const where = owner.isMain ? "`main` cannot return an error" : `\`${owner.name}\` is not declared as \`fn:safe\``;
      fail("E1101", span, `\`:pass\` returns the error to the caller, but ${where}: handle it with \`or\`, \`on_fail\` or \`match\``);
    }
    const [value = unitType, error] = type.args;
    const wanted = outer.args[1] ?? unitType;
    const subject = this.take(this.strip(hir));
    return this.split(
      subject,
      (inner) => inner,
      (found) => {
        const cause = found ?? this.missingError(span);
        if (error && error !== wanted) {
          fail("E2101", span, `\`:pass\` returns an error of type \`${showType(error)}\`, but the function returns \`${showType(wanted)}\``);
        }
        return this.leaveWith(cause, span);
      },
      value,
      span,
    );
  }

  // Ends the function with an error, by way of the blocks that put values back.
  leaveWith(error: Hir, span: Span): Hir {
    const undo = this.undos.at(-1);
    if (undo) return leave(undo.label, error, span);
    const value: Hir = { kind: "make", variant: 1, fields: [error], type: this.owner.ret, span };
    return { kind: "ret", value, type: neverType, span };
  }

  missingError(span: Span): Hir {
    return this.callHook("_missing", [], [], span);
  }

  // Leaves `handler` with the value inside; the error goes to the handler.
  splitFail(subject: Hir, bad: (error: Hir | undefined) => Hir, type: Type, span: Span): Hir {
    return this.split(subject, (value) => value, bad, type, span);
  }
}

function callOf(fn: Fn, typeArgs: Type[], args: Hir[], span: Span): Hir {
  return { kind: "call", fn, typeArgs, args, type: substitute(fn.ret, substOf(fn.typeParams, typeArgs)), span };
}

// Whether it is the same however many times it is read: nothing is called and nothing is made.
function isCalm(hir: Hir): boolean {
  if (hir.kind === "field" || hir.kind === "deref") return isCalm(hir.base);
  return ["int", "float", "local"].includes(hir.kind);
}

function isPlain(expr: ast.Expr): boolean {
  if (expr.kind === "field") return isPlain(expr.base);
  if (expr.kind === "unary") return isPlain(expr.arg);
  if (expr.kind === "str") return expr.parts.every((part) => "text" in part);
  return ["int", "float", "bool", "name", "none"].includes(expr.kind);
}

export function hasFloat(expr: ast.Expr): boolean {
  if (expr.kind === "float") return true;
  if (expr.kind === "unary") return hasFloat(expr.arg);
  if (expr.kind === "choice") return hasFloat(expr.then) || hasFloat(expr.other);
  return expr.kind === "binary" && (hasFloat(expr.left) || hasFloat(expr.right));
}
