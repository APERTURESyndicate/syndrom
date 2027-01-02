// A checked program as the compiler in `self/` keeps it: `debug/world.synd` reads this JSON. With it the parts of that
// compiler are tried one by one before the ones in front of them exist.
//   bun tools/self-world.ts program.synd out.json [program | tests | hot | wrong] [target]
import { writeFileSync } from "node:fs";
import { inspectModules, type AnalyzeOptions } from "../compiler/src/check/analyze.ts";
import { DiagError, type Diag, type Span } from "../compiler/src/diag.ts";
import { checkOwners, checkProgram, emitHotBuild, emitProgram, emitTests, type Checked } from "../compiler/src/driver/compile.ts";
import { loadModules } from "../compiler/src/driver/load.ts";
import type { StaticData } from "../compiler/src/interp/static.ts";
import type { Program } from "../compiler/src/sema/collect.ts";
import { Layouts, type Layout } from "../compiler/src/llvm/layout.ts";
import { ModuleEmitter, type Output } from "../compiler/src/llvm/module.ts";
import type { Adt, Const, Def, FieldDef, Fn, Impl, Module, ParamDef, Trait } from "../compiler/src/sema/defs.ts";
import type { Arm, Body, Frame, Hir, Label, Local, Pattern } from "../compiler/src/sema/hir.ts";
import type { Border, Limit, TraitRef, Type, TypeParam } from "../compiler/src/sema/types.ts";
import { makeGlue, type Glue } from "../compiler/src/sir/glue.ts";
import { resolveCall } from "../compiler/src/sir/resolve.ts";
import { hostSystem, findSystem } from "../compiler/src/system.ts";
import { operandsOf, type Operand, type Place, type Proj, type Rvalue, type SirFn, type SirStmt, type Term } from "../compiler/src/sir/sir.ts";

// JSON of a value whose whole numbers are `bigint` or `number` and whose fractions are `Fraction`.
export class Fraction {
  constructor(readonly value: number) {}
}

// JSON has no infinity and no NaN: numbers that no program uses stand for them.
export const stand = (value: number): number =>
  Number.isFinite(value) ? value : Number.isNaN(value) ? 1.7976931348623151e308 : value > 0 ? 1.7976931348623155e308 : -1.7976931348623155e308;

function fractionText(fraction: Fraction): string {
  const value = stand(fraction.value);
  const text = Object.is(value, -0) ? "-0.0" : String(value).replace("e+", "e");
  return /^-?\d+$/.test(text) ? `${text}.0` : text;
}

const quoted = new Map<string, string>();

export function toJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object") return String(value);
  if (value instanceof Fraction) return fractionText(value);
  if (Array.isArray(value)) {
    let text = "[";
    for (let at = 0; at < value.length; at++) text += at === 0 ? toJson(value[at]) : `,${toJson(value[at])}`;
    return `${text}]`;
  }
  let text = "";
  for (const key in value) {
    let name = quoted.get(key);
    if (!name) quoted.set(key, (name = `${JSON.stringify(key)}:`));
    text += `${text === "" ? "{" : ","}${name}${toJson((value as Record<string, unknown>)[key])}`;
  }
  return text === "" ? "{}" : `${text}}`;
}

export type Shape = Record<string, unknown> | string;
const make = (name: string, fields: Record<string, unknown>): Shape => ({ [name]: fields });
const upper = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

const langs = "str list map set buf range option result error box shared weak locked atomic mutex chan task _children map_drain duration response sqlquery sqlname synxvalue hasher gen decimal view grid fx".split(" ");
const langOf = ({ lang }: Adt): string =>
  lang !== undefined && langs.includes(lang) ? lang.split("_").map(upper).join("") : "Other";

// The lower half is read as a number with a sign.
const wide = (value: bigint): Shape => ({ high: value >> 64n, low: BigInt.asIntN(64, value) });
const operators: Record<string, string> = {
  "+": "Add", "-": "Sub", "*": "Mul", "/": "Div", "%": "Rem", "==": "Eq", "!=": "Ne", "<": "Lt", ">": "Gt", "<=": "Le", ">=": "Ge",
};
const scalar = (value: bigint | number | boolean): Shape =>
  typeof value === "bigint"
    ? make("Int", { value: wide(value) })
    : typeof value === "number"
      ? make("Float", { value: new Fraction(value) })
      : make("Bool", { value });

const borderIn = (border: Border): Shape =>
  typeof border === "object" ? make("Exact", { value: { isFx: border.kind === "fx", units: wide(border.units), places: border.places } }) : scalar(border);

// Hands out numbers in the order in which things are met.
class Numbers<T> {
  readonly all: T[] = [];
  private readonly known = new Map<T, number>();

  of(value: T): number {
    const known = this.known.get(value);
    if (known !== undefined) return known;
    this.known.set(value, this.all.length);
    return this.all.push(value) - 1;
  }

