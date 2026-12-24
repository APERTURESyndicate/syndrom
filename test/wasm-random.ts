import { assemble, constant, f32, f64, i32, i64, numericOps, signed, unsigned, valueTypes, type Fn, type ModuleParts, type Signature, type ValueType } from "./wasm-asm.ts";

// Makes modules by chance, always sound and always coming to an end. Whatever they compute lands in their memory and
// globals, and `sum` reads all of it.
export const interesting: Record<ValueType, bigint[]> = {
  [i32]: [0n, 1n, 2n, 7n, 31n, 32n, 33n, 255n, 65535n, 65536n, 0x7fffffffn, 0x80000000n, 0x80000001n, 0xfffffffen, 0xffffffffn, 0x12345678n],
  [i64]: [0n, 1n, 2n, 63n, 64n, 65n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0x100000000n, 0x7fffffffffffffffn, 0x8000000000000000n, 0x8000000000000001n, 0xffffffffffffffffn, 0x123456789abcdef0n],
  // 0, -0, 1, -1, 0.5, 1.5, 2.5, -0.5, -2.5, the borders of whole numbers and of the format itself, infinities, NaN.
  [f32]: [0n, 0x80000000n, 0x3f800000n, 0xbf800000n, 0x3f000000n, 0x3fc00000n, 0x40200000n, 0xbf000000n, 0xc0200000n, 0x4effffffn, 0x4f000000n, 0xcf000000n, 0xcf000001n, 0x4f7fffffn, 0x4f800000n, 0x5effffffn, 0x5f000000n, 0xdf000000n, 0x5f7fffffn, 0x5f800000n, 0x4affffffn, 0x4b000001n, 1n, 0x007fffffn, 0x7f7fffffn, 0x7f800000n, 0xff800000n, 0x7fc00000n, 0x3effffffn, 0xbf7fffffn],
  [f64]: [
    0n, 0x8000000000000000n, 0x3ff0000000000000n, 0xbff0000000000000n, 0x3fe0000000000000n, 0x3ff8000000000000n, 0x4004000000000000n, 0xbfe0000000000000n, 0xc004000000000000n, 0x41dfffffffc00000n, 0x41dfffffffe00000n, 0x41e0000000000000n, 0xc1e0000000000000n, 0xc1e00000001fffffn, 0xc1e0000000200000n, 0x41efffffffe00000n, 0x41efffffffffffffn, 0x41f0000000000000n,
    0x43dfffffffffffffn, 0x43e0000000000000n, 0xc3e0000000000000n, 0xc3e0000000000001n, 0x43efffffffffffffn, 0x43f0000000000000n, 0x432fffffffffffffn, 0x4330000000000001n, 0x433fffffffffffffn, 1n, 0x000fffffffffffffn, 0x7fefffffffffffffn, 0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000000000n, 0x3fdfffffffffffffn, 0xbfefffffffffffffn, 0x47efffffefffffffn, 0x47effffff0000000n, 0x36a0000000000000n,
  ],
};

export class Dice {
  constructor(private state: number) {}
  below(limit: number): number {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return Math.floor(((this.state ^ (this.state >>> 15)) >>> 0) / 0x100000000 * limit);
  }
  of<T>(items: readonly T[]): T {
    return items[this.below(items.length)] as T;
  }
  is(percent: number): boolean {
    return this.below(100) < percent;
  }
}

const loads: [number, ValueType, number][] = [
  [0x28, i32, 2], [0x29, i64, 3], [0x2a, f32, 2], [0x2b, f64, 3], [0x2c, i32, 0], [0x2d, i32, 0], [0x2e, i32, 1], [0x2f, i32, 1],
  [0x30, i64, 0], [0x31, i64, 0], [0x32, i64, 1], [0x33, i64, 1], [0x34, i64, 2], [0x35, i64, 2],
];
const stores: [number, ValueType, number][] = [[0x36, i32, 2], [0x37, i64, 3], [0x38, f32, 2], [0x39, f64, 3], [0x3a, i32, 0], [0x3b, i32, 1], [0x3c, i64, 0], [0x3d, i64, 1], [0x3e, i64, 2]];
const nan = { [f32]: constant(f32, 0x7fc00000n), [f64]: constant(f64, 0x7ff8000000000000n) };
const isFloat = (type: ValueType): type is typeof f32 | typeof f64 => type === f32 || type === f64;

const globals: { type: ValueType; isMut: boolean; init: number[] }[] = valueTypes.flatMap((type) => [
  { type, isMut: true, init: constant(type, 0n) },
  { type, isMut: false, init: constant(type, interesting[type][5] ?? 0n) },
]);
const tableSize = 6;

type Label = { type?: ValueType; isLoop: boolean };

