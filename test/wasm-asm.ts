// Writes small modules of WebAssembly byte by byte.
export type ValueType = 0x7f | 0x7e | 0x7d | 0x7c;
export const [i32, i64, f32, f64] = [0x7f, 0x7e, 0x7d, 0x7c] as const;
export const valueTypes: ValueType[] = [i32, i64, f32, f64];

export type Signature = { params: ValueType[]; result?: ValueType };
export type Fn = Signature & { name?: string; locals?: ValueType[]; body: number[] };
export type ModuleParts = {
  imports?: (Signature & { module: string; name: string })[];
  fns: Fn[];
  // Pages: the least and the most.
  memory?: [number, number?];
  globals?: { type: ValueType; isMut: boolean; init: number[] }[];
  table?: { size: number; from: number; fns: number[] };
  data?: { at: number | undefined; bytes: number[] }[];
  start?: number;
};

export function unsigned(value: number): number[] {
  const out: number[] = [];
  let rest = value >>> 0;
  do {
    out.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest >>>= 7;
  } while (rest !== 0);
  return out;
}

export function signed(value: bigint): number[] {
  const out: number[] = [];
  for (let rest = value; ; ) {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    const isLast = (rest === 0n && (low & 0x40) === 0) || (rest === -1n && (low & 0x40) !== 0);
    out.push(isLast ? low : low | 0x80);
    if (isLast) return out;
  }
}

const vector = (items: number[][]): number[] => [...unsigned(items.length), ...items.flat()];
const text = (value: string): number[] => [...unsigned(Buffer.byteLength(value)), ...Buffer.from(value)];
const section = (id: number, bytes: number[]): number[] => [id, ...unsigned(bytes.length), ...bytes];
const limits = ([least, most]: [number, number?]): number[] => (most === undefined ? [0, ...unsigned(least)] : [1, ...unsigned(least), ...unsigned(most)]);

export function constant(type: ValueType, bits: bigint): number[] {
  if (type === i32) return [0x41, ...signed(BigInt.asIntN(32, bits))];
  if (type === i64) return [0x42, ...signed(BigInt.asIntN(64, bits))];
  const size = type === f32 ? 4 : 8;
  return [type === f32 ? 0x43 : 0x44, ...Array.from({ length: size }, (_, at) => Number((bits >> BigInt(at * 8)) & 0xffn))];
}

export function assemble({ imports = [], fns, memory, globals = [], table, data = [], start }: ModuleParts): Uint8Array<ArrayBuffer> {
  const typeOf = ({ params, result }: Signature): number[] => [0x60, ...vector(params.map((type) => [type])), ...vector(result === undefined ? [] : [[result]])];
  const types: number[][] = [];
  const numberOf = (signature: Signature): number => {
    const wanted = typeOf(signature);
    const known = types.findIndex((type) => type.join() === wanted.join());
    return known >= 0 ? known : types.push(wanted) - 1;
  };
  const importTypes = imports.map(numberOf);
  const fnTypes = fns.map(numberOf);
  const exported = fns.flatMap(({ name }, at) => (name === undefined ? [] : [[...text(name), 0, ...unsigned(imports.length + at)]]));
  const bodies = fns.map(({ locals = [], body }) => {
    const code = [...vector(locals.map((type) => [1, type])), ...body, 0x0b];
    return [...unsigned(code.length), ...code];
  });
  return new Uint8Array([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, vector(types)),
    ...(imports.length === 0 ? [] : section(2, vector(imports.map(({ module, name }, at) => [...text(module), ...text(name), 0, ...unsigned(importTypes[at] ?? 0)])))),
    ...section(3, vector(fnTypes.map(unsigned))),
    ...(table ? section(4, [1, 0x70, ...limits([table.size])]) : []),
    ...(memory ? section(5, [1, ...limits(memory)]) : []),
    ...(globals.length === 0 ? [] : section(6, vector(globals.map(({ type, isMut, init }) => [type, isMut ? 1 : 0, ...init, 0x0b])))),
    ...section(7, vector(exported)),
    ...(start === undefined ? [] : section(8, unsigned(start))),
    ...(table && table.fns.length > 0 ? section(9, [1, 0, 0x41, ...signed(BigInt(table.from)), 0x0b, ...vector(table.fns.map(unsigned))]) : []),
    ...(data.length === 0 ? [] : section(12, unsigned(data.length))),
    ...section(10, vector(bodies)),
    ...(data.length === 0
      ? []
      : section(11, vector(data.map(({ at, bytes }) => [...(at === undefined ? [1] : [0, 0x41, ...signed(BigInt(at)), 0x0b]), ...unsigned(bytes.length), ...bytes])))),
  ]);
}

