import type { Span } from "../diag.ts";
import type { ArithOp, CompareOp } from "../parse/ast.ts";
import {
  intRange,
  isNumber,
  partType,
  outOf,
  showType,
  substitute,
  substOf,
  type PlainLimit,
  type Subst,
  type Type,
  type TypeOf,
} from "../sema/types.ts";
import { changes } from "../sir/clean.ts";
import { callsOnce } from "../sir/flow.ts";
import { nextOf, type Hold, type Operand, type Place, type Rvalue, type SirFn, type SirStmt, type Term } from "../sir/sir.ts";
import { findQuiet, type Quiet } from "../sir/quiet.ts";
import { findScopes, runOrder, seenAfter, type Scopes } from "../sir/scopes.ts";
import { findPassing, type Passing as PassingThrough } from "../sir/stops.ts";
import { writeTwice, type Twice } from "../sir/twice.ts";
import { namedArguments, Registers, type Passing } from "./abi.ts";
import { emitIntrinsic } from "./intrinsics.ts";
import type { Layout } from "./layout.ts";
import { byteLength, releaseKey, type Callee, type ModuleEmitter, type Signature } from "./module.ts";

// Where a value lies: a pointer and a known distance from it.
export type Address = { base: string; offset: number; align: number };

export type Arg = { ll: string; text: string; attributes?: string };

const overflowOps = { "+": "add", "-": "sub", "*": "mul" } as const;
const floatOps: Record<ArithOp, string> = { "+": "fadd", "-": "fsub", "*": "fmul", "/": "fdiv", "%": "frem" };
const equalities: Partial<Record<CompareOp, string>> = { "==": "eq", "!=": "ne" };
const orders: Partial<Record<CompareOp, string>> = { "<": "lt", ">": "gt", "<=": "le", ">=": "ge" };

// `isSoft`: a trap in it may cut it short instead of ending the program. `isQuiet`: nobody looks at the error it gives.
export function emitFn(module: ModuleEmitter, sir: SirFn, typeArgs: Type[], symbol: string, signature: Signature, isSoft: boolean, isQuiet: boolean): string {
  return new FnEmitter(module, sir, typeArgs, symbol, signature, isSoft, isQuiet).emit();
}

export class FnEmitter {
  private readonly lines: string[] = [];
  private readonly allocas: string[] = [];
  private readonly subst: Subst;
  private readonly types: Type[];
  private readonly addresses: string[] = [];
  private names = 0;
  // In the core of the library numbers wrap silently; only what speaks for its caller is checked there.
  private readonly isChecked: boolean;
  // The last function called in this block, as the search for cuts knows it.
  private lastCall: string | undefined;
  // Whether that one may be cut short by a trap.
  private isLastSoft = false;
  // Where a trap in this block leads, and whether it may leave the function at this moment.
  private unwind: number | undefined;
  private isClean = false;
  // The block has ended in a trap that is no end of the program.
  private hasTrapped = false;
  // Whether the calls of this block are kept out of line.
  private isApart = false;
  // Whether all the ways out meet in one block. A result of two numbers would otherwise come together as a pair, and LLVM
  // does not look into pairs: whoever has got `none` would be asked once more what it is.
  private readonly isMeeting: boolean;
  // Whether it keeps a record of the call that it is making, for the path to a trap; and the record as it is by now.
  private readonly isTraced: boolean;
  private spot: Span | undefined;
  // For a debugger: what it knows of the function, and what an instruction says of its line.
  private readonly info: string | undefined;
  private readonly body: string = "";
  private place = "";
  private reached = 0;
  // The variables that can be seen here, and what a debugger knows of their scopes.
  private readonly scopes: Scopes | undefined;
  private readonly known = new Map<number, string>();
  private seen: number[] = [];
  private marked: string | undefined;
  private readonly passing: PassingThrough;
  private readonly quiet: Quiet | undefined;
  private readonly twice: Twice | undefined;
  // The variables that never hold a real error.
  private readonly hollow: Set<number> | undefined;
  // A function with `yield` is a coroutine for LLVM: its variables lie in a frame of their own on the heap.
  private readonly isGen: boolean;
  // The numbers among them, by the names that their places would have.
  private readonly values = new Map<string, string>();

  constructor(
    readonly module: ModuleEmitter,
    private readonly sir: SirFn,
    typeArgs: Type[],
    private readonly symbol: string,
    private readonly signature: Signature,
    private readonly isSoft: boolean,
    isQuiet: boolean,
  ) {
    this.subst = substOf(sir.typeParams, typeArgs);
    this.quiet = module.quietOf(sir, isQuiet);
    const { isNamed } = module.program;
    const isOpen = module.program.isDebug && !sir.module.isStd && sir.span.line > 0;
    // Every line is in the program once for a debugger.
    this.twice = isOpen ? undefined : writeTwice(module.store, sir, this.subst, this.quiet, (other, isOther) => module.quietIn(other, isOther));
    this.types = (this.twice?.locals ?? sir.locals).map((local) => this.mono(local.type));
    this.passing = findPassing(sir);
    this.hollow = this.quiet && module.hollowIn(this.quiet, this.subst);
    this.isGen = sir.fn?.isGen === true;
    this.isChecked = signature.isTracked || !sir.module.path.startsWith("std/core/");
    this.isTraced = module.program.isTraced && !sir.module.isStd && sir.span.line > 0;
    if (module.debug && (isOpen || isNamed)) {
      const isShort = sir.isClosure && sir.blocks.every(({ stmts, term }) => [...stmts, term].every(({ span }) => span.line === sir.span.line));
      this.info = module.debug.fn(symbol, module.title(sir, symbol), sir.span, isShort);
      this.body = module.debug.body(this.info, sir.span);
      // LLVM throws all the names away when a call has no place. What the compiler has made itself stands in no line.
      if (!isOpen) this.place = `, !dbg !DILocation(line: ${sir.span.line}, scope: ${this.body})`;
    }
    if (isOpen) {
      this.scopes = findScopes(sir);
      // A debugger reads variables from memory.
      sir.locals.forEach(({ name }, id) => {
        if (name === undefined) return;
        this.passing.stops.delete(id);
        this.passing.brief.delete(id);
      });
    }
    const ends = sir.blocks.filter(({ term }) => term.kind === "ret" || term.kind === "unwound");
    // A debugger would go to the line of another way out.
    this.isMeeting = !isOpen && ends.length > 1 && this.layout(signature.ret).pieces?.length === 2;
  }

  mono(type: Type): Type {
    return substitute(type, this.subst);
  }

  layout(type: Type): Layout {
    return this.module.layouts.of(type);
  }