class Body {
  private readonly labels: Label[];
  private readonly extra: ValueType[] = [];
  private budget: number;

  constructor(
    private readonly dice: Dice,
    private readonly own: Signature,
    private readonly locals: ValueType[],
    // Functions that may be called: only those before it, so that calls come to an end.
    private readonly known: Signature[],
    private readonly imported: number,
    budget: number,
  ) {
    this.labels = [{ ...(own.result === undefined ? {} : { type: own.result }), isLoop: false }];
    this.budget = budget;
  }

  build(name: string): Fn {
    const body = [...this.statements(this.budget < 60 ? 2 : 4), ...(this.own.result === undefined ? [] : this.value(this.own.result, this.budget < 60 ? 2 : 4))];
    return { ...this.own, name, locals: [...this.locals, ...this.extra], body };
  }

  private typeOf(at: number): ValueType {
    return [...this.own.params, ...this.locals, ...this.extra][at] as ValueType;
  }

  // Counters of loops are not touched by anybody else.
  private variable(type: ValueType): number | undefined {
    const all = [...this.own.params, ...this.locals].flatMap((one, at) => (one === type ? [at] : []));
    return all.length === 0 ? undefined : this.dice.of(all);
  }

  private fresh(type: ValueType): number {
    this.extra.push(type);
    return this.own.params.length + this.locals.length + this.extra.length - 1;
  }

  private statements(depth: number): number[] {
    const count = 1 + this.dice.below(4);
    return Array.from({ length: count }, () => this.statement(depth)).flat();
  }

  private address(depth: number): number[] {
    // Mostly inside of the first kilobyte.
    if (this.dice.is(3)) return this.value(i32, depth);
    return [...this.value(i32, depth), ...constant(i32, 1023n), 0x71];
  }

  private offset(): number[] {
    const roll = this.dice.below(100);
    return unsigned(roll < 70 ? this.dice.below(16) : roll < 97 ? this.dice.below(60_000) : 65_530 + this.dice.below(20));
  }

  // The bits of what is not a number are up to the engine.
  private plain(type: ValueType, depth: number): number[] {
    const value = this.value(type, depth);
    if (!isFloat(type)) return value;
    const kept = this.fresh(type);
    return [...value, 0x22, ...unsigned(kept), ...nan[type], 0x20, ...unsigned(kept), 0x20, ...unsigned(kept), type === f32 ? 0x5b : 0x61, 0x1b];
  }

  private statement(depth: number): number[] {
    this.budget--;
    const kind = depth <= 0 || this.budget < 0 ? this.dice.below(3) : this.dice.below(14);
    switch (kind) {
      case 0:
      case 1: {
        const type = this.dice.of(valueTypes);
        const to = this.variable(type);
        return to === undefined ? [0x01] : [...this.value(type, depth - 1), 0x21, ...unsigned(to)];
      }
      case 2:
      case 3: {
        const [op, type, log] = this.dice.of(stores);
        return [...this.address(depth - 1), ...this.plain(type, depth - 1), op, this.dice.below(log + 1), ...this.offset()];
      }
      case 4: {
        const at = this.dice.below(4) * 2;
        return [...this.value(globals[at]?.type ?? i32, depth - 1), 0x24, at];
      }
      case 5:
        return this.inside({ isLoop: false }, () => [0x02, 0x40, ...this.statements(depth - 1), 0x0b]);
      case 6: {
        const cond = this.value(i32, depth - 1);
        return [...cond, ...this.inside({ isLoop: false }, () => [0x04, 0x40, ...this.statements(depth - 1), ...(this.dice.is(50) ? [0x05, ...this.statements(depth - 1)] : []), 0x0b])];
      }
      case 7:
      case 8: {
        const counter = this.fresh(i32);
        const turns = BigInt(1 + this.dice.below(6));
        const step = [0x20, ...unsigned(counter), ...constant(i32, 1n), 0x6b, 0x22, ...unsigned(counter), 0x0d, 0];
        return [...constant(i32, turns), 0x21, ...unsigned(counter), ...this.inside({ isLoop: true }, () => [0x03, 0x40, ...this.statements(depth - 1), ...step, 0x0b])];
      }
      case 9: {
        const cond = this.value(i32, depth - 1);
        return this.jump(depth, (label) => [...cond, 0x0d, ...unsigned(label)], undefined);
      }
      case 10: {
        const { type } = this.dice.of(this.known.length === 0 ? [{ type: undefined }] : [{ type: this.dice.of(valueTypes) }]);
        const call = this.call(undefined, depth - 1);
        return call ?? (type === undefined ? [0x01] : [...this.value(type, depth - 1), 0x1a]);
      }
      case 11: {
        const [to, from] = [this.address(1), this.address(1)];
        const size = constant(i32, BigInt(this.dice.below(300)));
        if (this.dice.is(40)) return [...to, ...from, ...size, 0xfc, 10, 0, 0];
        if (this.dice.is(50)) return [...to, ...this.value(i32, 1), ...size, 0xfc, 11, 0];
        return [...to, ...constant(i32, BigInt(this.dice.below(20))), ...constant(i32, BigInt(this.dice.below(this.dice.is(10) ? 40 : 12))), 0xfc, 8, this.dice.below(2), 0];
      }
      case 12:
        if (this.dice.is(12)) return this.inside({ isLoop: false }, () => [0x02, 0x40, ...this.deadly(depth), 0x0b]);
        return [...this.value(this.dice.of(valueTypes), depth - 1), 0x1a];
      default:
        return [...this.value(i32, 1), 0x40, 0, 0x1a].slice(this.dice.is(5) ? 0 : undefined, this.dice.is(5) ? undefined : 0);
    }
  }

