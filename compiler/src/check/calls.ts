import { DiagError, type Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { isOfMath, methodAdvice, ownMethod } from "../habits.ts";
import { fail } from "../parse/cursor.ts";
import { addedMethods, closestName, moduleOf, nearHint } from "../sema/closest-name.ts";
import { type Adt, isFromRegistry, seesInside, type Def, type Fn, type ParamDef, type Trait } from "../sema/defs.ts";
import type { Hir } from "../sema/hir.ts";
import { isBoxed, isOption, isResult, type Solver, unify } from "../sema/solve.ts";
import {
  derefType,
  errorType,
  floatType,
  hasPart,
  intType,
  isAdt,
  isExact,
  isFx,
  isNumber,
  isWithin,
  refOf,
  showLimit,
  showTrait,
  intRange,
  showType,
  substitute,
  substOf,
  type Limit,
  type Type,
  type TypeParam,
} from "../sema/types.ts";
import { whyNoBytes } from "../sema/pack.ts";
import { pathOf } from "./paths.ts";
import { Cx, failQuietly, isPlace, placeText, readLocal, uncalled } from "./cx.ts";
import { limited, limitOf } from "./limits.ts";

// The operators of the types of the library are methods with names that nobody else can see.
const operatorSigns: Record<string, string> = { _add: "+", _sub: "-", _mul: "*", _div: "/", _rem: "%" };

// The methods that change a string or a list and leave its length as it is.
const steady = new Set(["reserve", "set_at", "swap", "reverse", "shuffle", "sort", "sort_desc", "sort_by", "sort_by_desc", "get_mut"]);

const passMarks = ["ref", "mut", "own"];

// The functions that ask the user. A line that begins with one of them and a text in quotes is a question, not a variable.
export const askingNames = new Set(["input", "confirm", "choose"]);
export const noKeyboard = "there is no keyboard input at build time, and everything here is computed at build time";

// One argument of a call: the marker is taken off, and the value is typed at most once.
// `isFn`: the name of a function, which is a value here and not a call.
export type CallArg = { value: ast.Expr; mark?: ast.Marker; tag?: ast.Ident; hir?: Hir; isFn?: boolean };

export type CallSite = {
  name: string;
  explicit?: Type[];
  // `f:safe` picks the fallible one of two library functions.
  isSafe: boolean;
  receiver?: { hir: Hir; mark?: string };
  // `hero.hit` and not `hero hit`.
  isDotted?: boolean;
  // The type in `T.default` or `int.parse text`.
  on?: Type;
  // The contract in `Display.fmt x out`: only its method will do.
  contract?: Trait;
  args: CallArg[];
  want?: Type;
  span: Span;
};

export type Bound = { param: ParamDef; arg?: CallArg };

// What a type parameter lacks is written where it is declared.
export function boundAdvice(type: Type, trait: string): string {
  if (trait === "Display" && type.kind === "fn" && type.params.length > 0) return `: ${uncalled(type)}`;
  return type.kind === "param" ? `: it needs the bound <${showType(type)}:${trait}>` : "";
}

export function splitMark(arg: ast.Arg): CallArg {
  const { value, tag } = arg;
  if (value.kind === "marked") {
    const [mark, extra] = value.markers;
    if (mark && !extra && passMarks.includes(mark.name)) return { value: value.base, mark, ...(tag && { tag }) };
  }
  return { value, ...(tag && { tag }) };
}

// Literals and lambdas take their type from the parameter, so they are typed after everything else.
export function isFlexible(expr: ast.Expr): boolean {
  switch (expr.kind) {
    case "int":
    case "float":
    case "none":
    case "lambda":
    case "angle":
    case "member":
      return true;
    case "list":
    case "tuple":
      return expr.items.every(isFlexible);
    case "unary":
      return isFlexible(expr.arg);
    case "binary":
      return isFlexible(expr.left) && isFlexible(expr.right);
    case "match":
      return expr.arms.every(({ body: [value] }) => value?.kind !== "expr" || isFlexible(value.expr));
    case "leave":
      return true;
    case "choice":
      return isFlexible(expr.then) && isFlexible(expr.other);
    default:
      return false;
  }
}

// How a type of the program gets a sign that it lacks.
export function signAdvice(type: Type, sign: string, isAlone = false): string {
  if (type.kind !== "adt" || type.def.module.isStd) return "";
  const { name } = type.def;
  return `: give the type its own, \`fn ${sign} self${isAlone ? "" : ` other(${name})`} -> ${name}\` in \`impl ${name}\``;
}

// The value that a parameter gets, wherever it stands in the call: arguments of the library may be named.
function argOf(bound: Bound[], name: string): ast.Expr | undefined {
  const one = bound.find(({ param }) => param.name === name);
  if (!one) throw new Error(`argOf: no parameter ${name}`);
  return one.arg?.value;
}

// The type of the program that keeps `list<User>` out of a format: the mark is missing on `User`.
export function unmarked(type: Type, marker: string): Adt | undefined {
  if (type.kind !== "adt") return undefined;
  const { def, args } = type;
  if (!def.module.isStd) return def.markers.has(marker) ? undefined : def;
  return args.map((arg) => unmarked(arg, marker)).find((own) => own !== undefined);
}

// `heroes.(i)` and `heroes.(i).hp`.
const isInElement = (expr: ast.Expr): boolean => expr.kind === "index" || expr.kind === "at" || (expr.kind === "field" && isInElement(expr.base));

// `.pos.x` as it is written, without the markers.
export function memberText(expr: ast.Expr): string {
  let path = expr.kind === "member" ? expr.body : expr;
  while (path.kind === "marked" || path.kind === "generic") path = path.base;
  return pathOf(path);
}

// What these give is of the type of the number that they are asked of.
export const sameNumber = new Set(["min", "max", "clamp", "abs", "floor", "ceil", "round", "sqrt", "pow"]);

const distances = new Set(["distance", "distance_to", "dist"]);

export abstract class Calls extends Cx {
  abstract expr(expr: ast.Expr, want?: Type): Hir;
  // A value of one's own out of a place, which stays as it is.
  protected cloneOf(place: Hir, span: Span): Hir {
    if (this.solver.isCopy(place.type)) return this.take(place);
    if (place.type.kind === "fn") return this.cloneOfFn(place, span);
    return this.callMethod({ name: "clone", isSafe: false, receiver: { hir: place }, args: [], span }, span);
  }

  // `f clone`: nothing but the code is copied, so there must be nothing else.
  protected cloneOfFn(place: Hir, span: Span): Hir {
    const held = place.kind === "local" && this.captured.get(place.local);
    if (held) {
      const name = placeText(place);
      fail("E3001", span, `\`${name}\` has captured ${held}, and such a function has no copy: pass it on as \`${name}:ref\`, or let it take that as a parameter`);
    }
    return { kind: "call", fn: this.program.langFn("_clone_fn"), typeArgs: [place.type], args: [this.borrow(place, false)], type: place.type, span };
  }

  // `hurt heroes.(i):mut 5`: for a change an element is a place as on the left of `=`.
  protected lent(expr: ast.Expr, mark: string | undefined, want?: Type): Hir {
    if (mark !== "mut" || !isInElement(expr)) return this.expr(expr, want);
    const before = this.written;
    // It is not written itself, somebody else will change it.
    this.written = { kind: "field", base: expr, name: { name: "", span: expr.span }, span: expr.span };
    try {
      return this.expr(expr, want);
    } finally {
      this.written = before;
    }
  }

  failMember(expr: ast.Expr): never {
    const text = memberText(expr);
    if (/^\.\d+$/.test(text)) fail("E1101", expr.span, `a float has digits on both sides of the point: 0${text}`);
    fail("E1101", expr.span, `\`${text}\` is a function: it takes a value and gives its \`${text.slice(1)}\`, as in \`team sort_by .hp\`; a field is written without the space: \`hero${text}\``);
  }

  // The module or the type that a path names, if it is not a value.
  abstract pathDef(expr: ast.Expr): Def | undefined;
  abstract namesFn(expr: ast.Expr): boolean;
  // `len` in `print len xs`: a name that is no value, so it can only begin a call.
  abstract beginsCall(expr: ast.Expr): string | undefined;
  abstract checkSqlText(expr: ast.Expr | undefined): void;
  protected abstract spelledItems(place: Hir): Hir[] | undefined;
  // A key or a button named in the source is looked up while building.
  abstract checkInputNames(fn: Fn, bound: Bound[]): void;
  // Items of a buffer have to look the same to the processor and to the card.
  abstract checkItems(fn: Fn, typeArgs: Type[], span: Span): void;
  // Whatever waits inside `frame` holds the picture.
  abstract checkSlow(fn: Fn, name: string, span: Span): void;
  // The value of a parameter or a field that the source leaves out.
  abstract defaultOf(value: ast.Expr, type: Type, limit: Limit | undefined, owner: Fn["module"], what: string): Hir;
  // The zero value of a type.
  abstract zero(type: Type, limit: Limit | undefined, what: string, span: Span): Hir;

  callFns(fns: Fn[], site: CallSite): Hir {
    const asked = this.askedOfAnswer(fns, site);
    if (asked === undefined) return this.callChosen(this.choose(fns, site), site);
    const { want, ...alone } = { ...site, args: [] };
    const hir = this.callChosen(this.choose(fns, alone), alone);
    const [word, ...rest] = site.args;
    return this.callMethod({ name: asked, isSafe: false, receiver: { hir }, args: rest, ...(want && { want }), span: site.span }, word?.value.span ?? site.span);
  }

  // `args get 0`: a function that takes nothing is called, and the rest is asked of its answer.
  private askedOfAnswer(fns: Fn[], { args, receiver, isSafe }: CallSite): string | undefined {
    const [first] = args;
    if (receiver || isSafe || !first || first.tag || first.mark || first.hir || first.value.kind !== "name") return undefined;
    const { name } = first.value;
    if (this.lookup(name) || !fns.every((fn) => fn.params.length === 0 && !fn.isSafe)) return undefined;
    return fns.some((fn) => this.methodsNamed(derefType(fn.ok), name)) ? name : undefined;
  }

  // `receive` makes the receiver of a method once the types of the function are known.
  private callChosen(fn: Fn, site: CallSite, receive?: (subst: Map<TypeParam, Type>, rechecks: Hir[]) => Hir): Hir {
    const { subst, bound } = this.infer(fn, site);
    if (fn.module.path === "std/db" && fn.name === "sql") this.checkSqlText(argOf(bound, "text"));
    if (fn.module.path === "std/gpu") this.checkInputNames(fn, bound);
    this.checkSlow(fn, site.name, site.span);
    if (fn.markers.has("shader") && !this.isShader) fail("E2101", site.span, `\`${fn.name}\` only works inside \`fn:shader\`: it is something the GPU does`);
    if (site.explicit) namedParams(fn, site.explicit)?.forEach((param, at) => this.program.names.sizes.link(param, site.explicit?.[at], site.name, site.span));
    const typeArgs = fn.typeParams.map((param) => subst.get(param) ?? this.failUninferred(fn, param, site));
    fn.typeParams.forEach((param, at) => {
      const arg = typeArgs[at];
      const missing = arg && this.solver.satisfies(arg, param.bounds, subst);
      if (arg && missing) this.failBound(arg, showTrait(missing), site);
    });
    this.checkItems(fn, typeArgs, site.span);
    const rechecks: Hir[] = [];
    const args = bound.map(({ param, arg }, at) => this.pass(fn, param, arg, at, subst, site, rechecks));
    if (receive) args.unshift(receive(subst, rechecks));
    const type = substitute(fn.ret, subst);
    const call: Hir = { kind: "call", fn, typeArgs, args, type, span: site.span };
    if (this.isBuildTime && askingNames.has(fn.name) && fn.module.path === "std/core/sys") fail("E4001", site.span, `\`${fn.name}\`: ${noKeyboard}`);
    if (fn.markers.has("comptime") && !this.isBuildTime) {
      return this.opened(this.program.evaluate(this.recheck(call, rechecks), this.module));
    }
    return this.recheck(call, rechecks);
  }

  // An answer that lies in the program ready-made is opened by `or`, `:pass` and `on_fail` like any other: they take a copy.
  private opened(made: Hir): Hir {
    const { type, span } = made;
    if ((!isResult(type) && !isOption(type)) || this.solver.isCopy(type) || !this.solver.has(type, "clone")) return made;
    return this.callMethod({ name: "clone", isSafe: false, receiver: { hir: made }, args: [], span }, span);
  }

  // A value that the function has changed through `:mut` must still be within its limit.
  protected recheck(call: Hir, rechecks: Hir[]): Hir {
    if (rechecks.length === 0) return call;
    const { type, span } = call;
    const result = this.hidden("result", type, span);
    const kept: Hir = { kind: "let", local: result, init: call, type: this.program.unit, span };
    return { kind: "block", body: [kept, ...rechecks], value: this.take(readLocal(result, span)), type, span };
  }

  private failBound(type: Type, trait: string, site: CallSite): never {
    if (type.kind === "error") failQuietly();
    if (trait === "_Owned") {
      fail("E3002", site.span, `\`${site.name}\` stores only self-contained values, but ${showType(type)} has a reference, a function or a task in it`);
    }
    const format = { _Data: "", _Json: "json", _Synx: "synx" }[trait];
    if (format !== undefined) {
      const marker = format || (/json/.test(site.name) ? "json" : "synx");
      const own = unmarked(type, marker);
      const advice = own ? `: mark the type as \`${own.kind}:${marker} ${own.name}\`` : boundAdvice(type, marker === "json" ? "Json" : "Synx");
      fail("E2101", site.span, `\`${site.name}\`: type \`${showType(type)}\` cannot be turned into ${marker.toUpperCase()}${advice}`);
    }
    const kind = { _Num: "numbers", _Sum: "numbers", _Int: "integers", _Float: "floats" }[trait];
    if (kind) fail("E2101", site.span, `\`${site.name}\` works with ${kind}, but this is \`${showType(type)}\``);
    const how = boundAdvice(type, trait) || (trait === "Display" ? ": implement Display or print the fields one by one" : "");
    fail("E2101", site.span, `\`${site.name}\`: type \`${showType(type)}\` does not implement the contract \`${trait}\`${how}`);
  }

  private failUninferred(fn: Fn, param: TypeParam, site: CallSite): never {
    if (site.args.some((arg) => arg.hir?.type.kind === "error")) failQuietly();
    const [what, sample] = param.role === "size" ? ["number", "16"] : ["type", "int"];
    const example = fn.ownParams > 0 || fn.owner?.kind === "trait" ? `${site.name}<${sample}>` : "name(type) value";
    fail("E2101", site.span, `\`${site.name}\`: the ${what} \`${param.name}\` cannot be inferred, write it explicitly: ${example}`);
  }

  // The parameters with their arguments; `undefined` when the number of arguments does not fit.
  private bind(fn: Fn, site: CallSite): Bound[] | undefined {
    const params = site.receiver ? fn.params.slice(1) : fn.params;
    const rest = site.args.filter((arg) => !arg.tag);
    const tagged = new Map(site.args.flatMap((arg) => (arg.tag ? [[arg.tag.name, arg]] : [])));
    if (site.receiver && !fn.hasSelf) return undefined;
    const bound = params.map((param): Bound => {
      const byTag = tagged.get(param.name);
      tagged.delete(param.name);
      const arg = byTag ?? rest.shift();
      return { param, ...(arg && { arg }) };
    });
    if (rest.length > 0 || tagged.size > 0) return undefined;
    return bound.every(({ param, arg }) => arg || param.default || param.hasZero) ? bound : undefined;
  }

  // The values of a constructor are worked out as they are written; what is left out comes last.
  protected writtenOrder(fn: Fn, site: CallSite): number[] | undefined {
    const args = (this.bind(fn, site) ?? []).map(({ arg }) => (arg ? site.args.indexOf(arg) : site.args.length));
    const order = [...args.keys()].sort((a, b) => (args[a] ?? 0) - (args[b] ?? 0) || a - b);
    const given = order.slice(0, site.args.length);
    return given.every((at, turn) => turn === 0 || at > (given[turn - 1] ?? 0)) ? undefined : order;
  }

  // `compress data level 3`: in the library an argument with a default may be named right before its value.
  private readTags(all: Fn[], site: CallSite): void {
    const names = new Set(all.flatMap((fn) => fn.params.filter((param) => param.default || param.hasZero).map((param) => param.name)));
    const isNamed = (arg: CallArg): boolean => !arg.tag && !arg.mark && arg.value.kind === "name" && names.has(arg.value.name);
    const isTag = (arg: CallArg, next: CallArg): boolean => {
      if (arg.value.kind !== "name" || !isNamed(arg)) return false;
      const { name, span } = arg.value;
      if (!this.lookup(name) || !all.some((fn) => this.bind(fn, site))) return true;
      // Both a variable and a tag; `play volume pan` with two variables can only mean their values.
      const isPlain = isNamed(next) && next.value.kind === "name" && this.lookup(next.value.name) !== undefined;
      // `vec2 x at.y`: with a value for every parameter, `x` stands in its own place.
      const isInPlace = all.some((fn) => {
        const params = site.receiver ? fn.params.slice(1) : fn.params;
        return params.length === site.args.length && params[site.args.indexOf(arg)]?.name === name;
      });
      if (!isPlain && !isInPlace) {
        const message = `\`${name}\` is a variable here, not a tag: its value became an argument. To use a tag, rename the variable`;
        this.program.warnings.push({ code: "W1101", span, message });
      }
      return false;
    };
    const args: CallArg[] = [];
    for (let at = 0; at < site.args.length; at++) {
      const [arg, next] = [site.args[at], site.args[at + 1]];
      if (!arg) break;
      if (next && !next.tag && arg.value.kind === "name" && isTag(arg, next)) {
        args.push({ ...next, tag: { name: arg.value.name, span: arg.value.span } });
        at++;
      } else args.push(arg);
    }
    site.args = args;
  }

  private choose(all: Fn[], site: CallSite): Fn {
    const [first] = all;
    if (!first) throw new Error("callFns: no functions");
    const { name, span } = site;
    if (first.module.isStd && !this.module.isStd) this.readTags(all, site);
    const repeated = site.args.find((arg, at) => arg.tag && site.args.slice(0, at).some((other) => other.tag?.name === arg.tag?.name))?.tag;
    if (repeated) fail("E2001", repeated.span, `\`${repeated.name}\` is already given in this call`);
    if (first.makes || !first.module.isStd) {
      const params = site.receiver ? first.params.slice(1) : first.params;
      // `box 4 h 3`: a name without its colon.
      for (const { tag, value } of site.args.slice(0, -1)) {
        if (tag || value.kind !== "name" || !params.some((param) => param.name === value.name)) continue;
        if (this.lookup(value.name) || this.program.names.find(this.module, value.name)) continue;
        fail("E1101", value.span, `the name of an argument has a colon: \`${value.name}: …\``);
      }
      const given = params.slice(0, site.args.filter((arg) => !arg.tag).length);
      const twice = site.args.find((arg) => given.some((param) => param.name === arg.tag?.name))?.tag;
      if (twice) fail("E2001", twice.span, first.makes ? `field \`${twice.name}\` is already given by position in the line with ${name}` : `\`${twice.name}\` is already given by position in the call of \`${name}\``);
    }
    // `-> result<int, Why>` tells of an error as well as `fn:safe` does.
    const bySafety = site.isSafe ? all.filter((fn) => fn.isSafe || isResult(fn.ret)) : all;
    if (bySafety.length === 0) {
      fail("E1101", span, `\`${name}\` does not return an error: the \`:safe\` marker is not needed here`);
    }
    const byCount = bySafety.filter((fn) => this.bind(fn, site));
    const [only, other] = byCount;
    if (!only) this.failCount(bySafety[0] ?? first, site);
    if (!other) return only;
    // Several library functions share the name: the first one that fits is taken.
    for (const arg of site.args) {
      if (arg.hir || isFlexible(arg.value)) continue;
      const wantsFn = byCount.some((fn) => this.bind(fn, site)?.some((one) => one.arg === arg && one.param.type.kind === "fn"));
      if (wantsFn && this.namesFn(arg.value)) arg.isFn = true;
      else arg.hir = this.lent(arg.value, arg.mark?.name, this.wantedFn(byCount, arg, site));
    }
    const lacks: { type: Type; trait: string }[] = [];
    // What takes the numbers as they are goes before what takes them in another type.
    const found = byCount.find((fn) => this.isApplicable(fn, site, lacks)) ?? byCount.find((fn) => this.isApplicable(fn, site, [], true));
    if (found) return found;
    // With `<T>` there is often only one that can be meant, and it knows best what is wrong.
    const [meant, another] = site.explicit ? byCount.filter((fn) => fn.ownParams === site.explicit?.length) : [];
    if (meant && !another) return meant;
    const types = site.args.map((arg) => (arg.hir ? showType(derefType(arg.hir.type)) : "…"));
    if (site.receiver) types.unshift(showType(derefType(site.receiver.hir.type)));
    if (types.includes("?")) failQuietly();
    const short = site.args.find((arg) => arg.value.kind === "member");
    if (short && !byCount.some((fn) => fn.params.some((param) => param.type.kind === "fn"))) this.failMember(short.value);
    for (const arg of site.args) if (arg.hir) this.rejectWrapped(arg.hir, `\`${name}\` needs the value itself`);
    // Everything else about that function was right, so this is what is missing.
    const [lack] = lacks;
    if (lack) this.failBound(lack.type, lack.trait, site);
    fail("E2101", span, `\`${operatorSigns[name] ?? name}\` does not accept these arguments: ${types.join(", ")}`);
  }

  // The function that a bare name is asked for: `xs filter check` and `callbacks add f` pass it on and do not call it.
  private wantedFn(fns: Fn[], arg: CallArg, site: CallSite): Type | undefined {
    if (arg.value.kind !== "name" && arg.value.kind !== "field") return undefined;
    for (const fn of fns) {
      const param = this.bind(fn, site)?.find((one) => one.arg === arg)?.param;
      const known = new Map<TypeParam, Type>();
      const [self] = fn.params;
      if (site.receiver && self) unify(self.type, derefType(site.receiver.hir.type), new Set(fn.typeParams), known);
      for (const one of fn.typeParams) if (!known.has(one)) known.set(one, errorType);
      const type = param && substitute(param.type, known);
      if (type?.kind === "fn") return type;
    }
    return undefined;
  }

  private failCount(fn: Fn, site: CallSite): never {
    const params = site.receiver ? fn.params.slice(1) : fn.params;
    const max = params.length;
    const min = params.filter((param) => !param.default && !param.hasZero).length;
    const wanted = min === max ? `${max}` : `from ${min} to ${max}`;
    const names = params.map((param) => `${param.name}(${showType(param.type)})`).join(" ");
    const shape = names === "" ? "" : `: ${site.name} ${names}`;
    const copied = this.changedInside(site);
    if (copied) fail("E1101", copied.span, copied.message);
    const odd = site.args.find((arg) => arg.tag && !params.some((param) => param.name === arg.tag?.name))?.tag;
    if (odd) fail("E2001", odd.span, `\`${site.name}\` has no argument \`${odd.name}\`${nearHint(odd.name, params.map((param) => param.name)) || shape}`);
    // Enough of them, or some by name: then the number says nothing, and the one that is missing does.
    const tags = site.args.flatMap((arg) => (arg.tag ? [arg.tag.name] : []));
    let untagged = site.args.length - tags.length;
    const missing = params.find((param) => !tags.includes(param.name) && untagged-- <= 0 && !param.default && !param.hasZero);
    if (missing && (tags.length > 0 || site.args.length >= min)) {
      fail("E2101", site.span, `\`${site.name}\`: \`${missing.name}\` is missing${shape}`);
    }
    fail("E2101", site.span, `wrong number of arguments for \`${site.name}\`: expected ${wanted}, found ${site.args.length}${shape}${site.args.map((_, at) => this.noColon(site, at, params)).find((said) => said !== "") || this.bareName(fn, site, params) || this.hiding(fn, site) || this.onAnswer(fn, site, max) || this.inTurn(site, max) || this.methodInside(site) || this.nested(site, max) || (this.isChain(site) ? "; `|` chains calls one after another: xs | map … | join …" : "")}`);
  }

  // `draw 1 scale 3.0` or `draw 1 2 scale scale` where `scale` is a parameter of `draw` and a variable here as well.
  private noColon({ args }: CallSite, at: number, params: ParamDef[]): string {
    const [arg, next] = [args[at], args[at + 1]];
    if (!arg || arg.tag || arg.value.kind !== "name" || !next || next.tag) return "";
    const { name } = arg.value;
    const isTwice = next.value.kind === "name" && next.value.name === name;
    if ((params[at]?.name === name && !isTwice) || !params.some((param) => param.name === name)) return "";
    return `; \`${name}\` is the variable here, and the name of an argument has a colon: \`${name}: …\``;
  }

  // `print hero.hit 4`: the number went to `print`. `name input "Name: "` in a program that has a function `name`.
  private bareName(fn: Fn, { name, args, receiver, isDotted }: CallSite, params: ParamDef[]): string {
    if (args.length > 0 || params.length === 0) return "";
    if (isDotted) return `; inside of a line the call goes in parentheses with its arguments: \`(… ${name} ${params.map((param) => param.name).join(" ")})\``;
    const line = fn.module === this.module && !fn.makes ? fn.decl?.name.span.line : undefined;
    return receiver || line === undefined ? "" : `; there is no variable \`${name}\` here, it is the function from line ${line}`;
  }

  // `fn save tasks(list<Task>)` with `save "tasks.json" tasks` in it.
  private hiding(fn: Fn, { name, receiver }: CallSite): string {
    const line = fn.module === this.module && !fn.makes ? fn.decl?.name.span.line : undefined;
    if (receiver || line === undefined || fn.name !== name || this.program.names.prelude.get(name)?.kind !== "fn") return "";
    return `; \`${name}\` is the function from line ${line}, and it hides the one of the library with the same name: give yours another one`;
  }

  // `load map .name` with `fn:safe load`: the method is meant for what the function returns.
  private onAnswer(fn: Fn, { name, args, receiver }: CallSite, max: number): string {
    const [first] = args;
    if (max > 0 || receiver || first?.tag || first?.value.kind !== "name") return "";
    const method = first.value.name;
    return this.methodsNamed(derefType(fn.ok), method) ? `; for what it returns the call goes in parentheses: \`(${name}) ${method} …\`` : "";
  }

  // `x max 0 min 10`: both are asked of the number, one after the other.
  private inTurn({ name, args, receiver, isDotted }: CallSite, max: number): string {
    const next = args[max]?.value;
    if (!receiver || max === 0 || next?.kind !== "name" || this.lookup(next.name) || args.some(({ tag }) => tag)) return "";
    const type = derefType(receiver.hir.type);
    if (!isNumber(type) || !sameNumber.has(name) || !this.methodsNamed(type, next.name)) return "";
    const own = placeText(this.strip(receiver.hir));
    const said = args.map(({ value }) => (value.kind === "int" ? String(value.value) : value.kind === "float" ? value.text : pathOf(value)));
    const chain = `; one after the other, they are written with parentheses: \`(${own}${isDotted ? "." : " "}${name} ${said.slice(0, max).join(" ")}) ${said.slice(max).join(" ")}\``;
    const [first, , second] = said;
    if (args.length !== 3 || !["max min", "min max"].includes(`${name} ${next.name}`)) return chain;
    const bounds = name === "max" ? `${first} ${second}` : `${second} ${first}`;
    return `${chain}, or at once: \`${own}${own === "…" ? " " : "."}clamp ${bounds}\``;
  }

  // `points add a with x: 5`: the copy is an argument, and `with` got into the ones of `add`.
  private changedInside({ name, args, receiver }: CallSite): { span: Span; message: string } | undefined {
    const at = args.findIndex(({ tag, value }) => !tag && value.kind === "name" && value.name === "with");
    const field = args[at + 1]?.tag;
    const word = args[at];
    if (!word || !field || this.lookup("with")) return undefined;
    const before = args[at - 1];
    const { span } = word.value;
    if (before) return { span, message: `a changed copy inside a call goes in parentheses: \`${name} ${at > 1 ? "… " : ""}(${pathOf(before.value)} with ${field.name}: …)\`` };
    return { span, message: `a call goes in parentheses before \`with\`: \`(${receiver ? "… " : ""}${name}) with ${field.name}: …\`` };
  }

  // Too many arguments are often a call inside of a call: they take in everything up to the end of the line.
  private nested({ name, args, receiver }: CallSite, max: number): string {
    if (args.length <= max) return "";
    const word = ({ tag, value }: CallArg): string | undefined => (tag ? undefined : this.beginsCall(value));
    const [first] = args;
    const next = max === 0 && first && word(first);
    const after = args.length > 1 ? " …" : "";
    if (next) return receiver ? `; a chain is written with parentheses: \`(… ${name}) ${next}${after}\`` : `; a call without arguments goes in parentheses: \`(${name}) ${next}${after}\``;
    const inner = args.slice(0, -1).find((arg) => word(arg) !== undefined);
    return inner ? `; a nested call goes in parentheses: \`${name} ${inner === first ? "" : "… "}(${word(inner)} …)\`` : "";
  }

  // `show name clone`: the method belongs to the variable before it, and with it makes one argument.
  private methodInside({ name, args, receiver }: CallSite): string {
    const at = args.findIndex(({ value }, index) => {
      const before = args[index - 1]?.value;
      const local = before?.kind === "name" ? this.lookup(before.name) : undefined;
      return value.kind === "name" && !this.lookup(value.name) && local && local !== "broken" && this.solver.methodNames(derefType(local.type)).includes(value.name);
    });
    const [before, method] = [args[at - 1]?.value, args[at]?.value];
    if (before?.kind !== "name" || method?.kind !== "name") return "";
    return `; a nested call goes in parentheses: \`${receiver ? "… " : ""}${name} ${at > 1 ? "… " : ""}(${before.name} ${method.name}${at + 1 < args.length ? " …" : ""})\``;
  }

  // `xs map (…) join ", "`: the second call is taken for an argument of the first.
  private isChain(site: CallSite): boolean {
    return site.args.slice(1).some(({ value }) => value.kind === "name" && !this.lookup(value.name) && !this.program.names.find(this.module, value.name));
  }

  // `lacks` gets the contracts of the program or the library that the types do not implement.
  private isApplicable(fn: Fn, site: CallSite, lacks: { type: Type; trait: string }[], isLoose = false): boolean {
    const bound = this.bind(fn, site);
    if (!bound) return false;
    const own = fn.typeParams.slice(fn.typeParams.length - fn.ownParams);
    if (site.explicit && !namedParams(fn, site.explicit)) return false;
    // `load_synx<Player> path`: nothing but the call itself can name such a type.
    const isNamed = (param: TypeParam): boolean => fn.params.some(({ type }) => hasPart(type, (part) => part.kind === "param" && part.param === param));
    if (!site.explicit && own.some((param) => !isNamed(param))) return false;
    const open = new Set(fn.typeParams);
    const subst = new Map<TypeParam, Type>();
    if (site.explicit) for (const [param, type] of substOf(namedParams(fn, site.explicit) ?? [], site.explicit)) subst.set(param, type);
    const [self] = fn.params;
    if (site.receiver && self) {
      const { hir, mark } = site.receiver;
      const type = derefType(hir.type);
      if (!unify(self.type, type, open, subst)) return false;
      // What a function has given by reference belongs to somebody else as well.
      const isKept = (isPlace(hir) || hir.type.kind === "ref") && hir.kind !== "temp" && !this.solver.isCopy(type);
      if (self.passing === "own" && self.isMarked && isKept && mark !== "own") return false;
    }
    for (const { param, arg } of bound) {
      if (!arg) continue;
      const isFnParam = substitute(param.type, subst).kind === "fn";
      const isFnArg = arg.isFn === true || ["lambda", "angle", "member"].includes(arg.value.kind);
      if (isFnArg !== isFnParam && !arg.hir) return false;
      if (arg.hir) {
        const actual = derefType(arg.hir.type);
        // `refs add x:ref`: the reference itself is the value.
        const known = arg.mark ? substitute(param.type, subst) : param.type;
        const pattern = derefType(known);
        if (!unify(pattern, actual, open, subst) && !this.converts(actual, substitute(pattern, subst), isLoose)) return false;
      } else if (!isFnParam && !this.fitsLiteral(arg.value, substitute(param.type, subst))) return false;
    }
    return fn.typeParams.every((param) => {
      const type = subst.get(param);
      const missing = type && this.solver.satisfies(type, param.bounds, subst, open);
      if (type && missing && !missing.trait.name.startsWith("_")) lacks.push({ type, trait: showTrait(missing) });
      return !missing;
    });
  }

  // Whether `fit` makes the one out of the other.
  private converts(from: Type, to: Type, isLoose = false): boolean {
    if (to.kind === "dyn") return from.kind !== "dyn" && this.solver.has(from, to.trait, to.args);
    if (isLoose && isFx(to) && from.kind === "int") return true;
    if (isLoose && to.kind === "float" && (from.kind === "int" || from.kind === "float")) return true;
    if (from.kind !== to.kind) return false;
    if (from.kind === "float" && to.kind === "float") return from.bits <= to.bits;
    if (from.kind !== "int" || to.kind !== "int") return false;
    return from.isSigned === to.isSigned ? from.bits <= to.bits : !from.isSigned && from.bits < to.bits;
  }

  private fitsLiteral(value: ast.Expr, type: Type): boolean {
    const inner = value.kind === "unary" ? value.arg : value;
    // A number alone becomes `int` or `float`, in the rules of a game `Fx`.
    const own = { int: intType, float: this.fraction }[inner.kind as "int" | "float"];
    if (type.kind === "dyn") return own !== undefined && this.converts(own, type);
    if (type.kind === "param") {
      return !own || type.param.bounds.every(({ trait }) => this.solver.has(own, trait));
    }
    switch (inner.kind) {
      case "int":
        return type.kind === "int" || type.kind === "float" || isExact(type);
      case "float":
        return type.kind === "float" || isExact(type);
      case "none":
        return isAdt(type, "option");
      case "list":
        return type.kind === "array" || ["list", "set", "buf"].some((lang) => isAdt(type, lang));
      case "tuple":
        return type.kind === "tuple";
      default:
        return type.kind === "int" || type.kind === "float" || isExact(type);
    }
  }

  // Finds the types behind the parameters `<T>`: explicit, then from the values, then from the wanted result.
  private infer(fn: Fn, site: CallSite): { subst: Map<TypeParam, Type>; bound: Bound[] } {
    const isLate = ({ param, arg }: Bound): boolean =>
      arg !== undefined && (isFlexible(arg.value) || (param.type.kind === "fn" && this.namesFn(arg.value)));
    const subst = new Map<TypeParam, Type>();
    const open = new Set(fn.typeParams);
    const { explicit, receiver, want, span } = site;
    if (explicit) {
      const own = namedParams(fn, explicit);
      if (!own) {
        const count = fn.owner?.kind === "trait" ? fn.owner.trait.params.length + fn.ownParams : fn.ownParams;
        fail("E2101", span, `wrong number of type parameters for \`${site.name}\`: expected ${count}, found ${explicit.length}`);
      }
      for (const [param, type] of substOf(own, explicit)) subst.set(param, type);
    }
    if (site.on) {
      const { owner } = fn;
      const self = owner?.kind === "impl" ? owner.impl.self : undefined;
      if (self) unify(self, site.on, open, subst);
      else if (fn.typeParams[0]) subst.set(fn.typeParams[0], site.on);
    }
    const [self] = fn.params;
    if (receiver && self) unify(self.type, derefType(receiver.hir.type), open, subst);
    this.learnBounds(fn, open, subst);
    const bound = this.bind(fn, site) ?? this.failCount(fn, site);
    if (fn.typeParams.length === 0) return { subst, bound };
    const isOpen = (type: Type): boolean =>
      hasPart(type, (part) => part.kind === "param" && open.has(part.param) && !subst.has(part.param));
    const learn = ({ param, arg }: Bound): void => {
      if (!arg || !isOpen(param.type)) return;
      // What is not known yet is no wish: `error` stands for it.
      const wish = new Map([...open].map((one): [TypeParam, Type] => [one, subst.get(one) ?? errorType]));
      arg.hir ??= this.lent(arg.value, arg.mark?.name, substitute(param.type, wish));
      const { type } = arg.hir;
      if (type.kind === "error") failQuietly();
      // A reference is passed on as such only when the parameter itself is `ref T`.
      if (param.type.kind === "ref") {
        this.learnInside(param.type.to, derefType(type), open, subst);
        return;
      }
      const mark = arg.mark?.name;
      if (param.passing === "own" && (mark === "ref" || mark === "mut")) {
        unify(param.type, refOf(derefType(type), mark === "mut"), open, subst);
        return;
      }
      if (param.passing !== "own") this.learnInside(param.type, derefType(type), open, subst);
      else unify(param.type, this.solver.isCopy(derefType(type)) ? derefType(type) : type, open, subst);
    };
    for (const one of bound) if (!isLate(one)) learn(one);
    this.learnBounds(fn, open, subst);
    if (want && isOpen(fn.ret)) {
      const trial = new Map(subst);
      const isFit = unify(fn.ret, want, open, trial) || unify(fn.ret, derefType(want), open, trial);
      if (isFit) for (const [param, type] of trial) if (!isOpenType(type)) subst.set(param, type);
    }
    for (const one of bound) if (isLate(one)) learn(one);
    this.learnBounds(fn, open, subst);
    return { subst, bound };
  }

  // `T:Into<U>`: with one `impl Into<…>` for the type behind T it is known what U is.
  private learnBounds(fn: Fn, open: ReadonlySet<TypeParam>, subst: Map<TypeParam, Type>): void {
    for (const param of fn.typeParams) {
      const type = subst.get(param);
      if (!type) continue;
      for (const { trait, args } of param.bounds) {
        if (args.length === 0) continue;
        const fitting = (this.solver.argsOf(type, trait) ?? []).flatMap((known) => {
          const trial = new Map(subst);
          return args.every((arg, at) => unify(arg, known[at] ?? arg, open, trial)) ? [trial] : [];
        });
        const [only, other] = fitting;
        if (only && !other) for (const [name, found] of only) subst.set(name, found);
      }
    }
  }

  // `first names` where `names` is a `shared<list<str>>`: a function that only looks gets the list inside, as in `fit`.
  private learnInside(pattern: Type, actual: Type, open: ReadonlySet<TypeParam>, subst: Map<TypeParam, Type>): void {
    const trial = new Map(subst);
    const inner = !isAdt(actual, "atomic") && isBoxed(actual) ? this.insideOf(actual) : undefined;
    if (unify(pattern, actual, open, trial)) for (const [param, type] of trial) subst.set(param, type);
    else if (inner) this.learnInside(pattern, derefType(inner), open, subst);
  }

  // Turns an argument into what the function receives: a copy, the value itself or a reference to it.
  private pass(
    fn: Fn,
    param: ParamDef,
    arg: CallArg | undefined,
    at: number,
    subst: Map<TypeParam, Type>,
    site: CallSite,
    rechecks: Hir[],
  ): Hir {
    const type = substitute(param.type, subst);
    const passed = substitute(param.passed, subst);
    if (!arg && !param.default) return this.zero(type, param.limit, `the field \`${param.name}\``, site.span);
    if (!arg) {
      if (!param.default) throw new Error("pass: no argument and no default");
      const what = `the default of ${fn.makes ? "field" : "parameter"} \`${param.name}\``;
      const value = this.defaultOf(param.default, type, param.limit, fn.module, what);
      return passed.kind === "ref" ? this.borrow(value, param.passing === "mut", site.span) : value;
    }
    const what = `\`${site.name}\`: argument ${at + 1} (\`${param.name}\`)`;
    const mark = arg.mark?.name;
    const given = arg.hir ?? this.lent(arg.value, mark, type);
    const soft = fn.module.isStd && param.passing !== "mut" ? this.soften(given, type) : given;
    // `xs remove xs.0`: a method that changes its list cannot look at an element of it, and a number is copied anyway.
    const place = this.strip(soft);
    const isBeside = param.passing === "ref" && site.receiver !== undefined && fn.params[0]?.passing === "mut";
    const hir = isBeside && isPlace(place) && place.kind !== "local" && place.kind !== "temp" && this.solver.isCopy(place.type) ? this.take(place) : soft;
    if (type.kind === "ref" && param.passing === "own" && mark === (type.isMut ? "mut" : "ref")) {
      return this.fit(this.borrow(hir, type.isMut), type, what);
    }
    if (mark && mark !== param.passing && !(mark === "own" && !param.isMarked)) {
      const has = param.passing === "own" ? "takes the value" : `expects \`:${param.passing}\``;
      fail("E1101", arg.mark?.span ?? hir.span, `${what} ${has}, but the call says \`:${mark}\``);
    }
    if (site.name === "remove" && site.receiver && isAdt(derefType(site.receiver.hir.type), "list") && derefType(hir.type).kind === "int" && !isNumber(derefType(type))) {
      fail("E2101", hir.span, `\`remove\` takes out the item equal to its argument, and the items here are \`${showType(derefType(type))}\`: by position it is \`remove_at:safe …\``);
    }
    const give = (): Hir => this.handOver(hir, { type, passed, passing: param.passing, isMarked: param.isMarked, mark, limit: param.limit }, what, rechecks);
    const hint = this.noColon(site, site.args.indexOf(arg), site.receiver ? fn.params.slice(1) : fn.params);
    if (hint === "") return give();
    try {
      return give();
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      throw new DiagError(error.diags.map((diag) => (diag.code === "E2101" ? { ...diag, message: diag.message + hint } : diag)));
    }
  }

  private handOver(
    hir: Hir,
    param: { type: Type; passed: Type; passing: ParamDef["passing"]; isMarked: boolean; mark?: string | undefined; limit?: Limit | undefined; change?: "none" | "one" | undefined },
    what: string,
    rechecks: Hir[],
  ): Hir {
    const { type, passed, passing, mark, limit } = param;
    const { span } = hir;
    const isNamed = isPlace(hir) && hir.kind !== "temp";
    if (passing === "own") {
      const place = this.strip(hir);
      const isMove = isNamed && place.type === type && !this.solver.isCopy(type);
      if (isMove && param.isMarked && mark !== "own") {
        // Only a variable of one's own can be given away: not what is borrowed, nor a part of a value.
        // The last use of a variable gives it away without a word; a later one is reported where it stands, see `settleMoves`.
        // A choice of two gives the chosen one.
        const isChoice = place.kind === "deref" && place.base.kind === "if";
        if (!isChoice && (place.kind !== "local" || place.local.isTemp)) {
          this.giveToTask(place);
          fail("E3001", span, `${what} takes the value: ${isAdt(type, "gen") ? "a `gen` has no copy, so keep it in a variable" : `pass a copy (\`${placeText(place)} clone\`)`}`);
        }
      }
      return limited(this.fit(hir, type, what), limit, what);
    }
    if (passing === "ref") {
      const value = this.fit(hir, passed, what);
      if (!limit) return value;
      const place = this.strip(hir);
      return this.solver.isCopy(place.type) ? this.borrow(limited(this.take(place), limit, what), false, span) : limited(value, limit, what);
    }
    const place = this.roomIn(hir, type);
    if (place.type !== type && place.type.kind !== "error") this.mismatch(hir, type, what);
    if (isNamed && mark !== "mut") {
      fail("E1101", span, `${what} is changed by the function: the call needs the \`:mut\` marker`);
    }
    const own = limitOf(place);
    if (limit && !isWithin(own, limit)) {
      fail("E2201", span, `${what}: the bound of this place is wider than the one of the parameter; check the value and pass a copy`);
    }
    if (own && !isWithin(limit, own) && param.change !== "none") return this.lend(place, own, rechecks, param.change === "one");
    return this.borrow(place, true, span, true);
  }

  // Lends a place with a limit to somebody who does not know it.
  protected lend(place: Hir, limit: Limit, rechecks: Hir[], isGrowing = false): Hir {
    const { span } = place;
    if (!isGrowing && !this.solver.isCopy(place.type) && !this.solver.has(place.type, "clone")) {
      const name = placeText(place);
      fail("E3002", span, `\`${name}\` has the bound ${showLimit(limit)}, so a function changes a copy of it first, and \`${showType(place.type)}\` cannot be copied: \`${name} add …\` and \`${name} = …\` need no copy`);
    }
    const lent = this.borrow(place, true, span, true);
    if (!this.isShader && lent.kind === "ref") return { ...lent, limit, isGrowing };
    const value: Hir = { kind: "limit", arg: this.take(place), limit, type: place.type, span };
    rechecks.push({ kind: "assign", place, value, type: this.program.unit, span });
    return lent;
  }

  // `x f a b` and `x.f a b`.
  callMethod(site: CallSite & { receiver: { hir: Hir; mark?: string } }, nameSpan: Span): Hir {
    const { name } = site;
    const place = this.strip(site.receiver.hir);
    const { type } = place;
    if (type.kind === "error") failQuietly();
    const spelled = name === "len" && site.args.length === 0 ? this.spelledItems(place) : undefined;
    if (spelled) return { kind: "int", value: BigInt(spelled.length), type: intType, span: site.span };
    const found = site.contract ? this.methodOf(site.contract, type, name) : this.methodsNamed(type, name);
    // `x to_int` cannot fail there, there is nobody to hear about it.
    const inShader = found && !found.some((fn) => fn.isSafe) ? undefined : this.shaderName(name);
    if (inShader?.kind === "fn") {
      const { receiver, ...rest } = site;
      return this.callFns(inShader.fns, { ...rest, args: [{ value: { kind: "unit", span: site.span }, hir: receiver.hir }, ...site.args] });
    }
    if (!found && isBoxed(type)) return this.callMethod({ ...site, receiver: { ...site.receiver, hir: this.unbox(place) } }, nameSpan);
    if (!found && site.contract) this.failBound(type, site.contract.name, site);
    if (!found) this.failNoMethod(site.receiver.hir, name, nameSpan);
    const fn = this.choose(found, site);
    this.expectShared(fn, nameSpan);
    this.expectOnly(fn, found, site, nameSpan);
    this.expectUse(fn, type, name, nameSpan);
    const [self] = fn.params;
    if (!self) throw new Error("callMethod: no self");
    const { hir, mark } = site.receiver;
    // Whoever knows what the method does to the length needs no copy of the list to check it.
    const isAlien = !fn.module.isStd || !limitOf(place)?.isLength;
    const change = isAlien ? undefined : steady.has(fn.name) ? "none" : isAdt(type, "list") && fn.name === "add" && fn.params[1]?.type.kind === "param" ? "one" : undefined;
    const made = this.callChosen(fn, { ...site, receiver: { ...site.receiver, hir: place } }, (subst, rechecks) =>
      this.handOver(
        self.passing === "own" ? place : hir,
        {
          type: substitute(self.type, subst),
          passed: substitute(self.passed, subst),
          passing: self.passing,
          isMarked: self.isMarked,
          // The place in front of a method is visible, so `:mut` is not repeated there.
          mark: self.passing === "mut" ? "mut" : mark,
          change,
        },
        `\`${name}\``,
        rechecks,
      ),
    );
    if (fn.module.isStd && fn.name.endsWith("_parallel")) this.expectThreads(made);
    return site.isSafe ? made : this.surely(made);
  }

  // `map_parallel` and `each_parallel` call the function from many threads at once.
  private expectThreads(made: Hir): void {
    for (const given of made.kind === "call" ? made.args.slice(1) : []) {
      const lent = given.kind === "ref" ? given.place : given;
      const arg = lent.kind === "temp" ? lent.value : lent;
      if (arg.kind === "fnValue") continue;
      if (arg.kind !== "closure") {
        fail("E3101", arg.span, "a function from a variable may share what it holds with other threads: write its name or a lambda right in the call");
      }
      for (const { outer, mode, span } of arg.frame.captures) {
        const type = derefType(outer.type);
        if (mode === "mut") {
          fail("E3101", span, `\`${outer.name}\` would be changed by several threads at once: return what each item gives and put it together after the call, or keep it in an \`atomic\` or a \`mutex\``);
        }
        if (!this.solver.has(type, "sync")) fail("E3101", span, `\`${outer.name}\` (\`${showType(type)}\`) cannot be read from two threads at once`);
      }
    }
  }

  // `byte.to_int` of a `u8` always fits, so it is the number itself and not a result.
  private surely(made: Hir): Hir {
    if (made.kind !== "call" || !made.fn.module.isStd || !isResult(made.type) || !/^to_[iu]/.test(made.fn.name)) return made;
    const [[from], [value], [to]] = [made.typeArgs, made.args, made.type.args];
    if (from?.kind !== "int" || to?.kind !== "int" || value?.type !== from) return made;
    const [has, wants] = [intRange(from), intRange(to)];
    if (has.min < wants.min || has.max > wants.max) return made;
    return { kind: "call", fn: this.program.langFn("_cast"), typeArgs: [to, from], args: [value], type: to, span: made.span };
  }

  // `: \`u8\` always fits in \`int\`, …`, for such a number where a value that may be absent is expected.
  protected sureAdvice(hir: Hir): string {
    const [to, from] = hir.kind === "call" && hir.fn === this.program.langFn("_cast") ? hir.typeArgs : [];
    return to && from ? `: \`${showType(from)}\` always fits in \`${showType(to)}\`, so this is the number already` : "";
  }

  // A module adds its methods for the whole program: a file without its `use` works only thanks to another file.
  private expectUse(fn: Fn, type: Type, name: string, span: Span): void {
    const { module } = this;
    if (module.isStd || module.writtenFor || !fn.module.isStd || isFromRegistry(module)) return;
    const added = moduleOf(type.kind === "adt" ? (type.def.lang ?? "") : type.kind, name);
    if (added !== fn.module.path) return;
    if ([...module.scope.values()].some((def) => def.kind === "module" && def.module === fn.module)) return;
    const message = `\`${name}\` comes from the module ${added}, and only another file has \`use ${added}\`: add this line here too, with \`as …\` if its name is taken`;
    this.program.diags.push({ code: "E2002", span, message });
  }

  // A function in `impl Hero` is its module's own until it is marked `:pub`.
  expectShared({ name, module, markers, owner }: Fn, span: Span): void {
    if (module.isStd || owner?.kind !== "impl" || owner.impl.trait || markers.has("pub") || seesInside(this.module, module)) return;
    fail("E2001", span, `\`${name}\` is private to the module ${module.path}: open it with the \`:pub\` marker`);
  }

  private methodOf(contract: Trait, type: Type, name: string): Fn[] | undefined {
    const fn = contract.methods.get(name);
    return fn && this.solver.has(type, contract) ? [fn] : undefined;
  }

  // Two contracts with a method of one name: the first of them would be a guess.
  private expectOnly(fn: Fn, found: Fn[], site: CallSite, span: Span): void {
    const contractOf = ({ owner }: Fn): Trait | undefined => (owner?.kind === "trait" ? owner.trait : undefined);
    const own = contractOf(fn);
    const rival = found.find((one) => one !== fn && contractOf(one) !== own && this.isApplicable(one, site, []));
    const other = rival && contractOf(rival);
    if (!own || !other) return;
    fail("E2001", span, `\`${site.name}\` is in both contracts \`${own.name}\` and \`${other.name}\`: say whose function you mean, as in \`${own.name}.${site.name} value\``);
  }

  methodsNamed(type: Type, name: string): Fn[] | undefined {
    // The bytes of a text are `to_buf`: whoever writes `text.to_bytes` means these, and not a text with its length in front.
    if (name === "to_bytes" && isAdt(type, "str") && !this.module.isStd) return undefined;
    const own = this.solver.methodsOf(type, name).flatMap(({ fn }) => (fn.hasSelf ? [fn] : []));
    const isLate = !this.module.isStd && own.every((fn) => fn.markers.has("late"));
    if (own.length > 0 && !isLate) return own;
    const traits = this.solver.traitMethods(type, name);
    if (own.length > 0) {
      const theirs = traits.filter((fn) => !fn.module.isStd);
      return theirs.length > 0 ? theirs : own;
    }
    return traits.length > 0 ? traits : undefined;
  }

  // In a source file the inside of the standard library, `xs._reserve`, does not exist.
  expectOpen(type: Type, name: string, span: Span): void {
    if (!name.startsWith("_") || this.module.isStd) return;
    if (this.methodsNamed(type, name)?.some((fn) => fn.module.isStd)) {
      fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\``);
    }
  }

  // A method that is called so in other languages.
  private habitOf(type: Type, name: string, names: string[]): string | undefined {
    const own = ownMethod(name, names);
    if (own) return `here it is \`${own}\``;
    const kind = type.kind === "adt" ? (type.def.lang ?? "") : type.kind;
    const added = ownMethod(name, addedMethods[kind]?.names ?? []);
    if (added) return `here it is \`${added}\` from ${addedMethods[kind]?.module}`;
    // Vectors.
    if (distances.has(name) && names.includes("normalize")) return "the distance is how long the difference is: `(b - a).length`";
    return methodAdvice(name, kind);
  }

  // Whether the value in an option or a result has this method: then it is only not opened yet.
  private isInside(type: Type, name: string): boolean {
    const inner = type.kind === "adt" && (isOption(type) || isResult(type)) ? derefType(type.args[0] ?? errorType) : undefined;
    if (!inner || !(inner.kind === "adt" || inner.kind === "int" || inner.kind === "float" || inner.kind === "bool")) return true;
    const fields = inner.kind === "adt" && inner.def.kind === "struct" ? (inner.def.variants[0]?.fields ?? []) : [];
    const names = [...this.solver.methodNames(inner), ...fields.map((field) => field.name)];
    const isAdded = moduleOf(inner.kind === "adt" ? (inner.def.lang ?? "") : inner.kind, name) !== undefined || (isNumber(inner) && isOfMath(name));
    return names.includes(name) || isAdded || this.habitOf(inner, name, names) !== undefined;
  }

  // The contract that a type parameter would need for this operation.
  private contractWith(name: string): string | undefined {
    const known = [...this.program.names.offered(this.module), ...this.module.scope];
    return known.find(([, def]) => def.kind === "trait" && def.trait.methods.has(name))?.[0];
  }

  private failNoMethod(receiver: Hir, name: string, span: Span): never {
    const type = derefType(receiver.type);
    if (this.isInside(type, name)) this.rejectWrapped(receiver, `\`${name}\` needs the value itself`);
    const contract = type.kind === "param" ? this.contractWith(name) : undefined;
    if (contract) fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: the bound <${showType(type)}:${contract}> provides it`);
    const fields = type.kind === "adt" && type.def.kind === "struct" ? (type.def.variants[0]?.fields ?? []) : [];
    const added = moduleOf(type.kind === "adt" ? (type.def.lang ?? "") : type.kind, name);
    if (added) fail("E2001", span, `type \`${showType(type)}\` gets \`${name}\` from the module ${added}: add \`use ${added}\``);
    const names = [...this.solver.methodNames(type), ...fields.map((field) => field.name)];
    // The library has it for numbers alone, and `T` may be anything.
    if (type.kind === "param" && names.includes(name)) {
      fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: it may be any type, and only some of them have \`${name}\`: name the type itself in the parameter`);
    }
    if (isNumber(type) && isOfMath(name)) fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: it is a function of std/math, \`math.${name} x\``);
    // `fn show deck(int)` in a file with `use deck`.
    const hidden = receiver.kind === "local" ? this.module.scope.get(receiver.local.name) : undefined;
    if (hidden?.kind === "module" && receiver.kind === "local" && hidden.module.scope.get(name)?.isPub) {
      const { local } = receiver;
      fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: \`${local.name}\` is the variable from line ${local.span.line} here and hides the module \`${local.name}\`, so give it another name`);
    }
    const value = receiver.kind === "local" ? receiver.local.name : "x";
    if (name === "to_json" || name === "to_synx") fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: this function goes first, \`${name} ${value}\``);
    const noBytes = name === "to_bytes" ? whyNoBytes(type) : undefined;
    if (noBytes) fail("E2101", span, noBytes);
    if (name === "save") fail("E2001", span, `type \`${showType(type)}\` has no \`save\`: this function goes first, \`save "…" ${value}\``);
    const plain = this.module.scope.get(name);
    if (type.kind === "adt" && plain?.kind === "fn" && plain.fns.some(({ params: [first] }) => first && derefType(first.type) === type)) {
      fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: it is an ordinary function, \`${name} ${value}\`; what goes after the value stands in \`impl\``);
    }
    const habit = this.habitOf(type, name, names);
    if (habit) fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`: ${habit}`);
    const near = closestName(name, names);
    const seen = type.kind === "adt" && !seesInside(this.module, type.def.module) ? fields.filter((field) => field.isPub) : fields;
    const known = seen.length > 0 && seen.length <= manyFields ? `; fields: ${seen.map((field) => field.name).join(", ")}` : "";
    // `ages.anna` for `ages."anna"`.
    const isKey = isAdt(type, "map") && type.kind === "adt" && type.args[0] !== undefined && isAdt(type.args[0], "str");
    const other = isKey ? `; a value is looked up by key with quotes: \`."${name}"\`` : known;
    fail("E2001", span, `type \`${showType(type)}\` has no \`${name}\`${near ? `; did you mean \`${near}\`?` : other}`);
  }
}

// More of them than this are easier to look up than to read in a message.
const manyFields = 10;

// The parameters that `<…>` after the name of the function stands for; those of a contract may be named as well.
function namedParams(fn: Fn, explicit: Type[]): TypeParam[] | undefined {
  const inTrait = fn.owner?.kind === "trait" ? fn.owner.trait.params.length : 0;
  const count = explicit.length === fn.ownParams ? fn.ownParams : fn.ownParams + inTrait;
  return explicit.length === count ? fn.typeParams.slice(fn.typeParams.length - count) : undefined;
}

function isOpenType(type: Type): boolean {
  return type.kind === "error";
}

