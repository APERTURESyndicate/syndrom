import { DiagError, type Span } from "../diag.ts";
import { fail } from "../parse/cursor.ts";
import type { Program } from "../sema/collect.ts";
import type { Module } from "../sema/defs.ts";
import { childrenOf, freeLocals, type Hir } from "../sema/hir.ts";
import { floatOf, hasPart, intType, isAdt, isExact, partType, refOf, showType, unitType, type Type } from "../sema/types.ts";
import type { SirStore } from "../sir/store.ts";
import { Halt, Machine } from "./machine.ts";
import { Freezer, NoStatic } from "./static.ts";

// Computes expressions while the program is being checked.
export class Evaluator {
  private readonly machine: Machine;
  private readonly freezer: Freezer;
  private readonly spelled = new Map<Hir, Hir>();

  constructor(
    private readonly program: Program,
    private readonly store: SirStore,
  ) {
    this.machine = new Machine(program, store);
    this.freezer = new Freezer(this.machine);
  }

  // Gives a literal, or a place inside the program where the value lies.
  evaluate(hir: Hir, module: Module): Hir {
    const { type, span } = hir;
    if (type.kind === "error" || type.kind === "never") return hir;
    // A field that could not be read has no size, and an impl may lack a function; the mistake is told already.
    if ((this.program.hasGaps || this.hasBrokenFields()) && usesProgram(hir)) throw new DiagError([]);
    rejectOpenTypes(hir);
    const body: Hir[] = [...freeLocals(hir)].map(([local, at]) => {
      if (!local.known) fail("E4001", at, `\`${local.name}\` is only known when the program runs, but a value is needed at build time here`);
      return { kind: "let", local, init: local.known, type: unitType, span: at };
    });
    const value: Hir = { kind: "block", body, value: hir, type, span };
    const errors = this.store.diags.length;
    const sir = this.store.lower({ params: [], value, frame: { captures: [], asked: new Map() } }, { name: "evaluation at build time", module, typeParams: [], ret: type, span });
    try {
      const from = this.machine.run(sir);
      // What the functions do wrong is reported with them.
      if (this.store.diags.length > errors) return { kind: "unit", type, span };
      return this.read(from, type, span);
    } catch (error) {
      if (error instanceof Halt) this.failHalt(error, span);
      if (error instanceof NoStatic) fail("E4001", span, `a value of type \`${error.message}\` cannot be computed at build time: the program stores numbers, strings, lists and structs of them`);
      throw error;
    }
  }

  // A constant for `fn:shader`, written out in full: a card cannot look into the memory of the program. Its `float` is
  // `f32` there, like any fractional number of a shader.
  spell(hir: Hir): Hir {
    const known = this.spelled.get(hir);
    if (known) return known;
    const made = hir.kind === "deref" && hir.base.kind === "static" ? (this.spellAt(hir.base.data.at, hir.type, hir.span) ?? hir) : this.short(hir);
    this.spelled.set(hir, made);
    return made;
  }

  private short(hir: Hir): Hir {
    if (hir.kind !== "float" || hir.type.kind !== "float") return hir;
    const value = Math.fround(hir.value);
    if (!Number.isFinite(value)) fail("E6001", hir.span, "this constant is infinite, not a number or too large for `f32`, and a shader has no such numbers");
    return { ...hir, value, type: floatOf(32) };
  }

  private spellAt(at: number, type: Type, span: Span): Hir | undefined {
    const { memory, layouts } = this.machine;
    if (type.kind === "int" || type.kind === "bool" || type.kind === "float") return this.short(this.read(at, type, span));
    const parts = (places: { at: number; type: Type }[]): Hir | undefined => {
      const fields = places.flatMap((part) => this.spellAt(part.at, part.type, span) ?? []);
      return fields.length === places.length ? { kind: "make", variant: 0, fields, type, span } : undefined;
    };
    const row = (from: number, item: Type, count: number): Hir | undefined => {
      const { size } = layouts.of(item);
      return parts(Array.from({ length: count }, (_, index) => ({ at: from + index * size, type: item })));
    };
    if (type.kind === "array") return type.size.kind === "count" ? row(at, type.item, Number(type.size.value)) : undefined;
    if (type.kind !== "adt" || type.def.kind !== "struct") return undefined;
    const [offsets = []] = layouts.of(type).variants;
    if (isAdt(type, "list")) {
      const [pointer = 0, length = 0] = offsets;
      return type.args[0] && row(memory.pointer(at + pointer), type.args[0], Number(memory.view.getBigInt64(at + length, true)));
    }
    // The insides of a type of the library say nothing to a shader, other than those of vectors and colors.
    if (type.def.module.isStd && type.def.module.path !== "std/math") return undefined;
    return parts(offsets.map((offset, index) => ({ at: at + offset, type: partType(type, 0, index) })));
  }

  private hasBrokenFields(): boolean {
    const { diags, adts } = this.program;
    const isBroken = (type: Type): boolean => hasPart(type, (part) => part.kind === "error");
    return diags.length > 0 && adts.some(({ variants }) => variants.some(({ fields }) => fields.some((field) => isBroken(field.type))));
  }

  private failHalt({ reason, span: at }: Halt, span: Span): never {
    const isHere = !at || (at.file === span.file && at.line === span.line);
    fail("E4001", span, `evaluation at build time stopped: ${reason}${isHere ? "" : ` (${at.file}:${at.line}:${at.col})`}`);
  }

  private read(from: number, type: Type, span: Span): Hir {
    const { machine } = this;
    if (type === unitType) return { kind: "unit", type, span };
    if (type.kind === "int" || type.kind === "float" || type.kind === "bool") {
      const value = machine.loader(type)(from);
      if (typeof value === "bigint") return { kind: "int", value, type, span };
      return typeof value === "number" ? { kind: "float", value, type, span } : { kind: "bool", value, type, span };
    }
    if (isAdt(type, "str")) {
      const { memory } = machine;
      const text = memory.text(memory.pointer(from), Number(memory.view.getBigInt64(from + 8, true)));
      return { kind: "str", text, type, span };
    }
    if (type.kind === "ref") {
      const data = this.freezer.freezeRef(from, type);
      return { kind: "static", data, type, span };
    }
    const { size, align, variants: [offsets = []] } = machine.layouts.of(type);
    // As the literal of it, so that bounds know the number.
    if (isExact(type)) return { kind: "make", variant: 0, fields: offsets.map((offset) => this.read(from + offset, intType, span)), type, span };
    const at = machine.memory.alloc(size, align);
    machine.memory.copy(at, from, size);
    const base: Hir = { kind: "static", data: this.freezer.freeze(at, type), type: refOf(type, false), span };
    return { kind: "deref", base, type, span };
  }
}

// Whether the program's own functions or types take part.
function usesProgram(hir: Hir): boolean {
  const types = [hir.type, ...("typeArgs" in hir ? hir.typeArgs : [])];
  if ("fn" in hir && !hir.fn.module.isStd) return true;
  if (types.some((type) => hasPart(type, (part) => part.kind === "adt" && !part.def.module.isStd))) return true;
  return childrenOf(hir).some(usesProgram);
}

function rejectOpenTypes(hir: Hir): void {
  const types = [hir.type, ...("typeArgs" in hir ? hir.typeArgs : [])];
  const open = types.find((type) => hasPart(type, (part) => part.kind === "param"));
  if (open) fail("E4001", hir.span, `type \`${showType(open)}\` is only known inside a call, but a value is needed at build time here`);
  childrenOf(hir).forEach(rejectOpenTypes);
}