  // Jumps out and leaves code behind that is never reached.
  private deadly(depth: number): number[] {
    const way = this.dice.below(4);
    const after = this.dice.is(50) ? [...this.value(i32, 1), 0x1a] : this.dice.is(50) ? [0x6a, 0x45, 0x1a] : [];
    if (way === 0 && this.dice.is(10)) return [0x00, ...after];
    if (way === 1) return [...(this.own.result === undefined ? [] : this.value(this.own.result, depth - 1)), 0x0f, ...after];
    return [0x0c, 0, ...after];
  }

  private jump(depth: number, write: (label: number) => number[], type: ValueType | undefined): number[] {
    const fits = this.labels.flatMap((label, at) => (!label.isLoop && label.type === type ? [this.labels.length - 1 - at] : []));
    if (fits.length === 0) return [0x01];
    const value = type === undefined ? [] : this.value(type, depth - 1);
    return [...value, ...write(this.dice.of(fits))];
  }

  private inside(label: Label, make: () => number[]): number[] {
    this.labels.push(label);
    try {
      return make();
    } finally {
      this.labels.pop();
    }
  }

  private call(type: ValueType | undefined, depth: number): number[] | undefined {
    const fits = this.known.flatMap((one, at) => (one.result === type ? [at] : []));
    if (fits.length === 0) return undefined;
    const target = this.dice.of(fits);
    const signature = this.known[target] as Signature;
    const args = signature.params.flatMap((param) => this.value(param, depth - 1));
    const [first = 0] = [this.known.findIndex((one) => one.params.join() === signature.params.join() && one.result === signature.result)];
    if (this.dice.is(75) || target < this.imported) return [...args, 0x10, ...unsigned(target)];
    // The table holds the first functions; a wrong one stops both engines alike. Types are numbered in order.
    const index = this.dice.is(70) ? constant(i32, BigInt(target % tableSize)) : [...this.value(i32, 1), ...constant(i32, 7n), 0x71];
    return [...args, ...index, 0x11, ...unsigned(typeNumber(this.known, first)), 0];
  }

  private value(type: ValueType, depth: number): number[] {
    this.budget--;
    const kind = depth <= 0 || this.budget < 0 ? this.dice.below(4) : 4 + this.dice.below(20);
    switch (kind) {
      case 0:
        return constant(type, this.dice.of(interesting[type]));
      case 1:
      case 2: {
        const from = this.variable(type);
        return from === undefined ? constant(type, this.dice.of(interesting[type])) : [0x20, ...unsigned(from)];
      }
      case 3:
        return [0x23, valueTypes.indexOf(type) * 2 + this.dice.below(2)];
      case 4:
      case 5: {
        const fits = loads.filter(([, gives]) => gives === type);
        const [op, , log] = this.dice.of(fits);
        const load = [...this.address(depth - 1), op, this.dice.below(log + 1), ...this.offset()];
        return load;
      }
      case 6: {
        const to = this.variable(type);
        return to === undefined ? this.value(type, depth - 1) : [...this.value(type, depth - 1), 0x22, ...unsigned(to)];
      }
      case 7:
        return [...this.value(type, depth - 1), ...this.value(type, depth - 1), ...this.value(i32, depth - 1), ...(this.dice.is(50) ? [0x1b] : [0x1c, 1, type])];
      case 8: {
        const cond = this.value(i32, depth - 1);
        return [...cond, ...this.inside({ type, isLoop: false }, () => [0x04, type, ...this.block(type, depth - 1), 0x05, ...this.block(type, depth - 1), 0x0b])];
      }
      case 9:
        return this.inside({ type, isLoop: false }, () => [0x02, type, ...this.block(type, depth - 1), 0x0b]);
      case 10:
        return this.inside({ type, isLoop: true }, () => [0x03, type, ...this.block(type, depth - 1), 0x0b]);
      case 11:
        return this.call(type, depth - 1) ?? this.value(type, depth - 1);
      case 12:
        if (type !== i32) return this.value(type, depth - 1);
        return this.dice.is(80) ? [0x3f, 0] : [...constant(i32, BigInt(this.dice.below(3))), 0x40, 0];
      case 13:
        // A jump out with a value; what follows sees it again when the condition does not hold.
        return this.inside({ type, isLoop: false }, () => [0x02, type, ...this.value(type, depth - 1), ...this.value(i32, depth - 1), 0x0d, ...unsigned(this.dice.is(80) ? 0 : this.far(type)), 0x0b]);
      case 14: {
        const count = this.dice.below(5);
        return this.inside({ type, isLoop: false }, () => [
          0x02, type,
          ...this.inside({ type, isLoop: false }, () => [0x02, type, ...this.value(type, depth - 1), ...this.value(i32, depth - 1), 0x0e, ...unsigned(count), ...Array.from({ length: count + 1 }, () => unsigned(this.dice.is(70) ? this.dice.below(2) : this.far(type))).flat(), 0x0b]),
          ...(isFloat(type) ? [type === f32 ? 0x8c : 0x9a] : [...constant(type, 5n), type === i32 ? 0x6a : 0x7c]),
          0x0b,
        ]);
      }
      default: {
        const fits = numericOps.filter((one) => one.gives === type);
        const op = this.dice.of(fits);
        const seesBits = [0xbc, 0xbd].includes(op.code[0] ?? 0) || [0x98, 0xa6].includes(op.code[0] ?? 0);
        return [...op.takes.flatMap((take) => (seesBits ? this.plain(take, depth - 1) : this.value(take, depth - 1))), ...op.code];
      }
    }
  }