  emit(): string {
    const { sir, signature, module } = this;
    const isMain = this.symbol === "@syn_main";
    const params: string[] = [];
    const prologue: (() => void)[] = [];
    if (this.isGen) this.openGen();
    this.types.forEach((type, id) => {
      const { size, align, pieces } = this.layout(type);
      const isParam = id > 0 && id <= sir.paramCount;
      if (size > 0 && !pieces && (isParam || id === 0)) {
        const name = id === 0 ? "%ret" : `%a${id}`;
        const role = id === 0 ? `sret([${size} x i8]) ` : "";
        params.push(`ptr ${role}noalias nonnull align ${align} dereferenceable(${size}) ${name}`);
        this.addresses[id] = name;
        if (!this.isGen || id === 0) return;
        // The caller's memory is gone when the body runs.
        this.addresses[id] = `%l${id}`;
        this.allocas.push(`  %l${id} = alloca [${size} x i8], align ${align}`);
        prologue.push(() => this.copyMemory({ base: `%l${id}`, offset: 0, align }, { base: name, offset: 0, align }, type));
        return;
      }
      const name = `%l${id}`;
      this.addresses[id] = name;
      if (this.passing.stops.has(id)) return;
      if (this.passing.brief.has(id) && this.scalar(type)) {
        this.values.set(name, "");
        return;
      }
      const scalar = this.module.layouts.scalar(type);
      this.allocas.push(`  ${name} = alloca ${scalar ?? `[${size} x i8]`}, align ${align}`);
      if (!isParam || !pieces) return;
      pieces.forEach((piece, at) => {
        const attributes = pieces.length === 1 ? this.attributesOf(type) : "";
        params.push(`${piece.ll} ${attributes}%a${id}.${at}`);
        prologue.push(() => this.store(piece.ll, `%a${id}.${at}`, this.at({ base: name, offset: 0, align }, piece.offset)));
      });
    });
    if (signature.isTracked) params.push("ptr %place");
    for (const step of prologue) step();
    if (this.scopes) this.declareAll();
    if (this.isTraced) {
      this.allocas.push("  %path = alloca [24 x i8], align 8");
      this.line(`call void @syn_call_in(ptr %path, ptr ${this.module.callName(sir, this.symbol)})`);
      // With the place of what comes next, that line does not begin before the variables can be seen.
      const [first] = sir.blocks;
      if (first) this.goTo((first.stmts[0] ?? first.term).span);
      this.line("%path_at = getelementptr inbounds i8, ptr %path, i64 16");
    }
    this.line("br label %b0");
    const once = callsOnce(sir);
    const clean = this.isSoft ? this.module.cleanOf(sir) : undefined;
    const { twice } = this;
    const blocks = twice?.blocks ?? sir.blocks;
    // By blocks, a line from which control comes there.
    const from: (Span | undefined)[] = [];
    if (this.scopes) for (const { term } of blocks) for (const to of nextOf(term)) from[to] ??= term.span;
    for (const number of this.scopes ? runOrder(sir) : blocks.keys()) {
      const block = blocks[number];
      if (!block) continue;
      const at = twice?.origin[number] ?? number;
      this.isApart = once?.[at] ?? false;
      this.lines.push(`b${number}:`);
      this.reached = 0;
      this.seen = this.scopes?.starts[number] ?? [];
      const before = from[number];
      if (before) this.goTo(before);
      this.lastCall = undefined;
      this.marked = undefined;
      this.isLastSoft = false;
      this.hasTrapped = false;
      this.unwind = this.isSoft && (block.term.kind === "check" || block.term.kind === "trap") ? block.term.unwind : undefined;
      this.isClean = this.isSoft && (clean?.[at] ?? true);
      for (const stmt of block.stmts) {
        this.statement(stmt);
        if (this.scopes) this.seen = seenAfter(sir, this.seen, stmt);
        if (clean && this.isClean && changes(this.module.program, sir, stmt)) this.isClean = false;
      }
      this.terminator(block.term, isMain);
    }
    if (this.isMeeting) {
      this.startBlock("end");
      this.ret(sir.span, isMain);
    }
    if (this.isGen) this.closeGen();
    const markers = sir.fn?.markers;
    // The library only asks for it, and in a program `:inline` is a promise.
    const isPromised = markers?.has("inline") === true && !sir.fn?.module.isStd;
    const isAsked = markers?.has("inline") || sir.isClosure;
    const attributes = this.isGen ? "#0 presplitcoroutine" : markers?.has("cold") ? "#2" : isPromised ? "#0 alwaysinline" : isAsked ? "#1" : "#0";
    // A debugger names the functions of the library too, and without lines only what other objects see has a name.
    const linkage = isMain ? "" : module.debug && !this.info ? "hidden " : "internal ";
    const info = this.info ? ` !dbg ${this.info}` : "";
    const head = `define ${linkage}${returnType(this.layout(signature.ret))} ${this.symbol}(${params.join(", ")}) ${attributes}${info} {`;
    return [head, "entry:", ...this.allocas, ...this.lines, "}"].join("\n");
  }

  // What the receiver of a reference may count on.
  private attributesOf(type: Type): string {
    if (type.kind !== "ref") return "";
    const { size, align } = this.layout(type.to);
    const isRacy = this.module.program.solver.isRacy(type.to);
    const access = isRacy ? "" : type.isMut ? "noalias " : "noalias readonly ";
    return `${access}nonnull align ${align} ${size > 0 ? `dereferenceable(${size}) ` : ""}`;
  }

  line(text: string): void {
    this.lines.push(`  ${text}${text.startsWith(";") ? "" : this.place}`);
  }

  // From here on the instructions belong to this line. The end of a scope bears the place where the scope begins, and a
  // debugger would jump back there: `isEnd` leaves it at the line of what has been done last.
  private goTo({ line }: Span, isEnd = false): void {
    if (!this.info || ((isEnd || line === this.sir.span.line) && line <= this.reached)) return;
    this.reached = line;
    const inner = this.seen.at(-1);
    this.place = `, !dbg !DILocation(line: ${line}, scope: ${inner === undefined && line === this.sir.span.line ? this.body : this.scopeOf(inner ?? -1)})`;
  }

  // The scope that a variable opens, or that of the function for -1.
  private scopeOf(local: number): string {
    const known = local < 0 ? this.info : this.known.get(local);
    if (known) return known;
    const made = this.module.debug?.scope(this.symbol, local, this.scopeOf(this.scopes?.outer[local] ?? -1), this.sir.locals[local]?.span ?? this.sir.span) ?? "";
    this.known.set(local, made);
    return made;
  }

  // Tells a debugger where the variables lie.
  private declareAll(): void {
    const { locals, paramCount, isClosure, captures = [], span } = this.sir;
    const env = isClosure ? this.types[1] : undefined;
    if (env?.kind === "ref" && env.to.kind === "tuple") {
      const { to } = env;
      captures.forEach((name, index) => {
        const type = to.items[index];
        if (!type || name === "" || this.layout(type).size === 0) return;
        const slot = this.temp(`getelementptr inbounds i8, ptr %a1.0, i64 ${this.module.layouts.offsetOf(to, 0, index)}`);
        const address = type.kind === "ref" ? this.temp(`load ptr, ptr ${slot}, align 8`) : slot;
        this.declareFar(name, type.kind === "ref" ? type.to : type, `%d1.${index}`, address, span, 0);
      });
    }
    locals.forEach(({ name, span }, id) => {
      const type = this.types[id];
      const isParam = id > 0 && id <= paramCount;
      if (!type || name === undefined || (!isParam && this.scopes?.outer[id] === undefined) || this.layout(type).size === 0) return;
      const param = isParam ? id - (isClosure ? 1 : 0) : 0;
      if (isParam && !this.layout(type).pieces && !this.isGen) this.declareFar(name, type, `%d${id}`, `%a${id}`, span, param);
      else this.declare(name, type.kind === "ref" ? type.to : type, `%l${id}`, span, type.kind === "ref", param, isParam ? -1 : id);
    });
  }

