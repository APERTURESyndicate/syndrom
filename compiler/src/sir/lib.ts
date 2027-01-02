import { boundsOf, fits, isRow, isWordOfC, kindInC, packedIn, structOf, structsOf, type Bound, type LibKind, type LibraryName } from "../check/library.ts";
import type { Span } from "../diag.ts";
import type { CompareOp } from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import type { Program } from "../sema/collect.ts";
import type { Adt, Fn } from "../sema/defs.ts";
import { boolType, intType, ptrOf, refOf, showLimit, showType, u64Type, u8Type, unitType, type Limit, type Type } from "../sema/types.ts";
import { plainOf } from "./exact.ts";
import { Border, checkExported, exportedFns, partOf } from "./export.ts";
import { derefPlace } from "./lower.ts";
import { localPlace, type Operand, type Place, type SirFn } from "./sir.ts";

// `fn:export` in a library. The wrapper made here takes and gives back only numbers and addresses: a structure comes as
// the address of one, and so do the places for results. How C passes a structure itself is the matter of llvm/lib.ts,
// the work on texts and lists that of std/core/_lib.synd.

export type LibFn = { fn: Fn; params: { name: string; kind: LibKind; type: Type }[]; ret: LibKind; retType: Type; isSafe: boolean };

export function describeLib(fn: Fn): LibFn {
  const params = fn.params.map(({ name, type }) => ({ name, type, kind: kindInC(type) ?? "unit" }));
  return { fn, params, ret: kindInC(fn.ok) ?? "unit", retType: fn.ok, isSafe: fn.isSafe };
}

function expectFree(what: string, name: string, fn: Fn): void {
  if (/\W/.test(name)) fail("E1101", fn.span, `${what} \`${name}\` cannot have this name in a library: C knows only Latin letters, digits and \`_\``);
  const isTaken = isWordOfC(name) || name.startsWith("_") || name.startsWith("syn_");
  if (isTaken) fail("E1101", fn.span, `${what} \`${name}\` cannot have this name in a library: it is a word of C or belongs to the system there`);
}

function expectForPython(what: string, type: Type, span: Span): void {
  const def = packedIn(type);
  if (def) fail("E2101", span, `${what} has the \`:packed\` structure \`${def.name}\` in it, which Python on Linux cannot pass: take a \`ptr<…>\` or the fields one by one, or build without --python`);
}

export function checkLibrary(program: Program, { name: library, family, isForPython }: LibraryName): void {
  const known = new Map<string, Fn>();
  const structs = new Map<string, Adt>();
  const own = [`${library}_free`, `${library}_last_error`];
  for (const fn of exportedFns(program)) {
    program.attempt(() => {
      checkExported(fn, known);
      expectFree("the function", fn.name, fn);
      if (own.includes(fn.name)) fail("E2001", fn.span, `every library has a function \`${fn.name}\` already: name this one differently`);
      for (const { name, type, span } of fn.params) if (!fits(type, true)) fail("E2101", span, `the parameter \`${name}\`${lack(type)}`);
      if (!fits(fn.ok, false)) fail("E2101", fn.span, `the result${lack(fn.ok)}`);
      if (isForPython && family === "linux") {
        for (const { name, type, span } of fn.params) expectForPython(`the parameter \`${name}\``, type, span);
        if (!fn.isSafe) expectForPython("the result", fn.ok, fn.span);
      }
      for (const def of structsOf(fn)) {
        const other = structs.get(def.name);
        if (other && other !== def) fail("E2001", fn.span, `two structures would be called \`${def.name}\` in C: ${other.span.file}:${other.span.line} and ${def.span.file}:${def.span.line}`);
        structs.set(def.name, def);
        expectFree("the structure", def.name, fn);
      }
    });
  }
  // C has one space of names for both.
  for (const [name, fn] of known) {
    if (structs.has(name)) program.attempt(() => fail("E2001", fn.span, `a function and a structure would both be called \`${name}\` in C: name one of them differently`));
  }
}

function lack(type: Type): string {
  const start = ` of type \`${showType(type)}\` cannot be passed to C`;
  const def = structOf(type);
  if (def?.markers.has("repr_c")) return `${start}: a \`:repr_c\` structure for C has fields, neither \`:align\` nor type parameters, and only numbers, bool, ptr<…>, arrays and other such structures in it, without bounds inside of an array`;
  if (def) return `${start}: mark the structure with \`:repr_c\``;
  return `${start}: numbers, bool, str, buf<u8>, lists of numbers, ptr<…> and \`:repr_c\` structures of numbers work`;
}

const bytesType = ptrOf(u8Type);
const itemOf = (type: Type): Type => (type.kind === "adt" ? (type.args[0] ?? u8Type) : u8Type);
const pointedBy = (type: Type): Type => (type.kind === "ptr" ? type.to : type);
const read = (place: Place): Operand => ({ kind: "copy", place, type: place.type });

