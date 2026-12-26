import type { Span } from "../diag.ts";
import type { ArithOp, CompareOp } from "../parse/ast.ts";
import type { Fn } from "../sema/defs.ts";
import { intRange, isNumber, partType, showLimit, showType, substitute, substOf, unitType, type Limit, type Type, type TypeOf } from "../sema/types.ts";
import { resolveCall } from "../sir/resolve.ts";
import { nextOf, operandsOf, type Operand, type Place, type Rvalue, type SirFn, type SirStmt, type Term } from "../sir/sir.ts";
import { Code, type FnRef, type Kind, type OfMemory, type Plain } from "./code.ts";
import { findFlow, type Flow } from "./flow.ts";
import { pausing, writeIntrinsic } from "./intrinsics.ts";
import { globals, stackEnd, type WasmModule } from "./module.ts";

// One function of the middle form as WebAssembly. What is one number and is never pointed at lives in a variable of
// the machine; the rest lies in a frame of memory. A function with `yield` has its frame on the heap, and in it the
// place to go on from.

// A place in memory: a variable that holds an address, and how far from it.
export type Spot = { base: number; offset: number; isBrief?: boolean };
type Var = { kind: "value"; local: number } | { kind: "memory"; base: number; offset: number };

// At the beginning of the frame of a generator: the number of its body, where it goes on, where the next value goes,
// whether nobody will ask any more, how big the frame is, and the place that its traps name.
export const gen = { body: 0, state: 4, slot: 8, left: 12, size: 16, place: 20, vars: 32 };
export const genOver = -1;

const loads: Record<string, OfMemory> = { "8s": "i64.load8_s", "8u": "i64.load8_u", "16s": "i64.load16_s", "16u": "i64.load16_u", "32s": "i64.load32_s", "32u": "i64.load32_u" };
const stores: Record<number, OfMemory> = { 8: "i64.store8", 16: "i64.store16", 32: "i64.store32", 64: "i64.store" };
const bare = { "+": "i64.add", "-": "i64.sub", "*": "i64.mul" } as const;
const signs = { "==": "eq", "!=": "ne", "<": "lt", ">": "gt", "<=": "le", ">=": "ge" } as const;
const floatSigns = { "+": "add", "-": "sub", "*": "mul", "/": "div" } as const;
// Up to so many bytes are moved through variables: a call of the engine's own copying takes longer.
const mostWords = 48;

export class FnWriter {
  readonly code: Code;
  // The code of the function that has been written last: that of a generator only makes its frame.
  last: Code;
  private readonly subst: ReturnType<typeof substOf>;
  private readonly types: Type[];
  private readonly vars: (Var | undefined)[] = [];
  // Numbers wrap silently in the core of the library; only what speaks for its caller is checked there.
  private readonly isChecked: boolean;
  private readonly isTracked: boolean;
  private readonly isGen: boolean;
  private frame = -1;
  private frameSize = 0;
  private scratchUsed = 0;
  private placeLocal = -1;
  private flow: Flow | undefined;
  private readonly open: { what: "loop" | "block"; block: number; level: number }[] = [];
  // For a function that goes by numbers of its blocks: where each stands, the variable with the next one, the loop.
  private steps: { of: number[]; next: number; level: number; at: number } | undefined;

  constructor(
    readonly module: WasmModule,
    private readonly sir: SirFn,
    typeArgs: Type[],
    readonly self: FnRef,
  ) {
    this.subst = substOf(sir.typeParams, typeArgs);
    this.types = sir.locals.map((local) => this.mono(local.type));
    this.isTracked = sir.fn?.markers.has("track") ?? false;
    this.isChecked = this.isTracked || !sir.module.path.startsWith("std/core/");
    this.isGen = sir.fn?.isGen ?? false;
    this.code = new Code(this.isGen ? ["i32"] : self.params);
    this.last = this.code;
  }

  mono(type: Type): Type {
    return substitute(type, this.subst);
  }

  typeOf(op: Operand): Type {
    return this.mono(op.type);
  }

  sizeOf(type: Type): number {
    return this.module.layouts.of(type).size;
  }

  // The function as a whole.

  write(): Uint8Array {
    if (this.isGen) return this.writeGen();
    const { code } = this;
    this.frame = code.local("i32");
    this.placeVars();
    this.body();
    const start = new Code(code.params);
    start.getGlobal(globals.stack).set(this.frame);
    if (this.frameSize > 0) {
      start.get(this.frame).i32(this.frameSize).op("i32.add").setGlobal(globals.stack);
      start.getGlobal(globals.stack).i32(stackEnd).op("i32.gt_u").open("if").call(this.module.helper("overflow")).op("unreachable", "end");
    }
    for (const move of this.arrivals) move(start);
    return code.finish(start);
  }

  // What of the arguments goes into the frame.
  private readonly arrivals: ((start: Code) => void)[] = [];

  private placeVars(): void {
    const { sir, module } = this;
    const pointed = findPointed(sir);
    let param = 0;
    const [result] = this.types;
    if (result && this.sizeOf(result) > 0 && !module.kindOf(result)) this.vars[0] = { kind: "memory", base: param++, offset: 0 };
    for (let id = 1; id <= sir.paramCount; id++) {
      const type = this.types[id];
      if (!type || this.sizeOf(type) === 0) continue;
      const kind = module.kindOf(type);
      const from = param++;
      if (!kind) this.vars[id] = { kind: "memory", base: from, offset: 0 };
      else if (!pointed.has(id)) this.vars[id] = { kind: "value", local: from };
      else {
        const offset = this.room(type);
        this.vars[id] = { kind: "memory", base: this.frame, offset };
        this.arrivals.push((start) => {
          start.get(this.frame).get(from);
          store(module, start, type, offset);
        });
      }
    }
    if (this.isTracked) this.placeLocal = param;
    this.types.forEach((type, id) => {
      if (this.vars[id] || this.sizeOf(type) === 0) return;
      const kind = module.kindOf(type);
      if (kind && !pointed.has(id)) this.vars[id] = { kind: "value", local: this.code.local(kind) };
      else this.vars[id] = { kind: "memory", base: this.frame, offset: this.room(type) };
    });
  }

