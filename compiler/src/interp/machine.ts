import type { Span } from "../diag.ts";
import { Layouts } from "../llvm/layout.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn, Trait } from "../sema/defs.ts";
import {
  intRange,
  partType,
  showLimit,
  showType,
  substitute,
  substOf,
  type Limit,
  type Type,
  type TypeOf,
} from "../sema/types.ts";
import { makeGlue, makeShim, type Glue } from "../sir/glue.ts";
import { resolveCall } from "../sir/resolve.ts";
import type { Operand, Place, Rvalue, SirFn, SirStmt, Term } from "../sir/sir.ts";
import type { SirStore } from "../sir/store.ts";
import { compileIntrinsic } from "./intrinsics.ts";
import { Memory, MemoryLimit } from "./memory.ts";
import { convertNumber, roundFloat, wrapInt } from "./numbers.ts";

// Runs the middle form of a program inside the compiler. Each function becomes a chain of small JS functions the
// first time it is called. `fp` is the address of the frame that holds the variables of the call.

export type Scalar = bigint | number | boolean;
type Step = (fp: number) => void;
export type Get = (fp: number) => Scalar;
export type At = (fp: number) => number;
export type Put = (fp: number, to: number) => void;

const stepLimit = 20_000_000;
const depthLimit = 1500;
// Addresses of code lie above all memory.
const codeStart = 0xf000_0000;

// The computation cannot go on; `span` is where in the program.
export class Halt extends Error {
  constructor(
    readonly reason: string,
    readonly span?: Span,
  ) {
    super(reason);
  }
}

type Instance = {
  sir: SirFn;
  typeArgs: Type[];
  types: Type[];
  offsets: number[];
  size: number;
  isTracked: boolean;
  // In the core of the library numbers wrap silently; only what speaks for its caller is checked there.
  isChecked: boolean;
  blocks?: { steps: Step[]; next: (fp: number) => number }[];
};

export class Machine {
  readonly memory = new Memory();
  readonly layouts = new Layouts();
  private readonly instances = new Map<string, Instance>();
  private readonly sirIds = new Map<SirFn, number>();
  private readonly codes: Instance[] = [];
  private readonly tables = new Map<string, number>();
  private top = this.memory.stackStart;
  private depth = 0;
  private stepsLeft = 0;
  // Where the function that speaks for its caller was called.
  private place: Span | undefined;

  constructor(
    readonly program: Program,
    private readonly store: SirStore,
  ) {}

  // Runs a function without parameters and gives the address of its result, which lives until the next run.
  run(sir: SirFn): number {
    // Another run may be under way: it has met a function that nobody has checked yet, and that one has a constant.
    const outer = { top: this.top, depth: this.depth, stepsLeft: this.stepsLeft, place: this.place };
    this.depth = 0;
    this.stepsLeft = stepLimit;
    this.place = undefined;
    try {
      return this.enter(this.instanceOf(sir, []), undefined, () => undefined);
    } catch (error) {
      if (error instanceof MemoryLimit) throw new Halt("more than 256 MB of memory in use");
      if (error instanceof RangeError) throw new Halt(error.message.includes("call stack") ? "recursion is too deep" : "memory access out of bounds");
      throw error;
    } finally {
      Object.assign(this, outer);
    }
  }

  // Functions.

  private instanceOf(sir: SirFn, typeArgs: Type[]): Instance {
    const id = this.sirIds.get(sir) ?? this.sirIds.size;
    this.sirIds.set(sir, id);
    const key = `${id}<${typeArgs.map((type) => type.key).join(",")}>`;
    const known = this.instances.get(key);
    if (known) return known;
    const subst = substOf(sir.typeParams, typeArgs);
    const types = sir.locals.map((local) => substitute(local.type, subst));
    let size = 0;
    const offsets = types.map((type) => {
      const layout = this.layouts.of(type);
      const offset = Math.ceil(size / layout.align) * layout.align;
      size = offset + layout.size;
      return offset;
    });
    const isTracked = sir.fn?.markers.has("track") ?? false;
    const isChecked = isTracked || !sir.module.path.startsWith("std/core/");
    const made: Instance = { sir, typeArgs, types, offsets, size, isTracked, isChecked };
    this.instances.set(key, made);
    return made;
  }

