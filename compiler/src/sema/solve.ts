import type { Fn, Impl, Trait } from "./defs.ts";
import {
  derefType,
  errorType,
  hasPart,
  isAdt,
  isGeneric,
  paramOf,
  substitute,
  substOf,
  type LangType,
  type Subst,
  type TraitRef,
  type Type,
  type TypeOf,
  type TypeParam,
} from "./types.ts";

// Matches a type that mentions `open` parameters against a real one and fills in what they stand for.
export function unify(pattern: Type, actual: Type, open: ReadonlySet<TypeParam>, subst: Map<TypeParam, Type>): boolean {
  if (pattern.kind === "param" && open.has(pattern.param)) {
    const known = subst.get(pattern.param);
    if (known) return known === actual || actual.kind === "error" || known.kind === "error";
    subst.set(pattern.param, actual);
    return true;
  }
  if (actual.kind === "error" || pattern.kind === "error") return true;
  const all = (left: Type[], right: Type[]): boolean =>
    left.length === right.length && left.every((part, at) => unify(part, right[at] ?? part, open, subst));
  switch (pattern.kind) {
    case "tuple":
      return actual.kind === "tuple" && all(pattern.items, actual.items);
    case "array":
      return actual.kind === "array" && all([pattern.item, pattern.size], [actual.item, actual.size]);
    case "ref":
      return actual.kind === "ref" && pattern.isMut === actual.isMut && unify(pattern.to, actual.to, open, subst);
    case "ptr":
      return actual.kind === "ptr" && unify(pattern.to, actual.to, open, subst);
    case "adt":
      return actual.kind === "adt" && pattern.def === actual.def && all(pattern.args, actual.args);
    case "fn":
      return actual.kind === "fn" && all([...pattern.params, pattern.ret], [...actual.params, actual.ret]);
    case "dyn":
      return actual.kind === "dyn" && pattern.trait === actual.trait && all(pattern.args, actual.args);
    default:
      return pattern === actual;
  }
}

// The key under which implementations for a type are filed; those for a bare `T` go under "any".
export function headOf(type: Type): string {
  switch (type.kind) {
    case "adt":
      return `@${type.def.id}`;
    case "param":
      return "any";
    case "tuple":
    case "array":
    case "ref":
    case "ptr":
    case "fn":
    case "dyn":
      return type.kind;
    default:
      return type.key;
  }
}

// How a type satisfies a contract: by an `impl`, by a bound of a parameter, or because all its parts do.
export type Proof = { kind: "impl"; impl: Impl; args: Type[] } | { kind: "bound" } | { kind: "derived" };

// `Copy` implies `Clone`, `Ord` implies `Eq`; `_Int`, `_Float` and `_Num` are the kinds of numbers.
const kinds = ["_num", "_int", "_float"];
const implied: Record<string, string[]> = {
  copy: ["_cell", ...kinds],
  clone: ["copy", "_cell", ...kinds],
  eq: ["ord", ...kinds],
  ord: kinds,
  hash: ["_int"],
  display: kinds,
  default: kinds,
  send: kinds,
  sync: kinds,
  _num: ["_int", "_float"],
};

export class Solver {
  private readonly traitImpls = new Map<Trait, Map<string, Impl[]>>();
  private readonly ownImpls = new Map<string, Impl[]>();
  private readonly proofs = new Map<string, Proof | undefined>();
  private readonly traitsByLang = new Map<string, Trait>();
  // In the order in which they were read.
  readonly traits: Trait[] = [];
  readonly impls: Impl[] = [];

  addTrait(trait: Trait): void {
    this.traits.push(trait);
    if (trait.lang) this.traitsByLang.set(trait.lang, trait);
  }

  trait(lang: string): Trait {
    const trait = this.traitsByLang.get(lang);
    if (!trait) throw new Error(`Solver: no trait ${lang} in the standard library`);
    return trait;
  }

  addImpl(impl: Impl): void {
    this.impls.push(impl);
    let byHead = this.ownImpls;
    if (impl.trait) {
      byHead = this.traitImpls.get(impl.trait.trait) ?? new Map<string, Impl[]>();
      this.traitImpls.set(impl.trait.trait, byHead);
    }
    const head = headOf(impl.self);
    byHead.set(head, [...(byHead.get(head) ?? []), impl]);
    this.proofs.clear();
  }