  private room(type: Type): number {
    const { size, align } = this.module.layouts.of(type);
    const offset = Math.ceil(this.frameSize / align) * align;
    this.frameSize = offset + Math.ceil(size / 8) * 8;
    return offset;
  }

  // Memory for a value on its way into a call. It is free again after the statement.
  private scratch(size: number): Spot {
    const from = Math.ceil(this.scratchUsed / 16) * 16;
    this.scratchUsed = from + size;
    this.mostScratch = Math.max(this.mostScratch, this.scratchUsed);
    return { base: this.frame, offset: this.scratchStart + from };
  }
  private scratchStart = 0;
  private mostScratch = 0;

  private body(): void {
    const { sir } = this;
    this.frameSize = Math.ceil(this.frameSize / 16) * 16;
    this.scratchStart = this.frameSize;
    const terms = sir.blocks.map((block) => this.settled(block));
    this.terms = terms;
    const next = terms.map((term) => (term.kind === "check" && !this.canLeave(term) ? [term.to] : term.kind === "trap" ? [] : nextOf(term)));
    this.flow = this.isGen ? undefined : findFlow(next);
    if (this.flow) this.tree(0);
    else this.byNumbers();
    this.code.op("unreachable");
    this.frameSize = Math.ceil((this.scratchStart + this.mostScratch) / 16) * 16;
  }

  private terms: Term[] = [];

  private canLeave(term: Term): boolean {
    return this.module.program.canQuit && !(term.kind === "check" && term.isTrap);
  }

  // `if _has_tasks` and the like are decided here, so that what is not needed does not get into the program.
  private settled({ stmts, term }: SirFn["blocks"][number]): Term {
    if (term.kind !== "if" || !("place" in term.cond) || term.cond.place.proj.length > 0) return term;
    const { local } = term.cond.place;
    const last = stmts.findLast((stmt) => "dest" in stmt && stmt.dest.local === local);
    if (last?.kind !== "call" || last.dest.proj.length > 0) return term;
    const found = resolveCall(this.module.program, last.fn, last.typeArgs.map((type) => this.mono(type)));
    const known = found.kind === "intrinsic" ? this.module.knownFlag(found.name, this.mono(last.typeArgs[0] ?? unitType)) : undefined;
    return known === undefined ? term : { kind: "goto", to: known ? term.then : term.else, span: term.span };
  }

  // Generators.

  private writeGen(): Uint8Array {
    const { code, module, sir } = this;
    this.frame = 0;
    this.frameSize = gen.vars;
    this.placeLocal = this.isTracked ? code.local("i32") : -1;
    this.types.forEach((type, id) => {
      if (this.sizeOf(type) > 0 && id > 0) this.vars[id] = { kind: "memory", base: 0, offset: this.room(type) };
    });
    this.body();
    const start = new Code(code.params);
    start.get(0).memory("i32.load", gen.state).i32(genOver).op("i32.eq").open("if").op("return", "end");
    if (this.isTracked) start.get(0).memory("i32.load", gen.place).set(this.placeLocal);
    const body = module.add({ name: `${sir.name}.body`, params: ["i32"], results: [], index: 0 }, code.finish(start), code);
    // The function itself makes the frame, fills it and goes to the first pause.
    const maker = new Code(this.self.params);
    const frame = maker.local("i32");
    maker.i32(this.frameSize).i32(16).call(module.helper("alloc")).set(frame);
    const slot = module.slotOf(body);
    const word = (at: number, put: () => void): void => {
      maker.get(frame);
      put();
      maker.memory("i32.store", at);
    };
    word(gen.body, () => maker.i32(slot));
    word(gen.state, () => maker.i32(0));
    word(gen.left, () => maker.i32(0));
    word(gen.size, () => maker.i32(this.frameSize));
    let param = 1;
    for (let id = 1; id <= sir.paramCount; id++) {
      const [type, to] = [this.types[id], this.vars[id]];
      if (!type || to?.kind !== "memory") continue;
      maker.get(frame);
      if (module.kindOf(type)) {
        maker.get(param++);
        store(module, maker, type, to.offset);
      } else maker.i32(to.offset).op("i32.add").get(param++).i32(this.sizeOf(type)).copyMemory();
    }
    word(gen.place, () => (this.isTracked ? maker.get(param) : maker.i32(0)));
    maker.get(frame).call(body);
    for (const [offset, put] of [
      [0, () => maker.i32(slot)],
      [8, () => maker.get(frame)],
      [16, () => maker.i32(module.slotOf(module.helper("dropGen")))],
    ] as const) {
      maker.get(0);
      put();
      maker.op("i64.extend_i32_u").memory("i64.store", offset);
    }
    this.last = maker;
    return maker.finish();
  }

  // The function gives the word back here and goes on from the same place when it is called next.
  pause(dest: Place, value?: Operand): void {
    const { code, steps } = this;
    if (!steps) throw new Error("wasm: a pause outside of a generator");
    if (value) {
      const to = code.local("i32");
      code.get(0).memory("i32.load", gen.slot).set(to);
      this.put({ base: to, offset: 0 }, value);
      code.release("i32", to);
    }
    code.get(0).i32(++steps.at).memory("i32.store", gen.state).op("return", "end");
    this.give(dest, () => code.get(0).memory("i32.load", gen.left));
  }

  // Blocks one after another, chosen by a number: for generators and for loops that have several beginnings.
  private byNumbers(): void {
    const { code, sir } = this;
    let count = 0;
    const of = sir.blocks.map(({ stmts }) => {
      const at = count;
      count += 1 + (this.isGen ? stmts.filter((stmt) => stmt.kind === "call" && pausing.has(stmt.fn.intrinsic ?? "")).length : 0);
      return at;
    });
    const next = code.local("i32");
    if (this.isGen) code.get(0).memory("i32.load", gen.state).set(next);
    code.open("loop");
    this.steps = { of, next, level: code.depth, at: 0 };
    const levels: number[] = [];
    for (let at = count - 1; at >= 0; at--) {
      code.open("block");
      levels[at] = code.depth;
    }
    code.get(next).branchTable(levels.slice(0, -1), levels.at(-1) ?? 0).op("end");
    sir.blocks.forEach((_, block) => {
      if (this.steps) this.steps.at = of[block] ?? 0;
      this.block(block);
      // The end of the block that the next one stands behind.
      if (block < sir.blocks.length - 1) code.op("end");
    });
    code.op("end");
  }