  // A value that lies somewhere else: a debugger finds its address in the frame.
  private declareFar(name: string, type: Type, place: string, address: string, span: Span, param: number): void {
    this.allocas.push(`  ${place} = alloca ptr, align 8`);
    this.line(`store ptr ${address}, ptr ${place}, align 8`);
    this.declare(name, type, place, span, true, param, -1);
  }

  private declare(name: string, type: Type, place: string, span: Span, isFar: boolean, param: number, scope: number): void {
    if (this.layout(type).size > 0) this.line(this.module.debug?.variable(name, type, place, span, this.scopeOf(scope), isFar, param) ?? "");
  }

  temp(instruction: string): string {
    const name = `%t${this.names++}`;
    this.line(`${name} = ${instruction}`);
    return name;
  }

  alloca(size: number, align: number): Address {
    const name = `%m${this.names++}`;
    this.allocas.push(`  ${name} = alloca [${size} x i8], align ${align}`);
    return { base: name, offset: 0, align };
  }

  label(): string {
    return `x${this.names++}`;
  }

  startBlock(label: string): void {
    this.lines.push(`${label}:`);
  }

  // Memory.

  at(address: Address, offset: number): Address {
    return { ...address, offset: address.offset + offset };
  }

  pointer({ base, offset }: Address): string {
    return offset === 0 ? base : this.temp(`getelementptr inbounds i8, ptr ${base}, i64 ${offset}`);
  }

  load(ll: string, address: Address): string {
    const known = this.values.get(address.base);
    if (known) return known;
    return this.temp(`load ${ll}, ptr ${this.pointer(address)}${this.alignment(ll, address)}`);
  }

  store(ll: string, value: string, address: Address): void {
    if (this.values.has(address.base)) {
      this.values.set(address.base, value);
      return;
    }
    this.line(`store ${ll} ${value}, ptr ${this.pointer(address)}${this.alignment(ll, address)}`);
  }

  // Said only where it is less than usual, in packed structures.
  private alignment(ll: string, { align }: Address): string {
    return align < sizeOf(ll) ? `, align ${align}` : "";
  }

  copyMemory(to: Address, from: Address, type: Type): void {
    const { size, used, align } = this.layout(type);
    if (size === 0 || (to.base === from.base && to.offset === from.offset)) return;
    const one = `ptr align ${Math.min(align, to.align)} ${this.pointer(to)}`;
    const other = `ptr align ${Math.min(align, from.align)} ${this.pointer(from)}`;
    this.module.declare("llvm.memcpy.p0.p0.i64", "declare void @llvm.memcpy.p0.p0.i64(ptr, ptr, i64, i1)");
    this.line(`call void @llvm.memcpy.p0.p0.i64(${one}, ${other}, i64 ${used}, i1 false)`);
  }

  placeAddress(place: Place): Address {
    let type = this.types[place.local];
    const base = this.addresses[place.local];
    if (!type || base === undefined) throw new Error("emit: unknown variable");
    const from = this.passing.stops.get(place.local);
    let address: Address = from ? this.placeAddress(from) : { base, offset: 0, align: this.layout(type).align };
    for (const step of place.proj) {
      switch (step.kind) {
        case "field": {
          const isPacked = type.kind === "adt" && type.def.markers.has("packed");
          address = { ...this.at(address, this.module.layouts.offsetOf(type, step.variant, step.index)), ...(isPacked && { align: 1 }) };
          type = partType(type, step.variant, step.index);
          break;
        }
        case "deref": {
          const inner: Type = this.mono(step.type);
          address = { base: this.load("ptr", address), offset: 0, align: this.layout(inner).align };
          // The counter of the owners lies beside a shared value.
          if (type.kind === "adt" && type.def.lang === "shared") address = this.at(address, this.sharedOffset(type));
          type = inner;
          break;
        }
        case "item": {
          const inner: Type = this.mono(step.type);
          address = this.itemAddress(address, inner, step.index);
          type = inner;
        }
      }
    }
    return address;
  }

  private sharedOffset(type: TypeOf<"adt">): number {
    const data = partType(type, 0, 0);
    if (data.kind !== "ptr") throw new Error("emit: shared holds no pointer");
    return this.module.layouts.offsetOf(data.to, 0, 1);
  }

  private itemAddress(address: Address, item: Type, index: Operand): Address {
    const { size, align } = this.layout(item);
    if (index.kind === "const") return this.at(address, size * Number(index.value));
    const base = this.temp(`getelementptr inbounds [${size} x i8], ptr ${this.pointer(address)}, i64 ${this.value(index)}`);
    return { base, offset: 0, align };
  }

  // Values.

  typeOf(op: Operand): Type {
    return this.mono(op.type);
  }

  scalar(type: Type): string | undefined {
    return this.module.layouts.scalar(type);
  }

  // Numbers, addresses and the like, as LLVM computes with them: a bool is one bit.
  value(op: Operand): string {
    const type = this.typeOf(op);
    switch (op.kind) {
      case "const":
        return constant(op.value, type);
      case "strRef":
        return this.module.str(op.text);
      case "static":
        return this.module.static(op.data);
      case "copy":
      case "move":
      case "peek":
        return this.loadValue(this.placeAddress(op.place), type);
      default:
        throw new Error(`emit: ${showType(type)} is not one number`);
    }
  }

  loadValue(address: Address, type: Type): string {
    const ll = this.scalar(type);
    if (!ll) throw new Error(`emit: ${showType(type)} is not one number`);
    const value = this.load(ll, address);
    return type.kind === "bool" ? this.temp(`trunc nuw i8 ${value} to i1`) : value;
  }

  storeValue(value: string, type: Type, address: Address): void {
    const ll = this.scalar(type);
    if (!ll) throw new Error(`emit: ${showType(type)} is not one number`);
    if (type.kind !== "bool") this.store(ll, value, address);
    else this.store("i8", value === "true" ? "1" : value === "false" ? "0" : this.temp(`zext i1 ${value} to i8`), address);
  }

  addressOf(op: Operand): Address {
    if (op.kind === "copy" || op.kind === "move" || op.kind === "peek") return this.placeAddress(op.place);
    if (op.kind === "str") return { base: this.module.str(op.text), offset: 0, align: 8 };
    const type = this.typeOf(op);
    const { size, align } = this.layout(type);
    const address = this.alloca(size, align);
    this.put(address, op);
    return address;
  }

  put(dest: Address, op: Operand): void {
    const type = this.typeOf(op);
    if (this.layout(type).size === 0) return;
    if (this.scalar(type)) this.storeValue(this.value(op), type, dest);
    else this.copyMemory(dest, this.addressOf(op), type);
  }

  // Statements.