  implsOf(trait: Trait, type: Type): Impl[] {
    const byHead = this.traitImpls.get(trait);
    return [...(byHead?.get(headOf(type)) ?? []), ...(byHead?.get("any") ?? [])];
  }

  // The functions of the type itself, those of its contracts and, for a parameter, those of its bounds.
  methodsOf(type: Type, name: string): { fn: Fn; impl?: Impl }[] {
    const found: { fn: Fn; impl?: Impl }[] = [];
    for (const head of new Set([headOf(type), "any"])) {
      for (const impl of this.ownImpls.get(head) ?? []) {
        if (head === "any" && this.kindFor(type, impl) === false) continue;
        for (const fn of impl.methods.get(name) ?? []) found.push({ fn, impl });
      }
    }
    return found;
  }

  // `abs` is not offered to a string: the operations of numbers belong to numbers alone.
  private kindFor(type: Type, impl: Impl): boolean | undefined {
    const kind = impl.params[0]?.bounds.find((bound) => bound.trait.name.startsWith("_"));
    return kind && this.has(type, kind.trait);
  }

  methodNames(type: Type): string[] {
    const head = headOf(type);
    const ofNumbers = head === "any" ? [] : (this.ownImpls.get("any") ?? []).filter((impl) => this.kindFor(type, impl));
    const own = [...(this.ownImpls.get(head) ?? []), ...ofNumbers].flatMap((impl) => [...impl.methods.keys()]);
    const traits = [...this.traitImpls.keys()].filter((trait) => this.has(type, trait));
    return [...new Set([...own, ...traits.flatMap((trait) => [...trait.methods.keys()])])];
  }

  // Whether values of any type have such an operation.
  isMethodName(name: string): boolean {
    const has = ({ methods }: { methods: ReadonlyMap<string, unknown> }): boolean => methods.has(name);
    return [...this.traitImpls.keys()].some(has) || [...this.ownImpls.values()].some((impls) => impls.some(has));
  }

  traitMethods(type: Type, name: string): Fn[] {
    const found: Fn[] = [];
    if (type.kind === "dyn") {
      const fn = type.trait.methods.get(name);
      return fn ? [fn] : [];
    }
    const traits = new Set<Trait>([...this.traitImpls.keys(), ...this.traitsByLang.values()]);
    if (type.kind === "param") for (const bound of type.param.bounds) traits.add(bound.trait);
    for (const trait of traits) {
      const fn = trait.methods.get(name);
      // Only the compiler calls a destructor.
      if (fn && trait.lang !== "drop" && this.has(type, trait)) found.push(fn);
    }
    return found;
  }

  // Without `args` any types behind the parameters of the contract will do.
  has(type: Type, trait: Trait | string, args?: Type[]): boolean {
    return this.prove(type, typeof trait === "string" ? this.trait(trait) : trait, args) !== undefined;
  }

  // The first bound that the type does not satisfy; `subst` tells what stands behind the other parameters.
  satisfies(type: Type, bounds: TraitRef[], subst: Subst, open?: ReadonlySet<TypeParam>): TraitRef | undefined {
    const isOpen = (arg: Type): boolean => hasPart(arg, (part) => part.kind === "param" && open?.has(part.param) === true && !subst.has(part.param));
    for (const { trait, args } of bounds) {
      const wanted = args.map((arg) => substitute(arg, subst));
      if (!this.has(type, trait, args.some(isOpen) ? undefined : wanted)) return { trait, args: wanted };
    }
    return undefined;
  }

  // Whether one of the contracts that are asked for gives this one too.
  isAsked(wanted: TraitRef, asked: TraitRef[]): boolean {
    const { lang } = wanted.trait;
    return asked.some(({ trait, args }) => {
      if (trait === wanted.trait) return args.every((arg, at) => arg === wanted.args[at]);
      return lang !== undefined && implied[lang]?.includes(trait.lang ?? "") === true;
    });
  }

