import type { Span } from "../diag.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn, Module } from "../sema/defs.ts";
import {
  boolType,
  intType,
  partType,
  ptrOf,
  refOf,
  u64Type,
  unitType,
  type Type,
} from "../sema/types.ts";
import { derefPlace } from "./lower.ts";
import { localPlace, tagType, type Operand, type Place, type Rvalue, type SirFn, type SirStmt, type Term } from "./sir.ts";

// The operations that every type has by itself: they go through its parts one by one.

export type Glue = "drop" | "release" | "clone" | "eq" | "hash" | "cmp" | "default" | "fmt";

export function makeGlue(program: Program, what: Glue, type: Type): SirFn {
  const maker = new Maker(program, what, type);
  return maker[what]();
}

// A function that calls another one, for a place where a value of a function type is wanted.
export function makeShim(program: Program, fn: Fn, typeArgs: Type[], params: Type[], ret: Type, span: Span): SirFn {
  const builder = new Builder(program, `${fn.name}.shim`, [refOf(unitType, true), ...params], ret, span);
  builder.sir.isClosure = true;
  const args = params.map((type, at): Operand => ({ kind: "move", place: localPlace(at + 2, type), type }));
  builder.push({ kind: "call", dest: localPlace(0, ret), fn, typeArgs, args, isTail: true });
  return builder.done();
}

type Bare<T> = T extends { span: Span } ? Omit<T, "span"> : never;

export class Builder {
  readonly sir: SirFn;
  private current = 0;

  constructor(
    protected readonly program: Program,
    name: string,
    params: Type[],
    ret: Type,
    readonly span: Span,
  ) {
    const module = program.modules.find((one): one is Module => one.isStd);
    if (!module) throw new Error("glue: no standard library");
    const locals = [ret, ...params].map((type) => ({ type, span }));
    this.sir = { name, module, typeParams: [], locals, paramCount: params.length, blocks: [], span, isClosure: false };
    this.current = this.block();
  }

  block(): number {
    this.sir.blocks.push({ stmts: [], term: { kind: "ret", span: this.span } });
    return this.sir.blocks.length - 1;
  }

  local(type: Type): Place {
    this.sir.locals.push({ type, span: this.span });
    return localPlace(this.sir.locals.length - 1, type);
  }

  push(stmt: Bare<SirStmt>): void {
    this.sir.blocks[this.current]?.stmts.push({ ...stmt, span: this.span } as SirStmt);
  }

  // A part that is dropped or copied is never left half-done.
  call(dest: Place, fn: Fn, typeArgs: Type[], args: Operand[]): void {
    this.push({ kind: "call", dest, fn, typeArgs, args, hold: "whole" });
  }

  set(dest: Place, value: Rvalue): void {
    this.push({ kind: "assign", dest, value });
  }

  end(term: Bare<Term>, next: number): void {
    const block = this.sir.blocks[this.current];
    if (block) block.term = { ...term, span: this.span } as Term;
    this.current = next;
  }

  protected refTo(place: Place, isMut = false): Operand {
    const type = refOf(place.type, isMut);
    const to = this.local(type);
    this.set(to, { kind: "ref", place, isMut });
    return { kind: "move", place: to, type };
  }

  done(): SirFn {
    return this.sir;
  }
}

class Maker extends Builder {
  constructor(
    program: Program,
    what: string,
    private readonly type: Type,
  ) {
    const self = refOf(type, false);
    const shapes: Record<string, { params: Type[]; ret: Type }> = {
      drop: { params: [refOf(type, true)], ret: unitType },
      release: { params: [refOf(type, true)], ret: unitType },
      clone: { params: [self], ret: type },
      eq: { params: [self, self], ret: boolType },
      cmp: { params: [self, self], ret: intType },
      hash: { params: [self, refOf(program.langType("hasher"), true)], ret: unitType },
      default: { params: [], ret: type },
      fmt: { params: [self, refOf(program.langType("str"), true)], ret: unitType },
    };
    const shape = shapes[what];
    if (!shape) throw new Error(`glue: ${what}`);
    const span = type.kind === "fn" ? program.langFn("_clone_fn").span : noSpan;
    super(program, what, shape.params, shape.ret, type.kind === "adt" ? type.def.span : span);
  }