  private statement(stmt: SirStmt): void {
    const { span } = stmt;
    this.spot = span;
    // A `unit` is put nowhere.
    const isNothing = stmt.kind === "dead" || stmt.kind === "forget" || (stmt.kind === "assign" && stmt.value.kind === "use" && this.layout(this.mono(stmt.dest.type)).size === 0);
    if (!isNothing) this.goTo(span, stmt.kind === "drop");
    switch (stmt.kind) {
      case "assign":
        if (this.passing.stops.has(stmt.dest.local)) return;
        this.assign(this.placeAddress(stmt.dest), this.mono(stmt.dest.type), stmt.value, span);
        return;
      case "call": {
        if (this.quiet?.errors.has(stmt)) {
          this.emptyError(this.placeAddress(stmt.dest), this.mono(stmt.dest.type));
          return;
        }
        const isSoft = this.canLeave || (this.isClean && stmt.isTail === true);
        if (!this.sir.module.isStd) this.module.expectNoExit(stmt.fn, span);
        const callee = this.module.calleeOf(stmt.fn, stmt.typeArgs.map((type) => this.mono(type)), isSoft, this.quiet?.calls.has(stmt));
        this.cuttable(cutKey(callee), stmt.hold, isSoft, callee.kind === "virtual", () => this.call(callee, stmt.args, stmt.dest, span));
        return;
      }
      case "invoke": {
        const type = this.typeOf(stmt.callee);
        this.cuttable(valueKey(type.kind === "ref" ? type.to : type), stmt.hold, this.canLeave, true, () => this.invoke(stmt.callee, stmt.args, stmt.dest));
        return;
      }
      case "unwinding":
        this.line(`call void @syn_unwinding(i64 ${stmt.isOver ? 1 : 0}, i64 ${stmt.isOver ? -1 : 1})`);
        return;
      case "drop":
        this.drop(stmt.place, stmt.flag);
        return;
      case "forget":
      case "dead":
    }
  }

  // Whether a trap at this moment may cut the function short.
  get canLeave(): boolean {
    return this.isClean && this.unwind !== undefined;
  }

  // `isOpen`: nobody knows here what is called, so it may be something that a trap cuts short.
  private cuttable(key: string | undefined, hold: Hold | undefined, isSoft: boolean, isOpen: boolean, call: () => void): void {
    const { cuts, program } = this.module;
    if (key) this.module.deep.link(this.symbol, key);
    this.lastCall = key;
    this.isLastSoft = isSoft;
    if (!cuts || !key) return call();
    if (hold !== "whole") cuts.addCall(this.symbol, key);
    if (isSoft) cuts.addRisk(this.symbol, key);
    const marks = [...(hold ? [cuts.whole(key, hold)] : []), ...(program.hasGuard && isOpen && !isSoft ? [cuts.firm(key)] : [])];
    for (const mark of marks) this.line(mark.open);
    call();
    for (const mark of marks.toReversed()) this.line(mark.close);
  }

  private drop(place: Place, flag: number | undefined): void {
    const type = this.mono(place.type);
    if (!this.module.needsDrop(type)) return;
    // Of a result only the value is left to release.
    if (this.hollow?.has(place.local) && !(type.kind === "adt" && type.def.lang === "result" && type.args[0] && this.module.needsDrop(type.args[0]))) return;
    const next = this.label();
    if (flag !== undefined) {
      const isFull = this.temp(`trunc nuw i8 ${this.load("i8", { base: `%l${flag}`, offset: 0, align: 1 })} to i1`);
      const full = this.label();
      this.line(`br i1 ${isFull}, label %${full}, label %${next}`);
      this.startBlock(full);
    }
    this.release(this.placeAddress(place), type);
    if (flag === undefined) return;
    this.line(`br label %${next}`);
    this.startBlock(next);
  }

  release(address: Address, type: Type): void {
    if (!this.module.needsDrop(type)) return;
    this.mark();
    if (type.kind === "fn" || type.kind === "dyn") this.module.deep.link(this.symbol, releaseKey);
    if (type.kind === "fn") {
      this.line(`call void @syn_drop_fn(ptr ${this.pointer(address)})`);
      return;
    }
    if (type.kind === "dyn") {
      const data = this.load("ptr", address);
      const table = this.load("ptr", this.at(address, 8));
      this.line(`call void ${this.load("ptr", { base: table, offset: 0, align: 8 })}(ptr ${data})`);
      return;
    }
    const { symbol } = this.module.glue("drop", type);
    this.module.deep.link(this.symbol, symbol);
    this.line(`call void ${symbol}(ptr ${this.pointer(address)})${this.isApart ? " noinline" : ""}`);
  }

  private assign(dest: Address, type: Type, value: Rvalue, span: Span): void {
    const { size } = this.layout(type);
    switch (value.kind) {
      case "use":
        this.put(dest, value.arg);
        return;
      case "ref":
        this.store("ptr", this.pointer(this.placeAddress(value.place)), dest);
        return;
      case "make":
        this.make(dest, type, value.variant, value.fields);
        return;
      case "tag":
        this.store("i32", this.tag(this.placeAddress(value.place), this.mono(value.place.type)), dest);
        return;
      case "fnValue": {
        const typeArgs = value.typeArgs.map((arg) => this.mono(arg));
        const code = this.module.shim(value.fn, typeArgs, type, span);
        this.canCall(valueKey(type), code);
        this.closure(dest, code, "null", "null");
        return;
      }
      case "closure": {
        const typeArgs = [...this.subst.values()];
        const code = this.module.closure(value.body, typeArgs);
        this.canCall(valueKey(type), code);
        const envType = this.typeOf(value.env);
        if (envType.kind === "ref") {
          this.closure(dest, code, this.value(value.env), "null");
          return;
        }
        if (this.layout(envType).size === 0) {
          this.closure(dest, code, "null", "null");
          return;
        }
        this.closure(dest, code, this.box(value.env), this.module.releaseOf(envType));
        return;
      }
      case "dyn": {
        if (type.kind !== "dyn") throw new Error("emit: not a dyn");
        this.store("ptr", this.box(value.arg), dest);
        this.store("ptr", this.module.table(this.typeOf(value.arg), type), this.at(dest, 8));
        return;
      }
      default:
        if (size > 0) this.storeValue(this.compute(value, type, span), type, dest);
    }
  }

  private canCall(key: string, code: string): void {
    this.module.deep.link(key, code);
    this.module.cuts?.addCall(key, code);
    this.module.cuts?.addRisk(key, code);
  }

  private closure(dest: Address, code: string, env: string, release: string): void {
    this.store("ptr", code, dest);
    this.store("ptr", env, this.at(dest, 8));
    this.store("ptr", release, this.at(dest, 16));
  }

  // Moves a value to the heap.
  private box(op: Operand): string {
    const { size, align } = this.layout(this.typeOf(op));
    const data = this.temp(`call ptr @syn_alloc(i64 1, i64 ${size}, i64 ${align})`);
    this.put({ base: data, offset: 0, align }, op);
    return data;
  }

  private make(dest: Address, type: Type, variant: number, fields: Operand[]): void {
    const { tag } = this.layout(type);
    const { layouts } = this.module;
    fields.forEach((field, at) => this.put(this.at(dest, layouts.offsetOf(type, variant, at)), field));
    if (type.kind !== "adt" || type.def.kind !== "enum") return;
    if (tag.kind === "number") this.store(tag.ll, String(variant), this.at(dest, tag.offset));
    else if (tag.kind === "niche" && variant === tag.empty) this.store("ptr", "null", this.at(dest, tag.offset));
    else if (tag.kind === "niche" && type.def.lang === "result") this.assumeFull(this.at(dest, tag.offset));
  }

  // An error without a word, for those who do not look at it.
  private emptyError(dest: Address, type: Type): void {
    const text = this.module.program.langType("str");
    for (const at of [0, 1]) this.put(this.at(dest, this.module.layouts.offsetOf(type, 0, at)), { kind: "str", text: "", type: text });
    this.store("ptr", "null", this.at(dest, this.module.layouts.offsetOf(type, 0, 2)));
  }

