import { showPlace, type Span } from "../diag.ts";
import type { Fn } from "../sema/defs.ts";
import { placeIn } from "../sema/place.ts";
import { partType, type Type } from "../sema/types.ts";
import { exportedFns, makeExport } from "../sir/export.ts";
import type { SirFn } from "../sir/sir.ts";
import { Code, type FnRef, type Kind } from "./code.ts";
import { load, store } from "./fn.ts";
import { globals, type WasmModule } from "./module.ts";

// A module that lies in a file: what stands between it and runtime/wasm/glue.js, which is the same as beside a program
// made by LLVM. It says by itself why it has stopped, and whole numbers go over the border as wide as they are.

const trapCode = 101;

// The only number of a value and where it lies in it.
type Leaf = { offset: number; type: Type };

// A whole number of up to 32 bits goes as `i32`.
const crossing = (type: Type, kind: Kind): Kind => (type.kind === "int" && type.bits < 64 ? "i32" : kind);

function leave(code: Code, type: Type, kind: Kind): void {
  if (crossing(type, kind) !== kind) code.op("i32.wrap_i64");
}

// The other side may leave anything above the number.
function enter(code: Code, type: Type, kind: Kind): void {
  if (type.kind === "bool") code.i32(1).op("i32.and");
  if (type.kind !== "int" || crossing(type, kind) === kind) return;
  code.op(type.isSigned ? "i64.extend_i32_s" : "i64.extend_i32_u");
  if (type.bits === 32) return;
  if (type.isSigned) code.op(type.bits === 8 ? "i64.extend8_s" : "i64.extend16_s");
  else code.i64((1n << BigInt(type.bits)) - 1n).op("i64.and");
}

export class Border {
  // The functions of the module that stand in place of those of `Runner`.
  private readonly own = new Map<string, FnRef>();

  // Where the frames of the functions begin: what lies below is of the border itself.
  readonly stackStart: number = 1024;
  // What is written about the module in it: the name of the section and the text.
  readonly about: [string, string][] = [];

  constructor(protected readonly module: WasmModule) {
    module.border = this;
  }

  // What the code of the functions asks of whoever runs it. `halt` and `trap` are written last.
  host(name: string, params: Kind[], results: Kind[]): FnRef {
    if (["rest", "fma", "fmaf"].includes(name)) return this.module.bring("syndrom", name, params, results);
    const known = this.own.get(name);
    if (known) return known;
    const ref = this.ref(name, params, results);
    this.own.set(name, ref);
    if (name === "write") this.add(ref, new Code(params).get(0).get(1).get(2).call(this.writing()).op("drop"));
    if (name === "exit") this.add(ref, new Code(params).get(0).call(this.leaving()).op("unreachable"));
    return ref;
  }

  protected ref(name: string, params: Kind[], results: Kind[]): FnRef {
    return { name, params, results, index: -1 };
  }

  protected add(ref: FnRef, code: Code): FnRef {
    return this.module.add(ref, code.finish(), code);
  }

  protected leaving(): FnRef {
    return this.module.bring("syndrom", "leave", ["i32"], []);
  }

  protected writing(): FnRef {
    return this.module.bring("syndrom", "write", ["i32", "i32", "i32"], ["i32"]);
  }

  // A function of `extern "c"`: a structure goes by its address, one with a single number in it as that number.
  foreign(fn: Fn, types: Type[], ret: Type): FnRef {
    const { module } = this;
    const library = fn.extern?.library ?? "";
    const key = `${library}.${fn.name}`;
    const known = this.own.get(key);
    if (known) return known;
    const ref = this.ref(fn.name, ...module.shapeOf(module.kindsOf(types), ret));
    this.own.set(key, ref);
    const code = new Code(ref.params);
    const asked: Kind[] = [];
    const isEmpty = module.sizeOf(ret) === 0;
    const isPlaced = !isEmpty && module.kindOf(ret) === undefined;
    const result = isEmpty ? undefined : isPlaced ? this.onlyNumber(ret) : { offset: 0, type: ret };
    // The address where the answer goes: for the function itself, or for what is written below.
    if (isPlaced) code.get(0);
    if (isPlaced && !result) asked.push("i32");
    let at = isPlaced ? 1 : 0;
    for (const type of types) {
      if (module.sizeOf(type) === 0) continue;
      code.get(at++);
      const isNumber = module.kindOf(type) !== undefined;
      const only = isNumber ? { offset: 0, type } : this.onlyNumber(type);
      const kind = only && module.kindOf(only.type);
      if (!only || !kind) {
        asked.push("i32");
        continue;
      }
      if (!isNumber) load(module, code, only.type, only.offset);
      leave(code, only.type, kind);
      asked.push(crossing(only.type, kind));
    }
    const kind = result && module.kindOf(result.type);
    code.call(module.bring(library, fn.name, asked, result && kind ? [crossing(result.type, kind)] : []));
    if (result && kind) enter(code, result.type, kind);
    if (result && isPlaced) store(module, code, result.type, result.offset);
    return this.add(ref, code);
  }

  private onlyNumber(type: Type): Leaf | undefined {
    const [only, other] = this.leavesOf(type, 0);
    return only && !other ? only : undefined;
  }

