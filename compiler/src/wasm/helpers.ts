import type { Code, Kind } from "./code.ts";
import { gen, genOver } from "./fn.ts";
import { globals, type WasmModule } from "./module.ts";

// What the program does often and what would take too much room every time: functions written by hand.

type Helper = { params: Kind[]; results: Kind[]; write: (code: Code, module: WasmModule) => void };

// Small blocks are cut from big ones and wait in lists for whoever asks for the same size next.
const smallest = 16;
const mostSmall = 512;
const chunkSize = 1 << 16;
const heapWords = 200;

const lists = new WeakMap<WasmModule, number>();
const listsOf = (module: WasmModule): number => {
  const at = lists.get(module) ?? module.image.room((mostSmall / smallest + 1) * 8, 8);
  lists.set(module, at);
  return at;
};
const heaps = new WeakMap<WasmModule, number>();
const ofHeap = (module: WasmModule, name: string) => module.fnInstance(module.program.langFn(name), []);

// The address of the list for a block of so many bytes, and its size rounded up.
function findList(code: Code, module: WasmModule, bytes: number, room: number, list: number): void {
  code.get(bytes).i32(15).op("i32.add").i32(-16).op("i32.and").tee(room);
  code.i32(2).op("i32.div_u").i32(listsOf(module)).op("i32.add").set(list);
}

