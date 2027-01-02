import type { Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import { exactOf, type Exact } from "../sema/exact.ts";
import type { Hir } from "../sema/hir.ts";
import { derefType, intRange, intType, isAdt, isBelow, isDecimal, isExact, isWithin, showBorder, showLimit, unitsOf, type Limit, type Type } from "../sema/types.ts";

export type Interval = { min: bigint; max: bigint };

// What is known about a whole number before the program runs.
export function intervalOf(hir: Hir): Interval | undefined {
  switch (hir.kind) {
    case "int":
      return { min: hir.value, max: hir.value };
    case "copy":
    case "move":
    case "ref":
      return intervalOf(hir.place);
    case "deref":
      return intervalOf(hir.base);
    case "temp":
      return intervalOf(hir.value);
    case "convert":
      return hir.type.kind === "int" ? intervalOf(hir.arg) : undefined;
    case "local": {
      const { known, range, limit, type } = hir.local;
      if (known) return intervalOf(known);
      if (range) return range;
      // A function that takes `:mut` changes a copy, and what it leaves there is checked: the limit always holds.
      return ofLimit(limit, type);
    }
    case "field": {
      const { type } = hir.base;
      return type.kind === "adt" ? ofLimit(type.def.variants[hir.variant]?.fields[hir.index]?.limit, hir.type) : undefined;
    }
    case "limit":
      return ofLimit(hir.limit, hir.type);
    case "call":
      return ofLimit(hir.fn.retLimit, hir.type);
    case "negate": {
      const arg = intervalOf(hir.arg);
      return arg && { min: -arg.max, max: -arg.min };
    }
    case "math":
      return ofMath(hir.op, hir.left, hir.right);
    default:
      return undefined;
  }
}

function ofLimit(limit: Limit | undefined, type: Hir["type"]): Interval | undefined {
  const int = type.kind === "ref" ? type.to : type;
  if (!limit || int.kind !== "int" || limit.values) return undefined;
  const range = intRange(int);
  return {
    min: typeof limit.min === "bigint" ? limit.min : range.min,
    max: typeof limit.max === "bigint" ? limit.max : range.max,
  };
}

// What is known about the length of a string or of a list.
function lengthOf(hir: Hir): Interval | undefined {
  switch (hir.kind) {
    case "str":
      return exactly([...hir.text].length);
    case "copy":
    case "move":
    case "ref":
      return lengthOf(hir.place);
    case "deref":
      return lengthOf(hir.base);
    case "temp":
      return lengthOf(hir.value);
    case "local":
      return hir.local.known ? lengthOf(hir.local.known) : ofCount(hir.local.limit);
    case "field":
      return ofCount(limitOf(hir));
    case "limit":
      return ofCount(hir.limit);
    case "call":
      return isNamed(hir, "_list_new") && hir.args[0]?.kind === "int" && hir.args[0].value === 0n ? exactly(0) : ofCount(hir.fn.retLimit);
    case "block": {
      // `[a, b]`: a new list and one call for each item.
      const [first, ...rest] = hir.body;
      const isSpelled = first?.kind === "let" && first.init && isNamed(first.init, "_list_new") && rest.every((one) => isNamed(one, "_list_put"));
      return isSpelled ? exactly(rest.length) : undefined;
    }
    default:
      return undefined;
  }
}

const exactly = (count: number): Interval => ({ min: BigInt(count), max: BigInt(count) });

const isNamed = (hir: Hir, name: string): boolean => hir.kind === "call" && hir.fn.module.isStd && hir.fn.name === name;

const ofCount = (limit: Limit | undefined): Interval | undefined =>
  limit?.isLength && { min: unitsOf(limit.min ?? 0), max: limit.max === undefined ? widest : unitsOf(limit.max) };

// The number before this one: the last of a range whose end is not a part of it.
export function beforeOf(hir: Hir): Hir {
  const { type, span } = hir;
  if (hir.kind === "int") return { ...hir, value: hir.value - 1n };
  return { kind: "math", op: "-", left: hir, right: { kind: "int", value: 1n, type, span }, type, span };
}

const least = (values: bigint[]): bigint => values.reduce((a, b) => (b < a ? b : a));
const most = (values: bigint[]): bigint => values.reduce((a, b) => (b > a ? b : a));

// Bounds that went beyond 64 bits on the way say nothing: the program stops there.
const widest = 1n << 63n;
const isNarrow = (known: Interval | undefined): known is Interval => known !== undefined && known.min >= -widest && known.max <= widest;

function ofMath(op: string, left: Hir, right: Hir): Interval | undefined {
  const a = intervalOf(left);
  const b = intervalOf(right);
  if (op === "%") {
    if (!b) return undefined;
    const size = most([-b.min, b.min, -b.max, b.max]) - 1n;
    // By zero there is no remainder: the program stops.
    if (size < 0n) return undefined;
    return { min: a && a.min >= 0n ? 0n : -size, max: a && a.max <= 0n ? 0n : size };
  }
  if (!isNarrow(a) || !isNarrow(b)) return undefined;
  if (op === "+") return { min: a.min + b.min, max: a.max + b.max };
  if (op === "-") return { min: a.min - b.max, max: a.max - b.min };
  if (op === "/" && b.min <= 0n && b.max >= 0n) return undefined;
  const corners = [a.min, a.max].flatMap((x) => [b.min, b.max].map((y) => (op === "*" ? x * y : x / y)));
  return { min: least(corners), max: most(corners) };
}

export function floatValueOf(hir: Hir): number | undefined {
  if (hir.kind === "float") return hir.value;
  if (hir.kind === "copy" && hir.place.kind === "local" && hir.place.local.known) return floatValueOf(hir.place.local.known);
  return undefined;
}

// A number of `Fx` or `decimal` as the literal of it: a structure of the library.
export function exactAt({ kind, units, places }: Exact, type: Type, span: Span): Hir {
  const fields = (kind === "fx" ? [units] : [units, BigInt(places)]).map((value): Hir => ({ kind: "int", value, type: intType, span }));
  return { kind: "make", variant: 0, fields, type, span };
}

export function exactValueOf(hir: Hir): Exact | undefined {
  if (hir.kind === "copy" && hir.place.kind === "local" && hir.place.local.known) return exactValueOf(hir.place.local.known);
  if (hir.kind === "call" && isNamed(hir, "_fx_of") && hir.args[0]) {
    const { min, max } = intervalOf(hir.args[0]) ?? { min: 0n, max: 1n };
    return min === max ? exactOf("fx", String(min)) : undefined;
  }
  if (hir.kind !== "make" || !isExact(hir.type)) return undefined;
  const [units, places = units] = hir.fields;
  if (units?.kind !== "int" || places?.kind !== "int") return undefined;
  return isDecimal(hir.type) ? { kind: "decimal", units: units.value, places: Number(places.value) } : { kind: "fx", units: units.value, places: 0 };
}

// The limit that a value is known to keep, because of the place or the function that it comes from.
function keptBy(hir: Hir): Limit | undefined {
  if (hir.kind === "copy" || hir.kind === "move" || hir.kind === "ref") return keptBy(hir.place);
  if (hir.kind === "temp") return keptBy(hir.value);
  if (hir.kind === "limit") return hir.limit;
  return hir.kind === "call" ? hir.fn.retLimit : limitOf(hir);
}

export function textOf(hir: Hir): string | undefined {
  if (hir.kind === "str") return hir.text;
  if (hir.kind === "temp") return textOf(hir.value);
  if (hir.kind === "ref" || hir.kind === "copy" || hir.kind === "move") return textOf(hir.place);
  return undefined;
}

// The same with constants of functions and scripts.
export function knownTextOf(hir: Hir): string | undefined {
  if (hir.kind === "ref" || hir.kind === "copy" || hir.kind === "move") return knownTextOf(hir.place);
  return hir.kind === "local" ? hir.local.known && textOf(hir.local.known) : textOf(hir);
}

// Puts a value into a place with a limit: proved — nothing to do, disproved — an error, otherwise a check.
export function limited(hir: Hir, limit: Limit | undefined, what: string): Hir {
  if (!limit || hir.type.kind === "never" || hir.type.kind === "error") return hir;
  const { type, span } = hir;
  const check: Hir = { kind: "limit", arg: hir, limit, type, span };
  const refuse = (value: unknown): never =>
    fail("E2201", span, `${what}: ${limit.isLength ? "length" : "value"} \`${String(value)}\` is outside the bound \`${showLimit(limit)}\``);
  if (limit.values) {
    const text = textOf(hir);
    if (text === undefined) return check;
    return limit.values.includes(text) ? hir : refuse(`"${text}"`);
  }
  const float = floatValueOf(hir);
  if (float !== undefined) {
    const isLow = limit.min !== undefined && !(float >= Number(limit.min));
    const isHigh = limit.max !== undefined && !(float <= Number(limit.max));
    if (!isLow && !isHigh) return hir;
    return limit.mode === "strict" ? refuse(float) : check;
  }
  const exact = exactValueOf(hir);
  if (exact) {
    const isLow = limit.min !== undefined && isBelow(exact, limit.min);
    const isHigh = limit.max !== undefined && isBelow(limit.max, exact);
    if (!isLow && !isHigh) return hir;
    return limit.mode === "strict" ? refuse(showBorder(exact)) : check;
  }
  if (isExact(derefType(type))) return isWithin(keptBy(hir), limit) ? hir : check;
  const known = limit.isLength ? lengthOf(hir) : intervalOf(hir);
  if (!known) return check;
  const { min, max } = limit;
  const isLow = min !== undefined && isBelow(known.min, min);
  const isHigh = max !== undefined && isBelow(max, known.max);
  if (!isLow && !isHigh) return hir;
  const isOutside = (min !== undefined && isBelow(known.max, min)) || (max !== undefined && isBelow(max, known.min));
  if (isOutside && limit.mode === "strict") refuse(known.min === known.max ? known.min : `${known.min}..${known.max}`);
  return check;
}

export function limitOf(place: Hir): Limit | undefined {
  if (place.kind === "local") return place.local.limit;
  if (place.kind === "deref") return limitOf(place.base);
  if (place.kind === "field" && place.base.type.kind === "adt") {
    return place.base.type.def.variants[place.variant]?.fields[place.index]?.limit;
  }
  return undefined;
}