  // `fill` puts the arguments into the new frame.
  private enter(callee: Instance, place: Span | undefined, fill: (frame: number) => void): number {
    const { memory } = this;
    const frame = Math.ceil(this.top / 16) * 16;
    const end = frame + callee.size;
    if (end > memory.stackEnd || this.depth >= depthLimit) throw new Halt("recursion is too deep");
    memory.bytes.fill(0, frame, end);
    fill(frame);
    const before = { top: this.top, place: this.place };
    this.top = end;
    this.depth++;
    this.place = place;
    this.perform(callee, frame);
    this.top = before.top;
    this.place = before.place;
    this.depth--;
    return frame;
  }

  private perform(callee: Instance, frame: number): void {
    callee.blocks ??= new FnCompiler(this, callee).compile();
    const { blocks } = callee;
    for (let at = 0; at >= 0; ) {
      const block = blocks[at];
      if (!block) throw new Error("interp: no such block");
      this.spend(block.steps.length + 1);
      for (const step of block.steps) step(frame);
      at = block.next(frame);
    }
  }

  spend(steps: number): void {
    this.stepsLeft -= steps;
    if (this.stepsLeft < 0) throw new Halt(`more than ${stepLimit / 1_000_000} million steps`);
  }

  // Calls the instance and moves the result to where it is wanted.
  callTo(callee: Instance, place: Span | undefined, to: number | undefined, fill: (frame: number) => void): void {
    const frame = this.enter(callee, place, fill);
    const [type] = callee.types;
    if (to !== undefined && type) this.memory.copy(to, frame, this.layouts.of(type).size);
  }

  offsetOf(callee: Instance, param: number): number {
    return callee.offsets[param + 1] ?? 0;
  }

  spanFor(caller: Instance, span: Span): Span {
    return caller.isTracked ? (this.place ?? span) : span;
  }

  fnInstance(fn: Fn, typeArgs: Type[]): Instance {
    if (fn.state === "busy") throw new Halt(`\`${fn.name}\` depends on itself`, fn.span);
    return this.instanceOf(this.store.of(fn), typeArgs);
  }

  closureInstance(sir: SirFn, typeArgs: Type[]): Instance {
    return this.instanceOf(sir, typeArgs);
  }

  private readonly glues = new Map<string, SirFn>();

  glue(what: Glue, type: Type): Instance {
    const key = `${what}:${type.key}`;
    const sir = this.glues.get(key) ?? makeGlue(this.program, what, type);
    this.glues.set(key, sir);
    return this.instanceOf(sir, []);
  }

  shim(fn: Fn, typeArgs: Type[], type: TypeOf<"fn">, span: Span): Instance {
    const key = `shim${fn.id}<${typeArgs.map((arg) => arg.key).join(",")}>`;
    const sir = this.glues.get(key) ?? makeShim(this.program, fn, typeArgs, type.params, type.ret, span);
    this.glues.set(key, sir);
    return this.instanceOf(sir, []);
  }

  codeOf(callee: Instance): number {
    const known = this.codes.indexOf(callee);
    if (known >= 0) return codeStart + known;
    this.codes.push(callee);
    return codeStart + this.codes.length - 1;
  }

  byCode(address: number): Instance {
    const found = this.codes[address - codeStart];
    if (!found) throw new Halt("a call to a wrong address");
    return found;
  }

  // The operations of a type behind `dyn<Trait>`: its release first, then those of the contract.
  table(type: Type, wanted: TypeOf<"dyn">): number {
    const key = `${type.key}:${wanted.key}`;
    const known = this.tables.get(key);
    if (known !== undefined) return known;
    // Before the table is known: a method may have a constant that needs the whole table.
    const entries = [this.glue("release", type), ...[...wanted.trait.methods.values()].map((method) => this.implOf(method, [type, ...wanted.args]))];
    const at = this.memory.alloc(8 * entries.length, 8);
    this.tables.set(key, at);
    entries.forEach((entry, index) => entry && this.memory.setPointer(at + 8 * index, this.codeOf(entry)));
    return at;
  }

