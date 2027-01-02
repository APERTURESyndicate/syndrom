// The bytes of a WebAssembly module: numbers of varying length, operations and what they refer to.

export type Kind = "i32" | "i64" | "f32" | "f64";

export const kindCode: Record<Kind, number> = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c };

// A function that is known before its number is: imports come first, and they are gathered on the way.
export type FnRef = { name: string; params: Kind[]; results: Kind[]; index: number };

const encoder = new TextEncoder();

export class Bytes {
  private data = new Uint8Array(64);
  size = 0;

  byte(value: number): this {
    this.room(1);
    this.data[this.size++] = value;
    return this;
  }

  raw(bytes: Uint8Array): this {
    this.room(bytes.length);
    this.data.set(bytes, this.size);
    this.size += bytes.length;
    return this;
  }

  unsigned(value: number): this {
    let left = value;
    while (left >= 0x80) {
      this.byte((left % 0x80) | 0x80);
      left = Math.floor(left / 0x80);
    }
    return this.byte(left);
  }

  signed(value: bigint): this {
    let left = value;
    for (;;) {
      const part = Number(left & 0x7fn);
      left >>= 7n;
      if ((left === 0n && part < 0x40) || (left === -1n && part >= 0x40)) return this.byte(part);
      this.byte(part | 0x80);
    }
  }

  text(value: string): this {
    const bytes = encoder.encode(value);
    return this.unsigned(bytes.length).raw(bytes);
  }

  float(value: number, bits: 32 | 64): this {
    const bytes = new Uint8Array(bits / 8);
    const view = new DataView(bytes.buffer);
    if (bits === 64) view.setFloat64(0, value, true);
    else view.setFloat32(0, value, true);
    return this.raw(bytes);
  }

  take(): Uint8Array {
    return this.data.slice(0, this.size);
  }

  private room(size: number): void {
    if (this.size + size <= this.data.length) return;
    const data = new Uint8Array(Math.max(this.data.length * 2, this.size + size));
    data.set(this.data.subarray(0, this.size));
    this.data = data;
  }
}

// Operations without anything after them, by the names of the specification.
const plain = {
  unreachable: 0x00,
  end: 0x0b,
  return: 0x0f,
  drop: 0x1a,
  select: 0x1b,
  "i32.eqz": 0x45,
  "i32.eq": 0x46,
  "i32.ne": 0x47,
  "i32.lt_u": 0x49,
  "i32.gt_u": 0x4b,
  "i32.le_u": 0x4d,
  "i32.ge_s": 0x4e,
  "i32.ge_u": 0x4f,
  "i64.eqz": 0x50,
  "i64.eq": 0x51,
  "i64.ne": 0x52,
  "i64.lt_s": 0x53,
  "i64.lt_u": 0x54,
  "i64.gt_s": 0x55,
  "i64.gt_u": 0x56,
  "i64.le_s": 0x57,
  "i64.le_u": 0x58,
  "i64.ge_s": 0x59,
  "i64.ge_u": 0x5a,
  "f32.eq": 0x5b,
  "f32.ne": 0x5c,
  "f32.lt": 0x5d,
  "f32.gt": 0x5e,
  "f32.le": 0x5f,
  "f32.ge": 0x60,
  "f64.eq": 0x61,
  "f64.ne": 0x62,
  "f64.lt": 0x63,
  "f64.gt": 0x64,
  "f64.le": 0x65,
  "f64.ge": 0x66,
  "i32.add": 0x6a,
  "i32.sub": 0x6b,
  "i32.mul": 0x6c,
  "i32.div_u": 0x6e,
  "i32.and": 0x71,
  "i32.or": 0x72,
  "i32.xor": 0x73,
  "i64.clz": 0x79,
  "i64.ctz": 0x7a,
  "i64.popcnt": 0x7b,
  "i64.add": 0x7c,
  "i64.sub": 0x7d,
  "i64.mul": 0x7e,
  "i64.div_s": 0x7f,
  "i64.div_u": 0x80,
  "i64.rem_s": 0x81,
  "i64.rem_u": 0x82,
  "i64.and": 0x83,
  "i64.or": 0x84,
  "i64.xor": 0x85,
  "i64.shl": 0x86,
  "i64.shr_s": 0x87,
  "i64.shr_u": 0x88,
  "f32.abs": 0x8b,
  "f32.neg": 0x8c,
  "f32.ceil": 0x8d,
  "f32.floor": 0x8e,
  "f32.trunc": 0x8f,
  "f32.nearest": 0x90,
  "f32.sqrt": 0x91,
  "f32.add": 0x92,
  "f32.sub": 0x93,
  "f32.mul": 0x94,
  "f32.div": 0x95,
  "f32.copysign": 0x98,
  "f64.abs": 0x99,
  "f64.neg": 0x9a,
  "f64.ceil": 0x9b,
  "f64.floor": 0x9c,
  "f64.trunc": 0x9d,
  "f64.nearest": 0x9e,
  "f64.sqrt": 0x9f,
  "f64.add": 0xa0,
  "f64.sub": 0xa1,
  "f64.mul": 0xa2,
  "f64.div": 0xa3,
  "f64.copysign": 0xa6,
  "i32.wrap_i64": 0xa7,
  "i64.extend_i32_s": 0xac,
  "i64.extend_i32_u": 0xad,
  "f32.convert_i64_s": 0xb4,
  "f32.convert_i64_u": 0xb5,
  "f32.demote_f64": 0xb6,
  "f64.convert_i64_s": 0xb9,
  "f64.convert_i64_u": 0xba,
  "f64.promote_f32": 0xbb,
  "i32.reinterpret_f32": 0xbc,
  "i64.reinterpret_f64": 0xbd,
  "f32.reinterpret_i32": 0xbe,
  "f64.reinterpret_i64": 0xbf,
  "i64.extend8_s": 0xc2,
  "i64.extend16_s": 0xc3,
  "i64.extend32_s": 0xc4,
} as const;