  private param(at: number): Place {
    const type = this.sir.locals[at]?.type ?? unitType;
    const place = localPlace(at, type);
    return type.kind === "ref" ? derefPlace(place, type.to) : place;
  }

  private method(trait: string, name: string): Fn {
    const fn = this.program.solver.trait(trait).methods.get(name);
    if (!fn) throw new Error(`glue: ${trait} has no ${name}`);
    return fn;
  }

  private read(place: Place): Operand {
    return { kind: "copy", place, type: place.type };
  }

  private int(value: bigint, type: Type = intType): Operand {
    return { kind: "const", value, type };
  }

  // Runs `each` for every variant of the type with its parts, in a branch of its own.
  private eachVariant(place: Place, each: (variant: number, parts: Place[]) => void): void {
    const { type } = place;
    const partsOf = (variant: number, count: number): Place[] =>
      Array.from({ length: count }, (_, index) => {
        const part = partType(type, variant, index);
        return { ...place, proj: [...place.proj, { kind: "field", variant, index, type: part }], type: part };
      });
    if (type.kind === "tuple") {
      each(0, partsOf(0, type.items.length));
      return;
    }
    if (type.kind !== "adt") return;
    const { variants, kind } = type.def;
    if (kind === "struct") {
      each(0, partsOf(0, variants[0]?.fields.length ?? 0));
      return;
    }
    const tag = this.local(tagType);
    this.set(tag, { kind: "tag", place });
    const last = this.block();
    variants.forEach((variant, at) => {
      if (variant.fields.length === 0) return;
      const [mine, next] = [this.block(), this.block()];
      this.branch({ kind: "compare", op: "==", left: this.read(tag), right: this.int(BigInt(at), tagType) }, mine, next, mine);
      each(at, partsOf(at, variant.fields.length));
      this.end({ kind: "goto", to: last }, next);
    });
    this.end({ kind: "goto", to: last }, last);
  }

  private branch(test: Rvalue, yes: number, no: number, next: number): void {
    const answer = this.local(boolType);
    this.set(answer, test);
    this.end({ kind: "if", cond: this.read(answer), then: yes, else: no }, next);
  }

  // Runs `each` for every element of an array.
  private eachItem(count: Type, each: (index: Operand) => void): void {
    const at = this.local(intType);
    this.set(at, { kind: "use", arg: this.int(0n) });
    const [top, body, after] = [this.block(), this.block(), this.block()];
    this.end({ kind: "goto", to: top }, top);
    const size = count.kind === "count" ? count.value : 0n;
    this.branch({ kind: "compare", op: "<", left: this.read(at), right: this.int(size) }, body, after, body);
    each(this.read(at));
    this.set(at, { kind: "math", op: "+", left: this.read(at), right: this.int(1n), isProved: true });
    this.end({ kind: "goto", to: top }, after);
  }

  private itemOf(place: Place, index: Operand): Place {
    const type = place.type.kind === "array" ? place.type.item : unitType;
    return { ...place, proj: [...place.proj, { kind: "item", index, type }], type };
  }

  drop(): SirFn {
    const { solver } = this.program;
    const { type } = this;
    const self = this.param(1);
    if (solver.implsOf(solver.trait("drop"), type).length > 0) {
      const args = [this.refTo(self, true)];
      this.call(this.local(unitType), this.method("drop", "drop"), [type], args);
    }
    const release = (place: Place): void => {
      if (solver.needsDrop(place.type)) this.push({ kind: "drop", place });
    };
    if (type.kind === "array") {
      this.eachItem(type.size, (index) => release(this.itemOf(self, index)));
    } else this.eachVariant(self, (_, parts) => parts.forEach(release));
    return this.done();
  }