  private implOf(method: Fn, typeArgs: Type[]): Instance | undefined {
    const found = resolveCall(this.program, method, typeArgs);
    if (found.kind === "fn") return this.fnInstance(found.fn, found.typeArgs);
    return found.kind === "glue" ? this.glue(found.what, found.type) : undefined;
  }

  release(at: number, type: Type): void {
    const { memory } = this;
    if (!this.program.solver.needsDrop(type)) return;
    if (type.kind === "fn") {
      const code = memory.pointer(at + 16);
      if (code !== 0) this.callWith(this.byCode(code), memory.pointer(at + 8));
    } else if (type.kind === "dyn") {
      this.callWith(this.byCode(memory.pointer(memory.pointer(at + 8))), memory.pointer(at));
    } else this.callWith(this.glue("drop", type), at);
  }

  private callWith(callee: Instance, address: number): void {
    this.callTo(callee, undefined, undefined, (frame) => this.memory.setPointer(frame + this.offsetOf(callee, 0), address));
  }

  // Values that fit a register.

  isScalar(type: Type): boolean {
    return this.layouts.scalar(type) !== undefined;
  }

  loader(type: Type): (at: number) => Scalar {
    const { memory } = this;
    if (type.kind === "int") {
      const { bits, isSigned } = type;
      if (bits === 64) return isSigned ? (at) => memory.view.getBigInt64(at, true) : (at) => memory.view.getBigUint64(at, true);
      if (bits === 32) return isSigned ? (at) => BigInt(memory.view.getInt32(at, true)) : (at) => BigInt(memory.view.getUint32(at, true));
      if (bits === 16) return isSigned ? (at) => BigInt(memory.view.getInt16(at, true)) : (at) => BigInt(memory.view.getUint16(at, true));
      return isSigned ? (at) => BigInt(memory.view.getInt8(at)) : (at) => BigInt(memory.view.getUint8(at));
    }
    if (type.kind === "float") return type.bits === 64 ? (at) => memory.view.getFloat64(at, true) : (at) => memory.view.getFloat32(at, true);
    if (type.kind === "bool") return (at) => memory.view.getUint8(at) !== 0;
    if (type.kind === "ptr" || type.kind === "ref") return (at) => memory.view.getUint32(at, true);
    const { size } = this.layouts.of(type);
    if (size === 1) return (at) => memory.view.getUint8(at);
    return size === 2 ? (at) => memory.view.getUint16(at, true) : (at) => memory.view.getUint32(at, true);
  }

  storer(type: Type): (at: number, value: Scalar) => void {
    const { memory } = this;
    if (type.kind === "int") {
      if (type.bits === 64) return (at, value) => memory.view.setBigUint64(at, BigInt.asUintN(64, value as bigint), true);
      if (type.bits === 32) return (at, value) => memory.view.setUint32(at, Number(value), true);
      return type.bits === 16 ? (at, value) => memory.view.setUint16(at, Number(value), true) : (at, value) => memory.view.setUint8(at, Number(value));
    }
    if (type.kind === "float") {
      return type.bits === 64 ? (at, value) => memory.view.setFloat64(at, value as number, true) : (at, value) => memory.view.setFloat32(at, value as number, true);
    }
    if (type.kind === "ptr" || type.kind === "ref") return (at, value) => this.memory.setPointer(at, value as number);
    const { size } = this.layouts.of(type);
    if (size === 1) return (at, value) => memory.view.setUint8(at, Number(value));
    return size === 2 ? (at, value) => memory.view.setUint16(at, Number(value), true) : (at, value) => memory.view.setUint32(at, Number(value), true);
  }