  has(value: T): boolean {
    return this.known.has(value);
  }
}

export class World {
  private readonly files = new Numbers<string>();
  private readonly modules = new Numbers<Module>();
  private readonly defs = new Numbers<Def>();
  private readonly adts = new Numbers<Adt>();
  private readonly traits = new Numbers<Trait>();
  private readonly impls = new Numbers<Impl>();
  private readonly fns = new Numbers<Fn>();
  private readonly consts = new Numbers<Const>();
  private readonly statics = new Numbers<StaticData>();
  private params = new Numbers<TypeParam>();
  private sirCount = 0;
  private readonly around: Set<Fn>;

  constructor(
    private readonly program: Program,
    private readonly checked?: Checked,
  ) {
    this.around = new Set([...program.gameFns, ...program.gameExports].map(({ fn }) => fn));
    for (const module of program.modules) {
      this.modules.of(module);
      this.files.of(module.file);
    }
    for (const fn of program.fns) this.fns.of(fn);
    // Code of markers has a module of its own that the program does not list. What a game gives has moved into one that
    // was written later than the others.
    const ofGame = new Set(program.gameFns.map(({ fn }) => fn));
    for (const fn of [...program.fns.filter((fn) => !ofGame.has(fn)), ...ofGame]) this.modules.of(fn.module);
    for (const adt of program.adts) this.adts.of(adt);
    for (const trait of program.solver.traits) this.traits.of(trait);
    for (const impl of program.solver.impls) this.impls.of(impl);
    for (const { scope } of this.modules.all) for (const def of scope.values()) this.defs.of(def);
    for (const def of program.prelude.values()) this.defs.of(def);
    for (const def of this.defs.all) if (def.kind === "const") this.consts.of(def.const);
    const params = [
      ...this.adts.all.flatMap((adt) => adt.params),
      ...this.traits.all.flatMap((trait) => [trait.self, ...trait.params, ...[...trait.methods.values()].flatMap((fn) => fn.typeParams)]),
      ...this.impls.all.flatMap((impl) => impl.params),
      ...this.fns.all.flatMap((fn) => fn.typeParams),
    ];
    for (const param of [...new Set(params)].sort((a, b) => a.id - b.id)) this.params.of(param);
  }

  fileNames(): string[] {
    return this.files.all;
  }

  // The imports that count as used, by the numbers of their definitions.
  usedImports(): number[] {
    return this.defs.all.flatMap((def, at) => (def.kind === "module" && def.isUsed ? [at] : []));
  }

  // Everything: the tables, the trees of the functions that were checked and their middle forms.
  all(): Shape {
    if (!this.checked) throw new Error("World: only the tables are known");
    const { program, store, mainSir, testSirs, main, tests } = this.checked;
    const made = {
      defs: this.tables(),
      bodies: this.fns.all.map((fn) => fn.body && this.body(fn.body)),
      sirs: this.fns.all.map((fn) => {
        const sir = store.known(fn);
        return sir && this.sir(sir);
      }),
      start: main && this.body(main),
      startSir: mainSir && this.sir(mainSir),
      tests: tests.map(({ title, isIsolated, isTried, span, body, module }) => ({ title, isIsolated, isTried, module: this.modules.of(module), span: this.span(span), body: this.body(body) })),
      testSirs: testSirs.map((sir) => this.sir(sir)),
      profilePlaces: program.profilePlaces.map(({ name, isFn, span }) => ({ name, isFn, span: this.span(span) })),
    };
    const statics: Shape[] = [];
    // One of them may name others.
    for (let at = 0; at < this.statics.all.length; at++) {
      const data = this.statics.all[at];
      if (data) statics.push({ bytes: [...data.bytes], align: data.align, links: data.links.map(({ at: from, to }) => ({ at: from, to: this.statics.of(to) })) });
    }
    return { files: this.files.all, statics, ...made };
  }

  // Expressions that were computed while the program was being built. Whoever asks for them does so before `all`: they may
  // name values that lie in the program.
  // `busy` are the functions that were being checked at that moment.
  questions(all: { hir: Hir; module: Module; busy: Fn[] }[]): Shape {
    return { all: all.map(({ hir, module, busy }) => ({ module: this.modules.of(module), busy: busy.map((fn) => this.fns.of(fn)), body: this.body({ params: [], value: hir, frame: { captures: [], asked: new Map() } }) })) };
  }

