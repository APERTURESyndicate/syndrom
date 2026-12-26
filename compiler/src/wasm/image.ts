import type { StaticData } from "../interp/static.ts";

// What lies in the memory of the program from the beginning: texts, values computed at build time, tables.
export class Image {
  private bytes = new Uint8Array(1 << 16);
  private view = new DataView(this.bytes.buffer);
  private used = 0;
  private readonly texts = new Map<string, number>();
  private readonly placed = new Map<StaticData, number>();

  constructor(readonly start: number) {}

  get end(): number {
    return this.start + this.used;
  }

  room(size: number, align: number): number {
    const at = Math.ceil(this.used / align) * align;
    this.used = at + size;
    if (this.used > this.bytes.length) {
      const bytes = new Uint8Array(Math.max(this.used, this.bytes.length * 2));
      bytes.set(this.bytes);
      this.bytes = bytes;
      this.view = new DataView(bytes.buffer);
    }
    return this.start + at;
  }

  // A number or an address of eight bytes.
  word(at: number, value: number): void {
    this.view.setBigUint64(at - this.start, BigInt(value), true);
  }

  fill(at: number, bytes: Uint8Array): void {
    this.bytes.set(bytes, at - this.start);
  }

  // A whole `str` that is never released: the address of its bytes, the length and no capacity.
  str(text: string): number {
    const known = this.texts.get(text);
    if (known !== undefined) return known;
    const bytes = new TextEncoder().encode(text);
    const data = this.room(Math.max(bytes.length, 1), 1);
    this.fill(data, bytes);
    const at = this.room(24, 8);
    this.word(at, data);
    this.word(at + 8, bytes.length);
    this.texts.set(text, at);
    return at;
  }

  static(data: StaticData): number {
    const known = this.placed.get(data);
    if (known !== undefined) return known;
    const at = this.room(data.bytes.length, Math.max(data.align, 1));
    this.placed.set(data, at);
    this.fill(at, data.bytes);
    for (const link of data.links) this.word(at + link.at, this.static(link.to));
    return at;
  }

  take(): Uint8Array {
    return this.bytes.slice(0, this.used);
  }
}
