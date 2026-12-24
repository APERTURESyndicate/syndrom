import { partType, showType, type Type } from "../sema/types.ts";

// Where the parts of a value lie. Only types without parameters come here.

// A number or an address that fits a register.
export type Piece = { offset: number; ll: string; size: number };

export type Tag =
  | { kind: "none" }
  | { kind: "number"; offset: number; ll: string }
  // No room of its own: the pointer at `offset` is null exactly in the `empty` variant.
  | { kind: "niche"; offset: number; empty: number };

export type Layout = {
  size: number;
  // Up to where there is anything in the value; what follows only fills it up to its alignment.
  used: number;
  align: number;
  // Offsets of the fields, by variant; a structure and a tuple have one.
  variants: number[][];
  tag: Tag;
  // A pointer in this value that is never null.
  niche?: number;
  // All that is in the value, when it is at most `maxPieces` numbers: such a value travels in registers.
  pieces?: Piece[];
};

const maxPieces = 2;
const nonNull = new Set(["box", "shared", "weak", "locked", "str", "list", "map", "chan", "mutex", "task"]);

export const pointer = "ptr";

export class Layouts {
  private readonly known = new Map<Type, Layout>();

  of(type: Type): Layout {
    const known = this.known.get(type);
    if (known) return known;
    const layout = this.compute(type);
    this.known.set(type, layout);
    return layout;
  }

  // The one number or address that the value is, if it is one.
  scalar(type: Type): string | undefined {
    const { pieces, size } = this.of(type);
    const [only, other] = pieces ?? [];
    return only && !other && only.offset === 0 && only.size === size && isScalarType(type) ? only.ll : undefined;
  }

  offsetOf(type: Type, variant: number, index: number): number {
    if (type.kind === "array") return index * this.of(type.item).size;
    const offset = this.of(type).variants[variant]?.[index];
    if (offset === undefined) throw new Error(`layout: ${showType(type)} has no field ${variant}.${index}`);
    return offset;
  }

  private compute(type: Type): Layout {
    switch (type.kind) {
      case "int":
        return scalarOf(`i${type.bits}`, type.bits / 8);
      case "float":
        return scalarOf(type.bits === 64 ? "double" : "float", type.bits / 8);
      case "bool":
        return scalarOf("i8", 1);
      case "ptr":
        return scalarOf(pointer, 8);
      case "ref":
        return { ...scalarOf(pointer, 8), niche: 0 };
      case "unit":
      case "never":
        return { size: 0, used: 0, align: 1, variants: [[]], tag: { kind: "none" }, pieces: [] };
      // The code, what is captured, and what releases it.
      case "fn":
        return { size: 24, used: 24, align: 8, variants: [[]], tag: { kind: "none" }, niche: 0 };
      // The value and the table of its operations.
      case "dyn": {
        const pieces = [0, 8].map((offset) => ({ offset, ll: pointer, size: 8 }));
        return { size: 16, used: 16, align: 8, variants: [[]], tag: { kind: "none" }, niche: 0, pieces };
      }
      case "tuple":
        return this.struct(type, type.items.length);
      case "array":
        return this.array(type.item, type.size);
      case "adt": {
        const { def } = type;
        if (def.kind === "enum") return this.enumeration(type);
        const layout = this.struct(type, def.variants[0]?.fields.length ?? 0, def);
        return def.lang && nonNull.has(def.lang) && def.module.isStd ? { ...layout, niche: 0 } : layout;
      }
      default:
        throw new Error(`layout: ${showType(type)} has no size`);
    }
  }

  private array(item: Type, size: Type): Layout {
    if (size.kind !== "count") throw new Error("layout: an array without a size");
    const one = this.of(item);
    const count = Number(size.value);
    const pieces: Piece[] = [];
    if (one.pieces && one.pieces.length * count <= maxPieces) {
      for (let at = 0; at < count; at++) pieces.push(...shift(one.pieces, at * one.size));
    }
    const isSmall = one.pieces && one.pieces.length * count <= maxPieces;
    return { size: one.size * count, used: count > 0 ? one.size * (count - 1) + one.used : 0, align: one.align, variants: [[]], tag: { kind: "none" }, ...(isSmall && { pieces }) };
  }

  private struct(type: Type, count: number, def?: { markers: Set<string>; align?: number }): Layout {
    const parts = Array.from({ length: count }, (_, at) => this.of(partType(type, 0, at)));
    const isPacked = def?.markers.has("packed") ?? false;
    const placed = place(parts, 0, { isOrdered: isPacked || (def?.markers.has("repr_c") ?? false), isPacked });
    const align = Math.max(placed.align, def?.align ?? 1);
    const { offsets } = placed;
    const at = parts.findIndex((part) => part.niche !== undefined);
    const niche = at >= 0 ? (offsets[at] ?? 0) + (parts[at]?.niche ?? 0) : undefined;
    const pieces = piecesOf(parts, offsets);
    return {
      size: roundUp(placed.end, align),
      used: placed.used,
      align,
      variants: [offsets],
      tag: { kind: "none" },
      ...(niche !== undefined && { niche }),
      ...(pieces && !isPacked && { pieces }),
    };
  }