  // For which types behind the parameters of the contract the type satisfies it; `undefined` when for endlessly many.
  argsOf(type: Type, trait: Trait): Type[][] | undefined {
    const found: Type[][] = [];
    if (type.kind === "dyn" && type.trait === trait) found.push(type.args);
    if (type.kind === "param") for (const bound of type.param.bounds) if (bound.trait === trait) found.push(bound.args);
    for (const impl of this.implsOf(trait, type)) {
      const known = this.matchImpl(impl, type);
      if (!known) continue;
      if (known.includes(errorType)) return undefined;
      const subst = substOf(impl.params, known);
      found.push((impl.trait?.args ?? []).map((arg) => substitute(arg, subst)));
    }
    return found;
  }

  prove(type: Type, trait: Trait, args?: Type[]): Proof | undefined {
    const isExact = args !== undefined && args.length > 0;
    const key = `${type.key}:${trait.id}${isExact ? `<${args.map((arg) => arg.key).join(",")}>` : ""}`;
    if (this.proofs.has(key)) return this.proofs.get(key);
    // A recursive type is assumed to satisfy the contract while its own parts are being looked at.
    this.proofs.set(key, { kind: "derived" });
    const from = this.proofs.size;
    const proof = this.search(type, trait, isExact ? args : undefined);
    // What was proved on the way may rest on the assumption that has just failed.
    if (!proof) for (const other of [...this.proofs.keys()].slice(from)) this.proofs.delete(other);
    this.proofs.set(key, proof);
    return proof;
  }

  // What stands behind the parameters of the `impl`; `error` for those that only the contract would tell.
  matchImpl(impl: Impl, type: Type, args?: Type[]): Type[] | undefined {
    const subst = new Map<TypeParam, Type>();
    const open = new Set(impl.params);
    if (!unify(impl.self, type, open, subst)) return undefined;
    const own = impl.trait?.args ?? [];
    if (args && !own.every((arg, at) => unify(arg, args[at] ?? arg, open, subst))) return undefined;
    for (const param of impl.params) {
      const arg = subst.get(param);
      if (arg ? this.satisfies(arg, param.bounds, subst, open) : args || own.length === 0) return undefined;
    }
    return impl.params.map((param) => subst.get(param) ?? errorType);
  }

  private search(type: Type, trait: Trait, args?: Type[]): Proof | undefined {
    if (type.kind === "error" || type.kind === "never") return { kind: "derived" };
    const { lang } = trait;
    const fits = (known: Type[]): boolean => !args || known.every((arg, at) => arg === args[at]);
    if (type.kind === "param") {
      const isBound = type.param.bounds.some(
        (bound) => (bound.trait === trait && fits(bound.args)) || (lang && implied[lang]?.includes(bound.trait.lang ?? "")),
      );
      if (isBound) return { kind: "bound" };
    }
    if (type.kind === "dyn" && type.trait === trait && fits(type.args)) return { kind: "bound" };
    for (const impl of this.implsOf(trait, type)) {
      const known = this.matchImpl(impl, type, args);
      if (known) return { kind: "impl", impl, args: known };
    }
    return lang && this.isDerived(type, lang) ? { kind: "derived" } : undefined;
  }

  private isDerived(type: Type, lang: string): boolean {
    const all = (types: Type[]): boolean => types.every((part) => this.has(part, lang));
    switch (lang) {
      case "_int":
      case "_float":
        return type.kind === lang.slice(1);
      case "_num":
        return type.kind === "int" || type.kind === "float";
      case "copy":
        return this.isCopyType(type);
      case "clone":
        // A function that has captured something refuses when the program runs: its type does not show that.
        if (type.kind === "fn" || this.has(type, "copy")) return true;
        return this.isPlain(type, true) && all(this.partsOf(type));
      case "eq":
      case "hash":
        if (type.kind === "int" || type.kind === "bool" || type.kind === "unit") return true;
        // Two NaN are not equal, so a float is no key.
        if (type.kind === "float") return lang === "eq";
        if (type.kind === "ref") return this.has(type.to, lang);
        return this.isPlain(type) && all(this.partsOf(type));
      case "ord":
        if (type.kind === "ref") return this.has(type.to, lang);
        return type.kind === "tuple" && all(type.items);
      case "default":
        if (type.kind === "tuple") return all(type.items);
        if (type.kind === "array") return this.has(type.item, lang);
        return ["int", "float", "bool", "unit"].includes(type.kind);
      case "display":
        return type.kind === "ref" && this.has(type.to, lang);
      case "_cell":
        return type.kind === "int" || type.kind === "bool";
      case "_owned":
        return !this.mayHoldLoans(type);
      case "send":
      case "sync":
        if (type.kind === "ptr" || type.kind === "dyn" || type.kind === "fn") return false;
        if (type.kind === "ref") return this.has(type.to, "sync");
        if (type.kind === "param") return false;
        return all(this.partsOf(type));
      default:
        return false;
    }
  }

