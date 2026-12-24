import { fail } from "../parse/cursor.ts";
import type { Hir } from "../sema/hir.ts";
import { intRange, showLimit, type Limit } from "../sema/types.ts";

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

export function textOf(hir: Hir): string | undefined {
  if (hir.kind === "str") return hir.text;
  if (hir.kind === "temp") return textOf(hir.value);
  if (hir.kind === "ref" || hir.kind === "copy" || hir.kind === "move") return textOf(hir.place);
  return undefined;
}

// Puts a value into a place with a limit: proved — nothing to do, disproved — an error, otherwise a check.
export function limited(hir: Hir, limit: Limit | undefined, what: string): Hir {
  if (!limit || hir.type.kind === "never" || hir.type.kind === "error") return hir;
  const { type, span } = hir;
  const check: Hir = { kind: "limit", arg: hir, limit, type, span };
  const refuse = (value: unknown): never =>
    fail("E2201", span, `${what}: value \`${String(value)}\` is outside the bound \`${showLimit(limit)}\``);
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
  const known = intervalOf(hir);
  if (!known) return check;
  const { min, max } = limit;
  const isLow = min !== undefined && known.min < min;
  const isHigh = max !== undefined && known.max > max;
  if (!isLow && !isHigh) return hir;
  const isOutside = (min !== undefined && known.max < min) || (max !== undefined && known.min > max);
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