  private far(type: ValueType): number {
    const fits = this.labels.flatMap((label, at) => (!label.isLoop && label.type === type ? [this.labels.length - 1 - at] : []));
    return this.dice.of(fits);
  }

  private block(type: ValueType, depth: number): number[] {
    return [...(this.dice.is(50) ? this.statements(depth - 1) : []), ...this.value(type, depth)];
  }
}

// The number that `assemble` gives to the type of a function.
function typeNumber(known: Signature[], at: number): number {
  const seen: string[] = [];
  for (const { params, result } of known.slice(0, at + 1)) {
    const text = `${params.join()}>${result ?? ""}`;
    if (!seen.includes(text)) seen.push(text);
  }
  const { params, result } = known[at] as Signature;
  return seen.indexOf(`${params.join()}>${result ?? ""}`);
}

export const importedNext = { module: "host", name: "next", params: [i32] as ValueType[], result: i32 as ValueType };

export function randomModule(seed: number, size = 60): { parts: ModuleParts; bytes: Uint8Array<ArrayBuffer> } {
  const dice = new Dice(seed);
  const known: Signature[] = [importedNext];
  const fns: Fn[] = [];
  const count = size < 20 ? 1 : 2 + dice.below(6);
  for (let at = 0; at < count; at++) {
    const params = Array.from({ length: dice.below(6) }, () => dice.of(valueTypes));
    const own: Signature = { params, ...(dice.is(20) ? {} : { result: dice.of(valueTypes) }) };
    const locals = Array.from({ length: dice.below(6) }, () => dice.of(valueTypes));
    fns.push(new Body(dice, own, locals, [...known], 1, size + dice.below(size * 2)).build(`f${at}`));
    known.push(own);
  }
  fns.push(sum(), ...globals.flatMap(({ type, isMut }, at): Fn[] => (isMut ? [{ name: `g${at}`, params: [], result: type, body: [0x23, at] }] : [])));
  const parts: ModuleParts = {
    imports: [importedNext],
    fns,
    memory: [1, 3],
    globals,
    table: { size: tableSize, from: 1, fns: Array.from({ length: Math.min(count, tableSize - 1) }, (_, at) => at + 1) },
    data: [{ at: 100, bytes: [1, 2, 3, 250, 251, 252] }, { at: undefined, bytes: Array.from({ length: 24 }, (_, at) => at * 11) }],
  };
  return { parts, bytes: assemble(parts) };
}

// Mixes all bytes of the first pages into one number.
function sum(): Fn {
  const [at, made] = [0, 1];
  return {
    name: "sum",
    params: [],
    result: i64,
    locals: [i32, i64],
    body: [
      0x03, 0x40,
      0x20, made, ...constant(i64, 1099511628211n), 0x7e, 0x20, at, 0x29, 3, 0, 0x85, 0x21, made,
      0x20, at, ...constant(i32, 8n), 0x6a, 0x22, at, 0x3f, 0, 0x41, ...signed(65536n), 0x6c, 0x49, 0x0d, 0,
      0x0b,
      0x20, made,
    ],
  };
}
