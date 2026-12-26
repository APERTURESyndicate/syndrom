import { DiagError, type Diag, type Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { lexFile } from "../lex/lexer.ts";
import { walk } from "../lint/walk.ts";
import type { Messages } from "../locales/embed.ts";
import { ownSigns, parseProgram } from "../parse/parser.ts";
import { nearHint } from "./closest-name.ts";
import {
  isImplied,
  type Adt,
  type Const,
  type Def,
  type FieldDef,
  type Fn,
  type Impl,
  type Module,
  type ParamDef,
  type Passing,
  type Trait,
} from "./defs.ts";
import type { Shader } from "../shader/program.ts";
import { derive } from "./derive.ts";
import type { Hir } from "./hir.ts";
import { basicTypes, describeDef, Names, type TypeScope } from "./scope.ts";
import { Solver } from "./solve.ts";
import {
  adtOf,
  errorType,
  hasPart,
  intType,
  neverType,
  isAdt,
  isGeneric,
  isNumber,
  isWithin,
  paramOf,
  refOf,
  showLimit,
  showTrait,
  showType,
  substitute,
  substOf,
  unitType,
  type Limit,
  type TraitRef,
  type Type,
  type TypeParam,
} from "./types.ts";

const fnMarkers = new Set("pub safe async comptime hot profile export repr_c fastmath shader compute".split(" "));
// `:cut` — cancelling a task may end the function in the middle of a call.
const stdFnMarkers = new Set(["track", "inline", "cold", "cut", "slot", "lasting", "unsafe"]);
const typeMarkers = new Set("pub synx json copy debug repr_c packed align allow_extra".split(" "));
// `:racy`: others may change such a value while somebody looks at it.
const stdTypeMarkers = new Set([...typeMarkers, "racy"]);
const derivedMarkers = ["json", "synx"];
const sharedOfMath = ["vec2", "vec3", "vec4", "mat4", "color", "color_linear"];
const namesOf = (all: (readonly [string, Def | undefined])[]): Map<string, Def> => new Map(all.flatMap(([name, def]) => (def ? [[name, def] as const] : [])));
const fieldMarkers = new Set("pub const required secret strict clamp wrap".split(" "));
const paramMarkers = new Set("ref mut own strict clamp wrap".split(" "));
// `:take` is `:own` that a call does not repeat: the name of the function says it, as in `drop x`.
const stdParamMarkers = new Set(["take"]);
// So many values a tuple may have to be shown: std/core/_show.synd.
const mostShown = 6;
// So deep a type may stand inside itself with other parameters: `option<option<…>>`.
const mostNested = 8;

const itemMarkers =
  "pub safe async comptime hot profile export repr_c fastmath shader compute synx json copy debug packed align allow_extra const required secret strict clamp wrap ref mut own".split(" ");

// Evaluates a constant expression of a limit or an array size.
export type ConstReader = (expr: ast.Expr, type: Type, module: Module) => bigint | number;

// Types are shared between programs by the numbers in them, so a number is never given twice.
let nextId = 1;

export type ProfilePlace = { name: string; isFn: boolean; span: Span };

export class Program {
  readonly solver = new Solver();
  readonly prelude = new Map<string, Def>();
  readonly names = new Names(this.prelude, this.solver, (value) => this.readSize(value));
  readonly diags: Diag[] = [];
  // How many times something was given up, also silently: its cause has been told before.
  failures = 0;
  // The first statement that was given up without a message; there has to be another mistake that explains it.
  silent?: DiagError;
  readonly warnings: Diag[] = [];
  // Those in the standard library: they are for its authors only.
  readonly stdWarnings: Diag[] = [];
  readonly unit = unitType;
  // Default values that are being checked right now, and those with a mistake, which has been reported.
  readonly defaults = new Map<ast.Expr, "busy" | "failed">();
  readonly fns: Fn[] = [];
  readonly adts: Adt[] = [];
  private readonly langTypes = new Map<string, Adt>();
  // Types that contain themselves.
  private readonly endless: Adt[] = [];

  // A program without tasks has no scheduler and pays nothing for one.
  readonly hasTasks: boolean;
  // Whether `exit` lets the functions in progress release what they have. The versions of a function `:hot` come from
  // outside and cannot take part in that.
  readonly canQuit: boolean;
  // Whether a trap under `_guarded` ends only what runs there: in a program with a server.
  readonly hasGuard: boolean;
  // Some implementation lacks a function, which is reported already: nothing of the program can be computed while building.
  hasGaps = false;

  // What `i18n.t` may name.
  messages: Messages = { catalogs: [], numbers: new Map() };
  // The blocks `profile` and the functions `:profile`, in the order of their counters.
  readonly profilePlaces: ProfilePlace[] = [];
  // For `synd test --coverage`: the lines that have a probe, and the number of each.
  isCovered = false;
  readonly coverPlaces: { file: string; line: number }[] = [];
  readonly coverNumbers = new Map<string, number>();

  // The program for the card that `fn:shader` makes; `span` is where it is asked for.
  shaderOf: (fn: Fn, span: Span) => Shader = () => {
    throw new Error("Program: no maker of shaders");
  };

  // Computes an expression while the program is being built.
  evaluate: (hir: Hir, module: Module) => Hir = () => {
    throw new Error("Program: nothing to compute with");
  };

  constructor(
    // The entry module comes last, after everything it uses.
    readonly modules: Module[],
    private readonly readConst: ConstReader,
    // `synd profile`: only then the program has probes in it.
    readonly isProfiled = false,
    // `--hot`: the next version of a function may want tasks even if this one does not.
    isHot = false,
    // A build without --release: a trap says which calls have led to it.
    readonly isTraced = false,
    // `--debug`: the program tells a debugger where its lines and its variables are.
    readonly isDebug = false,
  ) {
    this.hasTasks = isHot || modules.some((module) => module.usesTasks);
    this.canQuit = !isHot && modules.some((module) => module.usesExit);
    this.hasGuard = !isHot && this.hasTasks && modules.some((module) => module.path === "std/net") && modules.some((module) => module.usesServer);
    const each = (step: (module: Module) => void): void => modules.forEach(step);
    each((module) => this.declare(module));
    this.shareNames();
    each((module) => this.readTypes(module));
    each((module) => this.readTraits(module));
    this.cutEndless();
    each((module) => this.readImpls(module));
    this.checkOverlaps();
    each((module) => this.readFns(module));
    each((module) => this.attempt(() => this.derive(module)));
    this.checkMethods();
  }

  // `vec2`, `color`, `Texture` and `Buffer` belong to the picture as much as `gpu.clear`: `use std/gpu` brings them all.
  // A picture in memory is painted with a color too, so `use std/image` brings `color`.
  private shareNames(): void {
    const scopeOf = (path: string): Map<string, Def> | undefined => this.modules.find((module) => module.isStd && module.path === path)?.scope;
    const [gpu, math] = [scopeOf("std/gpu"), scopeOf("std/math")];
    if (!math) return;
    if (gpu) {
      const all = [...sharedOfMath.map((name) => [name, math.get(name)] as const), ...["Texture", "Buffer"].map((name) => [name, gpu.get(name)] as const)];
      this.share("std/gpu", namesOf(all), [gpu, scopeOf("std/_shader")]);
    }
    this.share("std/image", namesOf([["color", math.get("color")]]), []);
  }

  // Gives `names` to the modules in `own` and to every file that takes `path` and has not got more from another one.
  private share(path: string, names: Map<string, Def>, own: (Map<string, Def> | undefined)[]): void {
    for (const module of this.modules) {
      const use = [...module.scope.values()].find((def) => def.kind === "module" && def.module.path === path);
      if (own.includes(module.scope)) module.shared = { names };
      else if (use?.kind === "module" && !module.shared) module.shared = { names, use };
    }
  }

  // Writes the code of `:json` and `:synx` and of what `print` shows, and reads it like one more file of the library.
  private derive(module: Module): void {
    // `conn query<PlayerRow>:safe …` reads rows into a structure that has no markers.
    const isRow = (adt: Adt): boolean => adt.kind === "struct" && !adt.markers.has("json") && !adt.markers.has("synx") && this.modules.some(({ rows }) => rows?.has(adt.name));
    const own = module.isStd ? [] : this.adts.filter((adt) => adt.module === module);
    if (own.length === 0) return;
    // Which parameters are numbers has to be known now.
    this.names.sizes.wrong();
    const hasZero = ({ type, limit }: FieldDef): boolean => {
      const isIn = !limit || (!limit.values && !(Number(limit.min ?? 0) > 0) && !(Number(limit.max ?? 0) < 0));
      return isIn && this.solver.hasZero(type);
    };
    const hasDisplay = (adt: Adt): boolean => this.solver.has(adtOf(adt, adt.params.map(paramOf)), "display");
    const hasOwn = (adt: Adt, name: string): boolean => this.solver.methodsOf(adtOf(adt, adt.params.map(paramOf)), name).length > 0;
    const { text, scope } = derive(own, { hasZero, hasDisplay, isRow, hasOwn, wayOf: (type) => this.wayOf(type) });
    const file = `<${module.path}: marker code>`;
    const { tokens, inspects } = lexFile(file, text);
    const made: Module = { path: file, file, isStd: true, ast: parseProgram(file, tokens, inspects), scope, allowsUnsafe: true, usesTasks: false, usesExit: false, writtenFor: module };
    this.declare(made);
    this.readImpls(made);
    this.readFns(made);
    for (const adt of own) for (const name of derivedMarkers) if (adt.markers.has(name)) this.checkParts(adt, name);
    for (const adt of own) if (isRow(adt)) this.checkRow(adt);
  }

  // How `print` shows a value that lies in another one. The types of the program get their code right now, so in the
  // types of the library a number stands in for what they hold.
  private wayOf(type: Type): "_show" | "fmt" | undefined {
    const canShow = (part: Type): boolean => part.kind === "count" || this.wayOf(part) === "_show";
    switch (type.kind) {
      case "ref":
        return this.wayOf(type.to);
      case "tuple":
        return type.items.length <= mostShown && type.items.every(canShow) ? "_show" : undefined;
      case "array":
        return canShow(type.item) ? "_show" : undefined;
      case "adt": {
        if (!type.args.every(canShow)) return undefined;
        if (!type.def.module.isStd) return "_show";
        const plain = adtOf(type.def, type.args.map((arg) => (arg.kind === "count" ? arg : intType)));
        return this.solver.has(plain, "_show") ? "_show" : this.solver.has(type, "display") ? "fmt" : undefined;
      }
      default:
        return ["int", "float", "bool", "param", "error"].includes(type.kind) ? "_show" : undefined;
    }
  }

  private checkRow(adt: Adt): void {
    for (const { name, type, span } of adt.variants.flatMap(({ fields }) => fields)) {
      if (type.kind === "error" || isGeneric(type) || this.solver.has(type, "_data")) continue;
      this.attempt(() => fail("E2101", span, `field \`${name}\`: a value of type \`${showType(type)}\` cannot be read from a database column`));
    }
  }

  // Every part of the type has to go into the same format.
  private checkParts(adt: Adt, marker: string): void {
    const title = marker.toUpperCase();
    for (const field of adt.variants.flatMap(({ fields }) => fields)) {
      this.attempt(() => {
        const isPlain = (type: Type): boolean => type.kind === "adt" && !type.def.module.isStd && !type.def.markers.has(marker);
        const what = `the field \`${field.name}\``;
        if (hasPart(field.type, isPlain)) {
          fail("E2101", field.span, `${what}: type \`${showType(field.type)}\` cannot be turned into ${title}, mark it too with \`:${marker}\``);
        }
        if (field.type.kind === "error" || isGeneric(field.type) || this.solver.has(field.type, "_data")) return;
        fail("E2101", field.span, `${what}: a value of type \`${showType(field.type)}\` cannot be written to ${title}`);
      });
    }
  }

  newId(): number {
    return nextId++;
  }

  attempt<T>(run: () => T): T | undefined {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      this.failures++;
      if (error.diags.length === 0) this.silent ??= error;
      this.diags.push(...error.diags);
      return undefined;
    }
  }

  // `array<int, SIZE>`.
  private readSize({ name, module, span }: Const): bigint {
    const size = this.readConst({ kind: "name", name, span }, intType, module);
    if (typeof size !== "bigint" || size < 0n) fail("E2101", span, `the size of the array ${name} is an integer from zero`);
    return size;
  }

  langType(lang: string, ...args: Type[]): Type {
    const adt = this.langTypes.get(lang);
    if (!adt) throw new Error(`Program: no type ${lang} in the standard library`);
    return adtOf(adt, args);
  }

  langFn(name: string): Fn {
    const def = this.prelude.get(name);
    const fn = def?.kind === "fn" ? def.fns[0] : undefined;
    if (!fn) throw new Error(`Program: no function ${name} in the prelude`);
    return fn;
  }

  // A function hidden in a module that the loader has taken in because the program needs it.
  stdFn(path: string, name: string): Fn {
    const def = this.modules.find((module) => module.isStd && module.path === path)?.scope.get(name);
    const fn = def?.kind === "fn" ? def.fns[0] : undefined;
    if (!fn) throw new Error(`Program: no function ${name} in ${path}`);
    return fn;
  }

  private isPrelude(module: Module): boolean {
    return module.path.startsWith("std/core/");
  }

  private put(module: Module, name: ast.Ident, def: Def): void {
    if (basicTypes.has(name.name) && def.kind !== "fn" && def.kind !== "const") {
      fail("E2001", name.span, `the name \`${name.name}\` is taken by a built-in type`);
    }
    const known = module.scope.get(name.name);
    if (known?.kind === "fn" && def.kind === "fn" && module.isStd) {
      known.fns.push(...def.fns);
      return;
    }
    if (known && !isImplied(known)) {
      const place = known.span.line > 0 ? ` (line ${known.span.line})` : "";
      fail("E2001", name.span, `the name \`${name.name}\` is already taken: ${describeDef(known, name.name)}${place}`);
    }
    // `load_synx path` and `load_synx<T> path` stand in different files of the core and are still one name.
    const shared = this.isPrelude(module) && def.isPub && !name.name.startsWith("_") ? this.prelude.get(name.name) : undefined;
    if (shared?.kind === "fn" && def.kind === "fn") {
      module.scope.set(name.name, shared);
      return;
    }
    module.scope.set(name.name, def);
    if (this.isPrelude(module) && def.isPub) this.prelude.set(name.name, def);
  }

  private newParams(generics: ast.GenericParam[]): Map<string, TypeParam> {
    const params = new Map<string, TypeParam>();
    for (const { name } of generics) {
      if (params.has(name.name)) fail("E2001", name.span, `type parameter \`${name.name}\` is repeated`);
      params.set(name.name, { id: this.newId(), name: name.name, bounds: [] });
    }
    return params;
  }

  private readBounds(generics: ast.GenericParam[], scope: TypeScope): void {
    for (const { name, bounds } of generics) {
      const param = scope.params.get(name.name);
      if (param) param.bounds = bounds.flatMap((bound) => this.wholeBound(this.names.traitRef(bound, scope)));
      if (param && bounds.length > 0) param.role = "type";
    }
  }

  // `T:Json` asks for the marker and for the code that it makes.
  private wholeBound(bound: TraitRef): TraitRef[] {
    const { lang } = bound.trait;
    if (lang !== "json" && lang !== "synx") return [bound];
    return [`_${lang}`, "_data"].map((name) => ({ trait: this.solver.trait(name), args: [] }));
  }

  private checkMarkers(markers: ast.Marker[], allowed: Set<string>, what: string, extra?: Set<string>): Set<string> {
    const names = new Set<string>();
    for (const marker of markers) {
      if (!allowed.has(marker.name) && !extra?.has(marker.name)) {
        fail("E1101", marker.span, `${what} has no \`:${marker.name}\` marker${nearHint(marker.name, itemMarkers.filter((one) => allowed.has(one)), ":")}`);
      }
      names.add(marker.name);
    }
    const modes = ["strict", "clamp", "wrap"].filter((mode) => names.has(mode));
    if (modes.length > 1) fail("E1101", markers[0]?.span ?? noSpan, `the markers \`:${modes.join(" and :")}\` conflict`);
    return names;
  }

  // The first pass: every name exists before any signature is read.
  private declare(module: Module): void {
    const isStd = module.isStd;
    for (const item of module.ast.items) {
      this.attempt(() => {
        // Inside the standard library `_name` is shared between its files without `:pub`.
        const isShared = isStd && "name" in item && item.name.name.startsWith("_");
        const isPub = isShared || ("markers" in item && item.markers.some((marker) => marker.name === "pub"));
        if (item.kind === "fn") this.put(module, item.name, { kind: "fn", fns: [], span: item.name.span, isPub });
        else if (item.kind === "extern") {
          for (const head of item.fns) {
            const isOpen = (isStd && head.name.name.startsWith("_")) || head.markers.some((marker) => marker.name === "pub");
            this.put(module, head.name, { kind: "fn", fns: [], span: head.name.span, isPub: isOpen });
          }
        } else if (item.kind === "struct" || item.kind === "enum") {
          // `task` is a word of the language, which no declaration can take for a name.
          const isTask = isStd && item.name.name === "_Job";
          const adt: Adt = {
            id: this.newId(),
            name: isTask ? "task" : item.name.name,
            kind: item.kind,
            module,
            params: [...this.newParams(item.generics).values()],
            variants: [],
            // A type with a wrong marker is still there: its uses have nothing to answer for.
            markers: this.attempt(() => this.checkMarkers(item.markers, isStd ? stdTypeMarkers : typeMarkers, "a type")) ?? new Set(),
            ...(isStd && { lang: isTask ? "task" : item.name.name.toLowerCase() }),
            span: item.name.span,
          };
          const align = this.attempt(() => readAlign(item.markers));
          const packed = item.kind === "enum" ? item.markers.find((marker) => marker.name === "packed") : undefined;
          if (packed) this.attempt(() => fail("E1101", packed.span, "only a struct has the `:packed` marker"));
          if (align) adt.align = align;
          this.put(module, item.name, { kind: "adt", adt, span: item.name.span, isPub });
          if (isTask) this.prelude.set("task", { kind: "adt", adt, span: item.name.span, isPub });
          this.adts.push(adt);
          // The core comes first: a type of the same name in another module of the library does not take its place.
          if (adt.lang && !this.langTypes.has(adt.lang)) this.langTypes.set(adt.lang, adt);
        } else if (item.kind === "trait") {
          const { name } = item;
          const params = this.newParams(item.generics);
          const trait: Trait = {
            id: this.newId(),
            name: name.name,
            module,
            self: { id: this.newId(), name: "Self", bounds: [] },
            params: [...params.values()],
            methods: new Map(),
            ...(isStd && { lang: name.name.toLowerCase() }),
            span: name.span,
          };
          trait.self.bounds.push({ trait, args: trait.params.map(paramOf) });
          this.solver.addTrait(trait);
          this.put(module, name, { kind: "trait", trait, span: name.span, isPub });
        }
      });
    }
    const calls = (decl: ast.Stmt): boolean => {
      const known = decl.kind === "line" ? (module.scope.get(decl.head.name) ?? this.prelude.get(decl.head.name)) : undefined;
      return known?.kind === "fn" || (known?.kind === "module" && !isImplied(known));
    };
    // A small program needs neither `main` nor `!script`: its lines run from the first to the last.
    const { ast: tree } = module;
    if (module === this.modules.at(-1) && !tree.isScript && !tree.mainSpan && (tree.loose || tree.consts.some(calls))) {
      module.ast = { ...tree, isScript: true, main: tree.consts, consts: [] };
    }
    const consts = module.ast.isScript ? module.ast.main.filter(isConstDecl) : module.ast.consts;
    for (const decl of consts) {
      this.attempt(() => {
        const name = decl.kind === "decl" ? decl.name : decl.kind === "line" ? decl.head : undefined;
        if (!name) return;
        if (calls(decl)) {
          const isIdle = !module.ast.mainSpan;
          fail("E1101", decl.span, isIdle ? "code outside of functions only runs in the main file: move it into a function" : "statements outside of `fn` and `main`: move them into `main`");
        }
        const isShared = isStd && name.name.startsWith("_");
        const isPub = isShared || (decl.kind === "decl" && decl.markers.some((marker) => marker.name === "pub"));
        const value: Const = { name: name.name, module, decl, span: name.span };
        this.put(module, name, { kind: "const", const: value, span: name.span, isPub });
      });
    }
  }

  private adtOfItem(module: Module, name: string): Adt | undefined {
    const def = module.scope.get(name);
    return def?.kind === "adt" ? def.adt : undefined;
  }

  readLimit(
    limit: ast.Constraint | undefined,
    markers: Set<string>,
    type: Type,
    module: Module,
    place: Span,
  ): Limit | undefined {
    const mode = markers.has("clamp") ? "clamp" : markers.has("wrap") ? "wrap" : "strict";
    if (!limit) {
      if (mode !== "strict") fail("E1101", place, `\`:${mode}\` works with a bound: \`hp(int)<0..100>:${mode}\``);
      return undefined;
    }
    const { span } = limit;
    if (limit.kind === "enum") {
      if (!isAdt(type, "str")) fail("E2101", span, `<enum: …> lists values of str, but the type is \`${showType(type)}\``);
      if (mode !== "strict") fail("E1101", span, `\`:${mode}\` does not go together with <enum: …>`);
      return { values: limit.values.map((value) => value.name), mode, span };
    }
    if (type.kind === "error") return undefined;
    if (!isNumber(type)) fail("E2101", span, `only numbers have bounds, but the type is \`${showType(type)}\``);
    const min = limit.min && this.readConst(limit.min, type, module);
    const max = limit.max && this.readConst(limit.max, type, module);
    if (min !== undefined && max !== undefined && min > max) {
      fail("E2201", span, `the lower bound ${min} is greater than the upper one ${max}`);
    }
    if (mode === "wrap" && (type.kind !== "int" || min === undefined || max === undefined)) {
      fail("E1101", span, "`:wrap` only works with an integer range with two bounds: <0..359>");
    }
    return { ...(min !== undefined && { min }), ...(max !== undefined && { max }), mode, span };
  }

  private readFields(fields: (ast.Field | ast.Param)[], scope: TypeScope, isStruct: boolean): FieldDef[] {
    const seen = new Set<string>();
    return fields.flatMap((field) => {
      const read = this.attempt((): FieldDef => {
        const { name } = field;
        if (seen.has(name.name)) fail("E2001", name.span, `field \`${name.name}\` is repeated`);
        seen.add(name.name);
        const markers = this.checkMarkers(field.markers, fieldMarkers, "the field");
        const type = this.names.type(field.type, scope);
        if (type.kind === "ref" && !scope.module.isStd) {
          fail("E3002", field.type.span, "a reference is not stored in a field: a field owns its value, write the type without `ref`");
        }
        const limit = this.readLimit(field.constraint, markers, type, scope.module, name.span);
        return {
          name: name.name,
          type,
          ...(limit && { limit }),
          ...(field.default && { default: field.default }),
          isPub: markers.has("pub") || !isStruct,
          isConst: markers.has("const"),
          isSecret: markers.has("secret"),
          isRequired: markers.has("required"),
          span: name.span,
        };
      });
      return read ? [read] : [{ ...brokenField, name: field.name.name, span: field.name.span }];
    });
  }

  private readTypes(module: Module): void {
    for (const item of module.ast.items) {
      if (item.kind !== "struct" && item.kind !== "enum") continue;
      const adt = this.adtOfItem(module, item.name.name);
      if (!adt || adt.span !== item.name.span) continue;
      this.attempt(() => {
        const params = new Map(adt.params.map((param): [string, TypeParam] => [param.name, param]));
        const scope: TypeScope = { module, params, self: adtOf(adt, adt.params.map(paramOf)) };
        this.readBounds(item.generics, scope);
        if (item.kind === "struct") {
          adt.variants = [{ name: adt.name, fields: this.readFields(item.fields, scope, true), span: item.span }];
          return;
        }
        const seen = new Set<string>();
        for (const variant of item.variants) {
          const { name } = variant;
          this.attempt(() => {
            if (seen.has(name.name)) fail("E2001", name.span, `variant \`${name.name}\` is repeated`);
          });
          seen.add(name.name);
          adt.variants.push({ name: name.name, fields: this.readFields(variant.params, scope, false), span: name.span });
        }
      });
    }
  }

  // After every type is known: a type cannot contain itself, and `:copy` needs parts that are copied too.
  private checkShape(adt: Adt): void {
    if (this.solver.partsOf(adtOf(adt, adt.params.map(paramOf))).some((part) => this.isInside(adt, part, []))) {
      this.endless.push(adt);
      fail("E2101", adt.span, `type \`${adt.name}\` contains itself: put the nested value in \`box<${adt.name}>\``);
    }
    if (adt.variants.some(({ fields }) => fields.some((field) => this.isGrowing(adt, field.type)))) {
      this.endless.push(adt);
      fail("E2101", adt.span, `type \`${adt.name}\` contains itself with an ever more complex parameter, and there are endlessly many such types: inside \`${adt.name}\` write it with the same parameter`);
    }
    const isPacked = adt.markers.has("packed");
    if (!isPacked && !adt.markers.has("copy")) return;
    for (const { fields } of adt.variants) {
      for (const field of fields) {
        // Other values are only looked at by a reference, and there is none to an unaligned field.
        if (isPacked && !this.solver.isCopy(field.type)) {
          fail("E2101", field.span, `\`:packed\` needs fields that are copied, since no reference to an unaligned field can be taken, but \`${field.name}\` is \`${showType(field.type)}\``);
        }
        if (field.type.kind === "param" || this.solver.isCopy(field.type)) continue;
        fail("E2101", field.span, `\`:copy\` needs fields that are copied, but \`${field.name}\` is \`${showType(field.type)}\``);
      }
    }
  }

  // Whether a value of the type has one of `adt` in it, whatever its parameters are there.
  private isInside(adt: Adt, type: Type, path: Type[]): boolean {
    if (type.kind === "ptr" || path.includes(type)) return false;
    if (type.kind === "adt") {
      if (type.def === adt) return true;
      // Another type that grows without end: that is said where it is declared.
      if (path.filter((outer) => outer.kind === "adt" && outer.def === type.def).length > mostNested) return false;
    }
    return this.solver.partsOf(type).some((part) => this.isInside(adt, part, [...path, type]));
  }

  // Whoever goes through the parts of a type has to come to an end, so what makes these endless is taken out of them.
  private cutEndless(): void {
    for (const adt of this.endless.splice(0)) {
      for (const field of adt.variants.flatMap(({ fields }) => fields)) if (this.isInside(adt, field.type, []) || this.isGrowing(adt, field.type)) field.type = errorType;
    }
  }

  // Whether the types inside of the field lead back to `adt`, with a parameter of its own that has grown on the way.
  private isGrowing(adt: Adt, type: Type): boolean {
    return adt.params.some((start) => {
      const seen = new Set<string>();
      const isBack = (from: Type, param: TypeParam, hasGrown: boolean): boolean => {
        return hasPart(from, (part) => {
          if (part.kind !== "adt") return false;
          return part.args.some((arg, at) => {
            const to = part.def.params[at];
            if (!to || !hasPart(arg, (one) => one === paramOf(param))) return false;
            const isGrown = hasGrown || arg.kind !== "param";
            if (to === start && isGrown) return true;
            const key = `${isGrown} ${paramOf(to).key}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return part.def.variants.some(({ fields }) => fields.some((field) => isBack(field.type, to, isGrown)));
          });
        });
      };
      return isBack(type, start, false);
    });
  }

  private readTraits(module: Module): void {
    for (const item of module.ast.items) {
      if (item.kind === "struct" || item.kind === "enum") {
        const adt = this.adtOfItem(module, item.name.name);
        if (adt?.span === item.name.span) this.attempt(() => this.checkShape(adt));
      }
      if (item.kind !== "trait") continue;
      const def = module.scope.get(item.name.name);
      if (def?.kind !== "trait") continue;
      const { trait } = def;
      const params = new Map(trait.params.map((param) => [param.name, param]));
      const outer: TypeScope = { module, params, self: paramOf(trait.self) };
      this.attempt(() => this.readBounds(item.generics, outer));
      for (const head of item.methods) {
        this.attempt(() => {
          if (trait.methods.has(head.name.name)) fail("E2001", head.name.span, `function \`${head.name.name}\` is repeated`);
          const fn = this.readHead(head, outer, [trait.self, ...trait.params]);
          if (!fn.hasSelf && !module.isStd) fail("E1101", head.name.span, "a function of a contract starts with `self`: fn draw self:ref");
          fn.owner = { kind: "trait", trait };
          trait.methods.set(fn.name, fn);
          const { body } = head;
          if (!body?.length) return;
          giveBody(fn, { ...head, body });
          this.fns.push(fn);
        });
      }
    }
  }

  private passingOf(param: ast.Param, type: Type): { passing: Passing; isMarked: boolean } {
    const marks = param.markers.filter((marker) => ["ref", "mut", "own", "take"].includes(marker.name));
    if (marks[1]) fail("E1101", marks[1].span, "a parameter has one passing mode: `:ref`, `:mut` or `:own`");
    const [mark] = marks;
    if (mark?.name === "take") return { passing: "own", isMarked: false };
    if (mark) return { passing: mark.name as Passing, isMarked: mark.name !== "ref" };
    if (type.kind === "ref") return { passing: "own", isMarked: false };
    return { passing: this.solver.isCopy(type) ? "own" : "ref", isMarked: false };
  }

  readHead(head: ast.FnHead, outer: TypeScope, ownerParams: TypeParam[], isExtern = false): Fn {
    const { module } = outer;
    const markers = this.checkMarkers(head.markers, fnMarkers, "a function", module.isStd ? stdFnMarkers : undefined);
    if (markers.has("comptime") && markers.has("async")) {
      fail("E1101", head.name.span, "the `:comptime` and `:async` markers conflict");
    }
    if (markers.has("shader") || markers.has("compute")) this.expectShader(head, markers, outer);
    if (markers.has("hot")) this.expectHot(head, markers, ownerParams);
    if (markers.has("repr_c") && !markers.has("export")) {
      fail("E1101", head.name.span, `on a function the \`:repr_c\` marker goes together with \`:export\`: \`fn:export:repr_c ${head.name.name}\``);
    }
    const own = this.newParams(head.generics);
    const scope: TypeScope = { ...outer, params: new Map([...outer.params, ...own]) };
    this.readBounds(head.generics, scope);
    const seen = new Set<string>();
    const params = head.params.map((param): ParamDef => {
      const { name } = param;
      if (seen.has(name.name) && name.name !== "_") fail("E2001", name.span, `parameter \`${name.name}\` is repeated`);
      seen.add(name.name);
      const marks = this.checkMarkers(param.markers, paramMarkers, "the parameter", module.isStd ? stdParamMarkers : undefined);
      const type = this.names.type(param.type, scope);
      // A foreign function gets every value as it is, unless the marker asks for its address.
      const isPlain = isExtern && !marks.has("mut") && !marks.has("ref");
      const { passing, isMarked } = isPlain ? { passing: "own" as const, isMarked: false } : this.passingOf(param, type);
      const limit = this.readLimit(param.constraint, marks, type, module, name.span);
      return {
        name: name.name,
        type,
        passed: passing === "own" ? type : refOf(type, passing === "mut"),
        passing,
        isMarked,
        ...(limit && { limit }),
        ...(param.default && { default: param.default }),
        span: name.span,
      };
    });
    const { type: ok, limit: retLimit, origins } = this.readRet(head, scope, params);
    const isSafe = markers.has("safe");
    return {
      id: this.newId(),
      name: head.name.name,
      module,
      typeParams: [...ownerParams, ...own.values()],
      ownParams: own.size,
      params,
      hasSelf: head.params[0]?.name.name === "self",
      ret: isSafe ? this.langType("result", ok, this.langType("error")) : ok,
      ok,
      isSafe,
      ...(retLimit && { retLimit }),
      ...(origins && { origins }),
      markers,
      span: head.name.span,
    };
  }

  private expectHot({ name, generics }: ast.FnHead, markers: Set<string>, ownerParams: TypeParam[]): void {
    const odd = ["comptime", "shader", "export"].find((marker) => markers.has(marker));
    if (odd) fail("E1101", name.span, `the \`:hot\` and \`:${odd}\` markers conflict: only what the program calls itself can be replaced on the fly`);
    if (generics.length > 0 || ownerParams.length > 0) {
      fail("E1101", name.span, "a `:hot` function has no type parameters: a new build is plugged in whole and cannot be built for every type");
    }
  }

  private expectShader({ name, generics }: ast.FnHead, markers: Set<string>, { module, self }: TypeScope): void {
    if (module.isStd) return;
    if (!markers.has("shader")) fail("E1101", name.span, "the `:compute` marker goes together with `:shader`: fn:shader:compute name i(int) …");
    const odd = [...markers].find((marker) => !["pub", "shader", "compute"].includes(marker));
    if (odd) fail("E1101", name.span, `the \`:shader\` and \`:${odd}\` markers conflict: a shader is run by the GPU`);
    if (generics.length > 0 || self) fail("E6001", name.span, "a shader is a separate function without type parameters");
    if (!module.shared?.names.has("Texture")) fail("E2001", name.span, "`:shader` is a part of std/gpu: add `use std/gpu` at the top of the file");
  }

  private readRet(
    head: ast.FnHead,
    scope: TypeScope,
    params: ParamDef[],
  ): { type: Type; limit?: Limit; origins?: number[] } {
    if (!head.ret) return { type: unitType };
    const { ret } = head;
    if (isNever(ret.type)) {
      if (head.markers.some((marker) => marker.name === "safe")) fail("E1101", ret.type.span, "a `fn:safe` comes back with its error, so it cannot be `-> never`");
      if (ret.constraint || ret.markers[0]) fail("E1101", ret.type.span, "nothing comes back from a function `-> never`, so there is nothing to limit");
      return { type: neverType };
    }
    const base = this.names.type(ret.type, scope);
    const limit = this.readLimit(ret.constraint, new Set(), base, scope.module, ret.type.span);
    const marker = ret.markers[0];
    if (!marker) return { type: base, ...(limit && { limit }) };
    if ((marker.name !== "ref" && marker.name !== "mut") || ret.markers[1]) {
      fail("E1101", marker.span, "a result only takes `:ref<parameter>`");
    }
    const origins = marker.args.map((arg) => {
      const [name] = arg.kind === "type" && arg.type.kind === "name" ? arg.type.path : [];
      const at = params.findIndex((param) => param.name === name?.name);
      if (at < 0) fail("E2001", marker.span, "`:ref<…>` names the parameter the reference looks at: `:ref<xs>`");
      return at;
    });
    if (origins.length === 0) fail("E3002", marker.span, "a returned reference names its source: `T:ref<xs>`");
    // `option<ref T>` or a structure with references needs no other one around it.
    const isWhole = base.kind !== "ref" && (this.solver.holdsRef(base) || hasPart(base, (part) => isAdt(part, "gen")));
    return { type: isWhole ? base : refOf(base, marker.name === "mut"), origins, ...(limit && { limit }) };
  }

  // `impl Store<V> for Cache<V>`: the letter is most likely a parameter that nobody has declared.
  private expectParams(written: ast.TypeExpr | undefined, scope: TypeScope): void {
    if (written?.kind !== "name") return;
    for (const arg of written.args) {
      if (arg.kind !== "type" || arg.type.kind !== "name" || arg.type.path.length > 1 || arg.type.args.length > 0) continue;
      try {
        this.names.typeArg(arg, scope);
      } catch (error) {
        const [diag] = error instanceof DiagError ? error.diags : [];
        if (diag?.code !== "E2001" || diag.message.includes("did you mean")) throw error;
        fail(diag.code, diag.span, `${diag.message}: the type parameter is declared on the \`impl\` itself, \`impl<${arg.type.path[0]?.name}> …\``);
      }
    }
  }

  private readImpls(module: Module): void {
    for (const item of module.ast.items) {
      if (item.kind !== "impl") continue;
      this.attempt(() => {
        const params = this.newParams(item.generics);
        const scope: TypeScope = { module, params };
        this.readBounds(item.generics, scope);
        for (const written of [item.type, item.trait]) this.expectParams(written, scope);
        const self = this.names.type(item.type, scope);
        scope.self = self;
        const trait = item.trait && this.names.traitRef(item.trait, scope);
        // Its functions are read all the same: their calls are no mistakes of their own.
        if (!trait && !module.isStd) this.attempt(() => expectOwn(self, module, item.type.span));
        const impl: Impl = {
          id: this.newId(),
          module,
          params: [...params.values()],
          ...(trait && { trait }),
          self,
          methods: new Map(),
          span: item.span,
        };
        if (trait) this.checkImpl(impl, trait, item);
        for (const decl of item.methods) this.attempt(() => this.readMethod(impl, decl, scope));
        // One that lacks a function is known all the same: a use of it is no mistake of its own.
        this.solver.addImpl(impl);
        if (trait) {
          const missing = [...trait.trait.methods].flatMap(([name, { decl }]) => (impl.methods.has(name) || decl ? [] : [name]));
          if (missing.length > 0) this.hasGaps = true;
          const isBroken = item.methods.some((decl) => missing.includes(decl.name.name));
          if (missing[0] !== undefined && !isBroken) {
            fail("E2101", item.span, `the \`impl\` of ${trait.trait.name} lacks functions: ${missing.join(", ")}`);
          }
        }
      });
    }
  }

  private checkImpl(impl: Impl, wanted: TraitRef, item: ast.ImplDecl): void {
    const { self, module } = impl;
    const { trait, args } = wanted;
    const isLocal = !trait.module.isStd || (self.kind === "adt" && !self.def.module.isStd);
    if (!module.isStd && !isLocal) {
      fail("E2101", item.span, `both the contract \`${trait.name}\` and the type \`${showType(self)}\` are foreign: at least one of them must be your own`);
    }
    if (["copy", "send", "sync", "json", "synx"].includes(trait.lang ?? "") && !module.isStd) {
      const how = trait.lang === "send" || trait.lang === "sync" ? "by itself, from the fields of the type" : `with a marker: struct:${trait.lang}`;
      fail("E2101", item.span, `the contract ${trait.name} is derived ${how}`);
    }
    if (trait.lang === "drop" && self.kind === "adt") {
      const { name, markers, params } = self.def;
      // Every copy would release the same thing.
      if (markers.has("copy")) {
        fail("E2101", item.span, `type \`${showType(self)}\` is declared \`:copy\`, and \`Drop\` would free the same thing in every copy: remove one of the two`);
      }
      // Whether a value has to be released may not depend on what it is made with.
      const isWhole = params.every((own, at) => {
        const arg = self.args[at];
        if (arg?.kind !== "param" || self.args.indexOf(arg) !== at) return false;
        return arg.param.bounds.every((bound) => own.bounds.some((known) => known.trait === bound.trait));
      });
      if (!isWhole) {
        const all = params.map((param) => param.name).join(", ");
        fail("E2101", item.span, `\`Drop\` is written for a whole type and with the same conditions as the type itself: \`impl<${all}> Drop for ${name}<${all}>\``);
      }
    }
    const other = this.solver.implsOf(trait, self).find((known) => this.solver.matchImpl(known, self, args));
    if (other) fail("E2001", item.span, `\`impl ${showTrait(wanted)} for ${showType(self)}\` already exists (line ${other.span.line})`);
  }

  // For which types a general `impl` works is known only when all of them have been read.
  private checkOverlaps(): void {
    const { impls } = this.solver;
    impls.forEach((impl, at) => {
      const { trait, module, self, span } = impl;
      if (!trait || module.isStd) return;
      const other = impls.slice(0, at).find((known) => {
        if (known.trait?.trait !== trait.trait) return false;
        const isInside = this.solver.matchImpl(impl, known.self, known.trait.args) !== undefined;
        return isInside || this.solver.matchImpl(known, self, trait.args) !== undefined;
      });
      if (!other?.trait) return;
      const place = other.span.file === span.file ? `line ${other.span.line}` : `${other.span.file}, line ${other.span.line}`;
      const names = [impl, other].map((one) => `impl ${showTrait(one.trait ?? trait)} for ${showType(one.self)}`);
      this.attempt(() => fail("E2001", span, `${names[0]} overlaps ${names[1]} (${place}): a type has only one implementation`));
    });
  }

  // The functions of a type of one's own: none of them may stand in the way of another, of a field or of a contract.
  private checkMethods(): void {
    const own = this.solver.impls.filter(({ trait, module }) => !trait && !module.isStd);
    own.forEach((impl, at) => {
      const { self } = impl;
      if (self.kind !== "adt") return;
      const { def } = self;
      const fields = def.variants.flatMap((variant) => (def.kind === "struct" ? variant.fields.map((field) => field.name) : [variant.name]));
      const others = own.slice(0, at).filter((other) => this.solver.matchImpl(impl, other.self) !== undefined || this.solver.matchImpl(other, self) !== undefined);
      for (const [name, fns] of impl.methods) {
        for (const [number, fn] of fns.entries()) {
          this.attempt(() => {
            const place = fn.decl?.name.span ?? fn.span;
            if (fields.includes(name)) fail("E2001", place, `\`${def.name}\` already has the ${def.kind === "struct" ? "field" : "variant"} \`${name}\`: give the function another name`);
            const rival = [...others.flatMap((other) => other.methods.get(name) ?? []), ...fns.slice(0, number)].find((one) => !ownSigns.includes(name) || isSameSign(one, fn));
            if (rival) {
              const line = rival.span.file === fn.span.file ? `line ${rival.span.line}` : `${rival.span.file}, line ${rival.span.line}`;
              fail("E2001", place, `\`${def.name}\` already has \`${name}\` (${line})`);
            }
            if (name === "drop" && fn.hasSelf) fail("E2101", place, `what happens when a value is released stands in \`impl Drop for ${def.name}\``);
            const [known] = this.solver.traitMethods(self, name);
            if (known?.owner?.kind === "trait") fail("E2001", place, `\`${def.name}\` has \`${name}\` from the contract \`${known.owner.trait.name}\`: give the function another name`);
          });
        }
      }
    });
  }

  private readMethod(impl: Impl, decl: ast.FnDecl, scope: TypeScope): void {
    const name = decl.name.name;
    const wanted = impl.trait?.trait.methods.get(name);
    if (impl.trait && !wanted) {
      fail("E2001", decl.name.span, `contract \`${impl.trait.trait.name}\` has no function \`${name}\``);
    }
    const known = impl.methods.get(name) ?? [];
    if (known[0] && impl.trait) fail("E2001", decl.name.span, `function \`${name}\` is repeated`);
    const fn = this.readHead(decl, scope, impl.params);
    if (ownSigns.includes(name)) expectSign(fn, decl);
    fn.owner = { kind: "impl", impl };
    giveBody(fn, decl);
    if (wanted) this.matchSignature(fn, wanted, impl, decl);
    impl.methods.set(name, [...known, fn]);
    this.fns.push(fn);
  }

  // The contract decides how a parameter is passed: its `Self` may be a type that is copied.
  private matchSignature(fn: Fn, wanted: Fn, impl: Impl, decl: ast.FnDecl): void {
    const own = fn.typeParams.slice(impl.params.length);
    const subst = substOf(wanted.typeParams, [impl.self, ...(impl.trait?.args ?? []), ...own.map(paramOf)]);
    const show = (): string => {
      const params = wanted.params.map((param) => {
        const mark = param.isMarked || param.passing === "ref" ? `:${param.passing}` : "";
        if (param.name === "self") return `self${mark}`;
        return `${param.name}(${showType(substitute(param.type, subst))})${param.limit ? showLimit(param.limit) : ""}${param.isMarked ? mark : ""}`;
      });
      const ret = substitute(wanted.ok, subst);
      const from = wanted.origins && `:${ret.kind === "ref" && ret.isMut ? "mut" : "ref"}<${wanted.origins.map((at) => wanted.params[at]?.name).join(", ")}>`;
      const shown = `${showType(from && ret.kind === "ref" ? ret.to : ret)}${wanted.retLimit ? showLimit(wanted.retLimit) : ""}${from ?? ""}`;
      const arrow = ret === unitType ? "" : ` -> ${shown}`;
      return `fn${wanted.isSafe ? ":safe" : ""} ${[wanted.name, ...params].join(" ")}${arrow}`;
    };
    const mismatch = (): never => fail("E2101", decl.name.span, `the signature differs from the one in the contract: ${show()}`);
    if (fn.params.length !== wanted.params.length || own.length !== wanted.ownParams) mismatch();
    fn.params.forEach((param, at) => {
      const other = wanted.params[at];
      if (!other || param.type !== substitute(other.type, subst)) return mismatch();
      const isFree = !decl.params[at]?.markers.some((marker) => ["ref", "mut", "own"].includes(marker.name));
      if (isFree) {
        param.passing = other.passing;
        param.isMarked = other.isMarked;
        param.passed = substitute(other.passed, subst);
      } else if (param.passing !== other.passing) mismatch();
    });
    if (fn.ret !== substitute(wanted.ret, subst)) mismatch();
    // Whoever calls the function by the contract knows only what stands there. What the implementation does not say
    // about a limit it takes from the contract.
    fn.params.forEach((param, at) => {
      const limit = wanted.params[at]?.limit;
      if (limit) param.limit ??= limit;
      if (!isWithin(limit, param.limit) || (param.passing === "mut" && !isWithin(param.limit, limit))) mismatch();
    });
    if (wanted.retLimit) fn.retLimit ??= wanted.retLimit;
    if (!isWithin(fn.retLimit, wanted.retLimit)) mismatch();
    if (fn.origins?.some((at) => !wanted.origins?.includes(at))) mismatch();
    const asked = wanted.typeParams.slice(wanted.typeParams.length - wanted.ownParams);
    own.forEach((param, at) => {
      const known = (asked[at]?.bounds ?? []).map(({ trait, args }) => ({ trait, args: args.map((arg) => substitute(arg, subst)) }));
      const extra = param.bounds.find((bound) => !this.solver.isAsked(bound, known));
      if (extra) fail("E2101", decl.name.span, `the contract \`${impl.trait?.trait.name}\` asks nothing like \`${showTrait(extra)}\` of \`${param.name}\`: ${show()}`);
    });
  }

  private expectUi({ name, markers }: ast.FnDecl, module: Module): void {
    const hasUi = [...module.scope.values()].some((def) => def.kind === "module" && def.module.path === "std/ui" && (def.isUsed = true));
    if (!hasUi) fail("E2001", name.span, "`ui` is a part of std/ui: add `use std/ui` at the top of the file");
    const odd = markers.find((marker) => marker.name !== "pub" && marker.name !== "hot");
    if (odd) fail("E1101", odd.span, `a component has no \`:${odd.name}\` marker; there are \`:pub\` and \`:hot\``);
  }

  // Another module can call such a function but has no way to name what it takes or gives.
  private expectOpen(head: ast.FnHead, fn: Fn): void {
    const isClosed = (type: Type): boolean => {
      if (type.kind === "adt") return !type.def.module.isStd && !type.def.markers.has("pub");
      return type.kind === "dyn" && !type.trait.module.isStd && !type.trait.module.scope.get(type.trait.name)?.isPub;
    };
    const check = (type: Type, span: Span): void => {
      if (!hasPart(type, isClosed)) return;
      fail("E2101", span, `function \`${fn.name}\` is public, but its type \`${showType(type)}\` is private: open it with the \`:pub\` marker or remove \`:pub\` from the function`);
    };
    for (const [at, param] of fn.params.entries()) check(param.type, head.params[at]?.type.span ?? param.span);
    if (head.ret) check(fn.ok, head.ret.type.span);
  }

  private readFns(module: Module): void {
    const put = (fn: Fn): void => {
      const def = module.scope.get(fn.name);
      if (def?.kind !== "fn") return;
      const isRepeat = def.fns[0] && !module.isStd;
      if (!isRepeat) def.fns.push(fn);
      this.fns.push(fn);
    };
    const scope: TypeScope = { module, params: new Map() };
    for (const item of module.ast.items) {
      if (item.kind === "fn") {
        this.attempt(() => {
          if (item.isUi) this.expectUi(item, module);
          const fn = this.readHead(item, scope, []);
          giveBody(fn, item);
          put(fn);
          if (!module.isStd && item.markers.some((marker) => marker.name === "pub")) this.expectOpen(item, fn);
        });
      } else if (item.kind === "extern") {
        for (const head of item.fns) {
          this.attempt(() => {
            const fn = this.readHead(head, scope, [], true);
            if (item.abi === "intrinsic" && module.isStd) fn.intrinsic = fn.name;
            else if (item.abi === "com" && module.isStd) fn.extern = { abi: item.abi, library: "", slot: slotOf(head) };
            else if (item.abi === "hlsl" && module.isStd) fn.extern = { abi: item.abi, library: "" };
            else if (item.abi !== "c") fail("E6001", item.span, `\`${item.abi}\` calls are not supported: there is only "c"`);
            else fn.extern = { abi: item.abi, library: item.library ?? "" };
            put(fn);
          });
        }
      }
    }
  }
}

const noSpan: Span = { file: "", line: 0, col: 0, len: 0 };
const brokenField: Omit<FieldDef, "name" | "span"> = {
  type: errorType,
  isPub: true,
  isConst: false,
  isSecret: false,
  isRequired: false,
};

function readAlign(markers: ast.Marker[]): number | undefined {
  const align = markers.find((marker) => marker.name === "align");
  if (!align) return undefined;
  const [arg] = align.args;
  const value = arg?.kind === "value" ? Number(arg.value) : 0;
  if (value < 1 || value > 4096 || !Number.isInteger(Math.log2(value))) {
    fail("E2101", align.span, "an alignment is a power of two: `:align<16>`");
  }
  if (markers.some((marker) => marker.name === "packed")) fail("E1101", align.span, "the `:packed` and `:align` markers conflict");
  return value;
}

// `fn die why(str) -> never`: only what a function gives back can be this.
const isNever = (type: ast.TypeExpr): boolean => type.kind === "name" && type.path.length === 1 && type.path[0]?.name === "never" && type.args.length === 0;

// `fn:slot<8> name self(ptr<u8>) …`.
function slotOf(head: ast.FnHead): number {
  const [arg] = head.markers.find((marker) => marker.name === "slot")?.args ?? [];
  if (arg?.kind !== "value") fail("E1101", head.name.span, "a COM operation names its slot in the table: `fn:slot<8> …`");
  return Number(arg.value);
}

export function isConstDecl(stmt: ast.Stmt): boolean {
  return stmt.kind === "decl" && stmt.markers.some((marker) => marker.name === "const");
}

// Only its own project gives a type functions without a contract.
function expectOwn(self: Type, module: Module, span: Span): void {
  if (self.kind === "error") return;
  const packageOf = ({ path }: Module): string => /^@[^/]+\/[^/]+\//.exec(path)?.[0] ?? "";
  if (self.kind === "adt" && !self.def.module.isStd && packageOf(self.def.module) === packageOf(module)) return;
  fail("E1101", span, `\`${showType(self)}\` is not a type of your own, so its functions come from a contract, \`impl Contract for ${showType(self)}\`; an ordinary function with a parameter of this type does as well`);
}

// `+` makes a new value of two others, and `-` may also stand before one.
function giveBody(fn: Fn, decl: ast.FnDecl): void {
  fn.decl = decl;
  if (isAdt(fn.ok, "gen") && hasYield(decl.body)) fn.isGen = true;
}

function hasYield(stmts: ast.Stmt[]): boolean {
  let isFound = false;
  walk(stmts, (node) => {
    isFound ||= node.kind === "yield";
    return !isFound;
  });
  return isFound;
}

function expectSign({ name, params, hasSelf, ret, isSafe }: Fn, decl: ast.FnDecl): void {
  const { span } = decl.name;
  const shape = `\`fn ${name} self other(Type) -> Type\``;
  if (!hasSelf || (params.length !== 2 && !(name === "-" && params.length === 1))) {
    fail("E1101", span, `\`${name}\` takes \`self\` and one value more: ${shape}${name === "-" ? ", or `fn - self -> Type` for `-x`" : ""}`);
  }
  if (ret === unitType) fail("E1101", span, `\`${name}\` gives a new value: ${shape}`);
  if (isSafe) fail("E1101", span, `\`${name}\` cannot give an error, there is nobody to hear about it: an ordinary function with \`:safe\` can`);
  const odd = decl.params.flatMap(({ markers }) => markers).find((marker) => marker.name === "mut" || marker.name === "own");
  if (odd) fail("E1101", odd.span, `\`${name}\` only reads its two sides: remove \`:${odd.name}\``);
}

// `-a` and `a - b` are two functions, and so are `a * 2` and `a * b`.
const isSameSign = (one: Fn, two: Fn): boolean => one.params.length === two.params.length && one.params[1]?.type === two.params[1]?.type;
