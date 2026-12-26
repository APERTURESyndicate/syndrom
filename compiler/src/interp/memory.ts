// The memory of the machine that computes at build time. An address is a plain number; 0 is no address.
import type { StaticData } from "./static.ts";

const stackStart = 16;
const heapStart = 8 << 20;
const memoryLimit = 256 << 20;
// Blocks of up to 4 KB go back to a list of their size; bigger ones are forgotten.
const grain = 16;
const maxListed = 4096;

export class MemoryLimit extends Error {}

export class Memory {
  // Both change when the memory grows: they are read anew every time. A resizable buffer would keep them, but Bun on
  // Windows crashes with one now and then (`mprotect failed`).
  bytes = new Uint8Array(heapStart * 2);
  view = new DataView(this.bytes.buffer);
  readonly stackStart = stackStart;
  readonly stackEnd = heapStart;
  private top = heapStart;

  private readonly free = new Map<number, number[]>();
  private readonly texts = new Map<string, number>();
  private readonly textRanges: { from: number; to: number }[] = [];

  // The memory comes filled with zeros, so that the same program always computes the same.
  alloc(size: number, align: number): number {
    if (size === 0) return Math.max(align, grain);
    const room = Math.ceil(size / grain) * grain;
    const listed = align <= grain ? this.free.get(room)?.pop() : undefined;
    if (listed !== undefined) {
      this.bytes.fill(0, listed, listed + room);
      return listed;
    }
    const at = Math.ceil(this.top / Math.max(align, grain)) * Math.max(align, grain);
    const end = at + room;
    if (end > memoryLimit) throw new MemoryLimit();
    if (end > this.bytes.length) this.grow(Math.min(memoryLimit, Math.max(end, this.bytes.length * 2)));
    this.top = end;
    return at;
  }

  private grow(size: number): void {
    const bytes = new Uint8Array(size);
    bytes.set(this.bytes);
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer);
  }

  release(at: number, size: number, align: number): void {
    if (size === 0 || align > grain) return;
    const room = Math.ceil(size / grain) * grain;
    if (room > maxListed) return;
    const list = this.free.get(room) ?? [];
    this.free.set(room, list);
    list.push(at);
  }

  copy(to: number, from: number, size: number): void {
    if (size > 0) this.bytes.copyWithin(to, from, from + size);
  }

  // 0 when the bytes are equal, otherwise the sign of the first difference.
  compare(a: number, b: number, size: number): bigint {
    const { bytes } = this;
    for (let at = 0; at < size; at++) {
      const [x = 0, y = 0] = [bytes[a + at], bytes[b + at]];
      if (x !== y) return x < y ? -1n : 1n;
    }
    return 0n;
  }

  private readonly placed = new WeakMap<StaticData, number>();

  // Data that does not come from this memory, such as a file that `embed_file` has taken: it is copied here once.
  static(data: StaticData): number {
    if (data.at >= 0) return data.at;
    const known = this.placed.get(data);
    if (known !== undefined) return known;
    const at = this.alloc(data.bytes.length, data.align);
    this.bytes.set(data.bytes, at);
    for (const link of data.links) this.setPointer(at + link.at, this.static(link.to));
    this.placed.set(data, at);
    return at;
  }

  pointer(at: number): number {
    return this.view.getUint32(at, true);
  }

  setPointer(at: number, to: number): void {
    this.view.setUint32(at, to, true);
    this.view.setUint32(at + 4, 0, true);
  }

  text(at: number, size: number): string {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(this.bytes.slice(at, at + size));
  }

  isText(at: number): boolean {
    return this.textRanges.some(({ from, to }) => at >= from && at < to);
  }

  // A whole `str` that is never released: the address of its bytes, the length and no capacity.
  str(text: string): number {
    const known = this.texts.get(text);
    if (known !== undefined) return known;
    const bytes = new TextEncoder().encode(text);
    const data = this.alloc(Math.max(bytes.length, 1), 1);
    this.bytes.set(bytes, data);
    const at = this.alloc(24, 8);
    this.setPointer(at, data);
    this.view.setBigInt64(at + 8, BigInt(bytes.length), true);
    this.texts.set(text, at);
    this.textRanges.push({ from: at, to: at + 24 }, { from: data, to: data + bytes.length });
    return at;
  }
}