  // Whoever has got an error asks first whether it is one: LLVM is told that it is, or it reckons with both answers.
  private assumeFull(address: Address): void {
    this.module.declare("llvm.assume", "declare void @llvm.assume(i1)");
    this.line(`call void @llvm.assume(i1 ${this.temp(`icmp ne ptr ${this.load("ptr", address)}, null`)})`);
  }

  tag(address: Address, type: Type): string {
    const { tag } = this.layout(type);
    if (tag.kind === "none") return "0";
    if (tag.kind === "number") {
      const value = this.load(tag.ll, this.at(address, tag.offset));
      return tag.ll === "i32" ? value : this.temp(`zext ${tag.ll} ${value} to i32`);
    }
    const isEmpty = this.temp(`icmp eq ptr ${this.load("ptr", this.at(address, tag.offset))}, null`);
    return this.temp(`select i1 ${isEmpty}, i32 ${tag.empty}, i32 ${1 - tag.empty}`);
  }

  private compute(value: Rvalue, type: Type, span: Span): string {
    switch (value.kind) {
      case "not":
        return this.temp(`xor i1 ${this.value(value.arg)}, true`);
      case "negate": {
        const arg = this.value(value.arg);
        if (type.kind === "float") return this.temp(`fneg ${this.scalar(type)} ${arg}`);
        return this.math("-", "0", arg, type, false, span);
      }
      case "math":
        return this.math(value.op, this.value(value.left), this.value(value.right), type, value.isProved, span);
      case "compare": {
        const operand = this.typeOf(value.left);
        if (this.layout(operand).size === 0) return String(value.op === "==");
        return this.compare(value.op, this.value(value.left), this.value(value.right), operand);
      }
      case "convert":
        return this.convert(this.value(value.arg), this.typeOf(value.arg), type);
      case "limit":
        return this.limit(this.value(value.arg), type, value.limit, span);
      default:
        throw new Error(`emit: ${value.kind} is not one number`);
    }
  }

  intrinsic(name: string, ll: string, args: string[], ret = ll): string {
    const full = `llvm.${name}.${ll === "double" ? "f64" : ll === "float" ? "f32" : ll}`;
    const signature = args.map(() => ll).join(", ");
    this.module.declare(full, `declare ${ret} @${full}(${signature})`);
    return this.temp(`call ${ret} @${full}(${args.map((arg) => `${ll} ${arg}`).join(", ")})`);
  }

  math(op: ArithOp, left: string, right: string, type: Type, isProved: boolean, span: Span): string {
    if (type.kind === "float") return this.temp(`${floatOps[op]} ${this.scalar(type)} ${left}, ${right}`);
    if (type.kind !== "int") throw new Error(`emit: arithmetic with ${showType(type)}`);
    const ll = `i${type.bits}`;
    const sign = type.isSigned ? "s" : "u";
    if (op === "/" || op === "%") {
      if (this.isChecked) this.checkDivision(left, right, type, span);
      return this.temp(`${sign}${op === "/" ? "div" : "rem"} ${ll} ${left}, ${right}`);
    }
    const name = overflowOps[op];
    if (isProved || !this.isChecked) return this.temp(`${name} ${isProved ? `n${sign}w ` : ""}${ll} ${left}, ${right}`);
    const { result, isOver } = this.exact(name, left, right, type);
    this.trapIf(isOver, "integer overflow", span);
    return result;
  }

  // The result of `add`, `sub` or `mul`, and whether it has left the range of its type. WebAssembly has no product of 128
  // bits, and LLVM would call a function for every check, so there a known factor becomes a range for the other one, and
  // `syn_mul_s` looks first whether both are near zero.
  exact(name: string, left: string, right: string, type: TypeOf<"int">): { result: string; isOver: string } {
    const ll = `i${type.bits}`;
    const sign = type.isSigned ? "s" : "u";
    const isWide = name === "mul" && type.bits === 64 && this.module.system.family === "wasm";
    const both = [left, right];
    const at = isWide && type.isSigned ? both.findIndex((text) => /^-?[1-9]\d*$/.test(text)) : -1;
    if (at >= 0) {
      const [least, most] = factorsOf(BigInt(both[at] ?? ""));
      const moved = this.temp(`sub i64 ${both[1 - at]}, ${least}`);
      return { isOver: this.temp(`icmp ugt i64 ${moved}, ${most - least}`), result: this.temp(`mul i64 ${left}, ${right}`) };
    }
    const pair = isWide
      ? this.temp(`call { i64, i1 } @syn_mul_${sign}(i64 ${left}, i64 ${right})`)
      : this.intrinsic(`${sign}${name}.with.overflow`, ll, both, `{ ${ll}, i1 }`);
    return { result: this.temp(`extractvalue { ${ll}, i1 } ${pair}, 0`), isOver: this.temp(`extractvalue { ${ll}, i1 } ${pair}, 1`) };
  }

  private checkDivision(left: string, right: string, type: TypeOf<"int">, span: Span): void {
    const ll = `i${type.bits}`;
    const known = /^-?\d+$/.test(right) ? BigInt(right) : undefined;
    if (known === undefined || known === 0n) this.trapIf(this.temp(`icmp eq ${ll} ${right}, 0`), "division by zero", span);
    if (!type.isSigned || (known !== undefined && known !== -1n)) return;
    const isLeast = this.temp(`icmp eq ${ll} ${left}, ${intRange(type).min}`);
    const isMinusOne = this.temp(`icmp eq ${ll} ${right}, -1`);
    this.trapIf(this.temp(`and i1 ${isLeast}, ${isMinusOne}`), "integer overflow", span);
  }

  compare(op: CompareOp, left: string, right: string, type: Type): string {
    const equality = equalities[op];
    const order = orders[op];
    if (type.kind === "float") {
      const predicate = op === "!=" ? "une" : `o${equality ?? order}`;
      return this.temp(`fcmp ${predicate} ${this.scalar(type)} ${left}, ${right}`);
    }
    const ll = type.kind === "bool" ? "i1" : this.scalar(type);
    const isSigned = type.kind === "int" && type.isSigned;
    return this.temp(`icmp ${equality ?? `${isSigned ? "s" : "u"}${order}`} ${ll} ${left}, ${right}`);
  }

  // Between numbers of any kinds: too long ones are cut, too big fractional ones become the nearest whole.
  convert(value: string, from: Type, to: Type): string {
    if (from.kind === "bool" && to.kind === "int") return this.temp(`zext i1 ${value} to i${to.bits}`);
    if (!isNumber(from) || !isNumber(to)) throw new Error(`emit: ${showType(from)} does not convert to ${showType(to)}`);
    const [a, b] = [this.scalar(from), this.scalar(to)];
    if (from.kind === "int" && to.kind === "int") {
      if (from.bits === to.bits) return value;
      return this.temp(`${from.bits > to.bits ? "trunc" : from.isSigned ? "sext" : "zext"} ${a} ${value} to ${b}`);
    }
    if (from.kind === "int") return this.temp(`${from.isSigned ? "si" : "ui"}tofp ${a} ${value} to ${b}`);
    if (to.kind === "float") {
      if (from.bits === to.bits) return value;
      return this.temp(`${from.bits > to.bits ? "fptrunc" : "fpext"} ${a} ${value} to ${b}`);
    }
    const name = `llvm.fpto${to.isSigned ? "s" : "u"}i.sat.${b}.${from.bits === 64 ? "f64" : "f32"}`;
    this.module.declare(name, `declare ${b} @${name}(${a})`);
    return this.temp(`call ${b} @${name}(${a} ${value})`);
  }