  tables(): Shape {
    const { program } = this;
    const scope = (names: ReadonlyMap<string, Def>): Shape => Object.fromEntries([...names].map(([name, def]) => [name, this.defs.of(def)]));
    // The first one of a name is the one that counts, as in `Program.langType`.
    const byLang = <T extends { lang?: string }>(all: T[], number: (one: T) => number): Shape => {
      const found: Record<string, number> = {};
      for (const one of all) if (one.lang) found[one.lang] ??= number(one);
      return found;
    };
    const sets = new Numbers<Fn[]>();
    const defs = this.defs.all.map((def) => ({ kind: this.defKind(def, sets), span: this.span(def.span), isPub: def.isPub }));
    return {
      modules: this.modules.all.map((module) => ({
        id: this.modules.of(module),
        path: module.path,
        file: this.files.of(module.file),
        isStd: module.isStd,
        isRules: module.isRules ?? false,
        root: module.home?.root ?? "",
        scope: scope(module.scope),
        allowsUnsafe: module.allowsUnsafe,
        usesTasks: module.usesTasks,
        usesExit: module.usesExit,
        usesServer: module.usesServer ?? false,
        writtenFor: module.writtenFor && this.modules.of(module.writtenFor),
        data: module.data && { ...module.data, state: { waiting: "Waiting", read: "Read", broken: "Broken" }[module.data.state], locales: module.data.locales },
        rows: [...(module.rows ?? [])],
        isScript: module.ast.isScript,
        shared: module.shared && { names: scope(module.shared.names), by: module.shared.use && this.defs.of(module.shared.use) },
        beside: [...(module.beside ?? [])],
      })),
      loaded: program.modules.length,
      defs,
      overloads: sets.all.map((fns) => fns.map((fn) => this.fns.of(fn))),
      adts: this.adts.all.map((adt) => this.adt(adt)),
      traits: this.traits.all.map((trait) => ({
        id: this.traits.of(trait),
        name: trait.name,
        module: this.modules.of(trait.module),
        param: this.params.of(trait.self),
        params: trait.params.map((param) => this.params.of(param)),
        methods: [...trait.methods].map(([name, fn]) => ({ name, fn_id: this.fns.of(fn) })),
        lang: trait.lang ?? "",
        span: this.span(trait.span),
      })),
      impls: this.impls.all.map((impl) => ({
        id: this.impls.of(impl),
        module: this.modules.of(impl.module),
        params: impl.params.map((param) => this.params.of(param)),
        contract: impl.trait && this.traitRef(impl.trait),
        type: this.type(impl.self),
        methods: [...impl.methods].map(([name, fns]) => ({ name, fns: fns.map((fn) => this.fns.of(fn)) })),
        span: this.span(impl.span),
      })),
      fns: this.fns.all.map((fn) => this.fn(fn)),
      consts: this.consts.all.map((value) => ({
        id: this.consts.of(value),
        def: this.defs.all.findIndex((def) => def.kind === "const" && def.const === value),
        name: value.name,
        module: this.modules.of(value.module),
        decl: null,
        span: this.span(value.span),
      })),
      params: this.params.all.map(({ name, bounds }) => ({ name, bounds: bounds.map((bound) => this.traitRef(bound)) })),
      prelude: scope(program.prelude),
      langTypes: byLang(this.adts.all, (adt) => this.adts.of(adt)),
      langTraits: byLang(this.traits.all, (trait) => this.traits.of(trait)),
      hasTasks: program.hasTasks,
      canQuit: program.canQuit,
      hasGuard: program.hasGuard,
      hasInstant: program.hasInstant,
      hasGaps: program.hasGaps,
      isProfiled: program.isProfiled,
      isTraced: program.isTraced,
      isDebug: program.isDebug,
      isCovered: program.isCovered,
      console: "Always",
      isNamed: program.isNamed,
      isRules: program.isRules,
      isInGame: program.isInGame,
      root: program.root,
      gameFns: program.gameFns.map(({ fn, game }) => ({ fn_id: this.fns.of(fn), game })),
      gameExports: program.gameExports.map(({ fn, around }) => ({ fn_id: this.fns.of(fn), around: this.fns.of(around) })),
      gameLog: program.gameLog && this.fns.of(program.gameLog),
      written: [...program.writtenLines].map(([file, places]) => ({ file: this.files.of(file), places: places.map((place) => this.span(place)) })),
    };
  }

  private defKind(def: Def, sets: Numbers<Fn[]>): Shape {
    switch (def.kind) {
      case "fn": {
        // The other compiler gives the code around the functions of a game the very sets that the program has.
        const [first] = def.fns;
        const own = first && this.around.has(first) ? sets.all.find((fns) => fns.includes(first)) : undefined;
        return make("Fns", { set: sets.of(own ?? def.fns) });
      }
      case "adt":
        return make("Adt", { id: this.adts.of(def.adt) });
      case "alias":
        return make("Alias", { type: this.type(def.type), params: def.params.map((param) => this.params.of(param)) });
      case "default": {
        const place = this.adts.all.flatMap((adt) => adt.variants.map((variant, at) => ({ adt, at, index: variant.fields.indexOf(def.field) }))).find(({ index }) => index >= 0);
        if (!place) throw new Error("World: a default without a field");
        return make("Default", { adt: this.adts.of(place.adt), variant: place.at, index: place.index });
      }
      case "trait":
        return make("Trait", { id: this.traits.of(def.trait) });
      case "const":
        return make("Const", { id: this.consts.of(def.const) });
      case "closed":
        return make("Closed", { why: def.why });
      case "module":
        return make("Module", { id: this.modules.of(def.module) });
    }
  }

