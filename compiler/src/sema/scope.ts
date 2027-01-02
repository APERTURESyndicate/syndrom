import { DiagError, type Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { isOfNumber, isOfText } from "../habits.ts";
import { closestName, isAddedBy } from "./closest-name.ts";
import type { Const, Def, Module } from "./defs.ts";
import { sizePlace, Sizes, typePlace } from "./sizes.ts";
import type { Solver } from "./solve.ts";
import {
  adtOf,
  arrayOf,
  boolType,
  countOf,
  dynOf,
  errorType,
  floatOf,
  fnOf,
  intOf,
  neverType,
  paramOf,
  ptrOf,
  refOf,
  substitute,
  substOf,
  tupleOf,
  unitType,
  type TraitRef,
  type Type,
  type TypeParam,
} from "./types.ts";

export const basicTypes: ReadonlyMap<string, Type> = new Map<string, Type>([
  ["int", intOf(64, true)],
  ["float", floatOf(64)],
  ["bool", boolType],
  ["unit", unitType],
  ["f32", floatOf(32)],
  ["f64", floatOf(64)],
  ...([8, 16, 32, 64] as const).flatMap((bits): [string, Type][] => [
    [`i${bits}`, intOf(bits, true)],
    [`u${bits}`, intOf(bits, false)],
  ]),
]);
// In the rules of a game.
export const noFloats = (name: string): string => `rules have no \`${name}\`: it may come out differently on another machine. Write \`Fx\`, an exact number with a fraction, or \`decimal\` for money`;
const builtTypes = ["array", "tuple", "func", "ptr", "dyn"];
// What people coming from other languages write.
const otherNames: Record<string, string> = {
  string: "str",
  String: "str",
  integer: "int",
  double: "float",
  boolean: "bool",
  void: "unit",
  vec: "list",
  Vec: "list",
  dict: "map",
  usize: "int",
  char: "str",
  generator: "gen",
  Generator: "gen",
  iterator: "gen",
  Iterator: "gen",
};

// Where a type is read: its module and the type parameters in force.
export type TypeScope = { module: Module; params: Map<string, TypeParam>; self?: Type };

// Raw memory: in a module without `!unsafe` these words belong to the program.
const unsafeNames = new Set(["alloc", "free", "ptr_read", "ptr_write"]);

export const needsUnsafe = (module: Module, name: string): boolean => unsafeNames.has(name) && !module.allowsUnsafe && !module.isStd;

// Whether a file may write a name of the prelude: what starts with "_" is the inside of the standard library.
const isOffered = (module: Module, name: string): boolean => module.isStd || !(name.startsWith("_") || needsUnsafe(module, name));

export class Names {
  readonly sizes = new Sizes();

  constructor(
    readonly prelude: Map<string, Def>,
    readonly solver: Solver,
    private readonly readSize: (value: Const) => bigint,
  ) {}

  find(module: Module, name: string): Def | undefined {
    const def = module.scope.get(name) ?? (isOffered(module, name) ? this.prelude.get(name) : undefined);
    if (def?.kind === "module") def.isUsed = true;
    return def ?? this.findShared(module, name);
  }

  private findShared({ shared }: Module, name: string): Def | undefined {
    const def = shared?.names.get(name);
    if (def && shared?.use) shared.use.isUsed = true;
    return def;
  }

  // The declaration that `a.b` names inside another module.
  // `math.vec2` for `vec2`: what a connected module has is named together with it.
  elsewhere(module: Module, name: string, kind?: Def["kind"]): string | undefined {
    for (const [known, def] of module.scope) {
      const own = def.kind === "module" && !name.startsWith("_") ? def.module.scope.get(name) : undefined;
      if (own?.isPub && (!kind || own.kind === kind)) return `${known}.${name}`;
    }
    return undefined;
  }

  member(module: Module, name: ast.Ident, from: Module): Def {
    // What starts with "_" is the inside of the standard library.
    const isInside = (text: string): boolean => module.isStd && !from.isStd && text.startsWith("_");
    const def = isInside(name.name) ? undefined : module.scope.get(name.name);
    // What is wrong with the file is said already.
    if (module.data?.state === "broken") throw new DiagError([]);
    if (module.data?.state === "waiting") {
      fail("E6001", name.span, `\`${name.name}\` from ${module.path} is needed before the file is read: write the number itself in type bounds for now`);
    }
    if (!def || (def.kind === "module" && !module.data)) {
      const isOfCore = (module.path === "std/math" && isOfNumber(name.name)) || (module.path === "std/text" && isOfText(name.name));
      if (isAddedBy(module.path, name.name) || isOfCore) fail("E2001", name.span, `\`${name.name}\` is a method and goes after the value: \`x.${name.name}\``);
      const near = closestName(name.name, [...module.scope.keys()].filter((known) => !isInside(known)));
      if (!near && !module.isStd && module.writtenFor) fail("E2001", name.span, `\`before\` has only the functions \`:export\` of this file, and \`${name.name}\` is not one of them: declare it under \`extern host "before"\` and call it \`${name.name}\``);
      fail("E2001", name.span, `the module ${module.path} has no \`${name.name}\`${near ? `; did you mean \`${near}\`?` : module.isStd ? `; \`synd doc ${module.path}\` shows what it has` : ""}`);
    }
    if (!def.isPub && module !== from && !(module.isStd && from.isStd)) {
      fail("E2001", name.span, `\`${name.name}\` is private to the module ${module.path}: open it with the \`:pub\` marker`);
    }
    return def;
  }

  type(expr: ast.TypeExpr, scope: TypeScope): Type {
    if (expr.kind === "ref") return refOf(this.type(expr.to, scope), expr.isMut);
    if (expr.kind === "tuple") return tupleOf(expr.items.map((item) => this.type(item, scope)));
    const [first, ...rest] = expr.path;
    if (!first) return errorType;
    if (rest.length === 0) {
      const basic = basicTypes.get(first.name);
      if (basic) {
        this.expectArgs(expr, 0);
        if (basic.kind === "float" && scope.module.isRules) fail("E2101", expr.span, noFloats(first.name));
        return basic;
      }
      if (first.name === "Self" && scope.self) return scope.self;
      if (first.name === "never" && scope.module.isStd) return neverType;
      const param = scope.params.get(first.name);
      if (param) {
        this.sizes.link(typePlace, paramOf(param), "", expr.span);
        return paramOf(param);
      }
      if (builtTypes.includes(first.name)) return this.builtType(first.name, expr, scope);
    }
    const def = this.typeDef(expr.path, scope.module);
    if (def?.kind === "adt") {
      const { adt } = def;
      // `result<int>`: the error is almost always the one of the library.
      const own = adt.lang === "result" && expr.args.length === 1 ? this.prelude.get("Error") : undefined;
      if (!own) this.expectArgs(expr, adt.params.length);
      const args = this.typeArgs(expr, adt.params, scope);
      if (own?.kind === "adt") args.push(adtOf(own.adt, []));
      return adtOf(adt, args);
    }
    if (def?.kind === "alias") {
      this.expectArgs(expr, def.params.length);
      return substitute(def.type, substOf(def.params, this.typeArgs(expr, def.params, scope)));
    }
    const name = expr.path.map((part) => part.name).join(".");
    if (def?.kind === "trait") {
      fail("E2101", expr.span, `\`${name}\` is a contract, not a type: write \`dyn<${name}>\` or a parameter \`<T:${name}>\``);
    }
    const other = otherNames[name];
    const known = [...basicTypes.keys(), ...builtTypes, ...this.typeNames(scope.module)];
    const near = other ?? this.elsewhere(scope.module, name) ?? closestName(name, known);
    fail("E2001", expr.span, `unknown type \`${name}\`${near ? `; did you mean \`${near}\`?` : ""}`);
  }

  traitRef(expr: ast.TypeExpr, scope: TypeScope): TraitRef {
    const name = source(expr);
    const def = expr.kind === "name" ? this.pathDef(expr.path, scope.module) : undefined;
    if (def?.kind !== "trait" || expr.kind !== "name") fail("E2001", expr.span, `unknown contract \`${name}\``);
    this.expectArgs(expr, def.trait.params.length, "a contract");
    return { trait: def.trait, args: this.typeArgs(expr, def.trait.params, scope) };
  }

  // The names of the prelude that a file may write.
  offered(module: Module): [string, Def][] {
    return [...this.prelude].filter(([name]) => isOffered(module, name));
  }

  private typeNames(module: Module): string[] {
    const all = [...module.scope.entries(), ...this.offered(module), ...(module.shared?.names ?? [])];
    return all.filter(([, def]) => def.kind === "adt" || def.kind === "alias").map(([name]) => name);
  }

  // A function of the module does not hide a type of the library with the same name.
  private typeDef(path: ast.Ident[], from: Module): Def | undefined {
    const def = this.pathDef(path, from);
    const [first] = path;
    if (def && ["adt", "alias", "trait"].includes(def.kind)) return def;
    const isHidden = first?.name.startsWith("_") && !from.isStd;
    return path.length === 1 && first && !isHidden ? (this.prelude.get(first.name) ?? def) : def;
  }

  private pathDef(path: ast.Ident[], from: Module): Def | undefined {
    const [first, ...rest] = path;
    let def = first && this.find(from, first.name);
    for (const part of rest) {
      if (def?.kind !== "module") return undefined;
      def = this.member(def.module, part, from);
    }
    return def;
  }

  private typeArgs(expr: ast.TypeExpr & { kind: "name" }, params: TypeParam[], scope: TypeScope): Type[] {
    const args = expr.args.map((arg) => this.typeArg(arg, scope));
    for (const [at, arg] of expr.args.entries()) {
      const param = params[at];
      if (param) this.sizes.link(param, args[at], source(expr), spanOf(arg));
    }
    return args;
  }

  // `N` alone may be a type and may be a number: whoever asks knows what it has to be.
  typeArg(arg: ast.TypeArg, scope: TypeScope): Type {
    if (arg.kind === "value") return countOf(arg.value);
    if (arg.type.kind === "name" && arg.type.args.length === 0) {
      const param = scope.params.get(source(arg.type));
      if (param) return paramOf(param);
      const def = this.pathDef(arg.type.path, scope.module);
      if (def?.kind === "const") return countOf(this.readSize(def.const));
    }
    return this.type(arg.type, scope);
  }

  private builtType(name: string, expr: ast.TypeExpr & { kind: "name" }, scope: TypeScope): Type {
    if (name === "dyn") {
      this.expectArgs(expr, 1);
      const [arg] = expr.args;
      if (arg?.kind !== "type") fail("E2101", expr.span, "`dyn<…>` expects a contract");
      const contract = this.traitRef(arg.type, scope);
      const { lang, name: title } = contract.trait;
      if (lang === "json" || lang === "synx") fail("E2101", arg.type.span, `\`${title}\` has no functions of its own, so it is only a bound: \`<T:${title}>\``);
      return dynOf(contract);
    }
    const args = expr.args.map((arg) => this.typeArg(arg, scope));
    for (const [at, arg] of expr.args.entries()) {
      const isSize = name === "array" && at === 1;
      if (!isSize || args[at]?.kind === "param") this.sizes.link(isSize ? sizePlace : typePlace, args[at], "", spanOf(arg));
    }
    if (name === "tuple") return tupleOf(args);
    if (name === "func") {
      const ret = args.at(-1);
      if (!ret) fail("E2101", expr.span, "`func<…>` lists the parameter types and the result last: func<int, bool>");
      return fnOf(args.slice(0, -1), ret);
    }
    this.expectArgs(expr, name === "array" ? 2 : 1);
    const [item = errorType, size] = args;
    if (name === "ptr") return ptrOf(item);
    if (size?.kind !== "count" && size?.kind !== "param") {
      fail("E2101", expr.span, "the size of an array is an integer: array<int, 3>");
    }
    return arrayOf(item, size);
  }

  private expectArgs(expr: ast.TypeExpr & { kind: "name" }, count: number, what = "a type"): void {
    if (expr.args.length === count) return;
    const name = expr.path.at(-1)?.name ?? "";
    const samples: Record<string, string> = { array: "array<int, 3>", map: "map<str, int>", result: "result<int>" };
    const sample = samples[name] ?? (count === 1 ? `${name}<int>` : "");
    const wants = count === 0 ? "takes no parameters" : `the number of parameters expected is ${name === "result" ? "1 or 2" : count}, not ${expr.args.length}${sample && `, for example ${sample}`}`;
    fail("E2101", expr.span, `${what} \`${name}\` ${wants}`);
  }
}

const spanOf = (arg: ast.TypeArg): Span => (arg.kind === "value" ? arg.span : arg.type.span);

function source(expr: ast.TypeExpr): string {
  return expr.kind === "name" ? expr.path.map((part) => part.name).join(".") : expr.kind;
}

export function describeDef(def: Def, name: string): string {
  const kinds = { fn: "function", adt: "a type", alias: "a type", trait: "a contract", const: "a constant", module: "a module", default: "the value", closed: "the value" };
  return `${kinds[def.kind]} \`${name}\``;
}

export function samePlace(a: Span, b: Span): boolean {
  return a.file === b.file && a.line === b.line && a.col === b.col;
}
