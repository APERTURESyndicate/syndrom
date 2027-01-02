import type { Span } from "../diag.ts";
import { Layouts } from "../llvm/layout.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn } from "../sema/defs.ts";
import type { Type, TypeOf } from "../sema/types.ts";
import { makeGlue, makeShim, type Glue } from "../sir/glue.ts";
import { resolveCall } from "../sir/resolve.ts";
import type { SirFn } from "../sir/sir.ts";
import type { SirStore } from "../sir/store.ts";
import type { Border } from "./border.ts";
import { Bytes, Code, kindCode, type FnRef, type Kind } from "./code.ts";
import { FnWriter } from "./fn.ts";
import { helpers, type HelperName } from "./helpers.ts";
import { Image } from "./image.ts";

// A whole program as one WebAssembly module, made without LLVM: it is there at once and it is made in the browser.
// The memory: nothing at the beginning, the frames of the functions, what the program has from the start, the heap.

const stackStart = 1024;
export const stackEnd = 8 << 20;
const page = 1 << 16;
const mostPages = 8192;

// The variables of the module, by their numbers.
export const globals = { stack: 0, cut: 1, shields: 2, status: 3, chunk: 4, chunkEnd: 5, heapBase: 6 };

export type Built = {
  bytes: Uint8Array;
  // What the numbers in `halt` mean.
  reasons: string[];
  places: Span[];
  // The functions that the module asks for, besides those of `halt` and the like.
  asked: string[];
};

export class WasmModule {
  readonly layouts = new Layouts();
  readonly image = new Image(stackEnd);
  private readonly imports: { module: string; ref: FnRef }[] = [];
  private readonly fns: { ref: FnRef; body: Uint8Array; calls: Code["calls"] }[] = [];
  private readonly waiting: { sir: SirFn; typeArgs: Type[]; ref: FnRef }[] = [];
  private readonly known = new Map<string, FnRef>();
  private readonly ids = new Map<SirFn, number>();
  private readonly glues = new Map<string, SirFn>();
  private readonly types: string[] = [];
  private readonly shapes: { params: Kind[]; results: Kind[] }[] = [];
  private readonly slots = new Map<FnRef, number>();
  private readonly tables = new Map<string, number>();
  private readonly reasons: string[] = [];
  private readonly places: Span[] = [];
  private readonly placeIds = new Map<string, number>();
  // There when the module goes into a file and not to `Runner`.
  border?: Border;

  constructor(
    readonly program: Program,
    private readonly store: SirStore,
  ) {}

  // Types.

  // How a value of the type is kept outside of memory, if it is one number.
  kindOf(type: Type): Kind | undefined {
    if (type.kind === "int") return "i64";
    if (type.kind === "float") return type.bits === 32 ? "f32" : "f64";
    if (["unit", "never", "count"].includes(type.kind)) return undefined;
    return this.layouts.scalar(type) === undefined ? undefined : "i32";
  }

  kindsOf(types: Type[]): Kind[] {
    return types.flatMap((type) => (this.sizeOf(type) === 0 ? [] : (this.kindOf(type) ?? "i32")));
  }

  // What is not one number comes back in the memory of the caller, whose address goes first.
  shapeOf(params: Kind[], ret: Type): [Kind[], Kind[]] {
    if (this.sizeOf(ret) === 0) return [params, []];
    const kind = this.kindOf(ret);
    return kind ? [params, [kind]] : [["i32", ...params], []];
  }

  sizeOf(type: Type): number {
    return this.layouts.of(type).size;
  }

  typeOf(params: Kind[], results: Kind[]): number {
    const key = `${params.join(" ")}>${results.join(" ")}`;
    const known = this.types.indexOf(key);
    if (known >= 0) return known;
    this.shapes.push({ params, results });
    return this.types.push(key) - 1;
  }

  // Functions.

  instance(sir: SirFn, typeArgs: Type[]): FnRef {
    const id = this.ids.get(sir) ?? this.ids.size;
    this.ids.set(sir, id);
    const key = `${id}<${typeArgs.map((type) => type.key).join(",")}>`;
    const known = this.known.get(key);
    if (known) return known;
    const own = new Map(sir.typeParams.map((param, at) => [param, typeArgs[at]]));
    const writer = own.size > 0 ? new FnWriter(this, sir, typeArgs, { name: "", params: [], results: [], index: 0 }) : undefined;
    const mono = (type: Type): Type => writer?.mono(type) ?? type;
    const params = this.kindsOf(sir.locals.slice(1, sir.paramCount + 1).map((local) => mono(local.type)));
    if (sir.fn?.markers.has("track")) params.push("i32");
    const [result] = sir.locals;
    if (!result) throw new Error("wasm: a function without a result");
    const [all, results] = this.shapeOf(params, mono(result.type));
    const ref: FnRef = { name: sir.name, params: all, results, index: -1 };
    this.known.set(key, ref);
    this.waiting.push({ sir, typeArgs, ref });
    return ref;
  }