  // Only whether there is an expression, not which one.
  private expr(value: { span: Span } | undefined): Shape | null {
    return value ? { span: this.span(value.span), kind: "Unit", isGrouped: false } : null;
  }

  private adt(adt: Adt): Shape {
    return {
      id: this.adts.of(adt),
      name: adt.name,
      isEnum: adt.kind === "enum",
      module: this.modules.of(adt.module),
      isStd: adt.module.isStd,
      params: adt.params.map((param) => this.params.of(param)),
      variants: adt.variants.map(({ name, fields, span }) => ({ name, fields: fields.map((field) => this.field(field)), span: this.span(span) })),
      markers: [...adt.markers],
      align: adt.align,
      lang: adt.lang ?? "",
      kind: langOf(adt),
      span: this.span(adt.span),
    };
  }

  private field(field: FieldDef): Shape {
    const { name, isPub, isConst, isSecret, isRequired } = field;
    return { name, type: this.type(field.type), limit: this.limit(field.limit), default: this.expr(field.default), isPub, isConst, isSecret, isRequired, span: this.span(field.span) };
  }

  private fn(fn: Fn): Shape {
    const { owner, extern } = fn;
    return {
      id: this.fns.of(fn),
      name: fn.name,
      module: this.modules.of(fn.module),
      isStd: fn.module.isStd,
      typeParams: fn.typeParams.map((param) => this.params.of(param)),
      ownParams: fn.ownParams,
      params: fn.params.map((param) => this.param(param)),
      hasSelf: fn.hasSelf,
      gives: this.type(fn.ret),
      okType: this.type(fn.ok),
      isSafe: fn.isSafe,
      limit: this.limit(fn.retLimit),
      origins: fn.origins,
      markers: [...fn.markers],
      owner: !owner ? "None" : owner.kind === "trait" ? make("Trait", { id: this.traits.of(owner.trait) }) : make("Impl", { id: this.impls.of(owner.impl) }),
      decl: null,
      hasBody: fn.decl?.body !== undefined,
      makes: fn.makes && { adt: this.adts.of(fn.makes.adt), variant: fn.makes.variant },
      foreign: extern && { abi: extern.abi, library: extern.library, slot: extern.slot },
      intrinsic: fn.intrinsic ?? "",
      isGen: fn.isGen ?? false,
      span: this.span(fn.span),
    };
  }

  private param(param: ParamDef): Shape {
    return {
      name: param.name,
      type: this.type(param.type),
      passed: this.type(param.passed),
      passing: upper(param.passing),
      isMarked: param.isMarked,
      limit: this.limit(param.limit),
      default: this.expr(param.default),
      hasZero: param.hasZero ?? false,
      span: this.span(param.span),
    };
  }

  diag({ code, span, message }: Diag): Shape {
    return { code, span: this.span(span), message };
  }

  span({ file, line, col, len }: Span): Shape {
    return { file: file === "" ? -1 : this.files.of(file), line, col, len };
  }

  private traitRef({ trait, args }: TraitRef): Shape {
    return { id: this.traits.of(trait), args: this.types(args) };
  }

  private readonly types = (all: Type[]): Shape[] => all.map((type) => this.type(type));

  type(type: Type): Shape {
    switch (type.kind) {
      case "int":
        return make("Int", { bits: type.bits, isSigned: type.isSigned });
      case "float":
        return make("Float", { bits: type.bits });
      case "bool":
      case "unit":
      case "never":
      case "error":
        return upper(type.kind);
      case "tuple":
        return make("Tuple", { items: this.types(type.items) });
      case "array":
        return make("Array", { item: this.type(type.item), size: this.type(type.size) });
      case "count":
        return make("Count", { value: type.value });
      case "ref":
        return make("Ref", { to: this.type(type.to), isMut: type.isMut });
      case "ptr":
        return make("Ptr", { to: this.type(type.to) });
      case "adt":
        return make("Adt", { id: this.adts.of(type.def), lang: langOf(type.def), args: this.types(type.args) });
      case "fn":
        return make("Fn", { params: this.types(type.params), gives: this.type(type.ret) });
      case "dyn":
        return make("Dyn", { id: this.traits.of(type.trait), args: this.types(type.args) });
      case "param":
        return make("Param", { id: this.params.of(type.param) });
    }
  }