  // Structures and enumerations that own no resource of their own are compared and cloned part by part.
  private isPlain(type: Type, withFns = false): boolean {
    if (type.kind === "tuple" || type.kind === "array") return true;
    return type.kind === "adt" && !this.implsOf(this.trait("drop"), type).length && !this.hasPointer(type, withFns);
  }

  private hasPointer(type: TypeOf<"adt">, withFns: boolean): boolean {
    // What the library keeps in a function, as `gen` does, is at work, and a copy of it would be at work too.
    const isHandle = withFns && type.def.module.isStd && type.def.variants.some(({ fields }) => fields.some((field) => this.keepsFns(field.type)));
    return isHandle || this.partsOf(type).some((part) => part.kind === "ptr" || (part.kind === "fn" && !withFns) || part.kind === "dyn");
  }

  private isCopyType(type: Type): boolean {
    switch (type.kind) {
      case "int":
      case "float":
      case "bool":
      case "unit":
      case "ptr":
      case "count":
        return true;
      case "ref":
        return !type.isMut;
      case "tuple":
        return type.items.every((part) => this.has(part, "copy"));
      case "array":
        return this.has(type.item, "copy");
      case "adt": {
        // An enumeration of bare names is a number with names.
        const isNames = type.def.kind === "enum" && type.def.variants.every((variant) => variant.fields.length === 0);
        if (!isNames && !type.def.markers.has("copy")) return false;
        return this.partsOf(type).every((part) => this.has(part, "copy"));
      }
      default:
        return false;
    }
  }

  isCopy(type: Type): boolean {
    return this.has(type, "copy");
  }

  partsOf(type: Type): Type[] {
    if (type.kind === "tuple") return type.items;
    if (type.kind === "array") return [type.item];
    if (type.kind !== "adt") return [];
    const subst: Subst = substOf(type.def.params, type.args);
    return type.def.variants.flatMap((variant) => variant.fields.map((field) => substitute(field.type, subst)));
  }

  // Whether a value has to be released: it owns memory or its type has a `Drop`.
  needsDrop(type: Type): boolean {
    const known = this.drops.get(type);
    if (known !== undefined) return known;
    this.drops.set(type, false);
    const isOwner = type.kind === "dyn" || type.kind === "fn" || (type.kind === "param" && !this.isCopy(type));
    const needs =
      isOwner || this.implsOf(this.trait("drop"), type).length > 0 || this.partsOf(type).some((part) => this.needsDrop(part));
    this.drops.set(type, needs);
    return needs;
  }

  private readonly drops = new Map<Type, boolean>();

  // Whether the release of a value runs code that may look through its references. The containers of the library
  // only release what they hold.
  looksOnDrop(type: Type): boolean {
    return this.contains(type, "looks", (part) => {
      if (isTask(part)) return true;
      if (part.kind !== "adt" || this.implsOf(this.trait("drop"), part).length === 0) return false;
      if (!part.def.module.isStd) return this.showsLoans(part);
      return part.def.variants.some((variant) => variant.fields.some((field) => this.holdsRef(field.type)));
    });
  }

  hasZero(type: Type): boolean {
    if (type.kind === "int" || type.kind === "float" || type.kind === "bool" || type.kind === "unit") return true;
    if (isOption(type) || isAdt(type, "str") || this.has(type, "default")) return true;
    if (type.kind === "array") return this.has(type.item, "clone") && this.hasZero(type.item);
    if (type.kind !== "adt" || type.def.kind !== "struct" || type.def.module.isStd) return false;
    const subst = substOf(type.def.params, type.args);
    return (type.def.variants[0]?.fields ?? []).every((field) => !field.isRequired && (field.default || this.hasZero(substitute(field.type, subst))));
  }

  // Whether other tasks may change a part of the value while a reference to it is in use.
  isRacy(type: Type): boolean {
    return this.contains(type, "racy", (part) => part.kind === "adt" && part.def.markers.has("racy"));
  }