  // Releases a value on the heap together with its memory.
  release(): SirFn {
    const self = this.param(1);
    if (this.program.solver.needsDrop(this.type)) this.push({ kind: "drop", place: self });
    const fn = (name: string): Fn => this.program.langFn(name);
    const typeArgs = [this.type];
    const pointer = this.local(ptrOf(this.type));
    this.call(pointer, fn("_addr_mut"), typeArgs, [this.refTo(self, true)]);
    const args: Operand[] = [{ kind: "copy", place: pointer, type: pointer.type }, this.int(1n)];
    this.call(this.local(unitType), fn("_free"), typeArgs, args);
    return this.done();
  }

  clone(): SirFn {
    const { type } = this;
    const self = this.param(1);
    const dest = localPlace(0, type);
    if (this.program.solver.isCopy(type)) {
      this.set(dest, { kind: "use", arg: this.read(self) });
      return this.done();
    }
    const copyOf = (place: Place, to: Place): void => {
      const args = [this.refTo(place)];
      this.call(to, place.type.kind === "fn" ? this.program.langFn("_clone_fn") : this.method("clone", "clone"), [place.type], args);
    };
    if (type.kind === "fn") {
      copyOf(self, dest);
      return this.done();
    }
    if (type.kind === "array") {
      this.eachItem(type.size, (index) => copyOf(this.itemOf(self, index), this.itemOf(dest, index)));
      return this.done();
    }
    const made = new Set<number>();
    this.eachVariant(self, (variant, parts) => {
      made.add(variant);
      const fields = parts.map((part): Operand => {
        const to = this.local(part.type);
        copyOf(part, to);
        return { kind: "move", place: to, type: part.type };
      });
      this.set(dest, { kind: "make", variant, fields });
    });
    // The variants without parts are copied as they are.
    if (type.kind === "adt" && type.def.kind === "enum" && made.size < type.def.variants.length) this.copyBare(self, dest, made);
    return this.done();
  }

  private copyBare(self: Place, dest: Place, made: Set<number>): void {
    const { type } = self;
    if (type.kind !== "adt") return;
    const tag = this.local(tagType);
    this.set(tag, { kind: "tag", place: self });
    type.def.variants.forEach((_, variant) => {
      if (made.has(variant)) return;
      const [mine, next] = [this.block(), this.block()];
      this.branch({ kind: "compare", op: "==", left: this.read(tag), right: this.int(BigInt(variant), tagType) }, mine, next, mine);
      this.set(dest, { kind: "make", variant, fields: [] });
      this.end({ kind: "goto", to: next }, next);
    });
  }

  private give(value: Rvalue): void {
    this.set(localPlace(0, this.sir.locals[0]?.type ?? unitType), value);
  }

  // Goes on when the call gives `true` (or 0 for a comparison), otherwise returns the answer.
  private chain(left: Place, right: Place, trait: string, name: string): void {
    const answer = localPlace(0, this.sir.locals[0]?.type ?? unitType);
    const args = [this.refTo(left), this.refTo(right)];
    this.call(answer, this.method(trait, name), [left.type], args);
    const [next, out] = [this.block(), this.block()];
    if (answer.type === boolType) this.end({ kind: "if", cond: this.read(answer), then: next, else: out }, next);
    else this.branch({ kind: "compare", op: "==", left: this.read(answer), right: this.int(0n) }, next, out, next);
  }