  private limit(limit: Limit | undefined): Shape | null {
    if (!limit) return null;
    const { min, max, values, mode, isLength = false, span, shown } = limit;
    return {
      min: min === undefined ? null : borderIn(min),
      max: max === undefined ? null : borderIn(max),
      values,
      mode: upper(mode),
      isLength,
      span: this.span(span),
      shown,
    };
  }

  // What `debug/parts.synd` works out by itself: where the parts of the types lie, what calls mean, and the functions that
  // types have by themselves.
  parts({ layouts, calls, glues }: Parts): Shape {
    const { program } = this;
    return {
      layouts: [...layouts].map(([type, layout]) => ({ type: this.type(type), layout: this.layout(type, layout) })),
      calls: calls.map(({ fn, typeArgs }) => ({ callee: this.fns.of(fn), typeArgs: this.types(typeArgs), meaning: this.meaning(fn, typeArgs) })),
      glues: glues.map(({ what, type }) => ({ what: upper(what), type: this.type(type), sir: { ...(this.sir(makeGlue(program, what, type)) as object), id: 0 } })),
    };
  }

  private meaning(fn: Fn, typeArgs: Type[]): Shape {
    const found = resolveCall(this.program, fn, typeArgs);
    switch (found.kind) {
      case "intrinsic":
        return make("Intrinsic", { name: found.name });
      case "foreign":
        return "Foreign";
      case "fn":
        return make("Fn", { callee: this.fns.of(found.fn), typeArgs: this.types(found.typeArgs) });
      case "virtual":
        return make("Virtual", { index: found.index });
      case "glue":
        return make("Glue", { what: upper(found.what), type: this.type(found.type) });
    }
  }

  private layout(type: Type, { size, used, align, variants, tag, niche, pieces }: Layout): Shape {
    const tagShape = (): Shape => {
      if (tag.kind === "none") return "None";
      if (tag.kind === "number") return make("Number", { offset: tag.offset, size: Number(tag.ll.slice(1)) / 8 });
      return make("Niche", { offset: tag.offset, empty: tag.empty });
    };
    return { size, used, align, variants, tag: tagShape(), niche, pieces, scalar: new Layouts().scalar(type) };
  }

  private static(data: StaticData): number {
    return this.statics.of(data);
  }