  // Whether a value has references inside it, so that it must not outlive what they point to.
  holdsRef(type: Type): boolean {
    return this.contains(type, "ref", (part) => part.kind === "ref");
  }

  // The same with those whose references do not show in the type: what a function has captured or a `dyn` holds.
  showsLoans(type: Type): boolean {
    return this.contains(type, "loans", (part) => ["ref", "fn", "dyn"].includes(part.kind) || isTask(part));
  }

  // Whether the type shows that a reference which a function is given may stay in such a value. That a `dyn`, a task or
  // one of the functions in there holds it does not show, so it is forbidden, unless they get references inside of
  // their arguments: those may stay there.
  keepsRefs(type: Type): boolean {
    return this.contains(type, "keeps", (part) => {
      if (part.kind === "fn") return part.params.some((param) => this.holdsRef(derefType(param)));
      return part.kind === "ref";
    });
  }

  // Whether there may be a function in such a value, or behind a reference in it: what it has captured does not show.
  hidesLoans(type: Type): boolean {
    return this.contains(type, "hides", (part) => {
      return part.kind === "ref" ? this.hidesLoans(part.to) : part.kind === "param" || this.keepsFns(part);
    });
  }

  // And with a type parameter, which may turn out to be any of these.
  mayHoldLoans(type: Type): boolean {
    return this.contains(type, "any", (part) => ["ref", "fn", "dyn", "param"].includes(part.kind) || isTask(part));
  }

  // Whether a reference to something in such a value, or behind it, may stay in what `keeper` is. What lies behind a
  // plain reference has loans of its own.
  canKeep(keeper: Type, lent: Type, isMut: boolean): boolean {
    if (this.hidesLoans(keeper)) return true;
    const refs = this.within(keeper).filter((part) => part.kind === "ref" && (isMut || !part.isMut));
    if (refs.length === 0) return false;
    const parts = this.within(lent, true);
    if (parts.some((part) => isGeneric(part) || part.kind === "dyn" || isTask(part))) return true;
    return refs.some((ref) => ref.kind === "ref" && (isGeneric(ref.to) || parts.some((part) => isSeenAs(part, ref.to))));
  }

  // Whether such a reference may get to a function in `keeper` inside of an argument.
  takesIn(keeper: Type, lent: Type, isMut: boolean): boolean {
    return this.within(keeper).some((part) => {
      return isTask(part) || (part.kind === "fn" && part.params.some((param) => this.canKeep(derefType(param), lent, isMut)));
    });
  }

  // The first parameter to which a reference may stay in another one after a call, as the types of the function show.
  keptParam({ params }: Fn): { name: string; keeper: string } | undefined {
    for (const keeper of params) {
      if (!this.keepsRefs(keeper.type)) continue;
      const isChanged = (keeper.passed.kind === "ref" && keeper.passed.isMut) || this.showsMut(keeper.type);
      const lent = params.find((one) => {
        return one !== keeper && one.passed.kind === "ref" && this[isChanged ? "canKeep" : "takesIn"](keeper.type, one.type, one.passed.isMut);
      });
      if (lent) return { name: lent.name, keeper: keeper.name };
    }
    return undefined;
  }

  // Where something can be put through what lies in such a value: into what its references open, and by its functions
  // into what they have captured, though only what the types of their parameters show.
  openedBy(type: Type): Type[] {
    const parts = this.within(type);
    if (parts.some((part) => part.kind === "param" || isTask(part) || (part.kind === "dyn" && this.handsOut(part)))) return [type];
    return parts.flatMap((part) => {
      if (part.kind === "fn") return part.params.map(derefType);
      if (part.kind === "dyn") return [...part.trait.methods.values()].flatMap(({ params, hasSelf }) => params.slice(hasSelf ? 1 : 0).map((param) => param.type));
      return part.kind === "ref" && part.isMut ? [part.to] : [];
    });
  }

  // Whether an operation of the contract gives something that may be open itself.
  private handsOut({ trait }: TypeOf<"dyn">): boolean {
    return [...trait.methods.values()].some((fn) => this.mayHoldLoans(fn.ret));
  }