  // Blocks inside of blocks.

  // Writes the block and all that stands behind it. Nothing falls through its end.
  private tree(first: number): void {
    const { code, flow } = this;
    if (!flow) return;
    const outside = this.open.length;
    const level = code.depth;
    const pending: number[] = [];
    for (let block: number | undefined = first; block !== undefined; ) {
      if (flow.isLoop[block]) this.enter("loop", block);
      const after: number[] = flow.after[block] ?? [];
      for (const one of after.toReversed()) {
        this.enter("block", one);
        pending.push(one);
      }
      block = this.block(block);
      if (block !== undefined) continue;
      // The way is over: what stands behind the nearest open block is next.
      block = pending.pop();
      while (block !== undefined && this.open.length > outside) {
        const { what } = this.open.pop() ?? {};
        code.op("end");
        if (what === "block") break;
      }
    }
    while (this.open.length > outside) this.open.pop();
    while (code.depth > level) code.op("end");
  }

  private enter(what: "loop" | "block", block: number): void {
    this.code.open(what);
    this.open.push({ what, block, level: this.code.depth });
  }

  // Goes to a block: a jump, or the block itself if nobody else leads there. The latter is given back to be written next
  // when nothing stands after this way.
  private goTo(from: number, to: number, isLast: boolean): number | undefined {
    const { code, flow, steps } = this;
    if (steps) {
      code.i32(steps.of[to] ?? 0).set(steps.next).branch(steps.level);
      return undefined;
    }
    if (!flow) throw new Error("wasm: a function without an order");
    const isBack = (flow.order[to] ?? 0) <= (flow.order[from] ?? 0);
    if (!isBack && !flow.isMeeting[to]) {
      if (isLast) return to;
      this.tree(to);
      return undefined;
    }
    const target = this.open.findLast((one) => one.block === to && one.what === (isBack ? "loop" : "block"));
    if (!target) throw new Error("wasm: a jump to nowhere");
    code.branch(target.level);
    return undefined;
  }

  private block(number: number): number | undefined {
    const block = this.sir.blocks[number];
    const term = this.terms[number];
    if (!block || !term) throw new Error("wasm: no such block");
    for (const stmt of block.stmts) {
      this.scratchUsed = 0;
      this.statement(stmt);
    }
    this.scratchUsed = 0;
    return this.terminator(term, number);
  }

  private terminator(term: Term, from: number): number | undefined {
    const { code, module } = this;
    switch (term.kind) {
      case "goto":
        return this.goTo(from, term.to, true);
      case "check":
        if (this.canLeave(term)) {
          code.getGlobal(globals.cut).open("if");
          this.goTo(from, term.unwind, false);
          code.op("end");
        }
        return this.goTo(from, term.to, true);
      case "if":
        this.value(term.cond);
        code.open("if");
        this.goTo(from, term.then, false);
        code.op("end");
        return this.goTo(from, term.else, true);
      case "switch":
        return this.choose(term, from);
      case "ret": {
        const [type] = this.types;
        const kind = type && !this.isGen ? module.kindOf(type) : undefined;
        if (kind && type) this.loadPlace({ local: 0, proj: [], type }, type);
        this.leave();
        return undefined;
      }
      case "unwound":
        // Nobody looks at the result.
        for (const kind of this.isGen ? [] : this.self.results) zero(code, kind);
        this.leave();
        return undefined;
      case "trap":
        this.halt(term.reason, term.span);
        return undefined;
      case "unreachable":
        code.op("unreachable");
        return undefined;
    }
  }

  private leave(): void {
    const { code } = this;
    if (this.isGen) code.get(0).i32(genOver).memory("i32.store", gen.state);
    else code.get(this.frame).setGlobal(globals.stack);
    code.op("return");
  }

  private choose({ value, cases, else: other }: Extract<Term, { kind: "switch" }>, from: number): number | undefined {
    const { code } = this;
    const kind = this.module.kindOf(this.typeOf(value)) ?? "i32";
    const least = cases.reduce((a, b) => (b.value < a ? b.value : a), cases[0]?.value ?? 0n);
    const most = cases.reduce((a, b) => (b.value > a ? b.value : a), cases[0]?.value ?? 0n);
    this.value(value);
    if (cases.length < 4 || most - least > BigInt(cases.length * 4)) {
      const got = code.local(kind);
      code.set(got);
      for (const one of cases) {
        code.get(got);
        if (kind === "i64") code.i64(one.value).op("i64.eq");
        else code.i32(Number(one.value)).op("i32.eq");
        code.open("if");
        this.goTo(from, one.to, false);
        code.op("end");
      }
      code.release(kind, got);
      return this.goTo(from, other, true);
    }
    // A table: every way out stands behind a block of its own.
    const ways = [...new Set([...cases.map((one) => one.to), other])];
    const got = code.local("i32");
    if (kind === "i64") {
      // What does not fit the table does not fit 32 bits either, so it is cut only after it has been compared.
      const wide = code.local("i64");
      code.i64(least).op("i64.sub").tee(wide).op("i32.wrap_i64").i32(-1).get(wide).i64(most - least).op("i64.le_u", "select").set(got);
      code.release("i64", wide);
    } else code.i32(Number(least)).op("i32.sub").set(got);
    const levels = new Map<number, number>();
    for (const way of ways.toReversed()) levels.set(way, code.open("block").depth);
    const table = Array.from({ length: Number(most - least) + 1 }, (_, at) => cases.find((one) => one.value === least + BigInt(at))?.to ?? other);
    code.get(got).branchTable(table.map((way) => levels.get(way) ?? 0), levels.get(other) ?? 0);
    code.release("i32", got);
    for (const way of ways.slice(0, -1)) {
      code.op("end");
      this.goTo(from, way, false);
    }
    code.op("end");
    return this.goTo(from, ways.at(-1) ?? other, true);
  }

