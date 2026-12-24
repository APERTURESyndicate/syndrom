import { intRange, isNumber, showType, type Type, type TypeOf } from "../sema/types.ts";

// Arithmetic exactly as the machine code does it.

export function wrapInt(value: bigint, { bits, isSigned }: TypeOf<"int">): bigint {
  return isSigned ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value);
}

export function roundFloat(value: number, type: TypeOf<"float">): number {
  return type.bits === 32 ? Math.fround(value) : value;
}

// Straight to 32 bits: going through 64 would round twice.
function intToFloat32(value: bigint): number {
  const size = value < 0n ? -value : value;
  if (size < 1n << 53n) return Math.fround(Number(value));
  const isInexact = (size & 0x7ffn) !== 0n;
  const near = Number((size >> 11n) | (isInexact ? 1n : 0n)) * 2048;
  return Math.fround(value < 0n ? -near : near);
}

export function convertNumber(value: bigint | number | boolean, from: Type, to: Type): bigint | number {
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (!isNumber(to) || !isNumber(from)) throw new Error(`interp: ${showType(from)} does not convert to ${showType(to)}`);
  if (typeof value === "bigint") {
    if (to.kind === "int") return wrapInt(value, to);
    return to.bits === 32 ? intToFloat32(value) : Number(value);
  }
  if (to.kind === "float") return roundFloat(value, to);
  const { min, max } = intRange(to);
  if (Number.isNaN(value)) return 0n;
  if (value <= Number(min)) return min;
  return value >= Number(max) ? max : BigInt(Math.trunc(value));
}

export function roundEven(value: number): number {
  const low = Math.floor(value);
  const rest = value - low;
  const near = rest < 0.5 ? low : rest > 0.5 ? low + 1 : low % 2 === 0 ? low : low + 1;
  return near === 0 && (value < 0 || Object.is(value, -0)) ? -0 : near;
}

type Exact = { mantissa: bigint; power: number };

function exact(value: number): Exact {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n);
  return { mantissa: value < 0 ? -mantissa : mantissa, power: Math.max(exponent, 1) - 1075 };
}

// The nearest number of `precision` bits, ties to even.
function nearest({ mantissa, power }: Exact, precision: number, least: number): number {
  const size = mantissa < 0n ? -mantissa : mantissa;
  const length = size.toString(2).length;
  const cut = Math.max(length - precision, least - power);
  let kept = size;
  let end = power;
  if (cut > 0) {
    const rest = size & ((1n << BigInt(cut)) - 1n);
    const half = 1n << BigInt(cut - 1);
    kept = size >> BigInt(cut);
    if (rest > half || (rest === half && (kept & 1n) === 1n)) kept += 1n;
    end = power + cut;
  }
  // In two steps: the power alone may be out of range where the product is not.
  const middle = Math.trunc(end / 2);
  const value = Number(kept) * 2 ** middle * 2 ** (end - middle);
  return mantissa < 0n ? -value : value;
}

// a·b + c with one rounding.
export function fusedAdd(a: number, b: number, c: number, type: TypeOf<"float">): number {
  const plain = a * b + c;
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || a === 0 || b === 0) return roundFloat(plain, type);
  const [x, y, z] = [exact(a), exact(b), exact(c)];
  const power = Math.min(x.power + y.power, z.power);
  const product = (x.mantissa * y.mantissa) << BigInt(x.power + y.power - power);
  const mantissa = product + (z.mantissa << BigInt(z.power - power));
  if (mantissa === 0n) return plain === 0 ? plain : 0;
  return type.bits === 32 ? Math.fround(nearest({ mantissa, power }, 24, -149)) : nearest({ mantissa, power }, 53, -1074);
}