  // The tree of a function.
  body(body: Body): Shape {
    const locals = new Numbers<Local>();
    const labels = new Numbers<Label>();
    const frames = new Numbers<Frame>();
    frames.of(body.frame);
    const id = (local: Local): number => locals.of(local);
    const one = (hir: Hir): Shape => ({ type: this.type(hir.type), span: this.span(hir.span), kind: kind(hir) });
    const all = (parts: Hir[]): Shape[] => parts.map(one);
    const maybe = (hir: Hir | undefined): Shape | null => (hir ? one(hir) : null);
    const pattern = (value: Pattern): Shape => ({ type: this.type(value.type), span: this.span(value.span), kind: patternKind(value) });
    const patternKind = (value: Pattern): Shape => {
      switch (value.kind) {
        case "any":
          return "Any";
        case "bind":
          return make("Bind", { local: id(value.local), mode: upper(value.mode) });
        case "value":
          return typeof value.value === "string" ? make("Text", { text: value.value }) : make("Value", { value: scalar(value.value) });
        case "range":
          return make("Range", { min: wide(value.min), max: wide(value.max) });
        case "variant":
          return make("Variant", { variant: value.variant, fields: value.fields.map(pattern) });
        case "either":
          return make("Either", { patterns: value.patterns.map(pattern) });
      }
    };
    const arm = ({ pattern: value, guard, body: inside, span }: Arm): Shape => ({
      pattern: pattern(value),
      guard: guard && one(guard),
      body: one(inside),
      span: this.span(span),
    });
    const kind = (hir: Hir): Shape => {
      switch (hir.kind) {
        case "int":
          return make("Int", { value: wide(hir.value) });
        case "float":
          return make("Float", { value: new Fraction(hir.value) });
        case "bool":
          return make("Bool", { value: hir.value });
        case "str":
          return make("Str", { text: hir.text });
        case "unit":
          return "Unit";
        case "static":
          return make("Static", { data: this.static(hir.data) });
        case "local":
          return make("Local", { id: id(hir.local) });
        case "field":
          return make("Field", { base: one(hir.base), variant: hir.variant, index: hir.index });
        case "deref":
          return make("Deref", { base: one(hir.base) });
        case "item":
          return make("Item", { base: one(hir.base), index: one(hir.index) });
        case "temp":
        case "ret":
          return make(upper(hir.kind), { value: one(hir.value) });
        case "copy":
        case "move":
          return make(upper(hir.kind), { place: one(hir.place) });
        case "ref":
          return make("Ref", { place: one(hir.place), isMut: hir.isMut, lent: hir.limit ? { limit: this.limit(hir.limit), isGrowing: hir.isGrowing ?? false } : null });
        case "call":
          return make("Call", { callee: this.fns.of(hir.fn), typeArgs: this.types(hir.typeArgs), args: all(hir.args) });
        case "invoke":
          return make("Invoke", { callee: one(hir.callee), args: all(hir.args) });
        case "fnValue":
          return make("FnValue", { callee: this.fns.of(hir.fn), typeArgs: this.types(hir.typeArgs) });
        case "make":
          if (hir.order) return make("MakeInOrder", { variant: hir.variant, fields: all(hir.fields), order: hir.order });
          return make("Make", { variant: hir.variant, fields: all(hir.fields) });
        case "negate":
        case "not":
        case "convert":
        case "dyn":
          return make(upper(hir.kind), { arg: one(hir.arg) });
        case "math":
          return make("Math", { op: operators[hir.op], left: one(hir.left), right: one(hir.right), isProved: hir.isProved ?? false });
        case "compare":
          return make("Compare", { op: operators[hir.op], left: one(hir.left), right: one(hir.right) });
        case "both":
        case "either":
          return make(upper(hir.kind), { left: one(hir.left), right: one(hir.right) });
        case "limit":
          return make("Limit", { arg: one(hir.arg), limit: this.limit(hir.limit) });
        case "closure":
          return make("Closure", { frame: frames.of(hir.frame), params: hir.params.map(id), body: one(hir.body) });
        case "block":
          return make("Block", { body: all(hir.body), value: maybe(hir.value) });
        case "let":
          return make("Let", { local: id(hir.local), init: maybe(hir.init) });
        case "assign":
          return make("Assign", { place: one(hir.place), value: one(hir.value) });
        case "unpack":
          return make("Unpack", { locals: hir.locals.map((local) => (local ? id(local) : null)), value: one(hir.value) });
        case "if":
          return make("If", { cond: one(hir.cond), then: one(hir.then), otherwise: maybe(hir.else) });
        case "match":
          return make("Match", { subject: one(hir.subject), isOwn: hir.isOwn, arms: hir.arms.map(arm) });
        case "loop":
        case "defer":
          return make(upper(hir.kind), { body: one(hir.body) });
        case "label":
          return make("Label", { id: labels.of(hir.label), body: one(hir.body) });
        case "leave":
          return make("Leave", { id: labels.of(hir.label), value: maybe(hir.value) });
        case "trap":
          return make("Trap", { reason: hir.reason });
      }
    };
    const params = body.params.map(id);
    const value = one(body.value);
    const captures = [...frames.all].map(({ parent, captures: list }) => ({
      parent: parent && frames.has(parent) ? frames.of(parent) : null,
      captures: list.map(({ outer, inner, mode, span }) => ({ outer: id(outer), inner: id(inner), mode: upper(mode), span: this.span(span) })),
    }));
    return {
      params,
      value,
      locals: locals.all.map((local) => ({
        name: local.name,
        type: this.type(local.type),
        limit: this.limit(local.limit),
        isFixed: local.isFixed,
        span: this.span(local.span),
        isHidden: local.isHidden,
        isRead: local.isRead,
        isWritten: local.isWritten,
        frame: frames.has(local.frame) ? frames.of(local.frame) : 0,
        isSecret: local.isSecret ?? false,
        isTemp: local.isTemp ?? false,
        isWalk: local.isWalk ?? false,
        known: maybe(local.known),
        range: local.range && { min: wide(local.range.min), max: wide(local.range.max) },
      })),
      frames: captures,
    };
  }

  // The middle form of a function.
  sir(sir: SirFn): Shape {
    return {
      id: this.sirCount++,
      name: sir.name,
      module: this.modules.of(sir.module),
      isStd: sir.module.isStd,
      typeParams: sir.typeParams.map((param) => this.params.of(param)),
      locals: sir.locals.map(({ type, span, name, stands, isTrial = false, isWalk = false, limit }) => ({ type: this.type(type), span: this.span(span), name, stands, isTrial, isWalk, limit: this.limit(limit) })),
      paramCount: sir.paramCount,
      blocks: sir.blocks.map(({ stmts, term }) => ({ stmts: stmts.map((stmt) => ({ span: this.span(stmt.span), kind: this.stmt(stmt) })), term: { span: this.span(term.span), kind: this.term(term) } })),
      span: this.span(sir.span),
      decl: sir.fn && this.fns.of(sir.fn),
      isClosure: sir.isClosure,
      captures: sir.captures ?? [],
      isCut: sir.isCut ?? false,
    };
  }

  private place({ local, proj, type }: Place): Shape {
    return { local, proj: proj.map((step) => this.proj(step)), type: this.type(type) };
  }

  private proj(step: Proj): Shape {
    if (step.kind === "field") return make("Field", { variant: step.variant, index: step.index, type: this.type(step.type) });
    if (step.kind === "deref") return make("Deref", { type: this.type(step.type) });
    return make("Item", { index: this.operand(step.index), type: this.type(step.type) });
  }

