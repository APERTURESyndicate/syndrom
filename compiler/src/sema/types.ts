import type { Span } from "../diag.ts";
import type { Adt, Trait } from "./defs.ts";
import { compareExact, showExact, type Exact } from "./exact.ts";

// `role` is told by the use: `list<T>` makes `T` a type and `array<int, N>` makes `N` a number (`sizes.ts`).
export type TypeParam = { id: number; name: string; bounds: TraitRef[]; role?: "size" | "type" };
export type TraitRef = { trait: Trait; args: Type[] };

type Shape =
  | { kind: "int"; bits: 8 | 16 | 32 | 64; isSigned: boolean }
  | { kind: "float"; bits: 32 | 64 }
  | { kind: "bool" }
  | { kind: "unit" }
  // The type of what does not end: `ret`, `break`, `exit 1`.
  | { kind: "never" }
  // The type of what has already been reported; it fits everywhere and causes no further errors.
  | { kind: "error" }
  | { kind: "tuple"; items: Type[] }
  | { kind: "array"; item: Type; size: Type }
  // The size of an array.
  | { kind: "count"; value: bigint }
  | { kind: "ref"; to: Type; isMut: boolean }
  | { kind: "ptr"; to: Type }
  | { kind: "adt"; def: Adt; args: Type[] }
  | { kind: "fn"; params: Type[]; ret: Type }
  | { kind: "dyn"; trait: Trait; args: Type[] }
  | { kind: "param"; param: TypeParam };

// Equal types are one object, so they are compared with `===`.
export type Type = Shape & { readonly key: string };
export type TypeOf<K extends Type["kind"]> = Extract<Type, { kind: K }>;

const interned = new Map<string, Type>();

function intern<S extends Shape>(key: string, shape: S): S & { key: string } {
  let type = interned.get(key);
  if (!type) interned.set(key, (type = { ...shape, key }));
  return type as S & { key: string };
}

const keys = (types: Type[]): string => types.map((type) => type.key).join(",");

export const boolType = intern("bool", { kind: "bool" });
export const unitType = intern("unit", { kind: "unit" });
export const neverType = intern("!", { kind: "never" });
export const errorType = intern("?", { kind: "error" });

export function intOf(bits: 8 | 16 | 32 | 64, isSigned: boolean): TypeOf<"int"> {
  return intern(`${isSigned ? "i" : "u"}${bits}`, { kind: "int", bits, isSigned });
}
export function floatOf(bits: 32 | 64): TypeOf<"float"> {
  return intern(`f${bits}`, { kind: "float", bits });
}
export const intType = intOf(64, true);
export const floatType = floatOf(64);
export const u8Type = intOf(8, false);
export const u64Type = intOf(64, false);

export const tupleOf = (items: Type[]): Type => intern(`(${keys(items)})`, { kind: "tuple", items });
export const countOf = (value: bigint): Type => intern(`#${value}`, { kind: "count", value });
export const arrayOf = (item: Type, size: Type): Type => intern(`[${item.key};${size.key}]`, { kind: "array", item, size });
export const ptrOf = (to: Type): Type => intern(`*${to.key}`, { kind: "ptr", to });
export const fnOf = (params: Type[], ret: Type): Type =>
  intern(`fn(${keys(params)})${ret.key}`, { kind: "fn", params, ret });
export const dynOf = ({ trait, args }: TraitRef): Type =>
  intern(args.length === 0 ? `dyn${trait.id}` : `dyn${trait.id}<${keys(args)}>`, { kind: "dyn", trait, args });
export const paramOf = (param: TypeParam): Type => intern(`$${param.id}`, { kind: "param", param });
export const adtOf = (def: Adt, args: Type[]): TypeOf<"adt"> =>
  intern(`@${def.id}<${keys(args)}>`, { kind: "adt", def, args });

export function refOf(to: Type, isMut: boolean): Type {
  if (to.kind === "error" || to.kind === "never") return to;
  return intern(`${isMut ? "&!" : "&"}${to.key}`, { kind: "ref", to, isMut });
}

export type Subst = ReadonlyMap<TypeParam, Type>;

export function mapType(type: Type, map: (part: Type) => Type): Type {
  switch (type.kind) {
    case "tuple":
      return tupleOf(type.items.map(map));
    case "array":
      return arrayOf(map(type.item), map(type.size));
    case "ref":
      return refOf(map(type.to), type.isMut);
    case "ptr":
      return ptrOf(map(type.to));
    case "adt":
      return type.args.length === 0 ? type : adtOf(type.def, type.args.map(map));
    case "fn":
      return fnOf(type.params.map(map), map(type.ret));
    case "dyn":
      return type.args.length === 0 ? type : dynOf({ trait: type.trait, args: type.args.map(map) });
    default:
      return type;
  }
}

export function substitute(type: Type, subst: Subst): Type {
  if (subst.size === 0) return type;
  const go = (part: Type): Type => (part.kind === "param" ? (subst.get(part.param) ?? part) : mapType(part, go));
  return go(type);
}

export function hasPart(type: Type, test: (part: Type) => boolean): boolean {
  let isFound = false;
  const go = (part: Type): Type => {
    if (!isFound && test(part)) isFound = true;
    return isFound ? part : mapType(part, go);
  };
  go(type);
  return isFound;
}

export function isGeneric(type: Type): boolean {
  return hasPart(type, (part) => part.kind === "param");
}