  // Places.

  // What takes no room is nowhere, but its address may be asked for.
  private varOf(place: Place): Var {
    return this.vars[place.local] ?? { kind: "memory", base: this.frame, offset: 0 };
  }

  // The variable that the whole value lives in, if it does not lie in memory.
  private ownLocal(place: Place): number | undefined {
    const found = this.varOf(place);
    return found.kind === "value" && place.proj.length === 0 ? found.local : undefined;
  }

  // Puts an address on the stack; what is given back is still to be added to it.
  address(place: Place): number {
    const { code, module } = this;
    const from = this.varOf(place);
    let type = this.types[place.local] ?? unitType;
    let offset = 0;
    let isLoaded = false;
    if (from.kind === "memory") {
      code.get(from.base);
      offset = from.offset;
    } else {
      code.get(from.local);
      isLoaded = true;
    }
    for (const step of place.proj) {
      if (step.kind === "field") {
        offset += module.layouts.offsetOf(type, step.variant, step.index);
        type = partType(type, step.variant, step.index);
        continue;
      }
      const inner = this.mono(step.type);
      if (step.kind === "deref") {
        if (isLoaded) offset = 0;
        else {
          code.memory("i32.load", offset);
          offset = 0;
        }
        // The counter of the owners lies beside a shared value.
        if (type.kind === "adt" && type.def.lang === "shared") {
          const data = partType(type, 0, 0);
          if (data.kind === "ptr") offset = module.layouts.offsetOf(data.to, 0, 1);
        }
      } else {
        const size = this.sizeOf(inner);
        if (step.index.kind === "const") offset += size * Number(step.index.value);
        else {
          this.value(step.index);
          code.op("i32.wrap_i64");
          if (size !== 1) code.i32(size).op("i32.mul");
          code.op("i32.add");
        }
      }
      isLoaded = false;
      type = inner;
    }
    return offset;
  }

  pointer(place: Place): void {
    const offset = this.address(place);
    if (offset !== 0) this.code.i32(offset).op("i32.add");
  }

  // The same place several times: its address is found once. `letGo` gives the variable back.
  hold(place: Place): Spot {
    const from = this.varOf(place);
    if (from.kind === "memory" && place.proj.every((step) => step.kind === "field")) {
      let type = this.types[place.local] ?? unitType;
      let { offset } = from;
      for (const step of place.proj) {
        if (step.kind !== "field") continue;
        offset += this.module.layouts.offsetOf(type, step.variant, step.index);
        type = partType(type, step.variant, step.index);
      }
      return { base: from.base, offset };
    }
    const offset = this.address(place);
    const base = this.code.local("i32");
    this.code.set(base);
    return { base, offset, isBrief: true };
  }

  letGo(...spots: Spot[]): void {
    for (const { base, isBrief } of spots) if (isBrief) this.code.release("i32", base);
  }

  private loadPlace(place: Place, type: Type): void {
    const own = this.ownLocal(place);
    if (own !== undefined) this.code.get(own);
    else load(this.module, this.code, type, this.address(place));
  }

  // Values.

  value(op: Operand): void {
    const { code, module } = this;
    const type = this.typeOf(op);
    switch (op.kind) {
      case "const":
        this.constant(op.value, type);
        return;
      case "strRef":
        code.i32(module.image.str(op.text));
        return;
      case "static":
        code.i32(module.image.static(op.data));
        return;
      case "copy":
      case "move":
      case "peek":
        this.loadPlace(op.place, type);
        return;
      default:
        throw new Error(`wasm: ${showType(type)} is not one number`);
    }
  }

  constant(value: bigint | number | boolean, type: Type): void {
    if (type.kind === "int") this.code.i64(BigInt(value));
    else if (type.kind === "float") this.code.float(Number(value), type.bits === 32 ? 32 : 64);
    else this.code.i32(Number(value));
  }

  holdOperand(op: Operand): Spot {
    if (op.kind === "copy" || op.kind === "move" || op.kind === "peek") return this.hold(op.place);
    if (op.kind !== "str") throw new Error("wasm: a value without a place");
    const base = this.code.local("i32");
    this.code.i32(this.module.image.str(op.text)).set(base);
    return { base, offset: 0, isBrief: true };
  }

  // Puts the answer where the variable is.
  give(dest: Place, compute: () => void): void {
    const type = this.mono(dest.type);
    if (!this.module.kindOf(type)) throw new Error(`wasm: ${showType(type)} is not one number`);
    const own = this.ownLocal(dest);
    if (own !== undefined) {
      compute();
      this.code.set(own);
      return;
    }
    const offset = this.address(dest);
    compute();
    store(this.module, this.code, type, offset);
  }

  put(to: Spot, op: Operand): void {
    const type = this.typeOf(op);
    const size = this.sizeOf(type);
    if (size === 0) return;
    if (this.module.kindOf(type)) {
      this.code.get(to.base);
      this.value(op);
      store(this.module, this.code, type, to.offset);
      return;
    }
    const from = this.holdOperand(op);
    this.copy(to, from, size);
    this.letGo(from);
  }

  copy(to: Spot, from: Spot, size: number): void {
    const { code } = this;
    if (size === 0 || (to.base === from.base && to.offset === from.offset)) return;
    if (size > mostWords) {
      for (const { base, offset } of [to, from]) {
        code.get(base);
        if (offset !== 0) code.i32(offset).op("i32.add");
      }
      code.i32(size).copyMemory();
      return;
    }
    const parts = partsOf(size);
    // All is taken first: the two may lie across each other.
    const taken = parts.map(({ at, load: name }) => {
      const one = code.local("i64");
      code.get(from.base).memory(name, from.offset + at).set(one);
      return one;
    });
    parts.forEach(({ at, store: name }, index) => code.get(to.base).get(taken[index] ?? 0).memory(name, to.offset + at));
    code.release("i64", ...taken);
  }