function fieldOf(place: Place, name: string): Place {
  const fields = structOf(place.type)?.variants[0]?.fields ?? [];
  const index = fields.findIndex((field) => field.name === name);
  const type = fields[index]?.type ?? unitType;
  return { ...place, proj: [...place.proj, { kind: "field", variant: 0, index, type }], type };
}

// What the wrapper takes for one parameter.
function takes(kind: LibKind, type: Type): Type[] {
  if (isRow(kind)) return [ptrOf(itemOf(type)), u64Type];
  if (kind === "bool") return [u8Type];
  return [kind === "struct" ? ptrOf(type) : type];
}

// Where the wrapper leaves the result, when it does not give it back by itself.
function places({ ret, retType, isSafe }: LibFn): Type[] {
  if (ret === "unit") return [];
  if (isRow(ret)) return [...(isSafe ? [ptrOf(bytesType)] : []), ptrOf(u64Type)];
  return isSafe || ret === "struct" ? [ptrOf(retType)] : [];
}

function gives({ ret, retType, isSafe }: LibFn): Type {
  if (isSafe) return boolType;
  if (isRow(ret)) return bytesType;
  return ret === "struct" ? unitType : retType;
}

export function makeLib(program: Program, shape: LibFn): SirFn {
  return new LibMaker(program, shape).make();
}

class LibMaker extends Border {
  private at = 1;
  // Where a safe function goes when it does not take an argument.
  private readonly refused: number;
  private readonly last: number;

  constructor(
    program: Program,
    private readonly shape: LibFn,
  ) {
    const params = [...shape.params.flatMap(({ kind, type }) => takes(kind, type)), ...places(shape)];
    super(program, shape.fn.name, params, gives(shape), shape.fn.span);
    this.refused = this.block();
    this.last = this.block();
  }

  private next(): Place {
    return localPlace(this.at, this.sir.locals[this.at++]?.type ?? unitType);
  }

  make(): SirFn {
    const { shape } = this;
    const given = shape.params.map(({ kind, type }) => takes(kind, type).map(() => this.next()));
    const slots = places(shape).map(() => this.next());
    // Everything is looked at before anything is made of it, so whoever is refused leaves nothing behind.
    const bounds = shape.params.map(({ name, type }, at) => boundsOf(name, type, shape.fn.params[at]?.limit));
    shape.params.forEach(({ name, kind }, at) => this.lookAt(name, kind, given[at] ?? [], bounds[at] ?? []));
    const kept: Place[] = [];
    const args = shape.params.map(({ kind, type }, at): Operand => {
      const value = this.take(kind, type, given[at] ?? [], bounds[at] ?? []);
      if (shape.fn.params[at]?.passing === "own") return { kind: "move", place: value, type };
      kept.push(value);
      return this.refTo(value);
    });
    const result = this.local(shape.fn.ret);
    this.call(result, shape.fn, [], args);
    this.release(kept);
    const answer = localPlace(0, this.sir.locals[0]?.type ?? unitType);
    if (shape.isSafe) this.split(result, slots);
    else {
      this.give(result, slots, answer);
      this.end({ kind: "goto", to: this.last }, this.refused);
    }
    if (shape.isSafe) this.answer(false);
    this.end({ kind: "goto", to: this.last }, this.last);
    return this.done();
  }

  private answer(isGood: boolean): void {
    this.set(localPlace(0, boolType), { kind: "use", arg: { kind: "const", value: isGood, type: boolType } });
  }

  // Goes on only when it is true: a safe function gives an error otherwise, any other ends in a trap.
  private expect(test: Operand, why: string): void {
    const [yes, no] = [this.block(), this.block()];
    this.end({ kind: "if", cond: test, then: yes, else: no }, no);
    if (this.shape.isSafe) {
      this.hook("_lib_refuse", [], [this.text(why)], this.local(unitType));
      this.end({ kind: "goto", to: this.refused }, yes);
    } else this.end({ kind: "trap", reason: why }, yes);
  }

  private text(text: string): Operand {
    return { kind: "strRef", text, type: refOf(this.program.langType("str"), false) };
  }

  private ask(name: string, typeArgs: Type[], args: Operand[]): Operand {
    const answer = this.local(boolType);
    this.hook(name, typeArgs, args, answer);
    return read(answer);
  }

