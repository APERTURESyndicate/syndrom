import type { Span } from "../diag.ts";
import { hash64 } from "../llvm/hot.ts";
import { fail } from "../parse/cursor.ts";
import type { Fn } from "../sema/defs.ts";
import type { Hir, Local } from "../sema/hir.ts";
import { boolType, derefType, intType, unitType, type Type } from "../sema/types.ts";
import { expectItem, isBuffer, isTexture, itemOf, leavesOf, scalarOf, vectorOf } from "../shader/types.ts";
import type { CallSite } from "./calls.ts";
import { readLocal } from "./cx.ts";
import { Frames } from "./frames.ts";

// `fn:shader` seen from the processor: `tint_pixel glow` is not a call but a value, the text for the card together
// with the parameters. std/gpu.synd keeps it as `Shader` or `Compute`.

const library = "std/gpu";

export abstract class Shaders extends Frames {
  override shaderValue(fn: Fn, site: CallSite): Hir {
    const { name, span } = site;
    if (site.isSafe) fail("E1101", span, `\`${name}\` is a shader: the \`:safe\` marker is not needed here`);
    const { stage, given, hasPicture, text } = this.program.shaderOf(fn, span);
    const type = this.program.langType(stage);
    const call = this.callFns([{ ...fn, params: given, markers: new Set(), ret: type, ok: type }], site);
    if (call.kind !== "call") throw new Error("shaderValue: not a call");
    const kept = call.args.map((arg) => this.keepPart(arg));
    // By its text and not by its place in the program: after a replacement a function `:hot` may bring another one.
    const id: Hir = { kind: "int", value: hash64(text), type: intType, span };
    const source: Hir = { kind: "str", text, type: this.program.langType("str"), span };
    const start = this.callIn(library, "_gpu_shader", [], [id, this.borrow(source, false), { kind: "bool", value: hasPicture, type: boolType, span }], span);
    const made = this.hidden("shader", start.type, span);
    const puts = kept.flatMap(({ local }) => this.putPart(made, local, span));
    const whole = this.take(readLocal(made, span));
    const value = stage === "compute" ? this.callIn(library, "_gpu_compute", [], [whole], span) : whole;
    return { kind: "block", body: [...kept.map(({ init }) => init), letOf(made, start), ...puts], value, type, span };
  }

  override checkItems(fn: Fn, typeArgs: Type[], span: Span): void {
    if (fn.module.path === library && fn.name === "buffer" && typeArgs[0]) expectItem(typeArgs[0], span);
  }

  // Every argument is computed once, in the order of the source.
  private keepPart(arg: Hir): { local: Local; init: Hir } {
    const value = arg.kind === "ref" && arg.place.kind === "temp" ? arg.place.value : arg;
    const local = this.hidden("part", value.type, arg.span);
    return { local, init: letOf(local, value) };
  }

  private putPart(made: Local, part: Local, span: Span): Hir[] {
    const into = (): Hir => this.borrow(readLocal(made, span), true);
    const put = (name: string, args: Hir[], typeArgs: Type[] = []): Hir => this.callIn(library, `_gpu_put_${name}`, typeArgs, [into(), ...args], span);
    const place = this.strip(readLocal(part, span));
    const { type } = place;
    if (isTexture(type)) return [put("texture", [this.borrow(place, false)])];
    if (isBuffer(type)) return [put(part.type.kind === "ref" && part.type.isMut ? "target" : "buffer", [this.borrow(place, false)], [itemOf(type)])];
    return leavesOf(type).map((leaf) => {
      const at = leaf.path.reduce((base, index) => this.fieldAt(base, index), place);
      return put(putterOf(leaf.type), [this.take(at)]);
    });
  }

  private fieldAt(base: Hir, index: number): Hir {
    const type = derefType(base.type);
    const field = type.kind === "adt" ? type.def.variants[0]?.fields[index] : undefined;
    if (!field) throw new Error("fieldAt: no such field");
    return { kind: "field", base, index, variant: 0, type: field.type, span: base.span };
  }
}

function letOf(local: Local, init: Hir): Hir {
  return { kind: "let", local, init, type: unitType, span: init.span };
}

// The end of the name of a function in std/gpu.synd: `_gpu_put_f32`, `_gpu_put_vec2`.
function putterOf(type: Type): string {
  const own = scalarOf(type);
  if (own) return { float: "f32", int: "i32", uint: "u32", bool: "bool" }[own] ?? own;
  if (type.kind !== "adt" || !vectorOf(type)) throw new Error("putterOf: not a number");
  return type.def.name;
}