  private limit(value: string, type: Type, limit: PlainLimit, span: Span): string {
    const ll = this.scalar(type) ?? "";
    const min = limit.min === undefined ? undefined : constant(asNumber(limit.min, type), type);
    const max = limit.max === undefined ? undefined : constant(asNumber(limit.max, type), type);
    if (limit.mode === "wrap" && min !== undefined && max !== undefined) return this.wrap(value, type, min, max);
    if (limit.mode === "clamp") {
      let result = value;
      for (const [border, isMin] of [[min, true], [max, false]] as const) {
        if (border === undefined) continue;
        // A NaN becomes the border.
        const isInside = this.compare(isMin ? ">=" : "<=", result, border, type);
        result = this.temp(`select i1 ${isInside}, ${ll} ${result}, ${ll} ${border}`);
      }
      return result;
    }
    const tests: string[] = [];
    if (min !== undefined) tests.push(this.compare(">=", value, min, type));
    if (max !== undefined) tests.push(this.compare("<=", value, max, type));
    const [first, second] = tests;
    if (first === undefined) return value;
    const isInside = second === undefined ? first : this.temp(`and i1 ${first}, ${second}`);
    this.trapIf(this.temp(`xor i1 ${isInside}, true`), outOf(limit), span);
    return value;
  }

  // Goes round: one more than the greatest is the least again. Distances from the least value are taken
  // without a sign, so that they fit even when the range takes up almost the whole type.
  private wrap(value: string, type: Type, min: string, max: string): string {
    if (type.kind !== "int") throw new Error("emit: a wrapping limit of what is not an integer");
    const ll = `i${type.bits}`;
    const size = BigInt(max) - BigInt(min) + 1n;
    if (size === 1n << BigInt(type.bits)) return value;
    const isAbove = this.compare(">=", value, min, type);
    const over = this.temp(`urem ${ll} ${this.temp(`sub ${ll} ${value}, ${min}`)}, ${size}`);
    const below = this.temp(`sub ${ll} ${this.temp(`sub ${ll} ${min}, ${value}`)}, 1`);
    const under = this.temp(`sub ${ll} ${size - 1n}, ${this.temp(`urem ${ll} ${below}, ${size}`)}`);
    return this.temp(`add ${ll} ${this.temp(`select i1 ${isAbove}, ${ll} ${over}, ${ll} ${under}`)}, ${min}`);
  }

  // Before a call: where it stands. A second call from the same place needs no second mark.
  private mark(): void {
    if (!this.isTraced || !this.spot) return;
    const place = this.module.location(this.spot);
    if (place === this.marked) return;
    this.marked = place;
    this.line(`store ptr ${place}, ptr %path_at, align 8`);
  }

  // Traps.

  // The place that a trap names: the one of the caller in a function that speaks for it.
  location(span: Span): string {
    return this.signature.isTracked ? "%place" : this.module.location(span);
  }

  trap(reason: string, span: Span): void {
    this.trapAt(this.module.text(reason), String(byteLength(reason)), this.location(span));
    this.line(this.hasTrapped ? `br label %b${this.unwind}` : "unreachable");
    this.hasTrapped = false;
  }

  // The end of the program or, if a trap may leave the function here, a mark that sends it on its way out.
  trapAt(text: string, length: string, place: string): void {
    this.hasTrapped = this.canLeave;
    if (this.hasTrapped) this.module.cuts?.addTrap(this.symbol);
    this.line(`call void @syn_trap_${this.hasTrapped ? "soft" : "at"}(ptr ${text}, i64 ${length}, ptr ${place})`);
  }

  trapIf(condition: string, reason: string, span: Span): void {
    const [bad, good] = [this.label(), this.label()];
    this.line(`br i1 ${condition}, label %${bad}, label %${good}`);
    this.startBlock(bad);
    this.trap(reason, span);
    this.startBlock(good);
  }

  // Calls.

  private call(callee: Callee, args: Operand[], dest: Place, span: Span): void {
    if (callee.kind === "intrinsic") {
      if (callee.name === "_raise" || (callee.name === "_quit" && this.module.program.canQuit)) this.module.cuts?.addWait(this.symbol);
      emitIntrinsic(this, callee.name, callee.typeArgs, args, dest, span);
      return;
    }
    if (callee.kind === "com" || callee.signature.isForeign) {
      this.callForeign(callee, args, dest);
      return;
    }
    const list = this.args(callee.signature.params, args);
    if (callee.kind === "symbol") {
      if (callee.signature.isTracked) list.push({ ll: "ptr", text: this.location(span) });
      this.emitCall(callee.symbol, list, callee.signature.ret, dest);
      return;
    }
    const [self, ...rest] = list;
    if (!self) throw new Error("emit: an operation of a dyn without a value");
    const data = this.load("ptr", { base: self.text, offset: 0, align: 8 });
    const table = this.load("ptr", { base: self.text, offset: 8, align: 8 });
    const code = this.load("ptr", { base: table, offset: 8 * (callee.index + 1), align: 8 });
    this.emitCall(code, [{ ll: "ptr", text: data }, ...rest], callee.signature.ret, dest);
  }

  private invoke(callee: Operand, args: Operand[], dest: Place): void {
    const type = this.typeOf(callee);
    const shape = type.kind === "ref" ? type.to : type;
    if (shape.kind !== "fn") throw new Error("emit: a call of what is not a function");
    const from: Address = { base: this.value(callee), offset: 0, align: 8 };
    const code = this.load("ptr", from);
    const env = this.load("ptr", this.at(from, 8));
    this.emitCall(code, [{ ll: "ptr", text: env }, ...this.args(shape.params, args)], shape.ret, dest);
  }

  args(types: Type[], args: Operand[]): Arg[] {
    return args.flatMap((arg, at): Arg[] => {
      const type = types[at];
      if (!type) throw new Error("emit: more arguments than parameters");
      const { size, align, pieces } = this.layout(type);
      if (size === 0) return [];
      const ll = this.scalar(type);
      if (ll) {
        const value = this.value(arg);
        return [{ ll, text: type.kind === "bool" ? this.widened(value) : value }];
      }
      if (pieces) {
        const from = this.addressOf(arg);
        return pieces.map((piece) => ({ ll: piece.ll, text: this.load(piece.ll, this.at(from, piece.offset)) }));
      }
      // The function owns the memory it gets: a value that is given away lends its own place.
      if (arg.kind === "move" && arg.place.proj.length === 0) {
        const own = this.placeAddress(arg.place);
        // In a packed structure it may lie where the function does not expect it.
        if (own.align >= align) return [{ ll: "ptr", text: this.pointer(own) }];
      }
      const copy = this.alloca(size, align);
      this.put(copy, arg);
      return [{ ll: "ptr", text: copy.base }];
    });
  }

  private widened(bit: string): string {
    return bit === "true" ? "1" : bit === "false" ? "0" : this.temp(`zext i1 ${bit} to i8`);
  }

