import { fail } from "../parse/cursor.ts";
import { fitsC } from "../check/library.ts";
import type { Program } from "../sema/collect.ts";
import { gameBefore, type Fn, type ParamDef } from "../sema/defs.ts";
import { headOf, isAlike } from "../sema/pack.ts";
import { boolType, hasPart, intOf, intType, isAdt, isExact, outOf, ptrOf, refOf, showType, u8Type, unitType, type Limit, type Type } from "../sema/types.ts";
import { keepExact, plainOf } from "./exact.ts";
import { Builder } from "./glue.ts";
import { localPlace, tagType, type Operand, type Place, type SirFn } from "./sir.ts";

// `fn:export`: a function that JavaScript calls. What stands between them in the program is made here and in
// std/os/wasm_export.synd, what stands in JavaScript is runtime/wasm/glue.js.

// A number by the name of its type, `bool`, `unit`, or something that goes as bytes: `str`, `buf`, `list:i32`, `json`.
export type ExportKind = string;

export type Exported = {
  name: string;
  params: { name: string; kind: ExportKind; type: Type; min?: number; max?: number }[];
  ret: ExportKind;
  retType: Type;
  isSafe: boolean;
};

const i32Type = intOf(32, true);
const u32Type = intOf(32, false);
const bytesType = ptrOf(u8Type);

const isBlock = (kind: ExportKind): boolean => ["str", "buf", "json"].includes(kind) || kind.startsWith("list:");

export function exportedFns(program: Program): Fn[] {
  return program.fns.filter((fn) => fn.markers.has("export") && !fn.module.isStd);
}

function kindOf(program: Program, type: Type): ExportKind | undefined {
  if (type.kind === "int" || type.kind === "float" || type.kind === "bool" || type.kind === "unit") return type.key;
  if (type.kind === "adt" && type.def.module.isStd) {
    const [item] = type.args;
    if (type.def.lang === "str") return "str";
    if (type.def.lang === "buf") return item === u8Type ? "buf" : undefined;
    if (type.def.lang === "list" && (item?.kind === "int" || item?.kind === "float")) return `list:${item.key}`;
  }
  const isClosed = (part: Type): boolean => part.kind === "adt" && !part.def.module.isStd && !part.def.markers.has("json");
  return !hasPart(type, isClosed) && program.solver.has(type, "_data") ? "json" : undefined;
}

// What does not depend on who is going to call the function.
export function checkExported(fn: Fn, known: Map<string, Fn>): void {
  const other = known.get(fn.name);
  if (other) fail("E2001", fn.span, `another function is already exported as \`${fn.name}\`: ${other.span.file}:${other.span.line}`);
  known.set(fn.name, fn);
  if (fn.owner || fn.typeParams.length > 0) fail("E1101", fn.span, "only an ordinary function can be exported: without `<T>` and not from an `impl`");
  const changed = fn.params.find(({ passing }) => passing === "mut");
  if (changed) fail("E1101", changed.span, "whoever calls from outside gives copies of values and has nothing to change: return the new value instead of `:mut`");
}

// The types are looked at where the code around these functions is written: sema/collect.ts.
export function checkGameExports(program: Program): void {
  const known = new Map<string, Fn>();
  for (const fn of exportedFns(program)) {
    program.attempt(() => {
      checkExported(fn, known);
      if (fn.name === "memory") fail("E1101", fn.span, "the name `memory` is taken by the memory of the rules: name the function differently");
      const before = program.gameFns.find((one) => one.game === gameBefore && one.fn.name === fn.name)?.fn;
      if (before && !isAlike(fn, before)) fail("E2101", fn.span, `\`${fn.name}\` takes the place of \`${gameBefore}.${fn.name}\`, so it has the same types: \`${headOf(before)}\``);
    });
  }
}

// A program that is not built for WebAssembly may be meant for it, or for a library: its functions have to suit one of them.
export function checkExports(program: Program, isWasm: boolean): void {
  const known = new Map<string, Fn>();
  for (const fn of exportedFns(program)) {
    program.attempt(() => {
      checkExported(fn, known);
      if (!isWasm && fitsC(fn)) return;
      if (fn.name === "memory") fail("E1101", fn.span, "the name `memory` is taken by the memory of the program: name the function differently");
      if (fn.name === "then") fail("E1101", fn.span, "JavaScript would take a module with a `then` function for a Promise: name it differently");
      for (const param of fn.params) checkPart(program, param.type, param, fn, isWasm);
      checkPart(program, fn.ok, undefined, fn, isWasm);
    });
  }
}