  // The type and all the types of its parts, also behind references, though not behind plain ones with `isLent`, and as
  // what its functions return.
  private within(type: Type, isLent = false): Type[] {
    const cache = isLent ? this.lentParts : this.parts;
    const known = cache.get(type);
    if (known) return known;
    const all = new Set([type]);
    for (const part of all) {
      if (part.kind === "ptr" || (part.kind === "ref" && (part.isMut || !isLent))) all.add(part.to);
      if (part.kind === "fn") all.add(part.ret);
      if (part.kind === "adt") for (const arg of part.args) all.add(arg);
      for (const one of this.partsOf(part)) all.add(one);
    }
    const found = [...all];
    cache.set(type, found);
    return found;
  }

  private readonly parts = new Map<Type, Type[]>();
  private readonly lentParts = new Map<Type, Type[]>();

  // Whether a part of such a value is a reference that lets others into the place where it leads.
  nestsOpen(type: Type): boolean {
    if (!this.mayHoldLoans(type)) return false;
    const all = new Set([type]);
    for (const part of all) {
      if (part.kind === "ref" && part.isMut && this.mayHoldLoans(part.to)) return true;
      if (part.kind === "ref" || part.kind === "ptr") all.add(part.to);
      if (part.kind === "adt" && part.def.module.isStd) for (const arg of part.args) all.add(arg);
      for (const one of this.partsOf(part)) all.add(one);
    }
    return false;
  }

  // What is left without the references to it and, with `isAll`, without an `option` or a `result` around it: there
  // is only one reference in there, as good as itself.
  bare(type: Type, isAll: boolean): Type {
    if (type.kind === "ref") return this.bare(type.to, isAll);
    if (!isAll || (!isOption(type) && !isResult(type))) return type;
    const holders = type.args.filter((arg) => this.mayHoldLoans(arg));
    return holders.length === 1 && holders[0] ? this.bare(holders[0], true) : type;
  }

  // Whether a reference may be among the parts of such a value, not counting what a function has captured.
  showsRefs(type: Type): boolean {
    return this.contains(type, "shown", (part) => ["ref", "dyn", "param"].includes(part.kind));
  }

  // The numbers of the type parameters `T` for which the function may hand out a function of its own that takes a `T`:
  // by its result, by what it is lent for changes or by an argument of a function that it is given.
  keepersOf(fn: Fn): number[] {
    if (fn.makes || fn.typeParams.length === 0) return [];
    const known = this.keepers.get(fn);
    if (known) return known;
    const found = new Set<Type>();
    const seen = new Set<string>();
    const look = (type: Type, isOut: boolean): void => {
      const key = `${isOut} ${type.key}`;
      if (!this.keepsFns(type) || seen.has(key)) return;
      seen.add(key);
      if (type.kind === "ref") {
        look(type.to, isOut);
        if (type.isMut) look(type.to, !isOut);
      } else if (type.kind === "fn") {
        if (isOut) for (const param of type.params) if (param.kind === "param") found.add(param);
        for (const param of type.params) look(param, !isOut);
        look(type.ret, isOut);
      } else {
        for (const part of [...(type.kind === "adt" ? type.args : []), ...this.partsOf(type)]) {
          look(part, isOut);
          if (type.kind === "adt" && this.changesInside(type)) look(part, !isOut);
        }
      }
    };
    look(fn.ret, true);
    for (const param of fn.params) look(param.passed, false);
    const all = fn.typeParams.flatMap((param, at) => (found.has(paramOf(param)) ? [at] : []));
    this.keepers.set(fn, all);
    return all;
  }

  private readonly keepers = new Map<Fn, number[]>();

  // Whether a reference that allows changes may be among the parts of such a value, not counting what a function has
  // captured.
  showsMut(type: Type): boolean {
    return this.contains(type, "mut", (part) => (part.kind === "ref" && (part.isMut || this.showsMut(part.to))) || part.kind === "dyn" || part.kind === "param");
  }

  // Whether a function in such a value can let a reference that allows changes out of what it has captured: by its result,
  // into what it is given, or as an argument of a function that it is given.
  handsMut(type: Type): boolean {
    return this.contains(type, "hands", (part) => {
      if (part.kind === "ref") return this.handsMut(part.to);
      if (part.kind !== "fn") return false;
      return this.showsMut(part.ret) || this.handsMut(part.ret) || part.params.some((param) => this.takesMut(param));
    });
  }