  tagOf(at: number, type: Type): number {
    const { tag } = this.layouts.of(type);
    const { view } = this.memory;
    if (tag.kind === "none") return 0;
    if (tag.kind === "niche") return this.memory.pointer(at + tag.offset) === 0 ? tag.empty : 1 - tag.empty;
    if (tag.ll === "i8") return view.getUint8(at + tag.offset);
    return tag.ll === "i16" ? view.getUint16(at + tag.offset, true) : view.getUint32(at + tag.offset, true);
  }

  setTag(at: number, type: Type, variant: number): void {
    const { tag } = this.layouts.of(type);
    const { view } = this.memory;
    if (tag.kind === "niche" && variant === tag.empty) this.memory.setPointer(at + tag.offset, 0);
    if (tag.kind !== "number") return;
    if (tag.ll === "i8") view.setUint8(at + tag.offset, variant);
    else if (tag.ll === "i16") view.setUint16(at + tag.offset, variant, true);
    else view.setUint32(at + tag.offset, variant, true);
  }
}

export class FnCompiler {
  private readonly subst;
  readonly memory: Memory;

  constructor(
    readonly machine: Machine,
    private readonly own: Instance,
  ) {
    this.subst = substOf(own.sir.typeParams, own.typeArgs);
    this.memory = machine.memory;
  }

  compile(): { steps: Step[]; next: (fp: number) => number }[] {
    return this.own.sir.blocks.map((block) => ({
      steps: block.stmts.flatMap((stmt) => this.statement(stmt) ?? []),
      next: this.terminator(block.term),
    }));
  }

  mono(type: Type): Type {
    return substitute(type, this.subst);
  }

  sizeOf(type: Type): number {
    return this.machine.layouts.of(type).size;
  }

  halt(reason: string, span: Span): never {
    throw new Halt(reason, this.machine.spanFor(this.own, span));
  }

  private terminator(term: Term): (fp: number) => number {
    switch (term.kind) {
      case "goto":
      case "check":
        return () => term.to;
      case "if": {
        const cond = this.value(term.cond);
        return (fp) => (cond(fp) ? term.then : term.else);
      }
      case "switch": {
        const value = this.value(term.value);
        const ways = new Map<Scalar, number>(term.cases.map((one) => [one.value, one.to]));
        return (fp) => ways.get(value(fp)) ?? term.else;
      }
      case "ret":
        return () => -1;
      case "trap":
        return () => this.halt(term.reason, term.span);
      case "unwound":
      case "unreachable":
        return () => this.halt("the program does not reach this point", term.span);
    }
  }

  // Places and values.

  address(place: Place): At {
    const start = this.own.offsets[place.local] ?? 0;
    let type = this.own.types[place.local];
    if (!type) throw new Error("interp: unknown variable");
    let at: At = (fp) => fp + start;
    // Steps by known distances are added up.
    let offset = 0;
    const settle = (): At => {
      const [from, by] = [at, offset];
      offset = 0;
      return by === 0 ? from : (fp) => from(fp) + by;
    };
    for (const step of place.proj) {
      switch (step.kind) {
        case "field":
          offset += this.machine.layouts.offsetOf(type, step.variant, step.index);
          type = partType(type, step.variant, step.index);
          break;
        case "deref": {
          const from = settle();
          at = (fp) => this.memory.pointer(from(fp));
          if (type.kind === "adt" && type.def.lang === "shared") {
            const data = partType(type, 0, 0);
            if (data.kind === "ptr") offset += this.machine.layouts.offsetOf(data.to, 0, 1);
          }
          type = this.mono(step.type);
          break;
        }
        case "item": {
          const from = settle();
          type = this.mono(step.type);
          const size = this.sizeOf(type);
          const index = this.value(step.index);
          at = (fp) => from(fp) + size * Number(index(fp));
        }
      }
    }
    return settle();
  }