export function substOf(params: TypeParam[], args: Type[]): Map<TypeParam, Type> {
  const subst = new Map<TypeParam, Type>();
  params.forEach((param, at) => {
    const arg = args[at];
    if (arg) subst.set(param, arg);
  });
  return subst;
}

// The type of a part of a value: of a field, or of an element of a tuple.
export function partType(type: Type, variant: number, index: number): Type {
  const found =
    type.kind === "adt"
      ? type.def.variants[variant]?.fields[index]?.type
      : type.kind === "tuple"
        ? type.items[index]
        : undefined;
  if (!found) throw new Error(`partType: ${showType(type)} has no part ${variant}.${index}`);
  return type.kind === "adt" ? substitute(found, substOf(type.def.params, type.args)) : found;
}

const showArgs = (args: Type[]): string => (args.length === 0 ? "" : `<${args.map(showType).join(", ")}>`);

export const showTrait = ({ trait, args }: TraitRef): string => trait.name + showArgs(args);

const intNames: Record<string, string> = { i64: "int", f64: "float" };

export function showType(type: Type): string {
  switch (type.kind) {
    case "int":
    case "float":
      return intNames[type.key] ?? type.key;
    case "never":
      return "nothing";
    case "error":
      return "?";
    case "tuple":
      return `tuple<${type.items.map(showType).join(", ")}>`;
    case "array":
      return `array<${showType(type.item)}, ${showType(type.size)}>`;
    case "count":
      return String(type.value);
    case "ref":
      return `${type.isMut ? "mut" : "ref"} ${showType(type.to)}`;
    case "ptr":
      return `ptr<${showType(type.to)}>`;
    case "adt":
      return type.def.name + showArgs(type.args);
    case "fn":
      return `func<${[...type.params, type.ret].map(showType).join(", ")}>`;
    case "dyn":
      return `dyn<${showTrait(type)}>`;
    case "param":
      return type.param.name;
    default:
      return type.kind;
  }
}

export function isNumber(type: Type): type is TypeOf<"int"> | TypeOf<"float"> {
  return type.kind === "int" || type.kind === "float";
}

// Narrower than a plain "adt" on purpose: a false answer must not rule out the other structures.
export type LangType = TypeOf<"adt"> & { def: { lang: string } };

export function isAdt(type: Type, lang: string): type is LangType {
  return type.kind === "adt" && type.def.lang === lang;
}

export const isDecimal = (type: Type): type is LangType => isAdt(type, "decimal");
export const isFx = (type: Type): type is LangType => isAdt(type, "fx");
// Both kinds of numbers that are structures of the library and still are written as numbers.
export const isExact = (type: Type): type is LangType => isDecimal(type) || isFx(type);

export function derefType(type: Type): Type {
  let to = type;
  while (to.kind === "ref") to = to.to;
  return to;
}

export function intRange(type: TypeOf<"int">): { min: bigint; max: bigint } {
  const size = 2n ** BigInt(type.bits);
  return type.isSigned ? { min: -size / 2n, max: size / 2n - 1n } : { min: 0n, max: size - 1n };
}

// An end of a limit: a whole number, a `float`, or a number of `Fx` or `decimal`, which never goes through a `float`.
export type Border = bigint | number | Exact;

// The allowed values of a place. The type of a place does not include its limit.
export type Limit<B extends Border = Border> = {
  min?: B;
  max?: B;
  values?: string[];
  mode: "strict" | "clamp" | "wrap";
  // The bounds are those of the length: how many characters a `str` has, how many items a `list`.
  isLength?: true;
  // How the limit is written in the program, when what is compared is something else: the steps of an `Fx`.
  shown?: string;
  span: Span;
};

// What the back ends know: a limit of an integer or of a `float`.
export type PlainLimit = Limit<bigint | number>;

export const showBorder = (border: Border): string => (typeof border === "object" ? showExact(border) : String(border));

// A whole number as it is, an exact one without its point.
export const unitsOf = (border: Border): bigint => (typeof border === "object" ? border.units : BigInt(border));

// Both are ends for one type.
export function isBelow(a: Border, b: Border): boolean {
  if (typeof a === "object" && typeof b === "object") return compareExact(a, b) < 0;
  return a < b;
}

// Below zero, zero or above it.
export const signOf = (border: Border): number => Math.sign(Number(typeof border === "object" ? border.units : border));

export function showLimit(limit: Limit): string {
  const { min, max, values, shown } = limit;
  if (shown !== undefined) return shown;
  if (values) return `<enum: ${values.join(", ")}>`;
  if (min !== undefined && max !== undefined) return `<${showBorder(min)}..${showBorder(max)}>`;
  return min !== undefined ? `<min:${showBorder(min)}>` : `<max:${max === undefined ? "" : showBorder(max)}>`;
}

// What a program says that has met a value outside of its limit.
export const outOf = (limit: Limit): string => `${limit.isLength ? "length" : "value"} out of ${showLimit(limit)}`;

// Whether every value of `inner` is allowed by `outer`, so that no check is needed between them.
export function isWithin(inner: Limit | undefined, outer: Limit | undefined): boolean {
  if (!outer) return true;
  if (!inner) return false;
  if (outer.values) return inner.values !== undefined && inner.values.every((value) => outer.values?.includes(value));
  const isLowOk = outer.min === undefined || (inner.min !== undefined && !isBelow(inner.min, outer.min));
  const isHighOk = outer.max === undefined || (inner.max !== undefined && !isBelow(outer.max, inner.max));
  return isLowOk && isHighOk;
}
