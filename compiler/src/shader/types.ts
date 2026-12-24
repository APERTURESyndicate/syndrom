import type { Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import type { Adt, Fn } from "../sema/defs.ts";
import { derefType, showType, type Type } from "../sema/types.ts";

// What the types of Syndrom are called in HLSL. `int` keeps 32 bits there: cards have no wider numbers.

const vectors: Readonly<Record<string, { name: string; parts: string }>> = {
  vec2: { name: "float2", parts: "xy" },
  vec3: { name: "float3", parts: "xyz" },
  vec4: { name: "float4", parts: "xyzw" },
  color_linear: { name: "float4", parts: "rgba" },
};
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
  return `a shader allows ${allowed}`;
}

export function rejectType(type: Type, what: string, span: Span): never {
  fail("E2101", span, `${what}: ${showType(type)} — ${whyNot(type)}`);
}

// The names in one shader and the structures that it has met. They are numbers of this shader, so that its text does not
// depend on the rest of the program.
export class ShaderTypes {
  private readonly names = new Map<Adt, string>();
  private readonly fns = new Map<Fn, string>();
  readonly texts: string[] = [];

  fnName(fn: Fn): string {
    const name = this.fns.get(fn) ?? `f${this.fns.size}`;
    this.fns.set(fn, name);
    return name;
  }

  // `what` is said when the type has no place in a shader.
  nameOf(outer: Type, what: string, span: Span): string {
    const type = derefType(outer);
    const known = scalarOf(type) ?? vectorOf(type)?.name;
    if (known) return known;
    const adt = plainStruct(type);
    return adt ? this.structName(adt, what, span) : rejectType(type, what, span);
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