  private takesMut(type: Type): boolean {
    if (type.kind === "ref" && type.isMut && this.showsMut(type.to)) return true;
    return this.contains(derefType(type), "takes", (part) => {
      if (part.kind === "ref") return part.isMut && this.showsMut(part.to);
      return part.kind === "fn" && part.params.some((param) => this.showsMut(param) || this.handsMut(param));
    });
  }

  // Whether a function may leave another one behind that it has made itself: in its result, or in what it may change.
  leavesFns({ ret, params }: Fn): boolean {
    const isMade = (type: Type): boolean => this.contains(derefType(type), "made", (part) => part.kind === "fn" || part.kind === "dyn" || (part.kind === "ref" && isMade(part.to)));
    return isMade(ret) || params.some(({ passed }) => this.changesInside(passed) && isMade(passed));
  }

  // Whether a function can stay in such a value. A contract of the program may hide one in its own type.
  keepsFns(type: Type): boolean {
    return this.contains(type, "fns", (part) => part.kind === "fn" || part.kind === "dyn" || isTask(part) || isForeign(part));
  }

  // Whether something can be changed through a value that nobody may change itself.
  changesInside(type: Type): boolean {
    return this.contains(type, "changes", (part) => {
      if (part.kind === "ref") return part.isMut || this.changesInside(part.to);
      return part.kind === "dyn" || (part.kind === "adt" && part.def.markers.has("racy")) || isForeign(part);
    });
  }

  // Whether a function of this type can take what it has captured out of itself: by its result, or into what it is given.
  givesAway({ params, ret }: TypeOf<"fn">): boolean {
    return this.mayHoldLoans(ret) || params.some((type) => this.mayHoldLoans(derefType(type)) && this.changesInside(type));
  }

  private contains(type: Type, name: string, test: (part: Type) => boolean): boolean {
    if (test(type)) return true;
    if (type.kind !== "adt" && type.kind !== "tuple" && type.kind !== "array") return false;
    const key = `${name} ${type.key}`;
    const known = this.holders.get(key);
    if (known !== undefined) return known;
    this.holders.set(key, false);
    this.guessed.push(key);
    const isOutermost = this.guessed.length === 1;
    const parts = type.kind === "adt" ? [...type.args, ...this.partsOf(type)] : this.partsOf(type);
    const isFound = parts.some((part) => this.contains(part, name, test));
    this.holders.set(key, isFound);
    if (isOutermost) {
      // A type that contains itself was taken for clean on the way: such answers hold only if all of them are "no".
      const hasHit = this.guessed.some((one) => this.holders.get(one));
      if (hasHit) for (const one of this.guessed) if (!this.holders.get(one)) this.holders.delete(one);
      this.guessed.length = 0;
    }
    return isFound;
  }

  private readonly holders = new Map<string, boolean>();
  private readonly guessed: string[] = [];
}

// What a sequence consists of: a part of an array is seen as a list, and a text as bytes.
function itemOf(type: Type): Type | undefined {
  if (type.kind === "array") return type.item;
  if (isAdt(type, "list")) return type.args[0];
  return undefined;
}

const isBytes = (type: Type): boolean => {
  const item = itemOf(type);
  return isAdt(type, "str") || (item?.kind === "int" && item.bits === 8 && !item.isSigned);
};

// Whether a reference to a value of the one type may be a reference to one of the other.
function isSeenAs(type: Type, other: Type): boolean {
  if (type === other || (isBytes(type) && isBytes(other))) return true;
  const [mine, wanted] = [itemOf(type), itemOf(other)];
  return mine !== undefined && mine === wanted;
}

// A task looks at what it has captured, which its type does not show, and ends together with its handle.
const isTask = (type: Type): boolean => isAdt(type, "task") || isAdt(type, "_children");

// A type parameter with a contract of the program: its functions may do anything with what they are given.
const isForeign = (type: Type): boolean => type.kind === "param" && type.param.bounds.some(({ trait }) => !trait.module.isStd);

// A value on the heap that is used like the value itself: `box<T>` and the read-only `shared<T>`. A `view<T>` is used like
// a list.
export function isBoxed(type: Type): type is LangType {
  return ["box", "shared", "locked", "atomic", "view"].some((lang) => isAdt(type, lang));
}

export function isOption(type: Type): type is LangType {
  return isAdt(type, "option");
}

export function isResult(type: Type): type is LangType {
  return isAdt(type, "result");
}
