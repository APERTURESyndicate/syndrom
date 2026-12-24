import { partType, showType, type Type, type TypeOf } from "../sema/types.ts";
import type { Machine } from "./machine.ts";

// A value computed at build time that lies in the program: its bytes and the places where addresses go.
export type StaticData = {
  // Where the machine that has computed it keeps it: later computations read it there.
  at: number;
  bytes: Uint8Array;
  align: number;
  links: { at: number; to: StaticData }[];
};

// The type cannot be kept in the program.
export class NoStatic extends Error {
  constructor(readonly type: Type) {
    super(showType(type));
  }
}

export class Freezer {
  private readonly made = new Map<string, StaticData>();
  // Memory of finished values: a reference may point only there.
  private readonly kept: { from: number; to: number }[] = [];

  constructor(private readonly machine: Machine) {}

  freeze(at: number, type: Type, count = 1): StaticData {
    const { size, align } = this.machine.layouts.of(type);
    const key = `${at}:${count}:${type.key}`;
    const known = this.made.get(key);
    if (known) return known;
    const data: StaticData = { at, bytes: new Uint8Array(Math.max(size * count, 1)), align, links: [] };
    this.made.set(key, data);
    this.kept.push({ from: at, to: at + size * count });
    for (let index = 0; index < count; index++) this.part(data, size * index, type);
    data.links.sort((a, b) => a.at - b.at);
    return data;
  }

  // What a reference points to must itself lie in the program.
  freezeRef(at: number, type: TypeOf<"ref">): StaticData {
    const to = this.machine.memory.pointer(at);
    if (type.isMut || !this.isKept(to)) throw new NoStatic(type);
    return this.freeze(to, type.to);
  }

  private isKept(at: number): boolean {
    return this.kept.some(({ from, to }) => at >= from && at < to) || this.machine.memory.isText(at);
  }

  // Copies field by field, so that nothing gets in from the gaps between them.
  private part(data: StaticData, offset: number, type: Type): void {
    const { machine } = this;
    const at = data.at + offset;
    const { size, variants } = machine.layouts.of(type);
    const bits = (from: number, length: number): void => {
      data.bytes.set(machine.memory.bytes.subarray(data.at + from, data.at + from + length), from);
    };
    const fields = (variant: number, types: Type[]): void =>
      types.forEach((field, index) => this.part(data, offset + (variants[variant]?.[index] ?? 0), field));
    switch (type.kind) {
      case "int":
      case "float":
      case "bool":
        bits(offset, size);
        return;
      case "unit":
        return;
      case "ref":
        data.links.push({ at: offset, to: this.freezeRef(at, type) });
        return;
      case "tuple":
        fields(0, type.items);
        return;
      case "array": {
        const step = machine.layouts.of(type.item).size;
        for (let from = 0; from < size; from += step) this.part(data, offset + from, type.item);
        return;
      }
      case "adt":
        break;
      default:
        throw new NoStatic(type);
    }
    const { def } = type;
    if (def.module.isStd && (def.lang === "str" || def.lang === "list")) {
      const item = partType(type, 0, 0);
      if (item.kind !== "ptr") throw new NoStatic(type);
      const [pointer = 0, length = 0] = variants[0] ?? [];
      const count = Number(machine.memory.view.getBigInt64(at + length, true));
      // No capacity: the memory is not from the heap.
      bits(offset + length, 8);
      data.links.push({ at: offset + pointer, to: this.freeze(machine.memory.pointer(at + pointer), item.to, count) });
      return;
    }
    if (def.module.isStd && def.lang === "box") {
      const item = partType(type, 0, 0);
      if (item.kind !== "ptr") throw new NoStatic(type);
      data.links.push({ at: offset, to: this.freeze(machine.memory.pointer(at), item.to) });
      return;
    }
    // A constant lies where nobody can write, and such a number is changed through any reference to it.
    if (def.lang === "atomic") throw new NoStatic(type);
    const variant = def.kind === "enum" ? machine.tagOf(at, type) : 0;
    const { tag } = machine.layouts.of(type);
    if (tag.kind === "number") bits(offset + tag.offset, Number(tag.ll.slice(1)) / 8);
    const parts = (def.variants[variant]?.fields ?? []).map((_, index) => partType(type, variant, index));
    // The insides of a type of the library say nothing to the reader.
    if (def.module.isStd && parts.some((part) => part.kind === "ptr")) throw new NoStatic(type);
    fields(variant, parts);
  }
}