  private enumeration(type: Type & { kind: "adt" }): Layout {
    const { def } = type;
    const variants = def.variants.map((variant, at) => variant.fields.map((_, index) => this.of(partType(type, at, index))));
    const isC = def.markers.has("repr_c");
    const niched = isC ? undefined : this.niched(variants);
    if (niched) return niched;
    const width = isC ? 4 : def.variants.length > 256 ? 2 : 1;
    const ll = `i${width * 8}`;
    const placed = variants.map((parts) => place(parts, width, { isOrdered: isC, isPacked: false }));
    const align = Math.max(width, def.align ?? 1, ...placed.map((one) => one.align));
    const end = Math.max(width, ...placed.map((one) => one.end));
    const payload = this.sharedPieces(variants, placed.map((one) => one.offsets));
    const pieces = payload && payload.length < maxPieces ? [{ offset: 0, ll, size: width }, ...payload] : undefined;
    return {
      size: roundUp(end, align),
      used: Math.max(width, ...placed.map((one) => one.used)),
      align,
      variants: placed.map((one) => one.offsets),
      tag: { kind: "number", offset: 0, ll },
      ...(pieces && { pieces }),
    };
  }

  // `option<ref T>` and the like: nothing but the value itself, null for `none`.
  private niched(variants: Layout[][]): Layout | undefined {
    if (variants.length !== 2) return undefined;
    const empty = variants.findIndex((parts) => parts.every((part) => part.size === 0));
    const parts = variants[1 - empty];
    if (empty < 0 || !parts) return undefined;
    const { offsets, align, end, used } = place(parts, 0, { isOrdered: false, isPacked: false });
    const at = parts.findIndex((part) => part.niche !== undefined);
    if (at < 0) return undefined;
    const pieces = piecesOf(parts, offsets);
    const none = (variants[empty] ?? []).map(() => 0);
    return {
      size: roundUp(end, align),
      used,
      align,
      variants: empty === 0 ? [none, offsets] : [offsets, none],
      tag: { kind: "niche", offset: (offsets[at] ?? 0) + (parts[at]?.niche ?? 0), empty },
      ...(pieces && { pieces }),
    };
  }

  // The same registers have to do for every variant.
  private sharedPieces(variants: Layout[][], offsets: number[][]): Piece[] | undefined {
    let shared: Piece[] = [];
    for (const [at, parts] of variants.entries()) {
      const pieces = piecesOf(parts, offsets[at] ?? []);
      if (!pieces) return undefined;
      if (pieces.length === 0) continue;
      if (shared.length > 0 && !isSame(shared, pieces)) return undefined;
      shared = pieces;
    }
    return shared;
  }
}

// Types that the emitter handles as one LLVM value; a structure of one number is still handled in memory.
function isScalarType(type: Type): boolean {
  if (type.kind === "adt") return type.def.kind === "enum" && type.def.variants.every((variant) => variant.fields.length === 0);
  return ["int", "float", "bool", "ptr", "ref"].includes(type.kind);
}

function isSame(a: Piece[], b: Piece[]): boolean {
  return a.length === b.length && a.every((piece, at) => piece.offset === b[at]?.offset && piece.ll === b[at]?.ll);
}

function scalarOf(ll: string, size: number): Layout {
  return { size, used: size, align: size, variants: [[]], tag: { kind: "none" }, pieces: [{ offset: 0, ll, size }] };
}

function shift(pieces: Piece[], by: number): Piece[] {
  return pieces.map((piece) => ({ ...piece, offset: piece.offset + by }));
}

function piecesOf(parts: Layout[], offsets: number[]): Piece[] | undefined {
  const pieces: Piece[] = [];
  for (const [at, part] of parts.entries()) {
    if (!part.pieces) return undefined;
    pieces.push(...shift(part.pieces, offsets[at] ?? 0));
    if (pieces.length > maxPieces) return undefined;
  }
  return pieces.sort((a, b) => a.offset - b.offset);
}

type Order = { isOrdered: boolean; isPacked: boolean };

// The biggest alignment goes first, so that no gaps are left; `start` bytes are taken by the tag.
function place(parts: Layout[], start: number, order: Order): { offsets: number[]; align: number; end: number; used: number } {
  const offsets = parts.map(() => 0);
  const indices = parts.map((_, at) => at);
  const alignOf = (at: number): number => (order.isPacked ? 1 : (parts[at]?.align ?? 1));
  // After a tag the small ones come first: they fill the gap behind it.
  if (!order.isOrdered) indices.sort((a, b) => (start === 0 ? alignOf(b) - alignOf(a) : alignOf(a) - alignOf(b)) || a - b);
  let end = start;
  let used = start;
  let align = 1;
  for (const at of indices) {
    align = Math.max(align, alignOf(at));
    end = roundUp(end, alignOf(at));
    offsets[at] = end;
    const part = parts[at];
    if (part && part.used > 0) used = end + part.used;
    end += part?.size ?? 0;
  }
  return { offsets, align, end, used };
}

export function roundUp(size: number, align: number): number {
  return Math.ceil(size / align) * align;
}