  // Statements.

  private statement(stmt: SirStmt): void {
    const { code } = this;
    switch (stmt.kind) {
      case "assign":
        this.assign(stmt.dest, stmt.value, stmt.span);
        return;
      case "call":
        this.whole(stmt.isWhole, () => this.call(stmt.fn, stmt.typeArgs.map((type) => this.mono(type)), stmt.args, stmt.dest, stmt.span));
        return;
      case "invoke":
        this.whole(stmt.isWhole, () => this.invoke(stmt.callee, stmt.args, stmt.dest));
        return;
      case "drop": {
        const type = this.mono(stmt.place.type);
        if (!this.module.program.solver.needsDrop(type)) return;
        if (stmt.flag !== undefined) {
          const flag = this.types[stmt.flag] ?? unitType;
          this.loadPlace({ local: stmt.flag, proj: [], type: flag }, flag);
          code.open("if");
        }
        this.whole(true, () => {
          const at = this.hold(stmt.place);
          this.release(at, type);
          this.letGo(at);
        });
        if (stmt.flag !== undefined) code.op("end");
        return;
      }
      case "unwinding":
        if (!this.module.program.canQuit) return;
        code.i32(stmt.isOver ? 1 : 0).setGlobal(globals.cut);
        this.shield(stmt.isOver ? -1 : 1);
        return;
      default:
    }
  }

  // `exit` inside of such a call ends the program at once.
  private whole(isWhole: boolean | undefined, run: () => void): void {
    const isShielded = isWhole && this.module.program.canQuit;
    if (isShielded) this.shield(1);
    run();
    if (isShielded) this.shield(-1);
  }

  private shield(by: number): void {
    this.code.getGlobal(globals.shields).i32(by).op("i32.add").setGlobal(globals.shields);
  }

  release({ base, offset }: Spot, type: Type): void {
    const { code, module } = this;
    if (!module.program.solver.needsDrop(type)) return;
    const pointer = (): void => {
      code.get(base);
      if (offset !== 0) code.i32(offset).op("i32.add");
    };
    if (type.kind === "fn") {
      code.get(base).memory("i32.load", offset + 16).open("if");
      code.get(base).memory("i32.load", offset + 8).get(base).memory("i32.load", offset + 16);
      code.callBy(module.typeOf(["i32"], [])).op("end");
    } else if (type.kind === "dyn") {
      code.get(base).memory("i32.load", offset).get(base).memory("i32.load", offset + 8).memory("i32.load", 0);
      code.callBy(module.typeOf(["i32"], []));
    } else {
      pointer();
      code.call(module.glue("drop", type));
    }
  }

  private assign(dest: Place, value: Rvalue, span: Span): void {
    const { module, code } = this;
    const type = this.mono(dest.type);
    if (this.sizeOf(type) === 0) return;
    if (module.kindOf(type)) {
      this.give(dest, () => this.compute(value, type, span));
      return;
    }
    const to = this.hold(dest);
    switch (value.kind) {
      case "use":
        this.put(to, value.arg);
        break;
      case "make":
        this.make(to, type, value.variant, value.fields);
        break;
      case "fnValue": {
        if (type.kind !== "fn") throw new Error("wasm: not a function type");
        const slot = module.slotOf(module.shim(value.fn, value.typeArgs.map((arg) => this.mono(arg)), type, span));
        this.closure(to, () => code.i32(slot), () => code.i32(0), () => code.i32(0));
        break;
      }
      case "closure":
        this.closureOf(to, value.body, value.env);
        break;
      case "dyn": {
        if (type.kind !== "dyn") throw new Error("wasm: not a dyn");
        const box = this.box(value.arg);
        this.word(to, 0, () => code.get(box));
        this.word(to, 8, () => code.i32(module.table(this.typeOf(value.arg), type)));
        code.release("i32", box);
        break;
      }
      default:
        throw new Error(`wasm: ${value.kind} is not a whole value`);
    }
    this.letGo(to);
  }

  // An address takes eight bytes in memory, as everywhere.
  private word(to: Spot, at: number, put: () => void): void {
    this.code.get(to.base);
    put();
    this.code.op("i64.extend_i32_u").memory("i64.store", to.offset + at);
  }

  private closure(to: Spot, slot: () => void, env: () => void, release: () => void): void {
    this.word(to, 0, slot);
    this.word(to, 8, env);
    this.word(to, 16, release);
  }

  private closureOf(to: Spot, body: SirFn, env: Operand): void {
    const { code, module } = this;
    const slot = module.slotOf(module.instance(body, [...this.subst.values()]));
    const type = this.typeOf(env);
    if (type.kind === "ref" || this.sizeOf(type) === 0) {
      this.closure(to, () => code.i32(slot), () => (type.kind === "ref" ? this.value(env) : code.i32(0)), () => code.i32(0));
      return;
    }
    const box = this.box(env);
    this.closure(to, () => code.i32(slot), () => code.get(box), () => code.i32(module.slotOf(module.glue("release", type))));
    code.release("i32", box);
  }

  // Moves a value to the heap.
  private box(op: Operand): number {
    const { size, align } = this.module.layouts.of(this.typeOf(op));
    const at = this.code.local("i32");
    this.code.i32(size).i32(align).call(this.module.helper("alloc")).set(at);
    this.put({ base: at, offset: 0 }, op);
    return at;
  }

  private make(to: Spot, type: Type, variant: number, fields: Operand[]): void {
    const { code, module } = this;
    const { tag } = module.layouts.of(type);
    fields.forEach((field, at) => this.put({ base: to.base, offset: to.offset + module.layouts.offsetOf(type, variant, at) }, field));
    if (type.kind !== "adt" || type.def.kind !== "enum") return;
    if (tag.kind === "niche" && variant === tag.empty) this.word(to, tag.offset, () => code.i32(0));
    if (tag.kind === "number") code.get(to.base).i32(variant).memory(tagStore(tag.ll), to.offset + tag.offset);
  }