  private pairs(trait: string, name: string): void {
    const { type } = this;
    const [left, right] = [this.param(1), this.param(2)];
    if (type.kind === "array") {
      this.eachItem(type.size, (index) => this.chain(this.itemOf(left, index), this.itemOf(right, index), trait, name));
      return;
    }
    if (type.kind === "ref") {
      this.chain(derefPlace(left, type.to), derefPlace(right, type.to), trait, name);
      return;
    }
    this.eachVariant(left, (variant, parts) => {
      parts.forEach((part, index) => {
        const other: Place = { ...right, proj: [...right.proj, { kind: "field", variant, index, type: part.type }], type: part.type };
        this.chain(part, other, trait, name);
      });
    });
  }

  eq(): SirFn {
    const { type } = this;
    const [left, right] = [this.param(1), this.param(2)];
    if (["int", "float", "bool", "unit"].includes(type.kind)) {
      this.give({ kind: "compare", op: "==", left: this.read(left), right: this.read(right) });
      return this.done();
    }
    if (type.kind === "adt" && type.def.kind === "enum") {
      const [a, b] = [this.local(tagType), this.local(tagType)];
      this.set(a, { kind: "tag", place: left });
      this.set(b, { kind: "tag", place: right });
      const answer = localPlace(0, boolType);
      this.set(answer, { kind: "compare", op: "==", left: this.read(a), right: this.read(b) });
      const [next, out] = [this.block(), this.block()];
      this.end({ kind: "if", cond: this.read(answer), then: next, else: out }, next);
    } else this.give({ kind: "use", arg: { kind: "const", value: true, type: boolType } });
    this.pairs("eq", "eq");
    return this.done();
  }

  cmp(): SirFn {
    this.give({ kind: "use", arg: this.int(0n) });
    this.pairs("ord", "cmp");
    return this.done();
  }

  hash(): SirFn {
    const { type } = this;
    const [self, state] = [this.param(1), this.param(2)];
    const mix = (arg: Operand): void => {
      const [found] = this.program.solver.methodsOf(state.type, "_mix");
      if (!found) throw new Error("glue: no _mix");
      const wide = this.local(u64Type);
      this.set(wide, { kind: "convert", arg });
      const args = [this.refTo(state, true), this.read(wide)];
      this.call(this.local(unitType), found.fn, [], args);
    };
    const add = (place: Place): void => {
      const args = [this.refTo(place), this.refTo(state, true)];
      this.call(this.local(unitType), this.method("hash", "hash"), [place.type], args);
    };
    if (type.kind === "int" || type.kind === "bool") mix(this.read(self));
    else if (type.kind === "ref") add(derefPlace(self, type.to));
    else if (type.kind === "array") this.eachItem(type.size, (index) => add(this.itemOf(self, index)));
    else {
      if (type.kind === "adt" && type.def.kind === "enum") {
        const tag = this.local(tagType);
        this.set(tag, { kind: "tag", place: self });
        mix(this.read(tag));
      }
      this.eachVariant(self, (_, parts) => parts.forEach(add));
    }
    return this.done();
  }

  default(): SirFn {
    const { type } = this;
    const dest = localPlace(0, type);
    const put = (to: Place): void =>
      this.call(to, this.method("default", "default"), [to.type], []);
    if (type.kind === "array") this.eachItem(type.size, (index) => put(this.itemOf(dest, index)));
    else if (type.kind === "tuple") this.eachVariant(dest, (_, parts) => parts.forEach(put));
    else if (type.kind === "bool") this.give({ kind: "use", arg: { kind: "const", value: false, type } });
    else if (type.kind === "int" || type.kind === "float") {
      this.give({ kind: "use", arg: { kind: "const", value: type.kind === "int" ? 0n : 0, type } });
    }
    return this.done();
  }

  fmt(): SirFn {
    const { type } = this;
    if (type.kind !== "ref") throw new Error("glue: only references are shown through");
    const args = [this.refTo(derefPlace(this.param(1), type.to)), this.refTo(this.param(2), true)];
    this.call(this.local(unitType), this.method("display", "fmt"), [type.to], args);
    return this.done();
  }
}

const noSpan: Span = { file: "", line: 0, col: 0, len: 0 };