export const helpers = {
  overflow: {
    params: [],
    results: [],
    write: (code, module) => code.i32(module.reasonOf("stack overflow")).i32(0).call(module.host("halt", ["i32", "i32"], [])).op("unreachable"),
  },
  // Bytes, alignment. An empty block has an address that is never read.
  alloc: {
    params: ["i32", "i32"],
    results: ["i32"],
    write: (code, module) => {
      const [room, list, at] = [code.local("i32"), code.local("i32"), code.local("i32")];
      code.get(0).op("i32.eqz").open("if").get(1).op("return", "end");
      code.get(1).i32(16).op("i32.gt_u").open("if").get(0).get(1).call(module.helper("allocWide")).op("return", "end");
      code.get(0).i32(mostSmall).op("i32.gt_u").open("if").get(0).call(module.helper("take")).op("return", "end");
      findList(code, module, 0, room, list);
      code.get(list).memory("i32.load", 0).tee(at).open("if");
      code.get(list).get(at).memory("i32.load", 0).memory("i32.store", 0).get(at).op("return", "end");
      code.getGlobal(globals.chunk).get(room).op("i32.add").getGlobal(globals.chunkEnd).op("i32.gt_u").open("if");
      code.i32(chunkSize).call(module.helper("take")).tee(at).setGlobal(globals.chunk);
      code.get(at).i32(chunkSize).op("i32.add").setGlobal(globals.chunkEnd).op("end");
      code.getGlobal(globals.chunk).tee(at).get(room).op("i32.add").setGlobal(globals.chunk).get(at);
    },
  },
  take: {
    params: ["i32"],
    results: ["i32"],
    write: (code, module) => {
      const at = code.local("i32");
      code.get(0).op("i64.extend_i32_u").call(ofHeap(module, "_heap_take")).tee(at).op("i32.eqz").open("if");
      code.call(module.helper("noMemory")).op("unreachable", "end").get(at);
    },
  },
  noMemory: {
    params: [],
    results: [],
    write: (code, module) => code.i32(module.reasonOf("out of memory")).i32(0).call(module.host("halt", ["i32", "i32"], [])),
  },
  // The block itself is remembered right before the address that is given away.
  allocWide: {
    params: ["i32", "i32"],
    results: ["i32"],
    write: (code, module) => {
      const [own, at] = [code.local("i32"), code.local("i32")];
      code.get(0).get(1).op("i32.add").i32(16).op("i32.add").call(module.helper("take")).tee(own);
      code.i32(16).op("i32.add").get(1).op("i32.add").i32(1).op("i32.sub").i32(0).get(1).op("i32.sub", "i32.and").tee(at);
      code.i32(8).op("i32.sub").get(own).memory("i32.store", 0).get(at);
    },
  },
  // How many, the size and the alignment of one.
  allocItems: {
    params: ["i64", "i32", "i32"],
    results: ["i32"],
    write: (code, module) => {
      code.get(0).i64(0x7fff_ffffn).op("i64.gt_u").open("if").call(module.helper("noMemory")).op("unreachable", "end");
      code.get(0).get(1).op("i64.extend_i32_u", "i64.mul").i64(0x7fff_ffffn).op("i64.gt_u").open("if").call(module.helper("noMemory")).op("unreachable", "end");
      code.get(0).op("i32.wrap_i64").get(1).op("i32.mul").get(2).call(module.helper("alloc"));
    },
  },
  // Address, bytes, alignment.
  free: {
    params: ["i32", "i32", "i32"],
    results: [],
    write: (code, module) => {
      const [room, list] = [code.local("i32"), code.local("i32")];
      code.get(1).op("i32.eqz").open("if").op("return", "end");
      code.get(2).i32(16).op("i32.gt_u").open("if").get(0).i32(8).op("i32.sub").memory("i32.load", 0).call(ofHeap(module, "_heap_give")).op("return", "end");
      code.get(1).i32(mostSmall).op("i32.gt_u").open("if").get(0).call(ofHeap(module, "_heap_give")).op("return", "end");
      findList(code, module, 1, room, list);
      code.get(0).get(list).memory("i32.load", 0).memory("i32.store", 0).get(list).get(0).memory("i32.store", 0);
    },
  },
  // Address, how many there were, how many are wanted, the size and the alignment of one.
  realloc: {
    params: ["i32", "i64", "i64", "i32", "i32"],
    results: ["i32"],
    write: (code, module) => {
      const [before, after, at] = [code.local("i32"), code.local("i32"), code.local("i32")];
      code.get(1).op("i32.wrap_i64").get(3).op("i32.mul").set(before);
      code.get(2).get(3).op("i64.extend_i32_u", "i64.mul", "i32.wrap_i64").set(after);
      code.get(before).i32(mostSmall).op("i32.gt_u").get(after).i32(mostSmall).op("i32.gt_u", "i32.and").get(4).i32(16).op("i32.le_u", "i32.and");
      code.get(2).i64(0x7fff_ffffn).op("i64.le_u", "i32.and").open("if");
      code.get(0).get(2).get(3).op("i64.extend_i32_u", "i64.mul").call(ofHeap(module, "_heap_resize")).tee(at).open("if").get(at).op("return", "end");
      code.call(module.helper("noMemory")).op("unreachable", "end");
      code.get(2).get(3).get(4).call(module.helper("allocItems")).tee(at).get(0);
      code.get(before).get(after).get(before).get(after).op("i32.lt_u", "select").copyMemory();
      code.get(0).get(before).get(4).call(module.helper("free")).get(at);
    },
  },
  // Bytes: 0 when they are equal, otherwise the sign of the first difference.
  compareMemory: {
    params: ["i32", "i32", "i32"],
    results: ["i64"],
    write: (code) => {
      const [end, a, b] = [code.local("i32"), code.local("i32"), code.local("i32")];
      code.get(0).get(2).op("i32.add").set(end).open("block");
      const words = code.depth;
      code.open("loop");
      const word = code.depth;
      code.get(0).i32(8).op("i32.add").get(end).op("i32.gt_u").branchIf(words);
      code.get(0).memory("i64.load", 0).get(1).memory("i64.load", 0).op("i64.ne").branchIf(words);
      code.get(0).i32(8).op("i32.add").set(0).get(1).i32(8).op("i32.add").set(1).branch(word).op("end", "end").open("loop");
      const byte = code.depth;
      code.get(0).get(end).op("i32.ge_u").open("if").i64(0n).op("return", "end");
      code.get(0).memory("i32.load8_u", 0).tee(a).get(1).memory("i32.load8_u", 0).tee(b).op("i32.ne").open("if");
      code.i64(-1n).i64(1n).get(a).get(b).op("i32.lt_u", "select", "return", "end");
      code.get(0).i32(1).op("i32.add").set(0).get(1).i32(1).op("i32.add").set(1).branch(byte).op("end", "unreachable");
    },
  },
  // Whether the product of two numbers does not fit 64 bits.
  mulOver: {
    params: ["i64", "i64"],
    results: ["i32"],
    write: (code) => {
      // Small ones are met much more often.
      for (const one of [0, 1]) code.get(one).op("i64.extend32_s").get(one).op("i64.eq");
      code.op("i32.and").open("if").i32(0).op("return", "end");
      code.get(0).op("i64.eqz").open("if").i32(0).op("return", "end");
      code.get(0).i64(-1n).op("i64.eq").open("if").get(1).i64(-(1n << 63n)).op("i64.eq", "return", "end");
      code.get(0).get(1).op("i64.mul").get(0).op("i64.div_s").get(1).op("i64.ne");
    },
  },
  mulOverU: {
    params: ["i64", "i64"],
    results: ["i32"],
    write: (code) => {
      code.get(0).get(1).op("i64.or").i64(32n).op("i64.shr_u", "i64.eqz").open("if").i32(0).op("return", "end");
      code.get(0).op("i64.eqz").open("if").i32(0).op("return", "end");
      code.get(0).get(1).op("i64.mul").get(0).op("i64.div_u").get(1).op("i64.ne");
    },
  },
  // The upper half of the product of two numbers without a sign, by halves of 32 bits.
  mulHigh: {
    params: ["i64", "i64"],
    results: ["i64"],
    write: (code) => {
      const low = (value: number): Code => code.get(value).i64(0xffff_ffffn).op("i64.and");
      const high = (value: number): Code => code.get(value).i64(32n).op("i64.shr_u");
      const [middle, other] = [code.local("i64"), code.local("i64")];
      high(0);
      low(1).op("i64.mul");
      low(0);
      low(1).op("i64.mul").i64(32n).op("i64.shr_u", "i64.add").set(middle);
      low(0);
      high(1).op("i64.mul");
      low(middle).op("i64.add").set(other);
      high(0);
      high(1).op("i64.mul");
      high(middle).op("i64.add");
      high(other).op("i64.add");
    },
  },
  // Nobody will ask a generator any more: it goes on once more only to release what it has.
  dropGen: {
    params: ["i32"],
    results: [],
    write: (code, module) => {
      code.get(0).i32(1).memory("i32.store", gen.left);
      code.get(0).memory("i32.load", gen.state).i32(genOver).op("i32.ne").open("if");
      code.get(0).get(0).memory("i32.load", gen.body).callBy(module.typeOf(["i32"], [])).op("end");
      code.get(0).get(0).memory("i32.load", gen.size).i32(16).call(module.helper("free"));
    },
  },
  // What std/os/wasm_heap asks for.
  syn_heap: {
    params: [],
    results: ["i32"],
    write: (code, module) => {
      const at = heaps.get(module) ?? module.image.room(heapWords * 8, 8);
      heaps.set(module, at);
      code.i32(at);
    },
  },
  syn_heap_base: { params: [], results: ["i64"], write: (code) => code.getGlobal(globals.heapBase).op("i64.extend_i32_u") },
  syn_memory_end: { params: [], results: ["i64"], write: (code) => code.memorySize().op("i64.extend_i32_u").i64(16n).op("i64.shl") },
  // False when there is no more.
  syn_memory_grow: { params: ["i64"], results: ["i32"], write: (code) => code.get(0).op("i32.wrap_i64").growMemory().i32(-1).op("i32.ne") },
} satisfies Record<string, Helper>;

export type HelperName = keyof typeof helpers;