  private tag(place: Place): void {
    const { code } = this;
    const type = this.mono(place.type);
    const { tag, size } = this.module.layouts.of(type);
    if (tag.kind === "none" || size === 0) {
      code.i32(0);
      return;
    }
    if (this.module.kindOf(type)) {
      this.loadPlace(place, type);
      return;
    }
    const offset = this.address(place) + tag.offset;
    if (tag.kind === "number") code.memory(tagLoad(tag.ll), offset);
    else {
      code.memory("i32.load", offset).op("i32.eqz");
      if (tag.empty === 0) code.op("i32.eqz");
    }
  }

  private compute(value: Rvalue, type: Type, span: Span): void {
    const { code } = this;
    switch (value.kind) {
      case "use":
        this.value(value.arg);
        return;
      case "ref":
        this.pointer(value.place);
        return;
      case "make":
        code.i32(value.variant);
        return;
      case "tag":
        this.tag(value.place);
        if (type.kind === "int") code.op("i64.extend_i32_u");
        return;
      case "not":
        this.value(value.arg);
        code.op("i32.eqz");
        return;
      case "negate":
        if (type.kind === "float") {
          this.value(value.arg);
          code.op(type.bits === 32 ? "f32.neg" : "f64.neg");
        } else this.math("-", { kind: "const", value: 0n, type }, value.arg, type, false, span);
        return;
      case "math":
        this.math(value.op, value.left, value.right, type, value.isProved, span);
        return;
      case "compare":
        this.compareOperands(value.op, value.left, value.right);
        return;
      case "convert":
        this.value(value.arg);
        this.convert(this.typeOf(value.arg), type);
        return;
      case "limit":
        this.value(value.arg);
        this.limit(type, value.limit, span);
        return;
      default:
        throw new Error(`wasm: ${value.kind} is not one number`);
    }
  }

  // Numbers.

  private compareOperands(op: CompareOp, left: Operand, right: Operand): void {
    const type = this.typeOf(left);
    if (this.sizeOf(type) === 0) {
      this.code.i32(op === "==" ? 1 : 0);
      return;
    }
    this.value(left);
    this.value(right);
    this.compare(op, type);
  }

  // Of the two numbers on the stack.
  compare(op: CompareOp, type: Type): void {
    const kind = this.module.kindOf(type) ?? "i32";
    const isEquality = op === "==" || op === "!=";
    const sign = isEquality || kind.startsWith("f") ? "" : type.kind === "int" && type.isSigned ? "_s" : "_u";
    this.code.op(`${kind}.${signs[op]}${sign}` as Plain);
  }

  private math(op: ArithOp, left: Operand, right: Operand, type: Type, isProved: boolean, span: Span): void {
    const { code, module } = this;
    this.value(left);
    if (type.kind === "float") {
      const kind = type.bits === 32 ? "f32" : "f64";
      if (op !== "%") {
        this.value(right);
        code.op(`${kind}.${floatSigns[op]}`);
        return;
      }
      if (type.bits === 32) code.op("f64.promote_f32");
      this.value(right);
      if (type.bits === 32) code.op("f64.promote_f32");
      code.call(module.host("rest", ["f64", "f64"], ["f64"]));
      if (type.bits === 32) code.op("f32.demote_f64");
      return;
    }
    if (type.kind !== "int") throw new Error(`wasm: arithmetic with ${showType(type)}`);
    this.value(right);
    const sign = type.isSigned ? "s" : "u";
    if (op === "/" || op === "%") {
      if (this.isChecked) this.checkDivision(type, right.kind === "const" ? BigInt(right.value) : undefined, span);
      code.op(`i64.${op === "/" ? "div" : "rem"}_${sign}`);
      return;
    }
    if (isProved || !this.isChecked) {
      code.op(bare[op]);
      if (!isProved) this.wrapTo(type);
      return;
    }
    if (type.bits < 64) {
      const made = code.local("i64");
      code.op(bare[op]).tee(made);
      this.outside(type);
      this.haltIf("integer overflow", span);
      code.get(made);
      code.release("i64", made);
      return;
    }
    this.checked(op, type, right.kind === "const" ? BigInt(right.value) : undefined, span);
  }

  // 64 bits: whether it has fitted is seen by the signs.
  private checked(op: "+" | "-" | "*", type: TypeOf<"int">, known: bigint | undefined, span: Span): void {
    const { code } = this;
    const [a, b, made] = [code.local("i64"), code.local("i64"), code.local("i64")];
    code.set(b).set(a);
    if (op === "*") code.get(a).get(b).call(this.module.helper(type.isSigned ? "mulOver" : "mulOverU"));
    code.get(a).get(b).op(bare[op]);
    if (op === "*") {
      code.set(made);
      this.haltIf("integer overflow", span);
      code.get(made);
    } else {
      code.set(made);
      this.over(op, type, a, b, made, known);
      this.haltIf("integer overflow", span);
      code.get(made);
    }
    code.release("i64", a, b, made);
  }

  // Whether the sum or the difference of two numbers of 64 bits is wrong.
  over(op: "+" | "-", type: TypeOf<"int">, a: number, b: number, made: number, known?: bigint): void {
    const { code } = this;
    if (!type.isSigned) {
      if (op === "+") code.get(made).get(a).op("i64.lt_u");
      else code.get(a).get(b).op("i64.lt_u");
    } else if (known !== undefined) {
      const isUp = op === "+" ? known >= 0n : known < 0n;
      code.get(made).get(a).op(isUp ? "i64.lt_s" : "i64.gt_s");
    } else {
      code.get(a).get(op === "+" ? made : b).op("i64.xor");
      if (op === "+") code.get(b).get(made).op("i64.xor");
      else code.get(a).get(made).op("i64.xor");
      code.op("i64.and").i64(0n).op("i64.lt_s");
    }
  }