  private emitCall(code: string, args: Arg[], ret: Type, dest: Place): void {
    const layout = this.layout(ret);
    const list = args.map((arg) => `${arg.ll} ${arg.attributes ?? ""}${arg.text}`);
    const type = returnType(layout);
    if (layout.size > 0 && !layout.pieces) {
      const to = this.pointer(this.placeAddress(dest));
      list.unshift(`ptr sret([${layout.size} x i8]) align ${layout.align} ${to}`);
    }
    // `exit` does return: its caller then releases what it has and returns too.
    const isLast = ret.kind === "never" && !this.module.program.canQuit && !this.isLastSoft;
    this.mark();
    const text = `call ${type} ${code}(${list.join(", ")})${isLast ? " noreturn" : ""}${this.isApart ? " noinline" : ""}`;
    if (type === "void") this.line(text);
    else this.spread(this.temp(text), type, layout, this.placeAddress(dest));
  }

  private spread(result: string, type: string, { pieces = [] }: Pick<Layout, "pieces">, to: Address): void {
    pieces.forEach((piece, at) => {
      const part = pieces.length === 1 ? result : this.temp(`extractvalue ${type} ${result}, ${at}`);
      this.store(piece.ll, part, this.at(to, piece.offset));
    });
  }

  private callForeign(callee: Callee, args: Operand[], dest: Place): void {
    if (callee.kind !== "symbol" && callee.kind !== "com") throw new Error("emit: not a foreign function");
    const { params, ret } = callee.signature;
    const { system, layouts } = this.module;
    const registers = new Registers(system.abi, layouts);
    const { size, align } = this.layout(ret);
    const scalar = this.scalar(ret);
    const isCom = callee.kind === "com";
    const result: Passing = size === 0 ? { kind: "pieces", pieces: [] } : scalar ? { kind: "pieces", pieces: [{ offset: 0, ll: scalar, size }] } : isCom ? { kind: "address" } : registers.result(ret);
    const list = args.flatMap((arg, at): Arg[] => {
      const type = params[at];
      if (!type || this.layout(type).size === 0) return [];
      return this.foreignArg(arg, type, registers);
    });
    if (result.kind !== "pieces") {
      const attributes = `sret([${size} x i8]) align ${align} `;
      // A method gets the object first, and any structure comes back from it by address.
      list.splice(isCom ? 1 : 0, 0, { ll: "ptr", attributes, text: this.pointer(this.placeAddress(dest)) });
    }
    const pieces = result.kind === "pieces" ? result.pieces : [];
    const type = pieces.length > 1 ? `{ ${pieces.map((piece) => piece.ll).join(", ")} }` : (pieces[0]?.ll ?? "void");
    const types = list.map((arg) => (arg.attributes?.startsWith("byval") ? `ptr ${arg.attributes.trim()}` : arg.ll));
    const named = callee.kind === "symbol" ? namedArguments(system.abi, callee.symbol.slice(1)) : undefined;
    const isOpen = named !== undefined && list.length > named;
    if (isOpen) this.openArguments(list, named, types);
    if (callee.kind === "symbol") this.module.declareForeign(callee.symbol, type, types);
    const code = callee.kind === "symbol" ? callee.symbol : this.operation(list[0]?.text ?? "null", callee.slot);
    this.mark();
    const text = `call ${type}${isOpen ? ` (${types.join(", ")})` : ""} ${code}(${list.map((arg) => `${arg.ll} ${arg.attributes ?? ""}${arg.text}`).join(", ")})`;
    if (pieces.length === 0) this.line(text);
    else this.spread(this.temp(text), type, { pieces }, this.placeAddress(dest));
  }

  // The arguments after the named ones: C gives fractions of 32 bits there as those of 64.
  private openArguments(list: Arg[], named: number, types: string[]): void {
    types.splice(named, types.length, "...");
    list.forEach(({ ll, text }, at) => {
      if (at >= named && ll === "float") list[at] = { ll: "double", text: this.temp(`fpext float ${text} to double`) };
    });
  }

  private foreignArg(arg: Operand, type: Type, registers: Registers): Arg[] {
    const ll = this.scalar(type);
    if (ll) {
      registers.scalar(ll);
      const value = this.value(arg);
      return [{ ll, text: type.kind === "bool" ? this.widened(value) : value, attributes: extension(type) }];
    }
    const { size, align } = this.layout(type);
    const passing = registers.argument(type);
    const copy = this.alloca(passing.kind === "whole" ? passing.size : size, Math.max(align, 8));
    this.put(copy, arg);
    if (passing.kind === "whole") return [{ ll: passing.ll, text: this.load(passing.ll, copy) }];
    if (passing.kind === "pieces") return passing.pieces.map((piece) => ({ ll: piece.ll, text: this.load(piece.ll, this.at(copy, piece.offset)) }));
    const attributes = passing.kind === "stack" ? `byval([${size} x i8]) align ${Math.max(align, 8)} ` : "";
    return [{ ll: "ptr", attributes, text: copy.base }];
  }

  // The first word of a COM object leads to the table of its operations.
  private operation(object: string, slot: number): string {
    const table = this.load("ptr", { base: object, offset: 0, align: 8 });
    return this.load("ptr", { base: table, offset: 8 * slot, align: 8 });
  }

  // Generators.

  private coro(name: string, declaration: string): void {
    this.module.declare(`llvm.coro.${name}`, declaration);
  }

  // The frame. `%gen_slot` lies in it where whoever asks can find it, and `%gen_left` says that nobody will ask any more.
  private openGen(): void {
    this.module.hasGens = true;
    this.coro("id", "declare token @llvm.coro.id(i32, ptr, ptr, ptr)");
    this.coro("alloc", "declare i1 @llvm.coro.alloc(token)");
    this.coro("size", "declare i64 @llvm.coro.size.i64()");
    this.coro("align", "declare i64 @llvm.coro.align.i64()");
    this.coro("begin", "declare ptr @llvm.coro.begin(token, ptr)");
    this.coro("suspend", "declare i8 @llvm.coro.suspend(token, i1)");
    this.coro("free", "declare ptr @llvm.coro.free(token, ptr)");
    this.coro("end", "declare void @llvm.coro.end(ptr, i1, token)");
    this.allocas.push("  %gen_slot = alloca ptr, align 8", "  %gen_left = alloca i8, align 1");
    this.line("%gen_id = call token @llvm.coro.id(i32 8, ptr %gen_slot, ptr null, ptr null)");
    this.line("%gen_size = call i64 @llvm.coro.size.i64()");
    this.line("%gen_align = call i64 @llvm.coro.align.i64()");
    this.line("%gen_own = call i1 @llvm.coro.alloc(token %gen_id)");
    this.line("br i1 %gen_own, label %gen_new, label %gen_begin");
    this.startBlock("gen_new");
    this.line("%gen_made = call ptr @syn_alloc(i64 1, i64 %gen_size, i64 %gen_align)");
    this.line("br label %gen_begin");
    this.startBlock("gen_begin");
    this.line("%gen_memory = phi ptr [ null, %entry ], [ %gen_made, %gen_new ]");
    this.line("%gen = call ptr @llvm.coro.begin(token %gen_id, ptr %gen_memory)");
    this.line("store i8 0, ptr %gen_left, align 1");
  }

  // The result is a function value that goes on with the body and is released together with the frame.
  startGen(): string {
    const result: Address = { base: "%ret", offset: 0, align: 8 };
    this.closure(result, "@syn_gen_next", "%gen", "@syn_gen_drop");
    this.canCall(valueKey(partType(this.mono(this.signature.ret), 0, 0)), this.symbol);
    return this.pause();
  }