  value(op: Operand): Get {
    const type = this.mono(op.type);
    switch (op.kind) {
      case "const": {
        const value = type.kind === "float" ? roundFloat(Number(op.value), type) : op.value;
        return () => value;
      }
      case "strRef": {
        const at = this.memory.str(op.text);
        return () => at;
      }
      case "static": {
        const at = this.memory.static(op.data);
        return () => at;
      }
      case "copy":
      case "move":
      case "peek": {
        const at = this.address(op.place);
        const load = this.machine.loader(type);
        return (fp) => load(at(fp));
      }
      default:
        throw new Error(`interp: ${showType(type)} is not one number`);
    }
  }

  addressOf(op: Operand): At {
    if (op.kind === "copy" || op.kind === "move" || op.kind === "peek") return this.address(op.place);
    if (op.kind !== "str") throw new Error("interp: a value without a place");
    const at = this.memory.str(op.text);
    return () => at;
  }

  put(op: Operand): Put {
    const type = this.mono(op.type);
    const size = this.sizeOf(type);
    if (size === 0) return () => undefined;
    if (this.machine.isScalar(type)) {
      const value = this.value(op);
      const store = this.machine.storer(type);
      return (fp, to) => store(to, value(fp));
    }
    const from = this.addressOf(op);
    return (fp, to) => this.memory.copy(to, from(fp), size);
  }

  // Statements.

  private statement(stmt: SirStmt): Step | undefined {
    switch (stmt.kind) {
      case "assign": {
        const put = this.rvalue(stmt.value, this.mono(stmt.dest.type), stmt.span);
        const to = this.address(stmt.dest);
        return (fp) => put(fp, to(fp));
      }
      case "call":
        return this.call(stmt.fn, stmt.typeArgs.map((type) => this.mono(type)), stmt.args, stmt.dest, stmt.span);
      case "invoke":
        return this.invoke(stmt.callee, stmt.args, stmt.dest);
      case "drop": {
        const type = this.mono(stmt.place.type);
        if (!this.machine.program.solver.needsDrop(type)) return undefined;
        const at = this.address(stmt.place);
        const flag = stmt.flag === undefined ? undefined : (this.own.offsets[stmt.flag] ?? 0);
        return (fp) => {
          if (flag === undefined || this.memory.view.getUint8(fp + flag) !== 0) this.machine.release(at(fp), type);
        };
      }
      default:
        return undefined;
    }
  }

  private rvalue(value: Rvalue, type: Type, span: Span): Put {
    const { machine, memory } = this;
    switch (value.kind) {
      case "use":
        return this.put(value.arg);
      case "ref": {
        const at = this.address(value.place);
        return (fp, to) => memory.setPointer(to, at(fp));
      }
      case "make":
        return this.make(type, value.variant, value.fields);
      case "tag": {
        const from = this.mono(value.place.type);
        const at = this.address(value.place);
        return (fp, to) => memory.view.setUint32(to, machine.tagOf(at(fp), from), true);
      }
      case "fnValue": {
        if (type.kind !== "fn") throw new Error("interp: not a function type");
        const code = machine.codeOf(machine.shim(value.fn, value.typeArgs.map((arg) => this.mono(arg)), type, span));
        return (_, to) => this.closure(to, code, 0, 0);
      }
      case "closure":
        return this.closureOf(value.body, value.env);
      case "dyn": {
        if (type.kind !== "dyn") throw new Error("interp: not a dyn");
        const from = this.mono(value.arg.type);
        const box = this.box(value.arg);
        return (fp, to) => {
          memory.setPointer(to, box(fp));
          memory.setPointer(to + 8, machine.table(from, type));
        };
      }
      default: {
        if (this.sizeOf(type) === 0) return () => undefined;
        const compute = this.compute(value, type, span);
        const store = machine.storer(type);
        return (fp, to) => store(to, compute(fp));
      }
    }
  }

  private closure(to: number, code: number, env: number, release: number): void {
    this.memory.setPointer(to, code);
    this.memory.setPointer(to + 8, env);
    this.memory.setPointer(to + 16, release);
  }