  private operand(arg: Operand): Shape {
    const kind = (): Shape => {
      switch (arg.kind) {
        case "copy":
        case "move":
        case "peek":
          return make(upper(arg.kind), { place: this.place(arg.place) });
        case "const":
          return make("Const", { value: scalar(arg.value) });
        case "str":
        case "strRef":
          return make(upper(arg.kind), { text: arg.text });
        case "static":
          return make("Static", { data: this.static(arg.data) });
        case "unit":
          return "Unit";
      }
    };
    return { type: this.type(arg.type), kind: kind() };
  }

  private rvalue(value: Rvalue): Shape {
    const operand = (arg: Operand): Shape => this.operand(arg);
    switch (value.kind) {
      case "use":
      case "negate":
      case "not":
      case "convert":
      case "dyn":
        return make(upper(value.kind), { arg: operand(value.arg) });
      case "ref":
        return make("Ref", { place: this.place(value.place), isMut: value.isMut });
      case "math":
        return make("Math", { op: operators[value.op], left: operand(value.left), right: operand(value.right), isProved: value.isProved });
      case "compare":
        return make("Compare", { op: operators[value.op], left: operand(value.left), right: operand(value.right) });
      case "limit":
        return make("Limit", { arg: operand(value.arg), limit: this.limit(value.limit) });
      case "make":
        return make("Make", { variant: value.variant, fields: value.fields.map(operand) });
      case "tag":
        return make("Tag", { place: this.place(value.place) });
      case "fnValue":
        return make("FnValue", { callee: this.fns.of(value.fn), typeArgs: this.types(value.typeArgs) });
      case "closure":
        return make("Closure", { body: this.sir(value.body), env: operand(value.env) });
    }
  }

  private stmt(stmt: SirStmt): Shape {
    const args = (all: Operand[]): Shape[] => all.map((arg) => this.operand(arg));
    switch (stmt.kind) {
      case "assign":
        return make("Assign", { dest: this.place(stmt.dest), value: this.rvalue(stmt.value) });
      case "call":
        return make("Call", { dest: this.place(stmt.dest), callee: this.fns.of(stmt.fn), typeArgs: this.types(stmt.typeArgs), args: args(stmt.args), hold: upper(stmt.hold ?? "free"), isTail: stmt.isTail ?? false });
      case "invoke":
        return make("Invoke", { dest: this.place(stmt.dest), callee: this.operand(stmt.callee), args: args(stmt.args), hold: upper(stmt.hold ?? "free") });
      case "drop":
        return make("Drop", { place: this.place(stmt.place), flag: stmt.flag });
      case "forget":
      case "dead":
        return make(upper(stmt.kind), { local: stmt.local });
      case "unwinding":
        return make("Unwinding", { isOver: stmt.isOver });
    }
  }

  private term(term: Term): Shape {
    switch (term.kind) {
      case "goto":
        return make("Goto", { to: term.to });
      case "if":
        return make("If", { cond: this.operand(term.cond), then: term.then, otherwise: term.else });
      case "switch":
        return make("Switch", { value: this.operand(term.value), cases: term.cases.map(({ value, to }) => ({ value: wide(value), to })), otherwise: term.else });
      case "check":
        return make("Check", { to: term.to, unwind: term.unwind, isTrap: term.isTrap ?? false });
      case "trap":
        return make("Trap", { reason: term.reason, unwind: term.unwind });
      default:
        return upper(term.kind);
    }
  }
}

type Parts = { layouts: Map<Type, Layout>; calls: { fn: Fn; typeArgs: Type[] }[]; glues: { what: Glue; type: Type }[] };

// Runs the work and tells what was asked of the parts in the meantime.
function watched<T>(work: () => T): { made: T; parts: Parts } {
  const parts: Parts = { layouts: new Map(), calls: [], glues: [] };
  const seen = new Set<string>();
  const isNew = (key: string): boolean => !seen.has(key) && seen.add(key) !== undefined;
  const [{ of }, { calleeOf, glue }] = [Layouts.prototype, ModuleEmitter.prototype];
  Layouts.prototype.of = function (type) {
    const layout = of.call(this, type);
    parts.layouts.set(type, layout);
    return layout;
  };
  ModuleEmitter.prototype.calleeOf = function (fn, typeArgs, ...rest) {
    if (isNew(`${fn.id}<${typeArgs.map(({ key }) => key).join(",")}>`)) parts.calls.push({ fn, typeArgs });
    return calleeOf.call(this, fn, typeArgs, ...rest);
  };
  ModuleEmitter.prototype.glue = function (what, type) {
    if (isNew(`${what}:${type.key}`)) parts.glues.push({ what, type });
    return glue.call(this, what, type);
  };
  try {
    return { made: work(), parts };
  } finally {
    Layouts.prototype.of = of;
    Object.assign(ModuleEmitter.prototype, { calleeOf, glue });
  }
}