  private checkDivision(type: TypeOf<"int">, known: bigint | undefined, span: Span): void {
    const { code } = this;
    if (known !== undefined && known !== 0n && known !== -1n) return;
    const [a, b] = [code.local("i64"), code.local("i64")];
    code.set(b).set(a);
    if (known === undefined || known === 0n) {
      code.get(b).op("i64.eqz");
      this.haltIf("division by zero", span);
    }
    if (type.isSigned) {
      code.get(a).i64(intRange(type).min).op("i64.eq").get(b).i64(-1n).op("i64.eq", "i32.and");
      this.haltIf("integer overflow", span);
    }
    code.get(a).get(b);
    code.release("i64", a, b);
  }

  // Whether the number on the stack, of up to 64 bits, is no longer of its type.
  outside(type: TypeOf<"int">): void {
    const { code } = this;
    if (!type.isSigned) {
      code.i64(intRange(type).max).op("i64.gt_u");
      return;
    }
    const got = code.local("i64");
    code.tee(got).op(extend(type.bits)).get(got).op("i64.ne");
    code.release("i64", got);
  }

  wrapTo(type: TypeOf<"int">): void {
    if (type.bits === 64) return;
    if (type.isSigned) this.code.op(extend(type.bits));
    else this.code.i64(intRange(type).max).op("i64.and");
  }

  // Between numbers of any kinds: too long ones are cut, too big fractional ones become the nearest whole.
  convert(from: Type, to: Type): void {
    const { code } = this;
    if (from.kind === "bool" && to.kind === "int") {
      code.op("i64.extend_i32_u");
      return;
    }
    if (!isNumber(from) || !isNumber(to)) throw new Error(`wasm: ${showType(from)} does not convert to ${showType(to)}`);
    if (from.kind === "int" && to.kind === "int") {
      this.wrapTo(to);
      return;
    }
    if (from.kind === "int") {
      code.op(`${to.bits === 32 ? "f32" : "f64"}.convert_i64_${from.isSigned ? "s" : "u"}`);
      return;
    }
    if (to.kind === "float") {
      if (from.bits !== to.bits) code.op(to.bits === 32 ? "f32.demote_f64" : "f64.promote_f32");
      return;
    }
    const isWide = to.bits === 64;
    code.truncate(from.bits === 32 ? 32 : 64, to.isSigned || !isWide);
    if (isWide) return;
    const { min, max } = intRange(to);
    this.clampTo(min, max);
  }

  // Signed numbers of 64 bits.
  clampTo(min: bigint, max: bigint): void {
    const { code } = this;
    const got = code.local("i64");
    for (const [border, isInside] of [[min, "i64.ge_s"], [max, "i64.le_s"]] as const) {
      code.tee(got).i64(border).get(got).i64(border).op(isInside, "select");
    }
    code.release("i64", got);
  }

  private limit(type: Type, limit: Limit, span: Span): void {
    const { code } = this;
    const kind = this.module.kindOf(type) ?? "i64";
    const { min, max, mode } = limit;
    const got = code.local(kind);
    code.set(got);
    if (mode === "wrap" && typeof min === "bigint" && typeof max === "bigint" && type.kind === "int") {
      this.goRound(type, got, min, max);
      code.release(kind, got);
      return;
    }
    const borders = [[min, ">="], [max, "<="]] as const;
    if (mode === "clamp") {
      for (const [border, isInside] of borders) {
        if (border === undefined) continue;
        // A NaN becomes the border.
        code.get(got);
        this.constant(border, type);
        code.get(got);
        this.constant(border, type);
        this.compare(isInside, type);
        code.op("select").set(got);
      }
      code.get(got);
      code.release(kind, got);
      return;
    }
    for (const [border, isInside] of borders) {
      if (border === undefined) continue;
      code.get(got);
      this.constant(border, type);
      this.compare(isInside, type);
      code.op("i32.eqz");
      this.haltIf(`value out of ${showLimit(limit)}`, span);
    }
    code.get(got);
    code.release(kind, got);
  }

  // One more than the greatest is the least again. Distances from the least value are taken without a sign.
  private goRound(type: TypeOf<"int">, got: number, min: bigint, max: bigint): void {
    const { code } = this;
    const size = max - min + 1n;
    if (size === 1n << 64n) {
      code.get(got);
      return;
    }
    code.get(got).i64(min).op("i64.sub").i64(size).op("i64.rem_u");
    code.i64(size - 1n).i64(min).get(got).op("i64.sub").i64(1n).op("i64.sub").i64(size).op("i64.rem_u", "i64.sub");
    code.get(got).i64(min).op(type.isSigned ? "i64.ge_s" : "i64.ge_u", "select").i64(min).op("i64.add");
  }

  // Traps.

  // The place that a trap names: the one of the caller in a function that speaks for it.
  pushPlace(span: Span): void {
    const { code, module } = this;
    const own = module.placeOf(span);
    if (this.placeLocal < 0) code.i32(own);
    else code.get(this.placeLocal).i32(own).get(this.placeLocal).op("select");
  }

  halt(reason: string, span: Span): void {
    this.code.i32(this.module.reasonOf(reason));
    this.pushPlace(span);
    this.code.call(this.module.host("halt", ["i32", "i32"], [])).op("unreachable");
  }

  haltIf(reason: string, span: Span): void {
    this.code.open("if");
    this.halt(reason, span);
    this.code.op("end");
  }

  // Calls.

  private call(fn: Fn, typeArgs: Type[], args: Operand[], dest: Place, span: Span): void {
    const { code, module } = this;
    const found = resolveCall(module.program, fn, typeArgs);
    if (found.kind === "intrinsic") {
      writeIntrinsic(this, found.name, typeArgs, args, dest, span);
      return;
    }
    // Whoever never comes back gives nothing, wherever it stands; with `exit` it does come back, on the way out.
    const ret = fn.ret.kind === "never" ? fn.ret : this.mono(dest.type);
    if (found.kind === "foreign") {
      const kinds = args.flatMap((arg) => module.kindOf(this.typeOf(arg)) ?? []);
      const to = module.foreign(fn, kinds, module.kindOf(ret));
      if (typeof to === "string") this.halt(to, span);
      else this.arrive(ret, dest, args, () => code.call(to));
      return;
    }
    if (found.kind === "virtual") {
      const [self, ...rest] = args;
      if (!self) throw new Error("wasm: an operation of a dyn without a value");
      const at = code.local("i32");
      this.value(self);
      code.set(at);
      const type = module.typeOf(...module.shapeOf(["i32", ...module.kindsOf(rest.map((arg) => this.typeOf(arg)))], ret));
      this.arrive(ret, dest, rest, () => {
        code.get(at).memory("i32.load", 8).memory("i32.load", 8 * (found.index + 1)).callBy(type);
      }, () => code.get(at).memory("i32.load", 0));
      code.release("i32", at);
      return;
    }
    const target = found.kind === "fn" ? module.fnInstance(found.fn, found.typeArgs) : module.glue(found.what, found.type);
    this.arrive(ret, dest, args, () => {
      if (found.kind === "fn" && found.fn.markers.has("track")) this.pushPlace(span);
      code.call(target);
    });
  }