function checkPart(program: Program, type: Type, param: ParamDef | undefined, fn: Fn, isWasm: boolean): void {
  if (kindOf(program, type) !== undefined && !(param && type.kind === "unit")) return;
  const what = param ? `the parameter \`${param.name}\`` : "the result";
  const lack = isWasm
    ? "cannot be passed to JavaScript: numbers, bool, str, buf<u8>, lists and `:json` structs work"
    : "cannot be passed outside: numbers, bool, str, buf<u8> and lists of numbers work, and also `:json` structs for JavaScript and `:repr_c` structs for C";
  fail("E2101", param?.span ?? fn.span, `${what} of type \`${showType(type)}\` ${lack}`);
}

export function describeExport(program: Program, fn: Fn): Exported {
  const kind = (type: Type): ExportKind => kindOf(program, type) ?? "json";
  const bound = (value: Limit["min"]): number | undefined => (value === undefined ? undefined : Number(value));
  const params = fn.params.map(({ name, type, limit }) => {
    // Other modes change the value instead of refusing it.
    const isStrict = limit?.mode === "strict" && !limit.isLength && !isExact(type);
    const [min, max] = isStrict ? [bound(limit.min), bound(limit.max)] : [];
    return { name, kind: kind(type), type, ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
  });
  return { name: fn.name, params, ret: kind(fn.ok), retType: fn.ok, isSafe: fn.isSafe };
}

export function makeExport(program: Program, fn: Fn): SirFn {
  return new ExportMaker(program, fn, describeExport(program, fn)).make();
}

function variantOf(place: Place, name: string): number {
  if (place.type.kind !== "adt") throw new Error(`export: no ${name}`);
  return place.type.def.variants.findIndex((one) => one.name === name);
}

// What a variant of an option or a result holds.
export const partOf = (place: Place, name: string, type: Type): Place => ({ ...place, proj: [{ kind: "field", variant: variantOf(place, name), index: 0, type }], type });

// What the wrappers for JavaScript and for C are made of.
export class Border extends Builder {
  protected hook(name: string, typeArgs: Type[], args: Operand[], to: Place): void {
    this.call(to, this.program.langFn(name), typeArgs, args);
  }

  protected release(places: Place[]): void {
    for (const place of places) if (this.program.solver.needsDrop(place.type)) this.push({ kind: "drop", place });
  }

  protected isVariant(place: Place, name: string): Operand {
    const [tag, answer] = [this.local(tagType), this.local(boolType)];
    this.set(tag, { kind: "tag", place });
    const wanted = { kind: "const" as const, value: BigInt(variantOf(place, name)), type: tagType };
    this.set(answer, { kind: "compare", op: "==", left: { kind: "copy", place: tag, type: tagType }, right: wanted });
    return { kind: "copy", place: answer, type: boolType };
  }
}

class ExportMaker extends Border {
  constructor(
    program: Program,
    private readonly target: Fn,
    private readonly shape: Exported,
  ) {
    const params = shape.params.flatMap(({ kind, type }) => (isBlock(kind) ? [bytesType, u32Type] : [kind === "bool" ? i32Type : type]));
    super(program, shape.name, params, shape.isSafe || isBlock(shape.ret) ? bytesType : shape.retType, target.span);
  }

  // The function of the library for this kind, with the types it takes.
  private helper(way: "in" | "out", kind: ExportKind, type: Type): [string, Type[]] {
    if (kind.startsWith("list:")) return [`_export_${way}_list`, type.kind === "adt" ? type.args : []];
    if (kind === "str" || kind === "buf" || kind === "unit") return [`_export_${way}_${kind}`, []];
    return [`_export_${way}_${kind === "json" ? "json" : "number"}`, [type]];
  }

  make(): SirFn {
    const { target, shape } = this;
    let at = 1;
    const next = (): Operand => {
      const type = this.sir.locals[at]?.type ?? unitType;
      return { kind: "copy", place: localPlace(at++, type), type };
    };
    const given = shape.params.map(({ kind, type }) => {
      const value = this.local(kind === "json" ? this.program.langType("option", type) : type);
      if (isBlock(kind)) this.hook(...this.helper("in", kind, type), [next(), next()], value);
      else if (kind === "bool") this.hook("_export_bool", [], [next()], value);
      else this.set(value, { kind: "use", arg: next() });
      return value;
    });
    // By now all arguments are values, so a call that is refused can release every one of them.
    const refused = this.block();
    shape.params.forEach(({ kind }, index) => {
      const value = given[index];
      if (kind === "json" && value) this.end({ kind: "if", cond: this.isVariant(value, "Some"), then: this.block(), else: refused }, this.sir.blocks.length - 1);
    });
    const kept: Place[] = [];
    const args = shape.params.map(({ kind, type }, index): Operand => {
      const whole = given[index] ?? this.local(type);
      const value = kind === "json" ? partOf(whole, "Some", type) : whole;
      const param = target.params[index];
      if (param?.limit?.values) this.expectText(value, param.limit);
      else if (param?.limit?.isLength) this.expectLength(value, param.limit);
      else if (param?.limit && isExact(type)) this.set(value, { kind: "use", arg: this.exactly(value, param.limit) });
      else if (param?.limit) this.set(value, { kind: "limit", arg: { kind: "copy", place: value, type }, limit: plainOf(param.limit) });
      if (param?.passing === "own") return { kind: "move", place: value, type };
      kept.push(value);
      return this.refTo(value);
    });
    const result = this.local(target.ret);
    this.call(result, target, [], args);
    this.release(kept);
    const answer = localPlace(0, this.sir.locals[0]?.type ?? unitType);
    if (shape.isSafe) this.split(result, answer);
    else if (isBlock(shape.ret)) this.out(result, answer);
    else this.set(answer, { kind: "use", arg: { kind: "move", place: result, type: result.type } });
    const last = this.block();
    this.end({ kind: "goto", to: last }, refused);
    // The host does not look at the answer then.
    this.release(given);
    this.end({ kind: "goto", to: last }, last);
    return this.done();
  }

  private expectLength(value: Place, limit: Limit): void {
    const count = this.local(intType);
    if (isAdt(value.type, "str")) this.hook("_str_count", [], [this.refTo(value)], count);
    else this.hook("_list_count", value.type.kind === "adt" ? value.type.args : [], [this.refTo(value)], count);
    this.set(this.local(intType), { kind: "limit", arg: { kind: "copy", place: count, type: intType }, limit: plainOf(limit) });
  }

  private exactly(value: Place, limit: Limit): Operand {
    return keepExact(value, limit, {
      place: (type) => this.local(type),
      set: (dest, made) => this.set(dest, made),
      call: (name, args, dest) => this.hook(name, [], args, dest),
    });
  }

  // Traps unless the text is one of those that the parameter allows.
  private expectText(text: Place, limit: Limit): void {
    const eq = this.program.solver.trait("eq").methods.get("eq");
    if (!eq) throw new Error("export: Eq has no eq");
    const done = this.block();
    for (const one of limit.values ?? []) {
      const answer = this.local(boolType);
      this.call(answer, eq, [text.type], [this.refTo(text), { kind: "strRef", text: one, type: refOf(text.type, false) }]);
      const next = this.block();
      this.end({ kind: "if", cond: { kind: "copy", place: answer, type: boolType }, then: done, else: next }, next);
    }
    this.end({ kind: "trap", reason: outOf(limit) }, done);
  }

  private out(value: Place, answer: Place): void {
    this.hook(...this.helper("out", this.shape.ret, value.type), [{ kind: "move", place: value, type: value.type }], answer);
  }

  // The value of a `result`, or its error.
  private split(result: Place, answer: Place): void {
    const isGood = this.isVariant(result, "Ok");
    const [yes, no, last] = [this.block(), this.block(), this.block()];
    this.end({ kind: "if", cond: isGood, then: yes, else: no }, yes);
    this.out(partOf(result, "Ok", this.target.ok), answer);
    this.end({ kind: "goto", to: last }, no);
    const wrong = partOf(result, "Err", this.program.langType("error"));
    this.hook("_export_wrong", [], [this.refTo(wrong)], answer);
    this.push({ kind: "drop", place: wrong });
    this.end({ kind: "goto", to: last }, last);
  }
}