// The memory: the operation and how it is usually aligned, as a power of two.
const ofMemory = {
  "i32.load": [0x28, 2],
  "i64.load": [0x29, 3],
  "f32.load": [0x2a, 2],
  "f64.load": [0x2b, 3],
  "i32.load8_u": [0x2d, 0],
  "i32.load16_u": [0x2f, 1],
  "i64.load8_s": [0x30, 0],
  "i64.load8_u": [0x31, 0],
  "i64.load16_s": [0x32, 1],
  "i64.load16_u": [0x33, 1],
  "i64.load32_s": [0x34, 2],
  "i64.load32_u": [0x35, 2],
  "i32.store": [0x36, 2],
  "i64.store": [0x37, 3],
  "f32.store": [0x38, 2],
  "f64.store": [0x39, 3],
  "i32.store8": [0x3a, 0],
  "i32.store16": [0x3b, 1],
  "i64.store8": [0x3c, 0],
  "i64.store16": [0x3d, 1],
  "i64.store32": [0x3e, 2],
} as const;

export type Plain = keyof typeof plain;
export type OfMemory = keyof typeof ofMemory;

// The code of one function. Every operation gives the code back, so that a line reads as it works.
export class Code {
  readonly bytes = new Bytes();
  // Where a function is called that has no number yet.
  readonly calls: { at: number; to: FnRef }[] = [];
  // The variables besides the parameters.
  readonly locals: Kind[] = [];
  private readonly free: Record<Kind, number[]> = { i32: [], i64: [], f32: [], f64: [] };
  // How many blocks are open.
  depth = 0;

  constructor(readonly params: Kind[]) {}

  op(...names: Plain[]): this {
    for (const name of names) {
      this.bytes.byte(plain[name]);
      if (name === "end") this.depth--;
    }
    return this;
  }

  i32(value: number): this {
    this.bytes.byte(0x41).signed(BigInt(value | 0));
    return this;
  }

  i64(value: bigint): this {
    this.bytes.byte(0x42).signed(BigInt.asIntN(64, value));
    return this;
  }