  private leavesOf(type: Type, base: number): Leaf[] {
    const layout = this.module.layouts.of(type);
    if (layout.size === 0) return [];
    if (this.module.kindOf(type)) return [{ offset: base, type }];
    if (type.kind === "array") {
      const { size } = this.module.layouts.of(type.item);
      return Array.from({ length: layout.size / size }, (_, at) => this.leavesOf(type.item, base + at * size)).flat();
    }
    if (type.kind === "tuple" || (type.kind === "adt" && type.def.kind !== "enum")) {
      return (layout.variants[0] ?? []).flatMap((offset, at) => this.leavesOf(partType(type, 0, at), base + offset));
    }
    // What is no number and has no parts takes several words.
    return [
      { offset: base, type },
      { offset: base, type },
    ];
  }

  // What the page calls: the beginning, `main` and the functions `:export`.
  open(mainSir: SirFn | undefined): { name: string; ref: FnRef }[] {
    const { module } = this;
    // Nothing here depends on chance, so there is nothing to begin with.
    const entries = [{ name: "$begin", ref: this.add(this.ref("$begin", [], []), new Code([])) }];
    if (mainSir) entries.push({ name: "$main", ref: this.main(mainSir) });
    const fns = exportedFns(module.program);
    const open = (name: string, sir: SirFn): void => void entries.push({ name, ref: this.door(name, sir) });
    if (fns.length > 0) {
      open("$take", module.sirOf("_export_take"));
      open("$free", module.sirOf("_export_free"));
    }
    for (const fn of fns) open(fn.name, makeExport(module.program, fn));
    return entries;
  }

  // A page asks for sound itself: std/os/audio_page.synd. Whether there is any is known when the rest is written.
  sound(): { name: string; ref: FnRef }[] {
    const { module } = this;
    if (!module.taken().get("syndrom_page")?.has("sound_listen")) return [];
    return [{ name: "$sound", ref: this.door("$sound", module.sir(module.program.stdFn("std/audio", "_audio_asked"))) }];
  }

  private main(sir: SirFn): FnRef {
    const { module } = this;
    const to = module.instance(sir, []);
    const ref = this.ref("$main", [], ["i32"]);
    const code = new Code([]).call(to);
    const got = code.local("i64");
    if (to.results.length > 0) code.set(got);
    if (module.program.canQuit) {
      code.getGlobal(globals.status).i32(0).op("i32.ge_s").open("if");
      code.getGlobal(globals.status).call(this.leaving()).op("unreachable", "end");
    }
    if (to.results.length > 0) {
      code.get(got).i64(255n).op("i64.gt_u").open("if");
      code.i32(module.reasonOf("exit code out of range 0..255")).i32(module.placeOf(sir.span));
      code.call(this.host("halt", ["i32", "i32"], [])).op("unreachable", "end");
    }
    return this.add(ref, code.get(got).op("i32.wrap_i64"));
  }

  // JavaScript goes on after the call, so `exit` ends the program right where it is. `last` is called when all is done.
  protected door(name: string, sir: SirFn, last?: FnRef): FnRef {
    const { module } = this;
    const to = module.instance(sir, []);
    const [ret, ...types] = sir.locals.slice(0, sir.paramCount + 1).map(({ type }) => type);
    if (!ret) throw new Error("wasm: a function without a result");
    const numbers = types.flatMap((type) => {
      const kind = module.kindOf(type);
      return kind ? [{ type, kind }] : [];
    });
    const code = new Code(numbers.map(({ type, kind }) => crossing(type, kind)));
    const shield = (by: number): void => {
      if (module.program.canQuit) code.getGlobal(globals.shields).i32(by).op("i32.add").setGlobal(globals.shields);
    };
    shield(1);
    numbers.forEach(({ type, kind }, at) => {
      code.get(at);
      enter(code, type, kind);
    });
    code.call(to);
    const [kind] = to.results;
    if (kind) leave(code, ret, kind);
    shield(-1);
    if (last) code.call(last);
    return this.add(this.ref(name, code.params, kind ? [crossing(ret, kind)] : []), code);
  }

  // The texts of the traps, known only when all else is written.
  close(reasons: string[], places: Span[]): void {
    const { image } = this.module;
    const [halt, trap] = [this.own.get("halt"), this.own.get("trap")];
    if (!halt && !trap) return;
    // Where each text is, by its number.
    const list = (texts: string[]): number => {
      const ats = texts.map((text) => image.str(text));
      const from = image.room(8 * texts.length, 8);
      ats.forEach((at, number) => image.word(from + 8 * number, at));
      return from;
    };
    const [head, end] = [image.str("trap: "), image.str("\n")];
    const why = halt ? list(reasons) : 0;
    const ats = list(["", ...places.map((place) => ` at ${showPlace(placeIn(this.module.program, place))}`)]);
    const write = (ref: FnRef, place: number, say: (code: Code) => void): void => {
      const code = new Code(ref.params);
      const at = code.local("i32");
      const put = (find: () => void): void => {
        find();
        code.set(at).i32(2).get(at).memory("i32.load", 0).get(at).memory("i32.load", 8).call(this.writing()).op("drop");
      };
      const row = (from: number, number: number): void => void code.get(number).i32(8).op("i32.mul").memory("i32.load", from);
      put(() => code.i32(head));
      if (ref === halt) put(() => row(why, 0));
      else say(code);
      put(() => row(ats, place));
      put(() => code.i32(end));
      this.add(ref, code.i32(trapCode).call(this.leaving()).op("unreachable"));
    };
    if (halt) write(halt, 1, () => {});
    if (trap) write(trap, 2, (code) => code.i32(2).get(0).get(1).call(this.writing()).op("drop"));
  }
}
