import { DiagError, type Diag, type Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import type { Fn, ParamDef } from "../sema/defs.ts";
import { derefType, showType, unitType, type Type } from "../sema/types.ts";
import { FnWriter } from "./emit.ts";
import { isBuffer, isResource, isTexture, itemOf, leavesOf, scalarOf, ShaderTypes, vectorOf, wordOf, type Language } from "./types.ts";

// A whole program for the card: one `fn:shader`, everything it calls, its parameters and the entry `main`. Structures and
// names that begin with `syn_` and the type `Point` come from `_OS_GPU_HEAD` in std/os/gpu_win64.synd and gpu_linux.synd.

const mostNumbers = 63;
const mostViews = 8;

// The names of the types `Shader` and `Compute` of std/gpu.
export type Stage = "shader" | "compute";
// `given` are the parameters that the program sets; the card itself fills in the ones before them.
export type Shader = { stage: Stage; given: ParamDef[]; hasPicture: boolean; text: string };

const sampling = `
SamplerState syn_sharp : register(s2);
static float2 syn_dx = float2(0.0, 0.0);
static float2 syn_dy = float2(0.0, 0.0);
float4 syn_sample(Texture2D from, bool isSmooth, float2 uv)
{
	float4 c;
	if (isSmooth) c = from.SampleGrad(syn_smooth, uv, syn_dx, syn_dy);
	else c = from.SampleGrad(syn_sharp, uv, syn_dx, syn_dy);
	return c.a > 0.0 ? float4(c.rgb / c.a, c.a) : float4(0.0, 0.0, 0.0, 0.0);
}
float2 syn_normalize(float2 v) { float n = length(v); return n == 0.0 ? v : v / n; }
float3 syn_normalize(float3 v) { float n = length(v); return n == 0.0 ? v : v / n; }
float4 syn_normalize(float4 v) { float n = length(v); return n == 0.0 ? v : v / n; }
`;

// A name of a buffer is its number here, and the program says at its end which one that is.
const samplingInGlsl = `
vec2 syn_dx = vec2(0.0, 0.0);
vec2 syn_dy = vec2(0.0, 0.0);
vec4 syn_sample(sampler2D from, vec2 uv)
{
	vec4 c = textureGrad(from, uv, syn_dx, syn_dy);
	return c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0, 0.0, 0.0, 0.0);
}
vec2 syn_normalize(vec2 v) { float n = length(v); return n == 0.0 ? v : v / n; }
vec3 syn_normalize(vec3 v) { float n = length(v); return n == 0.0 ? v : v / n; }
vec4 syn_normalize(vec4 v) { float n = length(v); return n == 0.0 ? v : v / n; }
float syn_mod(float a, float b) { return a - b * trunc(a / b); }
int syn_mod(int a, int b) { return a - b * (a / b); }
int syn_len(int b);
uint syn_load(int b, int at);
void syn_store(int b, int at, uint v);
int syn_place(int b, int at, int size) { return at >= 0 && at < syn_len(b) / size ? at * size : -1; }
`;

const isNamed = (type: Type | undefined, name: string): boolean => type?.kind === "adt" && type.def.name === name && type.def.module.path === "std/math";

export class ShaderMaker {
  private readonly made = new Map<Fn, Shader | "failed">();

  // `check` gives a function its body.
  constructor(
    private readonly check: (fn: Fn) => void,
    private readonly language: Language,
  ) {}

  // Every shader is looked through, whether or not anything uses it. What a shader calls may be to blame for the same
  // mistake more than once.
  inspect(fn: Fn, diags: Diag[]): void {
    const isKnown = ({ span, message }: Diag): boolean => diags.some((diag) => diag.message === message && diag.span.line === span.line && diag.span.file === span.file);
    try {
      if (fn.markers.has("compute")) this.of(fn, fn.span);
      this.functions(fn, new ShaderTypes(this.language));
    } catch (error) {
      if (!(error instanceof DiagError)) throw error;
      diags.push(...error.diags.filter((diag) => !isKnown(diag)));
    }
  }

  // `span` is the place that needs the shader.
  of(fn: Fn, span: Span): Shader {
    const known = this.made.get(fn);
    if (known === "failed") throw new DiagError([]);
    if (known) return known;
    const { stage, own } = this.stageOf(fn, span);
    this.made.set(fn, "failed");
    const given = fn.params.slice(own.length);
    const types = new ShaderTypes(this.language);
    const functions = this.functions(fn, types);
    const params = this.params(fn, given, stage, types);
    const isGlsl = this.language === "glsl";
    const mainOf = stage === "shader" ? (isGlsl ? pixelMainInGlsl : pixelMain) : isGlsl ? computeMainInGlsl : computeMain;
    const main = mainOf(types.fnName(fn), params.args, own.length > 1);
    const head = isGlsl ? samplingInGlsl : stage === "compute" ? `SamplerState syn_smooth : register(s1);\n${sampling}` : sampling;
    const text = [head, ...types.texts, ...params.texts, ...functions, main].join("\n");
    const shader: Shader = { stage, given, hasPicture: own.length > 1, text };
    this.made.set(fn, shader);
    return shader;
  }

  // Which parameters come from the card itself.
  private stageOf(fn: Fn, span: Span): { stage: Stage; own: ParamDef[] } {
    const [first, second] = fn.params;
    if (fn.markers.has("compute")) {
      const isIndex = first && first.type.kind === "int" && first.type.bits === 64 && first.type.isSigned;
      if (!isIndex || fn.ret !== unitType) fail("E6001", span, `\`:shader:compute\` starts with a number and returns nothing: \`fn:shader:compute ${fn.name} i(int) …\``);
      return { stage: "compute", own: [first] };
    }
    if (!first || !isNamed(first.type, "vec2") || !isNamed(fn.ret, "color_linear")) {
      fail("E6001", span, `\`${fn.name}\` is a helper of other shaders; to draw you need one that starts with a position and returns a colour: \`fn:shader ${fn.name} uv(vec2) … -> color_linear\``);
    }
    return { stage: "shader", own: second && isTexture(second.type) ? [first, second] : [first] };
  }

  // The function and all that it calls, the called ones first.
  private functions(root: Fn, types: ShaderTypes): string[] {
    const texts: string[] = [];
    const seen = new Map<Fn, "busy" | "done">();
    const visit = (fn: Fn, from: Span): void => {
      const state = seen.get(fn);
      if (state === "done") return;
      if (state === "busy") fail("E6001", from, `\`${fn.name}\` calls itself: there is no recursion on the GPU`);
      seen.set(fn, "busy");
      this.check(fn);
      if (!fn.shader || fn.state === "failed") throw new DiagError([]);
      const writer = new FnWriter(types, fn);
      const text = writer.write(fn.shader);
      for (const [called, span] of writer.calls) visit(called, span);
      texts.push(text);
      seen.set(fn, "done");
    };
    visit(root, root.span);
    return texts;
  }

  // Numbers lie in registers of 16 bytes, one for every number or vector; the first of them belongs to the library.
  private params(fn: Fn, given: ParamDef[], stage: Stage, types: ShaderTypes): { texts: string[]; args: string[] } {
    const registers: string[] = [];
    const resources: string[] = [];
    const reads: number[] = [];
    const isGlsl = this.language === "glsl";
    let views = 0;
    let accesses = 0;
    const args = given.map((param) => {
      const { type, span, passing } = param;
      const what = `the parameter \`${param.name}\``;
      const isMut = passing === "mut";
      if (isResource(type)) {
        if (isMut && (stage === "shader" || isTexture(type))) fail("E6001", span, `${what}: only a Buffer can be written to, and only from \`:shader:compute\``);
        const at = isMut ? accesses++ : views++;
        const name = isMut ? `syn_out${at}` : `syn_in${at}`;
        const place = isMut ? `u${at}` : `t${stage === "shader" ? at + 2 : at}`;
        if (at >= mostViews) fail("E6001", span, `${what}: a shader has at most ${mostViews} textures and buffers`);
        const item = isBuffer(type) ? types.nameOf(itemOf(type), what, span) : undefined;
        if (isGlsl && item) {
          if (!isMut) reads.push(at);
          return String(isMut ? mostViews + at : at);
        }
        if (isGlsl) {
          resources.push(`layout(binding = ${stage === "shader" ? at + 2 : at}) uniform sampler2D ${name};`);
          return name;
        }
        const kind = item ? `${isMut ? "RW" : ""}StructuredBuffer<${item}>` : "Texture2D";
        resources.push(`${kind} ${name} : register(${place});`);
        return isTexture(type) ? `${name}, (syn_about.x & ${2 << at}) != 0` : name;
      }
      if (isMut) fail("E6001", span, `${what}: a number cannot be returned from a shader, use a Buffer for that`);
      return this.uniform(type, what, span, registers, types);
    });
    if (registers.length > mostNumbers) fail("E6001", fn.span, `\`${fn.name}\`: the number parameters take ${registers.length} slots, but there are ${mostNumbers}`);
    const inside = `${wordOf("uint4", this.language)} syn_about; ${registers.join(" ")}`;
    const buffer = isGlsl ? `layout(std140, binding = 0) uniform Params { ${inside} };` : `cbuffer Params : register(b0) { ${inside} };`;
    return { texts: [buffer, ...resources, ...(isGlsl ? buffersInGlsl(reads, views, accesses) : [])], args };
  }

  private uniform(type: Type, what: string, span: Span, registers: string[], types: ShaderTypes): string {
    const name = types.nameOf(type, what, span);
    const values = leavesOf(type).map((leaf) => {
      if (leaf.type.kind === "int" && leaf.type.bits === 64) fail("E2101", span, `${what}: \`${showType(leaf.type)}\` cannot be passed to the GPU, use i32 or u32`);
      const own = scalarOf(leaf.type);
      const register = `syn_p${registers.length}`;
      registers.push(`${wordOf(own === "int" ? "int4" : own === "uint" || own === "bool" ? "uint4" : "float4", this.language)} ${register};`);
      if (own === "bool") return `(${register}.x != 0${this.language === "glsl" ? "u" : ""})`;
      const size = own ? 1 : (vectorOf(leaf.type)?.parts.length ?? 4);
      return `${register}.${"xyzw".slice(0, size)}`;
    });
    const [only = "0"] = values;
    if (scalarOf(derefType(type)) || vectorOf(derefType(type))) return only;
    return build(type, name, values, types, what, span);
  }
}

// OpenGL promises a shader eight buffers and no more, so those to write are bound right after what is only read.
function buffersInGlsl(reads: number[], views: number, accesses: number): string[] {
  const writes = Array.from({ length: accesses }, (_, at) => ({ id: mostViews + at, place: views + at, name: `syn_out${at}` }));
  const all = [...reads.map((at) => ({ id: at, place: at, name: `syn_in${at}` })), ...writes];
  const choose = (cases: string[]): string => (cases.length === 0 ? "" : `switch (b) { ${cases.join(" ")} } `);
  return [
    ...all.map(({ id, place, name }) => `layout(std430, binding = ${place}) ${id < mostViews ? "readonly " : ""}buffer Of_${name} { uint ${name}[]; };`),
    `int syn_len(int b) { ${choose(all.map(({ id, name }) => `case ${id}: return ${name}.length();`))}return 0; }`,
    `uint syn_load(int b, int at) { ${choose(all.map(({ id, name }) => `case ${id}: return ${name}[at];`))}return 0u; }`,
    `void syn_store(int b, int at, uint v) { ${choose(writes.map(({ id, name }) => `case ${id}: ${name}[at] = v; break;`))}}`,
  ];
}

// A structure out of the numbers that it consists of.
function build(type: Type, name: string, values: string[], types: ShaderTypes, what: string, span: Span): string {
  const adt = derefType(type);
  const fields = adt.kind === "adt" ? (adt.def.variants[0]?.fields ?? []) : [];
  const parts = fields.map((field) => {
    const own = leavesOf(field.type).length;
    const mine = values.splice(0, own);
    const isPlain = scalarOf(field.type) ?? vectorOf(field.type);
    return isPlain ? (mine[0] ?? "0") : build(field.type, types.nameOf(field.type, what, span), mine, types, what, span);
  });
  return `new_${name}(${parts.join(", ")})`;
}

function pixelMain(name: string, given: string[], hasPicture: boolean): string {
  const args = ["uv", ...(hasPicture ? ["syn_picture, (syn_about.x & 1) != 0"] : []), ...given];
  return `float4 main(Point p) : SV_Target
{
	float2 uv = p.kind == 1 ? p.uv / (2.0 * p.shape.xy) + 0.5 : p.uv;
	syn_dx = ddx(uv);
	syn_dy = ddy(uv);
	float cover = p.kind == 1 ? syn_cover(p) : 1.0;
	float4 c = ${name}(${args.join(", ")});
	float a = saturate(c.a) * p.tint.a * cover;
	return float4(c.rgb * p.tint.rgb * a, a);
}
`;
}

function computeMain(name: string, given: string[]): string {
  return `[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
	uint at = id.y * 4194240u + id.x;
	if (at < syn_about.y) ${name}(${["(int)at", ...given].join(", ")});
}
`;
}

function pixelMainInGlsl(name: string, given: string[], hasPicture: boolean): string {
  const args = ["uv", ...(hasPicture ? ["syn_picture"] : []), ...given];
  return `void main()
{
	vec2 uv = p.kind == 1u ? p.uv / (2.0 * p.shape.xy) + 0.5 : p.uv;
	syn_dx = dFdx(uv);
	syn_dy = dFdy(uv);
	float cover = p.kind == 1u ? syn_cover() : 1.0;
	vec4 c = ${name}(${args.join(", ")});
	float a = clamp(c.a, 0.0, 1.0) * p.tint.a * cover;
	syn_shown = vec4(c.rgb * p.tint.rgb * a, a);
}
`;
}

function computeMainInGlsl(name: string, given: string[]): string {
  return `layout(local_size_x = 64) in;
void main()
{
	uint at = gl_GlobalInvocationID.y * 4194240u + gl_GlobalInvocationID.x;
	if (at < syn_about.y) ${name}(${["int(at)", ...given].join(", ")});
}
`;
}