  fnInstance(fn: Fn, typeArgs: Type[]): FnRef {
    return this.instance(this.store.of(fn), typeArgs);
  }

  sir(fn: Fn): SirFn {
    return this.store.of(fn);
  }

  // A function of the library by its own name.
  sirOf(name: string): SirFn {
    return this.sir(this.program.langFn(name));
  }

  // Whether the program reaches the function, in any of its forms.
  isUsed(fn: Fn): boolean {
    const id = this.ids.get(this.sir(fn));
    return id !== undefined && [...this.known.keys()].some((key) => key.startsWith(`${id}<`));
  }

  glue(what: Glue, type: Type): FnRef {
    const key = `${what}:${type.key}`;
    const sir = this.glues.get(key) ?? makeGlue(this.program, what, type);
    this.glues.set(key, sir);
    return this.instance(sir, []);
  }

  shim(fn: Fn, typeArgs: Type[], type: TypeOf<"fn">, span: Span): FnRef {
    const key = `shim${fn.id}<${typeArgs.map((arg) => arg.key).join(",")}>`;
    const sir = this.glues.get(key) ?? makeShim(this.program, fn, typeArgs, type.params, type.ret, span);
    this.glues.set(key, sir);
    return this.instance(sir, []);
  }

  helper(name: HelperName): FnRef {
    const known = this.known.get(name);
    if (known) return known;
    const { params, results, write } = helpers[name];
    const ref: FnRef = { name, params: [...params], results: [...results], index: -1 };
    this.known.set(name, ref);
    const code = new Code(ref.params);
    write(code, this);
    return this.add(ref, code.finish(), code);
  }

  add(ref: FnRef, body: Uint8Array, code: Code): FnRef {
    this.fns.push({ ref, body, calls: code.calls });
    return ref;
  }

  // What the code of the functions asks of whoever runs it.
  host(name: string, params: Kind[], results: Kind[]): FnRef {
    return this.border?.host(name, params, results) ?? this.bring("host", name, params, results);
  }

  bring(module: string, name: string, params: Kind[], results: Kind[]): FnRef {
    const known = this.imports.find((one) => one.module === module && one.ref.name === name);
    if (known) return known.ref;
    const ref: FnRef = { name, params, results, index: this.imports.length };
    this.imports.push({ module, ref });
    return ref;
  }

  // A function that is not of the program, or why there is none.
  foreign(fn: Fn, types: Type[], ret: Type): FnRef | string {
    const { name, extern } = fn;
    if (extern?.library === "runtime") {
      const own = Object.keys(helpers).find((one): one is HelperName => one === name);
      if (own) return this.helper(own);
    } else if (this.border) return this.border.foreign(fn, types, ret);
    const result = this.kindOf(ret);
    if (extern?.library === "syndrom") return this.bring("syndrom", name, types.flatMap((type) => this.kindOf(type) ?? []), result ? [result] : []);
    return `\`${name}\` is a function of another language, and there are none here`;
  }

  // The number of a function in the table, for calls by a value.
  slotOf(ref: FnRef): number {
    const slot = this.slots.get(ref) ?? this.slots.size + 1;
    this.slots.set(ref, slot);
    return slot;
  }

  // The operations of a type behind `dyn<Trait>`: its release first, then those of the contract.
  table(type: Type, wanted: TypeOf<"dyn">): number {
    const key = `${type.key}:${wanted.key}`;
    const known = this.tables.get(key);
    if (known !== undefined) return known;
    const methods = [...wanted.trait.methods.values()];
    const at = this.image.room(8 * (methods.length + 1), 8);
    this.tables.set(key, at);
    this.image.word(at, this.slotOf(this.glue("release", type)));
    methods.forEach((method, index) => {
      const found = resolveCall(this.program, method, [type, ...wanted.args]);
      const ref = found.kind === "fn" ? this.fnInstance(found.fn, found.typeArgs) : found.kind === "glue" ? this.glue(found.what, found.type) : undefined;
      if (ref) this.image.word(at + 8 * (index + 1), this.slotOf(ref));
    });
    return at;
  }

  private readonly words = new Map<number, number>();

  // So many words of memory that live as long as the program.
  wordsOf(count: number): number {
    const at = this.words.get(count) ?? this.image.room(8 * count, 8);
    this.words.set(count, at);
    return at;
  }

  // What the program asks about itself, decided while it is made.
  knownFlag(name: string, type: Type): boolean | undefined {
    switch (name) {
      case "_needs_drop":
        return this.program.solver.needsDrop(type);
      case "_is_copy":
        return this.program.solver.isCopy(type);
      case "_is_float":
        return type.kind === "float";
      case "_is_signed":
        return type.kind === "float" || (type.kind === "int" && type.isSigned);
      case "_has_tasks":
      case "_has_guard":
      case "_has_instant":
      case "_is_profiled":
      case "_is_traced":
      case "_at_build":
        return false;
      default:
        return undefined;
    }
  }