  giveOut(value: Operand): string {
    this.put({ base: this.temp("load ptr, ptr %gen_slot, align 8"), offset: 0, align: this.layout(this.typeOf(value)).align }, value);
    return this.pause();
  }

  // Waits until somebody asks for the next value or lets the generator go; the answer says whether it is the latter.
  private pause(): string {
    const [on, off, next] = [this.label(), this.label(), this.label()];
    this.leave();
    const why = this.temp("call i8 @llvm.coro.suspend(token none, i1 false)");
    this.line(`switch i8 ${why}, label %gen_off [i8 0, label %${on} i8 1, label %${off}]`);
    this.startBlock(off);
    this.line("store i8 1, ptr %gen_left, align 1");
    this.line(`br label %${next}`);
    this.startBlock(on);
    this.line(`br label %${next}`);
    this.startBlock(next);
    const isLeft = this.temp(`phi i1 [ true, %${off} ], [ false, %${on} ]`);
    this.enter();
    return isLeft;
  }

  private closeGen(): void {
    this.startBlock("gen_end");
    this.line("%gen_last = call i8 @llvm.coro.suspend(token none, i1 true)");
    this.line("switch i8 %gen_last, label %gen_off [i8 0, label %gen_lost i8 1, label %gen_free]");
    this.startBlock("gen_lost");
    this.line("unreachable");
    this.startBlock("gen_free");
    this.line("%gen_old = call ptr @llvm.coro.free(token %gen_id, ptr %gen)");
    this.line("%gen_none = icmp eq ptr %gen_old, null");
    this.line("br i1 %gen_none, label %gen_off, label %gen_give");
    this.startBlock("gen_give");
    this.line("call void @syn_free(ptr %gen_old, i64 1, i64 %gen_size, i64 %gen_align)");
    this.line("br label %gen_off");
    this.startBlock("gen_off");
    this.line("call void @llvm.coro.end(ptr %gen, i1 false, token none)");
    this.line("ret void");
  }

  // The body is over: a generator that is let go ends at once, and another one waits for that.
  private endGen(): void {
    this.leave();
    this.line(`br i1 ${this.temp(`trunc nuw i8 ${this.temp("load i8, ptr %gen_left, align 1")} to i1`)}, label %gen_free, label %gen_end`);
  }

  // The ends of blocks.

  private terminator(term: Term, isMain: boolean): void {
    this.goTo(term.span, term.kind === "goto" || term.kind === "ret");
    switch (term.kind) {
      case "goto":
        this.line(`br label %b${term.to}`);
        return;
      case "if":
        this.line(`br i1 ${this.value(term.cond)}, label %b${term.then}, label %b${term.else}`);
        return;
      case "switch": {
        const ll = this.scalar(this.typeOf(term.value));
        const cases = term.cases.map(({ value, to }) => `${ll} ${value}, label %b${to}`);
        this.line(`switch ${ll} ${this.value(term.value)}, label %b${term.else} [${cases.join(" ")}]`);
        return;
      }
      case "check": {
        const { cuts } = this.module;
        const by = { wait: !term.isTrap, trap: this.isLastSoft };
        if (this.hasTrapped) this.line(`br label %b${term.unwind}`);
        else if (!cuts || !this.lastCall || (!by.wait && !by.trap)) this.line(`br label %b${term.to}`);
        else this.line(cuts.check(this.lastCall, `b${term.to}`, `b${term.unwind}`, by));
        return;
      }
      case "unwound": {
        if (this.isGen) return this.endGen();
        if (this.isMeeting) return this.line("br label %end");
        this.leave();
        const type = returnType(this.layout(this.signature.ret));
        this.line(type === "void" ? "ret void" : `ret ${type} poison`);
        return;
      }
      case "trap":
        this.trap(term.reason, term.span);
        return;
      case "unreachable":
        this.line("unreachable");
        return;
      case "ret":
        if (this.isGen) this.endGen();
        else if (this.isMeeting) this.line("br label %end");
        else this.ret(term.span, isMain);
    }
  }

  private enter(): void {
    if (this.isTraced) this.line(`call void @syn_call_in(ptr %path, ptr ${this.module.callName(this.sir, this.symbol)})`);
    this.marked = undefined;
  }

  private leave(): void {
    if (this.isTraced) this.line("call void @syn_call_out(ptr %path)");
  }

  private ret(span: Span, isMain: boolean): void {
    this.leave();
    const layout = this.layout(this.signature.ret);
    const type = returnType(layout);
    if (type === "void") {
      this.line("ret void");
      return;
    }
    const from: Address = { base: "%l0", offset: 0, align: layout.align };
    const values = (layout.pieces ?? []).map((piece) => ({ ll: piece.ll, text: this.load(piece.ll, this.at(from, piece.offset)) }));
    const [first] = values;
    if (values.length === 1 && first) {
      // Unsigned: the negative codes are out as well.
      if (isMain) this.trapIf(this.temp(`icmp ugt i64 ${first.text}, 255`), "exit code out of range 0..255", span);
      this.line(`ret ${type} ${first.text}`);
      return;
    }
    let whole = "poison";
    values.forEach((value, at) => {
      whole = this.temp(`insertvalue ${type} ${whole}, ${value.ll} ${value.text}, ${at}`);
    });
    this.line(`ret ${type} ${whole}`);
  }
}

// The least and the greatest number whose product with this one still has 64 bits. Dividing cuts towards zero, so both are
// inside; only -1 would turn the least number into one that there is not.
function factorsOf(times: bigint): [bigint, bigint] {
  const [min, max] = [-(1n << 63n), (1n << 63n) - 1n];
  if (times === -1n) return [-max, max];
  return times > 0n ? [min / times, max / times] : [max / times, min / times];
}

function cutKey(callee: Callee): string | undefined {
  if (callee.kind === "symbol") return callee.signature.isForeign ? undefined : callee.symbol;
  return callee.kind === "virtual" ? callee.key : undefined;
}

// All values of one function type are taken for the same: any of them may be the one that is called.
const valueKey = (type: Type): string => `value ${type.key}`;

export function returnType({ size, pieces }: Layout): string {
  if (size === 0 || !pieces) return "void";
  const [only, other] = pieces;
  if (!only) return "void";
  return other ? `{ ${pieces.map((piece) => piece.ll).join(", ")} }` : only.ll;
}

function extension(type: Type): string {
  if (type.kind === "bool") return "zeroext ";
  return type.kind === "int" && type.bits < 32 ? (type.isSigned ? "signext " : "zeroext ") : "";
}

function sizeOf(ll: string): number {
  if (["ptr", "double", "<2 x float>"].includes(ll)) return 8;
  return ll === "float" ? 4 : Number(ll.slice(1)) / 8;
}

function asNumber(value: bigint | number, type: Type): bigint | number {
  return type.kind === "float" ? Number(value) : value;
}

export function constant(value: bigint | number | boolean, type: Type): string {
  if (type.kind !== "float") return String(value);
  // The exact bits: LLVM reads both widths as a double.
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, type.bits === 32 ? Math.fround(Number(value)) : Number(value));
  return `0x${bits.getBigUint64(0).toString(16).toUpperCase().padStart(16, "0")}`;
}