  private invoke(callee: Operand, args: Operand[], dest: Place): void {
    const { code, module } = this;
    const type = this.typeOf(callee);
    const shape = type.kind === "ref" ? type.to : type;
    if (shape.kind !== "fn") throw new Error("wasm: a call of what is not a function");
    const at = code.local("i32");
    this.value(callee);
    code.set(at);
    const kinds = module.shapeOf(["i32", ...module.kindsOf(shape.params)], shape.ret);
    this.arrive(shape.ret, dest, args, () => code.get(at).memory("i32.load", 0).callBy(module.typeOf(...kinds)), () => code.get(at).memory("i32.load", 8));
    code.release("i32", at);
  }

  // Puts the arguments on the stack, calls and takes the result. `first` puts one that goes before the others.
  private arrive(ret: Type, dest: Place, args: Operand[], call: () => void, first?: () => void): void {
    const { module } = this;
    // Where the result goes, nothing of the arguments may lie: the function writes there while it still reads them.
    const isInPlace = this.sizeOf(ret) > 0 && !module.kindOf(ret);
    const all = (): void => {
      first?.();
      for (const arg of args) this.argument(arg, isInPlace && "place" in arg && arg.place.local === dest.local);
      call();
    };
    if (this.sizeOf(ret) === 0) all();
    else if (module.kindOf(ret)) this.give(dest, all);
    else {
      this.pointer(dest);
      all();
    }
  }

  // The function owns the memory it gets: a value that is given away lends its own place.
  private argument(arg: Operand, isCopied: boolean): void {
    const type = this.typeOf(arg);
    const size = this.sizeOf(type);
    if (size === 0) return;
    if (this.module.kindOf(type)) this.value(arg);
    else if (arg.kind === "move" && arg.place.proj.length === 0 && !isCopied) this.pointer(arg.place);
    else {
      const copy = this.scratch(size);
      this.put(copy, arg);
      this.code.get(copy.base).i32(copy.offset).op("i32.add");
    }
  }
}

export function zero(code: Code, kind: Kind): void {
  if (kind === "i32") code.i32(0);
  else if (kind === "i64") code.i64(0n);
  else code.float(0, kind === "f32" ? 32 : 64);
}

export function load(module: WasmModule, code: Code, type: Type, offset: number): void {
  if (type.kind === "int") code.memory(type.bits === 64 ? "i64.load" : (loads[`${type.bits}${type.isSigned ? "s" : "u"}`] ?? "i64.load"), offset);
  else if (type.kind === "float") code.memory(type.bits === 32 ? "f32.load" : "f64.load", offset);
  else {
    const { size } = module.layouts.of(type);
    code.memory(size === 1 ? "i32.load8_u" : size === 2 ? "i32.load16_u" : "i32.load", offset);
  }
}

export function store(module: WasmModule, code: Code, type: Type, offset: number): void {
  if (type.kind === "int") code.memory(stores[type.bits] ?? "i64.store", offset);
  else if (type.kind === "float") code.memory(type.bits === 32 ? "f32.store" : "f64.store", offset);
  else {
    const { size } = module.layouts.of(type);
    if (size === 8) code.op("i64.extend_i32_u").memory("i64.store", offset);
    else code.memory(size === 1 ? "i32.store8" : size === 2 ? "i32.store16" : "i32.store", offset);
  }
}

const tagLoad = (ll: string): OfMemory => (ll === "i8" ? "i32.load8_u" : ll === "i16" ? "i32.load16_u" : "i32.load");
const tagStore = (ll: string): OfMemory => (ll === "i8" ? "i32.store8" : ll === "i16" ? "i32.store16" : "i32.store");

function extend(bits: number): Plain {
  return bits === 8 ? "i64.extend8_s" : bits === 16 ? "i64.extend16_s" : "i64.extend32_s";
}

function partsOf(size: number): { at: number; load: OfMemory; store: OfMemory }[] {
  const parts: ReturnType<typeof partsOf> = [];
  let at = 0;
  for (const [step, one, other] of [[8, "i64.load", "i64.store"], [4, "i64.load32_u", "i64.store32"], [2, "i64.load16_u", "i64.store16"], [1, "i64.load8_u", "i64.store8"]] as const) {
    for (; at + step <= size; at += step) parts.push({ at, load: one, store: other });
  }
  return parts;
}

// The variables that something points at: they have to lie in memory.
function findPointed(sir: SirFn): Set<number> {
  const found = new Set<number>();
  const look = (place: Place): void => {
    if (place.proj[0]?.kind !== "deref") found.add(place.local);
  };
  for (const { stmts } of sir.blocks) {
    for (const stmt of stmts) {
      if (stmt.kind === "assign" && stmt.value.kind === "ref") look(stmt.value.place);
      if (stmt.kind === "drop") look(stmt.place);
      // Whoever holds a value of one number and looks into it: `box` and the like.
      for (const op of operandsOf(stmt)) if ("place" in op && op.place.proj[0]?.kind === "field") found.add(op.place.local);
      if ("dest" in stmt && stmt.dest.proj[0] && stmt.dest.proj[0].kind !== "deref") found.add(stmt.dest.local);
    }
  }
  return found;
}