  // Traps.

  reasonOf(text: string): number {
    const known = this.reasons.indexOf(text);
    return known >= 0 ? known : this.reasons.push(text) - 1;
  }

  // From 1: 0 is no place.
  placeOf(span: Span): number {
    const key = `${span.file}:${span.line}:${span.col}`;
    const known = this.placeIds.get(key);
    if (known !== undefined) return known;
    this.places.push(span);
    this.placeIds.set(key, this.places.length);
    return this.places.length;
  }

  // The module as a whole.

  // Writes what has been asked for, and what that asks for in its turn.
  drain(): void {
    for (let one = this.waiting.pop(); one; one = this.waiting.pop()) {
      const writer = new FnWriter(this, one.sir, one.typeArgs, one.ref);
      this.add(one.ref, writer.write(), writer.last);
    }
  }

  // The functions that the module takes from outside, by where they come from.
  taken(): Map<string, Set<string>> {
    const all = new Map<string, Set<string>>();
    for (const { module, ref } of this.imports) all.set(module, (all.get(module) ?? new Set()).add(ref.name));
    return all;
  }

  build(entries: { name: string; ref: FnRef }[]): Built {
    this.drain();
    this.border?.close(this.reasons, this.places);
    this.fns.forEach(({ ref }, at) => (ref.index = this.imports.length + at));
    const types = this.fns.map(({ ref }) => this.typeOf(ref.params, ref.results));
    const asked = this.imports.map(({ ref }) => this.typeOf(ref.params, ref.results));
    const out = new Bytes().raw(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    const section = (id: number, count: number, write: (to: Bytes) => void): void => {
      const body = new Bytes().unsigned(count);
      write(body);
      out.byte(id).unsigned(body.size).raw(body.take());
    };
    section(1, this.shapes.length, (to) => {
      for (const { params, results } of this.shapes) {
        to.byte(0x60).unsigned(params.length);
        for (const kind of params) to.byte(kindCode[kind]);
        to.unsigned(results.length);
        for (const kind of results) to.byte(kindCode[kind]);
      }
    });
    section(2, this.imports.length, (to) => this.imports.forEach(({ module, ref }, at) => to.text(module).text(ref.name).byte(0).unsigned(asked[at] ?? 0)));
    section(3, this.fns.length, (to) => types.forEach((type) => to.unsigned(type)));
    section(4, 1, (to) => to.byte(0x70).byte(0).unsigned(this.slots.size + 1));
    const heapBase = Math.ceil(this.image.end / 16) * 16;
    section(5, 1, (to) => {
      to.byte(this.border ? 0 : 1).unsigned(Math.ceil(heapBase / page) + 1);
      if (!this.border) to.unsigned(mostPages);
    });
    const values = [this.border?.stackStart ?? stackStart, 0, 0, -1, 0, 0, heapBase];
    section(6, values.length, (to) => {
      for (const value of values) to.byte(kindCode.i32).byte(1).byte(0x41).signed(BigInt(value)).byte(0x0b);
    });
    section(7, entries.length + 2, (to) => {
      const [name, which] = this.border ? (["__stack_pointer", globals.stack] as const) : (["status", globals.status] as const);
      to.text("memory").byte(2).unsigned(0).text(name).byte(3).unsigned(which);
      for (const { name, ref } of entries) to.text(name).byte(0).unsigned(ref.index);
    });
    if (this.slots.size > 0) {
      section(9, 1, (to) => {
        to.unsigned(0).byte(0x41).signed(1n).byte(0x0b).unsigned(this.slots.size);
        for (const ref of this.slots.keys()) to.unsigned(ref.index);
      });
    }
    section(10, this.fns.length, (to) => {
      for (const { body, calls } of this.fns) to.unsigned(body.length).raw(linked(body, calls));
    });
    const image = this.image.take();
    section(11, 1, (to) => to.unsigned(0).byte(0x41).signed(BigInt(this.image.start)).byte(0x0b).unsigned(image.length).raw(image));
    for (const [name, text] of this.border?.about ?? []) {
      const body = new Bytes().text(name).raw(new TextEncoder().encode(text));
      out.byte(0).unsigned(body.size).raw(body.take());
    }
    return { bytes: out.take(), reasons: this.reasons, places: this.places, asked: this.imports.filter((one) => one.module === "syndrom").map((one) => one.ref.name) };
  }
}

// The numbers of the functions are known only now.
function linked(body: Uint8Array, calls: Code["calls"]): Uint8Array {
  for (const { at, to } of calls) {
    if (to.index < 0) throw new Error(`wasm: ${to.name} has not been written`);
    for (let part = 0; part < 5; part++) body[at + part] = ((to.index >>> (7 * part)) & 0x7f) | (part < 4 ? 0x80 : 0);
  }
  return body;
}
