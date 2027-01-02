import type { Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import type { Adt, Fn } from "../sema/defs.ts";
import { derefType, isAdt, showType, type Type } from "../sema/types.ts";

// What the types of Syndrom are called in HLSL, for Direct3D, and in GLSL, for OpenGL. `int` keeps 32 bits there: cards
// have no wider numbers.
export type Language = "hlsl" | "glsl";

const vectors: Readonly<Record<string, { name: string; parts: string }>> = {
  vec2: { name: "float2", parts: "xy" },
  vec3: { name: "float3", parts: "xyz" },
  vec4: { name: "float4", parts: "xyzw" },
  color_linear: { name: "float4", parts: "rgba" },
};
const mostTaken = 4096;
const allowed = "f32, i32, u32, int, bool, vec2, vec3, vec4, color_linear, Texture, Buffer and structs of these";

export function vectorOf(type: Type): { name: string; parts: string } | undefined {
  if (type.kind !== "adt" || type.def.module.path !== "std/math") return undefined;
  return Object.hasOwn(vectors, type.def.name) ? vectors[type.def.name] : undefined;
}

export function scalarOf(type: Type): string | undefined {
  if (type.kind === "bool") return "bool";
  if (type.kind === "float") return type.bits === 32 ? "float" : undefined;
  if (type.kind !== "int" || type.bits < 32) return undefined;
  if (type.bits === 32) return type.isSigned ? "int" : "uint";
  return type.isSigned ? "int" : undefined;
}

// The names of HLSL that GLSL calls in another way.
const inGlsl: Readonly<Record<string, string>> = { float2: "vec2", float3: "vec3", float4: "vec4", int4: "ivec4", uint4: "uvec4" };
export const wordOf = (word: string, language: Language): string => (language === "glsl" ? (inGlsl[word] ?? word) : word);

function isGpuType(type: Type, name: string): boolean {
  return type.kind === "adt" && type.def.module.path === "std/gpu" && type.def.name === name;
}
export const isTexture = (type: Type): boolean => isGpuType(derefType(type), "Texture");
export const isBuffer = (type: Type): boolean => isGpuType(derefType(type), "Buffer");
export const isResource = (type: Type): boolean => isTexture(type) || isBuffer(type);

export function itemOf(buffer: Type): Type {
  const type = derefType(buffer);
  const [item] = type.kind === "adt" ? type.args : [];
  if (!item) throw new Error("itemOf: not a buffer");
  return item;
}

// A structure of the program with plain values inside.
function plainStruct(type: Type): Adt | undefined {
  const isOwn = type.kind === "adt" && type.def.kind === "struct" && !type.def.module.isStd && type.def.params.length === 0;
  return isOwn ? type.def : undefined;
}

function whyNot(type: Type): string {
  if (type.kind === "float") return "this is 64 bits, and the GPU computes in f32";
  if (type.kind === "int") return "the integers of a shader are i32, u32 and int (there it is 32 bits too)";
  if (type.kind === "adt" && type.def.name === "color") return "these are bytes; a colour in a shader is color_linear (on the CPU: `c to_linear`)";
  if (type.kind === "array" || isAdt(type, "list")) return listAdvice;
  if (isAdt(type, "option")) return "a shader has no option: give it the value and next to it a `bool` that says whether there is one";
  return `a shader allows ${allowed}`;
}

// The same words wherever a list turns up.
export const listAdvice =
  "a shader reads only lists that are known in advance, constants of numbers, vectors, colors and structs of them: `COLORS:const [...]`; any other list comes to it as a parameter `Buffer`";

export function rejectType(type: Type, what: string, span: Span): never {
  fail("E2101", span, `${what}: ${showType(type)} — ${whyNot(type)}`);
}

// The names in one shader and the structures that it has met. They are numbers of this shader, so that its text does not
// depend on the rest of the program.
export class ShaderTypes {
  private readonly names = new Map<Adt, string>();
  private readonly fns = new Map<Fn, string>();
  private readonly items = new Set<string>();
  private readonly tables = new Map<string, string>();
  // The room that constant lists take: what Direct3D gives to one shader.
  private taken = 0;
  readonly texts: string[] = [];

  constructor(readonly language: Language) {}

  fnName(fn: Fn): string {
    const name = this.fns.get(fn) ?? `f${this.fns.size}`;
    this.fns.set(fn, name);
    return name;
  }

  // A constant list with the function that takes an item out of it. Outside of the list there are zeros, as in a buffer.
  tableName(type: Type, item: string, items: string[], span: Span): string {
    const key = `${item}: ${items.join(", ")}`;
    const known = this.tables.get(key);
    if (known) return known;
    this.taken += items.length * leavesOf(type).length;
    if (this.taken > mostTaken) fail("E6001", span, `the constant lists of a shader take ${this.taken} numbers and vectors, but there is room for ${mostTaken}: put them into a \`Buffer\``);
    const name = `item${this.tables.size}`;
    const list = `list${this.tables.size}`;
    this.tables.set(key, name);
    const count = items.length;
    const made = this.language === "hlsl" ? `static const ${item} ${list}[${count}] = { ${items.join(", ")} };` : `const ${item} ${list}[${count}] = ${item}[${count}](${items.join(", ")});`;
    // The compiler of HLSL refuses a number past the edge even where it is never used.
    this.texts.push(made, `${item} ${name}(int i) { if (i < 0 || i >= ${count}) return ${this.zero(type, item)}; return ${list}[clamp(i, 0, ${count - 1})]; }`);
    return name;
  }

  // `what` is said when the type has no place in a shader.
  nameOf(outer: Type, what: string, span: Span): string {
    const type = derefType(outer);
    const known = scalarOf(type) ?? vectorOf(type)?.name;
    if (known) return wordOf(known, this.language);
    const adt = plainStruct(type);
    return adt ? this.structName(adt, what, span) : rejectType(type, what, span);
  }

  // A value of nothing but zeros.
  zero(outer: Type, name: string): string {
    if (this.language === "hlsl") return `(${name})0`;
    const type = derefType(outer);
    const zeros = { bool: "false", int: "0", uint: "0u", float: "0.0" }[scalarOf(type) ?? ""];
    if (zeros) return zeros;
    if (vectorOf(type)) return `${name}(0.0)`;
    const fields = plainStruct(type)?.variants[0]?.fields ?? [];
    return `${name}(${fields.map((field) => this.zero(field.type, this.nameOf(field.type, "", field.span))).join(", ")})`;
  }

  // A buffer of GLSL would leave holes between the parts of a value, and here there are none: it is a row of numbers, and
  // these two functions put a value together out of them. Outside of the buffer they find zeros and leave nothing.
  itemName(type: Type, what: string, span: Span): string {
    const name = this.nameOf(type, what, span);
    if (this.language === "hlsl" || this.items.has(name)) return name;
    this.items.add(name);
    let count = 0;
    const load = (part: Type): string => {
      const word = scalarOf(part);
      if (word) return { float: "uintBitsToFloat", int: "int", uint: "" }[word as "float"] + `(syn_load(b, i + ${count++}))`;
      const own = this.nameOf(part, what, span);
      const vector = vectorOf(part);
      if (vector) return `${own}(${[...vector.parts].map(() => `uintBitsToFloat(syn_load(b, i + ${count++}))`).join(", ")})`;
      return `${own}(${(plainStruct(part)?.variants[0]?.fields ?? []).map((field) => load(field.type)).join(", ")})`;
    };
    const made = load(type);
    const size = count;
    count = 0;
    const store = (part: Type, from: string): string[] => {
      const word = scalarOf(part);
      if (word) return [`syn_store(b, i + ${count++}, ${word === "float" ? "floatBitsToUint" : "uint"}(${from}));`];
      const vector = vectorOf(part);
      if (vector) return [...vector.parts].map((letter) => `syn_store(b, i + ${count++}, floatBitsToUint(${from}.${letter}));`);
      return (plainStruct(part)?.variants[0]?.fields ?? []).flatMap((field, at) => store(field.type, `${from}.m${at}`));
    };
    this.texts.push(
      `${name} syn_get_${name}(int b, int at) { int i = syn_place(b, at, ${size}); if (i < 0) return ${this.zero(type, name)}; return ${made}; }`,
      `void syn_set_${name}(int b, int at, ${name} v) { int i = syn_place(b, at, ${size}); if (i < 0) return; ${store(type, "v").join(" ")} }`,
    );
    return name;
  }

  private structName(adt: Adt, what: string, span: Span): string {
    const known = this.names.get(adt);
    if (known) return known;
    const fields = adt.variants[0]?.fields ?? [];
    if (fields.length === 0) fail("E2101", span, `${what}: the struct ${adt.name} has no fields`);
    const parts = fields.map((field, at) => ({ type: this.nameOf(field.type, `${what}: field ${adt.name}.${field.name}`, span), name: `m${at}` }));
    const name = `S${this.names.size}`;
    this.names.set(adt, name);
    const list = parts.map((part) => `${part.type} ${part.name}`);
    const sets = parts.map((part) => `s.${part.name} = ${part.name};`);
    this.texts.push(`struct ${name} { ${list.map((part) => `${part};`).join(" ")} };`, `${name} new_${name}(${list.join(", ")}) { ${name} s; ${sets.join(" ")} return s; }`);
    return name;
  }
}

export type Leaf = { type: Type; path: number[] };

// The numbers and vectors that a value consists of, in the order of its fields.
export function leavesOf(outer: Type, path: number[] = []): Leaf[] {
  const type = derefType(outer);
  const adt = plainStruct(type);
  if (!adt) return [{ type, path }];
  return (adt.variants[0]?.fields ?? []).flatMap((field, at) => leavesOf(field.type, [...path, at]));
}

// How many numbers of four bytes a value takes in a buffer.
export const wordsOf = (type: Type): number => leavesOf(type).reduce((sum, leaf) => sum + (vectorOf(leaf.type)?.parts.length ?? 1), 0);

// Whether a buffer keeps such values just as the card reads them: parts of four bytes in the order of the source.
export function expectItem(type: Type, span: Span): void {
  const adt = plainStruct(type);
  if (adt && !adt.markers.has("repr_c")) fail("E2101", span, `a buffer of structs: the field order of \`${adt.name}\` must be fixed, use \`struct:repr_c ${adt.name}\``);
  for (const field of adt?.variants[0]?.fields ?? []) expectItem(field.type, span);
  const isWide = type.kind === "int" && type.bits !== 32;
  if (!adt && (isWide || type.kind === "bool" || !(scalarOf(type) ?? vectorOf(type)))) {
    fail("E2101", span, `a GPU buffer holds f32, i32, u32, vec2, vec3, vec4, color_linear and \`:repr_c\` structs of them, not \`${showType(type)}\``);
  }
}