  private closureOf(body: SirFn, env: Operand): Put {
    const { machine } = this;
    const code = machine.codeOf(machine.closureInstance(body, this.own.typeArgs));
    const type = this.mono(env.type);
    if (type.kind === "ref") {
      const at = this.value(env);
      return (fp, to) => this.closure(to, code, at(fp) as number, 0);
    }
    if (this.sizeOf(type) === 0) return (_, to) => this.closure(to, code, 0, 0);
    const box = this.box(env);
    const release = machine.codeOf(machine.glue("release", type));
    return (fp, to) => this.closure(to, code, box(fp), release);
  }

  // Moves a value to the heap.
  private box(op: Operand): At {
    const { size, align } = this.machine.layouts.of(this.mono(op.type));
    const put = this.put(op);
    return (fp) => {
      const at = this.memory.alloc(size, align);
      put(fp, at);
      return at;
    };
  }

  // The fields are gathered first: they may come from the very place that is written.
  private make(type: Type, variant: number, fields: Operand[]): Put {
    const { layouts } = this.machine;
    const { size, align } = layouts.of(type);
    const offsets = fields.map((_, index) => layouts.offsetOf(type, variant, index));
    const puts = fields.map((field) => this.put(field));
    const isEnum = type.kind === "adt" && type.def.kind === "enum";
    const scratch = this.memory.alloc(size, align);
    return (fp, to) => {
      const at = puts.length > 1 ? scratch : to;
      puts.forEach((put, index) => put(fp, at + (offsets[index] ?? 0)));
      if (isEnum) this.machine.setTag(at, type, variant);
      if (at !== to) this.memory.copy(to, at, size);
    };
  }

  private compute(value: Rvalue, type: Type, span: Span): Get {
    switch (value.kind) {
      case "not": {
        const arg = this.value(value.arg);
        return (fp) => !arg(fp);
      }
      case "negate": {
        const arg = this.value(value.arg);
        if (type.kind === "float") return (fp) => -(arg(fp) as number);
        return this.math("-", () => 0n, arg, type, span);
      }
      case "math":
        return this.math(value.op, this.value(value.left), this.value(value.right), type, span);
      case "compare":
        return this.compare(value);
      case "convert": {
        const from = this.mono(value.arg.type);
        const arg = this.value(value.arg);
        return (fp) => convertNumber(arg(fp), from, type);
      }
      case "limit":
        return this.limit(this.value(value.arg), value.limit, span);
      default:
        throw new Error(`interp: ${value.kind} is not one number`);
    }
  }

  private compare({ op, left, right }: Extract<Rvalue, { kind: "compare" }>): Get {
    if (this.sizeOf(this.mono(left.type)) === 0) return () => op === "==";
    const [a, b] = [this.value(left), this.value(right)];
    switch (op) {
      case "==":
        return (fp) => a(fp) === b(fp);
      case "!=":
        return (fp) => a(fp) !== b(fp);
      case "<":
        return (fp) => a(fp) < b(fp);
      case ">":
        return (fp) => a(fp) > b(fp);
      case "<=":
        return (fp) => a(fp) <= b(fp);
      case ">=":
        return (fp) => a(fp) >= b(fp);
    }
  }

  private math(op: "+" | "-" | "*" | "/" | "%", left: Get, right: Get, type: Type, span: Span): Get {
    if (type.kind === "float") return floatMath(op, left as (fp: number) => number, right as (fp: number) => number, type);
    if (type.kind !== "int") throw new Error(`interp: arithmetic with ${showType(type)}`);
    const { min, max } = intRange(type);
    const [a, b] = [left as (fp: number) => bigint, right as (fp: number) => bigint];
    if (op === "/" || op === "%") {
      return (fp) => {
        const [x, y] = [a(fp), b(fp)];
        if (y === 0n) this.halt("division by zero", span);
        if (type.isSigned && y === -1n && x === min) this.halt("integer overflow", span);
        return op === "/" ? x / y : x % y;
      };
    }
    const exact = op === "+" ? (x: bigint, y: bigint) => x + y : op === "-" ? (x: bigint, y: bigint) => x - y : (x: bigint, y: bigint) => x * y;
    const { isChecked } = this.own;
    return (fp) => {
      const result = exact(a(fp), b(fp));
      if (result >= min && result <= max) return result;
      if (isChecked) this.halt("integer overflow", span);
      return wrapInt(result, type);
    };
  }