  float(value: number, bits: 32 | 64): this {
    this.bytes.byte(bits === 64 ? 0x44 : 0x43).float(value, bits);
    return this;
  }

  get(local: number): this {
    this.bytes.byte(0x20).unsigned(local);
    return this;
  }

  set(local: number): this {
    this.bytes.byte(0x21).unsigned(local);
    return this;
  }

  tee(local: number): this {
    this.bytes.byte(0x22).unsigned(local);
    return this;
  }

  getGlobal(at: number): this {
    this.bytes.byte(0x23).unsigned(at);
    return this;
  }

  setGlobal(at: number): this {
    this.bytes.byte(0x24).unsigned(at);
    return this;
  }

  // No place is known to be aligned: a structure may be packed.
  memory(name: OfMemory, offset: number): this {
    this.bytes.byte(ofMemory[name][0]).unsigned(0).unsigned(offset);
    return this;
  }

  copyMemory(): this {
    this.bytes.byte(0xfc).unsigned(10).byte(0).byte(0);
    return this;
  }

  fillMemory(): this {
    this.bytes.byte(0xfc).unsigned(11).byte(0);
    return this;
  }

  memorySize(): this {
    this.bytes.byte(0x3f).byte(0);
    return this;
  }

  growMemory(): this {
    this.bytes.byte(0x40).byte(0);
    return this;
  }

  // From a fraction to the nearest whole number that there is; 0 for NaN.
  truncate(from: 32 | 64, isSigned: boolean): this {
    this.bytes.byte(0xfc).unsigned((from === 64 ? 6 : 4) + (isSigned ? 0 : 1));
    return this;
  }

  open(what: "block" | "loop" | "if", result?: Kind): this {
    this.bytes.byte(what === "block" ? 0x02 : what === "loop" ? 0x03 : 0x04).byte(result ? kindCode[result] : 0x40);
    this.depth++;
    return this;
  }

  otherwise(): this {
    this.bytes.byte(0x05);
    return this;
  }

  // `level`: how many blocks were open inside of the one that is meant when it was opened, itself included.
  branch(level: number): this {
    this.bytes.byte(0x0c).unsigned(this.depth - level);
    return this;
  }

  branchIf(level: number): this {
    this.bytes.byte(0x0d).unsigned(this.depth - level);
    return this;
  }

  branchTable(levels: number[], other: number): this {
    this.bytes.byte(0x0e).unsigned(levels.length);
    for (const level of [...levels, other]) this.bytes.unsigned(this.depth - level);
    return this;
  }

  call(to: FnRef): this {
    this.bytes.byte(0x10);
    this.calls.push({ at: this.bytes.size, to });
    // Five bytes, whatever the number will be.
    for (let at = 0; at < 5; at++) this.bytes.byte(0);
    return this;
  }

  callBy(type: number): this {
    this.bytes.byte(0x11).unsigned(type).byte(0);
    return this;
  }

  // A variable for a while; `release` gives it to whoever asks next.
  local(kind: Kind): number {
    const known = this.free[kind].pop();
    if (known !== undefined) return known;
    this.locals.push(kind);
    return this.params.length + this.locals.length - 1;
  }

  release(kind: Kind, ...locals: number[]): void {
    this.free[kind].push(...locals);
  }

  // The whole body with `start` before it, which nobody could write before the rest was known. The places of the calls
  // are counted from its beginning after that.
  finish(start?: Code): Uint8Array {
    const body = new Bytes();
    const groups: { kind: Kind; count: number }[] = [];
    for (const kind of this.locals) {
      const last = groups.at(-1);
      if (last?.kind === kind) last.count++;
      else groups.push({ kind, count: 1 });
    }
    body.unsigned(groups.length);
    for (const { kind, count } of groups) body.unsigned(count).byte(kindCode[kind]);
    const calls: Code["calls"] = [];
    for (const part of start ? [start, this] : [this]) {
      for (const { at, to } of part.calls) calls.push({ at: body.size + at, to });
      body.raw(part.bytes.take());
    }
    this.calls.splice(0, this.calls.length, ...calls);
    return body.byte(plain.end).take();
  }
}
