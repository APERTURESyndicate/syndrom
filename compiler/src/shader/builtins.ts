import type { Fn } from "../sema/defs.ts";
import { showType } from "../sema/types.ts";
import { listAdvice, vectorOf, type Language } from "./types.ts";

// Functions of the library that a card has too: `$0` and `$1` are the arguments.

type Shapes = Readonly<Record<string, string>>;

// `extern "hlsl"` in std/_shader.synd; the others are called the same there and here.
const renamed: Shapes = {
  mix: "lerp($0, $1, $2)",
  fract: "frac($0)",
  ln: "log($0)",
  normalize: "syn_normalize($0)",
  to_f32: "((float)($0))",
  to_int: "((int)($0))",
  to_i32: "((int)($0))",
  to_u32: "((uint)($0))",
};
const renamedInGlsl: Shapes = {
  ln: "log($0)",
  normalize: "syn_normalize($0)",
  atan2: "atan($0, $1)",
  // `round` of GLSL may do as it likes with a half.
  round: "roundEven($0)",
  saturate: "clamp($0, 0.0, 1.0)",
  to_f32: "float($0)",
  to_int: "int($0)",
  to_i32: "int($0)",
  to_u32: "uint($0)",
};

// Methods of the vectors and of `color_linear` in std/math.synd.
const ofVectors: Shapes = {
  _add: "($0 + $1)",
  _sub: "($0 - $1)",
  _mul: "($0 * $1)",
  _div: "($0 / $1)",
  _neg: "(-$0)",
  dot: "dot($0, $1)",
  cross: "cross($0, $1)",
  length: "length($0)",
  normalize: "syn_normalize($0)",
};

// Methods of numbers in std/core/num.synd.
const ofNumbers: Shapes = {
  min: "min($0, $1)",
  max: "max($0, $1)",
  clamp: "clamp($0, $1, $2)",
  abs: "abs($0)",
  floor: "floor($0)",
  ceil: "ceil($0)",
  round: "round($0)",
  floor_int: "((int)floor($0))",
  ceil_int: "((int)ceil($0))",
  round_int: "((int)round($0))",
  to_float: "((float)($0))",
  to_f32: "((float)($0))",
};
const ofNumbersInGlsl: Shapes = {
  ...ofNumbers,
  round: "roundEven($0)",
  floor_int: "int(floor($0))",
  ceil_int: "int(ceil($0))",
  round_int: "int(roundEven($0))",
  to_float: "float($0)",
  to_f32: "float($0)",
};

export function builtinOf(fn: Fn, language: Language): string | undefined {
  const { name, owner, module } = fn;
  const isGlsl = language === "glsl";
  const ofTable = (table: Shapes): string | undefined => (Object.hasOwn(table, name) ? table[name] : undefined);
  if (fn.extern?.abi === "hlsl") {
    const args = fn.params.map((_, at) => `$${at}`).join(", ");
    // The sign is an integer in HLSL.
    if (name === "sign" && !isGlsl) return `((${vectorOf(fn.ret)?.name ?? (fn.ret.kind === "float" ? "float" : "int")})sign($0))`;
    return ofTable(isGlsl ? renamedInGlsl : renamed) ?? `${name}(${args})`;
  }
  if (module.path === "std/math" && owner?.kind === "impl" && vectorOf(owner.impl.self)) return ofTable(ofVectors);
  return module.path === "std/core/num" ? ofTable(isGlsl ? ofNumbersInGlsl : ofNumbers) : undefined;
}

export function fillIn(shape: string, args: string[]): string {
  return shape.replace(/\$(\d)/g, (_, at: string) => args[Number(at)] ?? "");
}

// Why the function is not for shaders and what to write instead.
export function whyNotCalled(fn: Fn): string {
  const { name, module, owner } = fn;
  if (name.startsWith("_list_")) return listAdvice;
  if (name.startsWith("_")) return "a shader does not have this: only numbers, vectors, colours, textures, buffers and structs of numbers";
  if (!module.isStd) return `\`${name}\` is an ordinary function: mark it \`:shader\`, and then a shader can call it`;
  if (module.path === "std/math" && !owner) return `\`math.${name}\` computes in float (64 bits): in a shader write just \`${name} x\``;
  const type = owner?.kind === "impl" ? `${showType(owner.impl.self)}.` : "";
  return `\`${type}${name}\` only works on the CPU, a shader does not have it`;
}