  private limit(value: Get, limit: Limit, span: Span): Get {
    const { min, max, mode } = limit;
    return (fp) => {
      const got = value(fp);
      if (typeof got === "boolean") throw new Error("interp: a limit of a bool");
      const isAbove = min === undefined || got >= min;
      const isBelow = max === undefined || got <= max;
      if (isAbove && isBelow) return got;
      if (mode === "clamp") return alike(isAbove ? max : min, got);
      if (mode === "wrap" && typeof min === "bigint" && typeof max === "bigint" && typeof got === "bigint") {
        const size = max - min + 1n;
        return ((((got - min) % size) + size) % size) + min;
      }
      return this.halt(`value out of ${showLimit(limit)}`, span);
    };
  }

  // Calls.

  private call(fn: Fn, typeArgs: Type[], args: Operand[], dest: Place, span: Span): Step {
    const { machine } = this;
    const found = resolveCall(machine.program, fn, typeArgs);
    const to = this.address(dest);
    switch (found.kind) {
      case "intrinsic":
        return compileIntrinsic(this, found.name, typeArgs, args, dest, span);
      case "foreign":
        return () => this.halt(`the call of \`${fn.name}\` from ${fn.extern?.library ?? "of the system"}: the system is not available at build time`, span);
      case "virtual": {
        const [self, ...rest] = args;
        if (!self) throw new Error("interp: an operation of a dyn without a value");
        const from = this.value(self);
        const puts = rest.map((arg) => this.put(arg));
        return (fp) => {
          const at = from(fp) as number;
          const callee = machine.byCode(this.memory.pointer(this.memory.pointer(at + 8) + 8 * (found.index + 1)));
          machine.callTo(callee, undefined, to(fp), (frame) => {
            this.memory.setPointer(frame + machine.offsetOf(callee, 0), this.memory.pointer(at));
            puts.forEach((put, index) => put(fp, frame + machine.offsetOf(callee, index + 1)));
          });
        };
      }
      default: {
        const puts = args.map((arg) => this.put(arg));
        let known: Instance | undefined;
        return (fp) => {
          known ??= found.kind === "fn" ? machine.fnInstance(found.fn, found.typeArgs) : machine.glue(found.what, found.type);
          const callee = known;
          const place = callee.isTracked ? machine.spanFor(this.own, span) : undefined;
          machine.callTo(callee, place, to(fp), (frame) => {
            puts.forEach((put, index) => put(fp, frame + machine.offsetOf(callee, index)));
          });
        };
      }
    }
  }

  private invoke(callee: Operand, args: Operand[], dest: Place): Step {
    const { machine, memory } = this;
    const from = this.value(callee);
    const to = this.address(dest);
    const puts = args.map((arg) => this.put(arg));
    return (fp) => {
      const at = from(fp) as number;
      const target = machine.byCode(memory.pointer(at));
      machine.callTo(target, undefined, to(fp), (frame) => {
        memory.setPointer(frame + machine.offsetOf(target, 0), memory.pointer(at + 8));
        puts.forEach((put, index) => put(fp, frame + machine.offsetOf(target, index + 1)));
      });
    };
  }
}

function alike(border: bigint | number | undefined, value: Scalar): Scalar {
  if (border === undefined) return value;
  return typeof value === "bigint" ? BigInt(border) : Number(border);
}

function floatMath(op: string, a: (fp: number) => number, b: (fp: number) => number, type: TypeOf<"float">): Get {
  switch (op) {
    case "+":
      return (fp) => roundFloat(a(fp) + b(fp), type);
    case "-":
      return (fp) => roundFloat(a(fp) - b(fp), type);
    case "*":
      return (fp) => roundFloat(a(fp) * b(fp), type);
    case "/":
      return (fp) => roundFloat(a(fp) / b(fp), type);
    default:
      return (fp) => roundFloat(a(fp) % b(fp), type);
  }
}