export type Op = { code: number[]; takes: ValueType[]; gives: ValueType };
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, at) => from + at);
const unary = (from: number, to: number, take: ValueType, give: ValueType): Op[] => range(from, to).map((code) => ({ code: [code], takes: [take], gives: give }));
const binary = (from: number, to: number, take: ValueType, give: ValueType): Op[] => range(from, to).map((code) => ({ code: [code], takes: [take, take], gives: give }));

// Everything that turns numbers into a number.
export const numericOps: Op[] = [
  ...unary(0x45, 0x45, i32, i32), ...binary(0x46, 0x4f, i32, i32), ...unary(0x50, 0x50, i64, i32), ...binary(0x51, 0x5a, i64, i32),
  ...binary(0x5b, 0x60, f32, i32), ...binary(0x61, 0x66, f64, i32),
  ...unary(0x67, 0x69, i32, i32), ...binary(0x6a, 0x78, i32, i32), ...unary(0x79, 0x7b, i64, i64), ...binary(0x7c, 0x8a, i64, i64),
  ...unary(0x8b, 0x91, f32, f32), ...binary(0x92, 0x98, f32, f32), ...unary(0x99, 0x9f, f64, f64), ...binary(0xa0, 0xa6, f64, f64),
  ...unary(0xa7, 0xa7, i64, i32), ...unary(0xa8, 0xa9, f32, i32), ...unary(0xaa, 0xab, f64, i32),
  ...unary(0xac, 0xad, i32, i64), ...unary(0xae, 0xaf, f32, i64), ...unary(0xb0, 0xb1, f64, i64),
  ...unary(0xb2, 0xb3, i32, f32), ...unary(0xb4, 0xb5, i64, f32), ...unary(0xb6, 0xb6, f64, f32),
  ...unary(0xb7, 0xb8, i32, f64), ...unary(0xb9, 0xba, i64, f64), ...unary(0xbb, 0xbb, f32, f64),
  ...unary(0xbc, 0xbc, f32, i32), ...unary(0xbd, 0xbd, f64, i64), ...unary(0xbe, 0xbe, i32, f32), ...unary(0xbf, 0xbf, i64, f64),
  ...unary(0xc0, 0xc1, i32, i32), ...unary(0xc2, 0xc4, i64, i64),
  ...range(0, 7).map((op): Op => ({ code: [0xfc, op], takes: [(op & 2) === 0 ? f32 : f64], gives: op < 4 ? i32 : i64 })),
];

const buffer = new DataView(new ArrayBuffer(8));
// The bits of a number as the interpreter has them in a slot; all NaN are alike.
export function bitsOf(type: ValueType, value: number | bigint): bigint {
  if (type === i32) return BigInt.asUintN(32, BigInt(value));
  if (type === i64) return BigInt.asUintN(64, BigInt(value));
  if (Number.isNaN(value)) return type === f32 ? 0x7fc00000n : 0x7ff8000000000000n;
  if (type === f32) buffer.setFloat32(0, Number(value));
  else buffer.setFloat64(0, Number(value));
  return type === f32 ? BigInt(buffer.getUint32(0)) : buffer.getBigUint64(0);
}

export function valueOf(type: ValueType, bits: bigint): number | bigint {
  if (type === i32) return Number(BigInt.asIntN(32, bits));
  if (type === i64) return BigInt.asIntN(64, bits);
  if (type === f32) buffer.setUint32(0, Number(bits));
  else buffer.setBigUint64(0, bits);
  return type === f32 ? buffer.getFloat32(0) : buffer.getFloat64(0);
}