  private lookAt(name: string, kind: LibKind, [data, count]: Place[], bounds: Bound[]): void {
    if (data && count && isRow(kind)) {
      const isLost = this.ask("_lib_is_lost", [pointedBy(data.type)], [read(data), read(count)]);
      const isThere = this.local(boolType);
      this.set(isThere, { kind: "not", arg: isLost });
      this.expect(read(isThere), `\`${name}\` is NULL`);
      if (kind === "str") this.expect(this.ask("_lib_is_text", [], [read(data), read(count)]), `\`${name}\` is not UTF-8`);
    }
    for (const { path, type, limit } of bounds) {
      if (!data || limit.mode !== "strict") continue;
      const why = `${limit.isLength ? "the length of " : ""}\`${path.join(".")}\` is out of ${showLimit(limit)}`;
      if (limit.values && count) this.expectOneOf(data, count, limit.values, why);
      if (limit.isLength && count) {
        this.expectLength(data, count, kind, limit, why);
        continue;
      }
      const place = kind === "struct" ? path.slice(1).reduce(fieldOf, derefPlace(data, pointedBy(data.type))) : data;
      this.within(place, type, limit, why);
    }
  }

  private within(place: Place, type: Type, limit: Limit, why: string): void {
    const { min, max } = plainOf(limit);
    for (const [op, border] of [[">=", min], ["<=", max]] as [CompareOp, bigint | number | undefined][]) {
      if (border === undefined) continue;
      const isInside = this.local(boolType);
      const right = { kind: "const" as const, value: type.kind === "float" ? Number(border) : border, type };
      this.set(isInside, { kind: "compare", op, left: { kind: "copy", place, type }, right });
      this.expect(read(isInside), why);
    }
  }

  private expectLength(data: Place, count: Place, kind: LibKind, limit: Limit, why: string): void {
    const size = this.local(intType);
    if (kind === "str") this.hook("_lib_letters", [], [read(data), read(count)], size);
    else this.set(size, { kind: "convert", arg: read(count) });
    this.within(size, intType, limit, why);
  }

  private expectOneOf(data: Place, count: Place, values: string[], why: string): void {
    const found = this.local(boolType);
    const done = this.block();
    for (const text of values) {
      this.hook("_lib_is_same", [], [read(data), read(count), this.text(text)], found);
      const next = this.block();
      this.end({ kind: "if", cond: read(found), then: done, else: next }, next);
    }
    this.end({ kind: "goto", to: done }, done);
    this.expect(read(found), why);
  }

  // The value that the function itself takes. The limits that are left change it.
  private take(kind: LibKind, type: Type, given: Place[], bounds: Bound[]): Place {
    const value = this.local(type);
    const [data] = given;
    if (!data) return value;
    if (isRow(kind)) this.hook(`_lib_in_${kind}`, kind === "list" ? [itemOf(type)] : [], given.map(read), value);
    else if (kind === "struct") {
      const place = derefPlace(data, type);
      this.set(value, { kind: "use", arg: { kind: "peek", place, type } });
    } else if (kind === "bool") {
      this.set(value, { kind: "compare", op: "!=", left: read(data), right: { kind: "const", value: 0n, type: u8Type } });
    } else this.set(value, { kind: "use", arg: read(data) });
    for (const { path, type: bounded, limit } of bounds) {
      if (limit.mode === "strict") continue;
      const place = path.slice(1).reduce(fieldOf, value);
      this.set(place, { kind: "limit", arg: { kind: "copy", place, type: bounded }, limit: plainOf(limit) });
    }
    return value;
  }

  private give(value: Place, slots: Place[], answer: Place): void {
    const { ret } = this.shape;
    const whole: Operand = { kind: "move", place: value, type: value.type };
    if (isRow(ret)) return this.out(ret, whole, slots, answer);
    if (ret === "struct") return this.put(slots[0], whole);
    this.set(answer, { kind: "use", arg: whole });
  }

  private out(kind: LibKind, value: Operand, slots: Place[], answer: Place): void {
    this.hook(`_lib_out_${kind}`, kind === "list" ? [itemOf(value.type)] : [], [value, ...slots.slice(-1).map(read)], answer);
  }

  private put(to: Place | undefined, value: Operand): void {
    if (to) this.hook("_lib_put", [value.type], [read(to), value], this.local(unitType));
  }

  // The value of a `result`, or its error.
  private split(result: Place, slots: Place[]): void {
    const { ret, retType } = this.shape;
    const isGood = this.isVariant(result, "Ok");
    const [yes, no] = [this.block(), this.block()];
    this.end({ kind: "if", cond: isGood, then: yes, else: no }, yes);
    const place = partOf(result, "Ok", retType);
    const value: Operand = { kind: "move", place, type: retType };
    if (isRow(ret)) {
      const block = this.local(bytesType);
      this.out(ret, value, slots, block);
      this.hook("_lib_give", [], [read(block), ...slots.slice(0, 1).map(read)], this.local(unitType));
    } else if (ret !== "unit") this.put(slots[0], value);
    this.answer(true);
    this.end({ kind: "goto", to: this.last }, no);
    const wrong = partOf(result, "Err", this.program.langType("error"));
    this.hook("_lib_wrong", [], [this.refTo(wrong)], this.local(unitType));
    this.push({ kind: "drop", place: wrong });
    this.end({ kind: "goto", to: this.refused }, this.refused);
  }
}
