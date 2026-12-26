import type { Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import type { Fn } from "../sema/defs.ts";
import type { Body, Hir, HirOf, Label, Local } from "../sema/hir.ts";
import { derefType, unitType, type Type } from "../sema/types.ts";
import { builtinOf, fillIn, whyNotCalled } from "./builtins.ts";
import { isBuffer, isResource, isTexture, itemOf, rejectType, scalarOf, vectorOf, wordsOf, type ShaderTypes } from "./types.ts";

// One `fn:shader` after type checking, written as a function of HLSL or GLSL. Whatever is not known here is refused.

const notInShader: Partial<Record<Hir["kind"], string>> = {
  str: "strings",
  static: "such constants",
  invoke: "calls through a variable",
  fnValue: "function values",
  closure: "lambdas and tasks",
  dyn: "dyn",
  match: "`match` (write `if`)",
  defer: "defer",
  unpack: "tuples",
  item: "arrays",
  trap: "`assert` or stops",
  limit: "stops, and the value may go outside the bound: mark it `:clamp`, as in `count(i32)<0..16>:clamp`",
};

function refuse(hir: Hir): never {
  fail("E6001", hir.span, `a shader has no ${notInShader[hir.kind] ?? "such an operation"}`);
}

// A place that `break` of a shader leaves. `gone` are the labels further out that somebody inside jumps to.
type Nest = { label: Label | undefined; gone: Set<Label> };

const int32 = { min: -(2n ** 31n), max: 2n ** 31n - 1n };

export class FnWriter {
  private lines: string[] = [];
  private readonly nests: Nest[] = [];
  private readonly flags = new Map<Label, string>();
  private readonly names = new Map<Local, string>();
  private count = 0;
  private readonly isGlsl: boolean;
  // Other shaders that this one calls.
  readonly calls = new Map<Fn, Span>();

  constructor(
    private readonly types: ShaderTypes,
    private readonly fn: Fn,
  ) {
    this.isGlsl = types.language === "glsl";
  }

  write({ params, value }: Body): string {
    const { fn, types } = this;
    const nameOf = (local: Local): string => this.nameOf(local);
    const list = params.map((local, at) => {
      const what = `the parameter \`${local.name}\``;
      const isMut = fn.params[at]?.passing === "mut";
      if (isTexture(local.type)) return this.isGlsl ? `sampler2D ${nameOf(local)}` : `Texture2D ${nameOf(local)}, bool ${nameOf(local)}_smooth`;
      if (isBuffer(local.type)) {
        const item = types.nameOf(itemOf(local.type), what, local.span);
        // A function of GLSL takes no buffers: it is told the number of one.
        return this.isGlsl ? `int ${nameOf(local)}` : `${isMut ? "RW" : ""}StructuredBuffer<${item}> ${nameOf(local)}`;
      }
      return `${isMut ? "inout " : ""}${types.nameOf(local.type, what, local.span)} ${nameOf(local)}`;
    });
    const ret = fn.ret === unitType ? "void" : types.nameOf(fn.ret, "the result", fn.span);
    this.stmt(value);
    // The compiler of the card does not see that a loop always returns.
    if (fn.ret !== unitType && !this.lines.at(-1)?.startsWith("return ")) this.lines.push(`return ${types.zero(fn.ret, ret)};`);
    return [`${ret} ${types.fnName(fn)}(${list.join(", ")})`, "{", ...this.lines, "}"].join("\n");
  }

  private stmt(hir: Hir): void {
    switch (hir.kind) {
      case "block":
        for (const one of hir.body) this.stmt(one);
        if (hir.value) this.stmt(hir.value);
        return;
      case "unit":
        return;
      case "let":
        return this.letStmt(hir);
      case "assign": {
        const value = this.value(hir.value);
        this.lines.push(`${this.value(hir.place)} = ${value};`);
        return;
      }
      case "if": {
        const cond = this.value(hir.cond);
        this.lines.push(`if (${cond})`, "{", ...this.inner(() => this.stmt(hir.then)), "}");
        const other = hir.else && this.inner(() => this.stmt(hir.else as Hir));
        if (other && other.length > 0) this.lines.push("else", "{", ...other, "}");
        return;
      }
      case "label":
        return this.nest(hir.body, hir.label);
      case "loop":
        return this.nest(hir, undefined);
      case "leave":
        return this.leave(hir);
      case "ret":
        if (hir.value.type === unitType) this.stmt(hir.value);
        this.lines.push(hir.value.type === unitType ? "return;" : `return ${this.value(hir.value)};`);
        return;
      default: {
        const value = this.value(hir);
        if (hir.kind === "call") this.lines.push(`${value};`);
      }
    }
  }

  private letStmt({ local, init, span }: HirOf<"let">): void {
    if (local.type.kind === "ref" && !isResource(local.type)) fail("E6001", span, `\`${local.name}\`: a shader has no references, take the value itself`);
    if (isResource(local.type)) fail("E6001", span, `\`${local.name}\`: textures and buffers only live in parameters in a shader`);
    // What is wrong with the value says more than its type.
    const value = init && this.value(init);
    const type = this.types.nameOf(local.type, `\`${local.name}\``, local.span);
    this.lines.push(`${type} ${this.nameOf(local)} = ${value ?? this.types.zero(local.type, type)};`);
  }

  // A shader has no `goto`: a jump further out sets a flag and leaves one place after another.
  private nest(body: Hir, label: Label | undefined): void {
    if (label && label.type !== unitType) fail("E6001", body.span, "a shader has no `recover` or `on_fail`: nothing fails there");
    const isLoop = body.kind === "loop";
    const nest: Nest = { label, gone: new Set() };
    this.nests.push(nest);
    const inside = this.inner(() => this.stmt(isLoop ? body.body : body));
    this.nests.pop();
    const flag = label && this.flags.get(label);
    if (flag) this.lines.push(`bool ${flag} = false;`);
    if (isLoop || inside.some((line) => /\bbreak;$/.test(line))) this.lines.push(isLoop ? "while (true)" : "do", "{", ...inside, isLoop ? "}" : "} while (false);");
    else this.lines.push("{", ...inside, "}");
    const outer = this.nests.at(-1);
    for (const gone of nest.gone) {
      this.lines.push(`if (${this.flags.get(gone)}) break;`);
      if (outer && outer.label !== gone) outer.gone.add(gone);
    }
  }

  private leave({ label, value }: HirOf<"leave">): void {
    if (value) refuse(value);
    const top = this.nests.at(-1);
    if (!top) throw new Error("shader: a jump out of nothing");
    if (top.label !== label) {
      const flag = this.flags.get(label) ?? this.fresh("gone");
      this.flags.set(label, flag);
      top.gone.add(label);
      this.lines.push(`${flag} = true;`);
    }
    this.lines.push("break;");
  }

  private value(hir: Hir): string {
    switch (hir.kind) {
      case "int":
        return intText(hir);
      case "float":
        return floatText(hir.value);
      case "bool":
        return String(hir.value);
      case "local":
        return this.nameOf(hir.local);
      case "field":
        return this.field(hir);
      case "deref":
        return this.value(hir.base);
      case "temp":
        return this.value(hir.value);
      case "copy":
      case "move":
      case "ref":
        return this.value(hir.place);
      case "make":
        return this.make(hir);
      case "negate":
        return `(-${this.value(hir.arg)})`;
      case "not":
        return `(!${this.value(hir.arg)})`;
      case "math":
      case "compare": {
        if (!scalarOf(derefType(hir.left.type))) fail("E6001", hir.span, "only numbers are compared in a shader: compare vectors part by part");
        const [left, right] = this.all([hir.left, hir.right]);
        // There `%` knows no floats and promises nothing about numbers below zero.
        if (this.isGlsl && hir.op === "%" && !isUnsigned(derefType(hir.left.type))) return `syn_mod(${left}, ${right})`;
        return `(${left} ${hir.op} ${right})`;
      }
      case "both":
      case "either":
        return this.logic(hir);
      case "if":
        return this.choice(hir);
      case "convert":
        return this.convert(hir);
      case "limit":
        return this.limit(hir);
      case "call":
        return this.call(hir);
      case "block":
        if (!hir.value) return refuse(hir);
        for (const one of hir.body) this.stmt(one);
        return this.value(hir.value);
      default:
        return refuse(hir);
    }
  }

  private field({ base, index, span }: HirOf<"field">): string {
    const type = derefType(base.type);
    const vector = vectorOf(type);
    if (vector) return `${this.value(base)}.${vector.parts[index]}`;
    this.types.nameOf(type, "the value", span);
    return `${this.value(base)}.m${index}`;
  }

  private make({ type, fields, span }: HirOf<"make">): string {
    const name = this.types.nameOf(type, "the value", span);
    const values = this.all(fields);
    return `${vectorOf(type) ? name : `new_${name}`}(${values.join(", ")})`;
  }

  // The right side runs only when the left one has not decided yet; where it does something, that has to be written out.
  private logic({ kind, left, right }: HirOf<"both" | "either">): string {
    const first = this.value(left);
    let second = "";
    const lines = this.inner(() => (second = this.value(right)));
    const isBoth = kind === "both";
    if (lines.length === 0) return `(${first} ${isBoth ? "&&" : "||"} ${second})`;
    const name = this.fresh("is");
    this.lines.push(`bool ${name} = ${first};`, `if (${isBoth ? "" : "!"}${name})`, "{", ...lines, `${name} = ${second};`, "}");
    return name;
  }

  // `?:` of HLSL works out both values when they are vectors, and one of them may do something.
  private choice(hir: HirOf<"if">): string {
    const { cond, then, else: other, type, span } = hir;
    if (!other || type === unitType) return refuse(hir);
    const test = this.value(cond);
    const name = this.fresh("chosen");
    const put = (value: Hir): string[] => this.inner(() => this.lines.push(`${name} = ${this.value(value)};`));
    this.lines.push(`${this.types.nameOf(type, "the value", span)} ${name};`, `if (${test})`, "{", ...put(then), "}", "else", "{", ...put(other), "}");
    return name;
  }

  private limit(hir: HirOf<"limit">): string {
    const { min, max, mode, values } = hir.limit;
    if (mode !== "clamp" || values) return refuse(hir);
    const { type, span } = hir;
    const bound = (value: bigint | number): string => (type.kind === "int" ? intText({ kind: "int", value: BigInt(value), type, span }) : floatText(Number(value)));
    const low = min === undefined ? this.value(hir.arg) : `max(${this.value(hir.arg)}, ${bound(min)})`;
    return max === undefined ? low : `min(${low}, ${bound(max)})`;
  }

  private convert({ arg, type, span }: HirOf<"convert">): string {
    const value = this.value(arg);
    if (type.kind === "float" && arg.type.kind === "float") return value;
    if (type.kind !== "float" && (type.kind !== "int" || type.bits < 32)) rejectType(type, "a conversion", span);
    const word = type.kind === "float" ? "float" : type.isSigned ? "int" : "uint";
    return this.isGlsl ? `${word}(${value})` : `((${word})${value})`;
  }

  private call({ fn, args, span }: HirOf<"call">): string {
    const shape = builtinOf(fn, this.types.language);
    if (shape) return fillIn(shape, this.all(args));
    if (fn.module.path === "std/gpu" && fn.owner) return this.ofResource(fn, args, span);
    if (!fn.markers.has("shader")) fail("E6001", span, whyNotCalled(fn));
    if (fn.markers.has("compute")) fail("E6001", span, `\`${fn.name}\` is \`:shader:compute\`: \`gpu.dispatch\` runs it, not another shader`);
    if (!this.calls.has(fn)) this.calls.set(fn, span);
    const given = this.all(args).map((value, at) => (!this.isGlsl && args[at] && isTexture(args[at].type) ? `${value}, ${value}_smooth` : value));
    const text = `${this.types.fnName(fn)}(${given.join(", ")})`;
    if (fn.ret === unitType || !fn.params.some((param) => param.passing === "mut")) return text;
    // It changes something, so what stands after it has to see that.
    return this.keep(fn.ret, text, span);
  }

  // What textures and buffers do inside a shader: std/gpu.synd.
  private ofResource(fn: Fn, args: Hir[], span: Span): string {
    const { name } = fn;
    const [resource = "", ...rest] = this.all(args);
    if (this.isGlsl) return this.inGlsl(fn, args[0], resource, rest, span);
    if (name === "sample") return `syn_sample(${resource}, ${resource}_smooth, ${rest[0]})`;
    if (name === "get") return `${resource}[${rest[0]}]`;
    if (name === "set") return `${resource}[${rest[0]}] = ${rest[1]}`;
    if (name !== "len" && name !== "size") fail("E6001", span, whyNotCalled(fn));
    const [first, second] = [this.fresh("wide"), this.fresh("high")];
    this.lines.push(`uint ${first}, ${second};`, `${resource}.GetDimensions(${first}, ${second});`);
    return name === "len" ? `((int)${first})` : `float2(${first}, ${second})`;
  }

  private inGlsl(fn: Fn, of: Hir | undefined, resource: string, rest: string[], span: Span): string {
    const { name } = fn;
    if (name === "sample") return `syn_sample(${resource}, ${rest[0]})`;
    if (name === "size") return `vec2(textureSize(${resource}, 0))`;
    if (!of || (name !== "get" && name !== "set" && name !== "len")) fail("E6001", span, whyNotCalled(fn));
    const item = itemOf(of.type);
    if (name === "len") return `(syn_len(${resource}) / ${wordsOf(item)})`;
    return `syn_${name}_${this.types.itemName(item, "the value", span)}(${[resource, ...rest].join(", ")})`;
  }

  // Values that stand side by side: when one of them needs lines of its own, those before it are computed first.
  private all(hirs: Hir[]): string[] {
    const made = hirs.map((hir) => {
      let text = "";
      const lines = this.inner(() => (text = this.value(hir)));
      return { hir, text, lines };
    });
    const last = made.findLastIndex(({ lines }) => lines.length > 0);
    return made.map(({ hir, text, lines }, at) => {
      this.lines.push(...lines);
      const isPlace = isResource(hir.type) || (hir.kind === "ref" && hir.isMut);
      return at < last && !isPlace ? this.keep(hir.type, text, hir.span) : text;
    });
  }

  private keep(type: Type, text: string, span: Span): string {
    const name = this.fresh("kept");
    this.lines.push(`${this.types.nameOf(type, "the value", span)} ${name} = ${text};`);
    return name;
  }

  private inner(run: () => void): string[] {
    const outer = this.lines;
    this.lines = [];
    run();
    const made = this.lines;
    this.lines = outer;
    return made;
  }

  private fresh(name: string): string {
    return `${name}${this.count++}`;
  }

  // Letters of other alphabets do not go into a shader, so a name is a number.
  private nameOf(local: Local): string {
    const name = this.names.get(local) ?? `v${this.names.size}`;
    this.names.set(local, name);
    return name;
  }
}

const isUnsigned = (type: Type): boolean => type.kind === "int" && !type.isSigned;

function intText({ value, type, span }: HirOf<"int">): string {
  if (isUnsigned(type)) return `${value}u`;
  if (value < int32.min || value > int32.max) fail("E6001", span, `number \`${value}\` does not fit in 32 bits, and a shader has no wider integers`);
  // There is no literal for the least number: a minus stands in front of a positive one.
  return value === int32.min ? "(-2147483647 - 1)" : `(${value})`;
}

function floatText(value: number): string {
  const text = String(value);
  return `${/[.e]/.test(text) ? text : `${text}.0`}`.replace(/^-.*$/, "($&)");
}