// The code is written with the same numbers in place of an infinity and NaN that the JSON has.
export function replaceOdd(sir: SirFn): void {
  for (const stmt of sir.blocks.flatMap((block) => block.stmts)) {
    for (const arg of operandsOf(stmt)) if (arg.kind === "const" && typeof arg.value === "number") arg.value = stand(arg.value);
    if (stmt.kind === "assign" && stmt.value.kind === "closure") replaceOdd(stmt.value.body);
  }
}

// What is written: the program, its tests, or the program with its functions `:hot` and a module of them.
export type Mode = "program" | "tests" | "hot";
export type WorldOptions = AnalyzeOptions & { mode?: Mode };
export type Written = {
  world: string;
  parts: string;
  // For `hot` also the module, and what else the build is made of.
  ll: string;
  module?: string;
  report?: string;
  // What the linker and JavaScript need to know besides the text.
  about: string;
};

function aboutOf({ imports, host }: Output): string {
  const text = (value: number | undefined): string | undefined => value?.toString();
  const functions = (host?.functions ?? []).map(({ name, params, ret, isSafe }) => ({
    name,
    params: params.map((param) => ({ name: param.name, kind: param.kind, min: text(param.min), max: text(param.max) })),
    kind: ret,
    isSafe,
  }));
  return JSON.stringify({ imports: Object.fromEntries([...imports].map(([library, names]) => [library, [...names]])), functions, hasMain: host?.hasMain });
}

function write(checked: Checked, options: WorldOptions): Omit<Written, "world" | "parts"> {
  if (options.mode !== "hot") {
    const output = options.mode === "tests" ? emitTests(checked, options) : emitProgram(checked, options);
    return { ll: output.ll, about: aboutOf(output) };
  }
  const { program, module, shapes, shared } = emitHotBuild(checked, options.system ?? hostSystem);
  const report = { rest: program.hot?.rest, moduleRest: module.hot?.rest, shapes: Object.fromEntries(shapes), shared_: shared };
  return { ll: program.ll, module: module.ll, report: JSON.stringify(report), about: aboutOf(program) };
}

// The world of a program after its code has been written, so that it has all the functions of the library that it needs,
// that code, and what its parts were asked for.
export function worldOf(path: string, options: WorldOptions = {}): Written {
  const checked = checkProgram(path, { ...options, isTest: options.mode === "tests", isHot: options.mode === "hot" });
  const { store, mainSir, testSirs } = checked;
  for (const sir of [...(mainSir ? [mainSir] : []), ...testSirs]) replaceOdd(sir);
  const of = store.of.bind(store);
  store.of = (fn) => {
    const sir = of(fn);
    replaceOdd(sir);
    return sir;
  };
  const { made, parts } = watched(() => write(checked, options));
  const world = new World(checked.program, checked);
  const text = toJson(world.all());
  return { world: text, ...made, parts: toJson(world.parts(parts)) };
}

// The world of a program with mistakes: the functions that have come out whole and what is wrong with who owns what in
// them. A program that cannot even be read has none.
export function wrongWorldOf(path: string, options: AnalyzeOptions = {}): { world: Shape; diags: Shape[] } | undefined {
  try {
    const analysis = inspectModules(loadModules(path, options), options);
    const { main, ...others } = analysis;
    const { fns, diags } = analysis.program;
    for (const fn of fns) if (fn.state === "failed") delete fn.body;
    // Nobody knows whether the mistakes are in `main` or in a test.
    const checked = checkOwners(diags.length === 0 && main ? { ...others, main } : { ...others, tests: [] });
    const world = new World(checked.program, checked);
    return { world: world.all(), diags: checked.diags.map((one) => world.diag(one)) };
  } catch (error) {
    if (error instanceof DiagError) return undefined;
    throw error;
  }
}

if (import.meta.main) {
  const [source, out, how, target] = process.argv.slice(2);
  if (!source || !out) throw new Error("self-world: program.synd out.json [program | tests | hot | wrong] [target]");
  const system = target ? { system: findSystem(target) } : {};
  const name = out.replace(/\.json$/, "");
  if (how === "wrong") {
    const wrong = wrongWorldOf(source, system);
    writeFileSync(out, toJson(wrong?.world));
    for (const one of wrong?.diags ?? []) console.log(toJson(one));
  } else {
    const { world, ll, module, parts } = worldOf(source, { ...system, mode: (how ?? "program") as Mode });
    writeFileSync(out, world);
    writeFileSync(`${name}.ll`, ll);
    if (module) writeFileSync(`${name}.ll.module`, module);
    writeFileSync(`${name}.parts.json`, parts);
  }
}
