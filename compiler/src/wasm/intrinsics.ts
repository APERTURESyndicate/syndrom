import type { Span } from "../diag.ts";
import { intRange, intType, showType, unitType, type Type } from "../sema/types.ts";
import type { Operand, Place } from "../sir/sir.ts";
import type { Kind, Plain } from "./code.ts";
import { gen, load, store, zero, type FnWriter } from "./fn.ts";
import { globals } from "./module.ts";

// The operations of `std/core/_intrinsics.synd`.

// Where a function with `yield` gives the word back.
export const pausing: ReadonlySet<string> = new Set(["_gen_start", "_yield"]);

const wrapping: Record<string, Plain> = { _wrap_add: "i64.add", _wrap_sub: "i64.sub", _wrap_mul: "i64.mul", _and: "i64.and", _or: "i64.or", _xor: "i64.xor", _shl: "i64.shl" };
const overflowing: Record<string, "+" | "-" | "*"> = { _over_add: "+", _over_sub: "-", _over_mul: "*", _sat_add: "+", _sat_sub: "-" };
const ofFloats: Record<string, string> = { _sqrt: "sqrt", _floor: "floor", _ceil: "ceil", _round: "nearest", _trunc: "trunc", _abs: "abs", _copysign: "copysign" };
const ofBits: Record<string, Plain> = { _leading_zeros: "i64.clz", _trailing_zeros: "i64.ctz", _count_ones: "i64.popcnt" };
const same = new Set(["_ref", "_ref_mut", "_addr", "_addr_mut", "_ptr_cast"]);
const noNumber = new Set(["_calls", "_noted", "_noted_all", "_profile_breaker", "_break_note", "_begin", "_ask_proc", "_breaker", "_window_proc", "_null"]);

export function writeIntrinsic(w: FnWriter, name: string, typeArgs: Type[], args: Operand[], dest: Place, span: Span): void {
  const { code, module } = w;
  const [type = unitType, other = unitType] = typeArgs;
  const { size, align } = module.layouts.of(type.kind === "count" ? unitType : type);
  const arg = (at: number): Operand => {
    const found = args[at];
    if (!found) throw new Error(`wasm: ${name} needs more arguments`);
    return found;
  };
  const all = (): void => args.forEach((one) => w.value(one));
  const give = (compute: () => void): void => w.give(dest, compute);
  // How many bytes so many items take: a number of 32 bits.
  const bytes = (at: number): void => {
    w.value(arg(at));
    code.op("i32.wrap_i64");
    if (size !== 1) code.i32(size).op("i32.mul");
  };
  const known = module.knownFlag(name, type);
  if (known !== undefined) return give(() => code.i32(known ? 1 : 0));

  const plain = wrapping[name];
  if (plain && type.kind === "int") {
    return give(() => {
      all();
      code.op(plain);
      if (!["_and", "_or", "_xor"].includes(name)) w.wrapTo(type);
    });
  }
  const over = overflowing[name];
  if (over && type.kind === "int") return overflow(w, name, over, type, args, dest);
  const float = ofFloats[name];
  if (float && type.kind === "float") {
    return give(() => {
      all();
      code.op(`f${type.bits}.${float}` as Plain);
    });
  }
  const bits = ofBits[name];
  if (bits) {
    return give(() => {
      all();
      code.op(bits);
    });
  }
  if (same.has(name)) return give(all);
  if (noNumber.has(name)) return give(() => code.i32(0));

  switch (name) {
    case "_abs": {
      const got = code.local("i64");
      give(() => {
        w.value(arg(0));
        code.set(got).i64(0n).get(got).op("i64.sub").get(got).get(got).i64(0n).op("i64.lt_s", "select");
        if (type.kind === "int") {
          if (type.isSigned) w.wrapTo(type);
          else code.op("drop").get(got);
        }
      });
      return code.release("i64", got);
    }
    case "_fma":
      return give(() => {
        all();
        const kind: Kind = type.kind === "float" && type.bits === 32 ? "f32" : "f64";
        code.call(module.host(kind === "f32" ? "fmaf" : "fma", [kind, kind, kind], [kind]));
      });
    case "_shr":
      return give(() => {
        all();
        code.op(type.kind === "int" && type.isSigned ? "i64.shr_s" : "i64.shr_u");
      });
    case "_mul_high":
      return give(() => {
        all();
        code.call(module.helper("mulHigh"));
      });
    case "_cast":
      return give(() => {
        all();
        w.convert(other, type);
      });
    case "_bit_cast":
      return give(() => {
        all();
        bitCast(w, other, type);
      });

    case "_alloc":
      return give(() => {
        w.value(arg(0));
        code.i32(size).i32(align).call(module.helper("allocItems"));
      });
    case "_realloc":
      return give(() => {
        all();
        code.i32(size).i32(align).call(module.helper("realloc"));
      });
    case "_free":
      w.value(arg(0));
      bytes(1);
      code.i32(align).call(module.helper("free"));
      return;
    case "_at":
      return give(() => {
        w.value(arg(0));
        bytes(1);
        code.op("i32.add");
      });
    case "_ptr_diff":
      return give(() => {
        if (size === 0) return void code.i64(0n);
        w.value(arg(1));
        w.value(arg(0));
        code.op("i32.sub", "i64.extend_i32_s").i64(BigInt(size)).op("i64.div_s");
      });
    case "_is_null":
      return give(() => {
        all();
        code.op("i32.eqz");
      });
    case "_cell_load":
    case "_cell_load_monotonic":
    case "_cell_load_acquire":
    case "_load": {
      if (size === 0) return;
      if (module.kindOf(type)) {
        return give(() => {
          w.value(arg(0));
          load(module, code, type, 0);
        });
      }
      const from = holdValue(w, arg(0));
      const to = w.hold(dest);
      w.copy(to, { base: from, offset: 0 }, size);
      w.letGo(to);
      return code.release("i32", from);
    }
    case "_cell_store":
    case "_cell_store_monotonic":
    case "_cell_store_release":
    case "_store": {
      if (size === 0) return;
      if (module.kindOf(type)) {
        all();
        return store(module, code, type, 0);
      }
      const at = holdValue(w, arg(0));
      w.put({ base: at, offset: 0 }, arg(1));
      return code.release("i32", at);
    }
    case "_drop_at": {
      const at = holdValue(w, arg(0));
      w.release({ base: at, offset: 0 }, type);
      return code.release("i32", at);
    }
    case "_forget":
    case "_stdout_flush":
    case "_fence":
    case "_set_calls":
    // The way out is laid by the function around it.
    case "_raise":
      return;
    case "_copy_mem":
      w.value(arg(0));
      w.value(arg(1));
      bytes(2);
      code.copyMemory();
      return;
    case "_zero_mem":
      w.value(arg(0));
      code.i32(0);
      bytes(1);
      code.fillMemory();
      return;
    case "_compare_mem":
      return give(() => {
        all();
        code.op("i32.wrap_i64").call(module.helper("compareMemory"));
      });
    case "_load64":
      return give(() => {
        all();
        code.memory("i64.load", 0);
      });

    case "_size_of":
      return give(() => code.i64(BigInt(size)));
    case "_bits_of":
      return give(() => code.i64(BigInt(size * 8)));
    case "_type_name": {
      const to = w.hold(dest);
      w.put(to, { kind: "str", text: showType(type), type: module.program.langType("str") });
      return w.letGo(to);
    }
    case "_count":
      if (type.kind !== "count") throw new Error("wasm: not a size");
      return give(() => code.i64(BigInt(type.value)));

    case "_trap":
    case "_trap_at": {
      const text = w.holdOperand(arg(0));
      code.get(text.base).memory("i32.load", text.offset).get(text.base).memory("i32.load", text.offset + 8);
      w.letGo(text);
      if (name === "_trap") w.pushPlace(span);
      else w.value(arg(1));
      code.call(module.host("trap", ["i32", "i32", "i32"], [])).op("unreachable");
      return;
    }
    case "_place":
      return give(() => w.pushPlace(span));
    case "_stdout_put":
    case "_stderr_put":
      code.i32(name === "_stdout_put" ? 1 : 2);
      all();
      code.op("i32.wrap_i64").call(module.host("write", ["i32", "i32", "i32"], []));
      return;
    case "_quit":
      if (module.program.canQuit) {
        // Where nobody may leave, the program ends at once.
        code.getGlobal(globals.shields).open("if");
        exit(w, args);
        code.op("end");
        all();
        code.op("i32.wrap_i64").setGlobal(globals.status).i32(1).setGlobal(globals.cut);
        return;
      }
      return exit(w, args);
    case "_exit":
      return exit(w, args);
    case "_abort":
      code.i32(134).call(module.host("exit", ["i32"], [])).op("unreachable");
      return;
    case "_globals":
      return give(() => code.i32(module.wordsOf(64)));
    // One thread, which takes a free lock as a task that nothing else runs beside.
    case "_words":
      return give(() => code.i32(module.wordsOf(8)));
    case "_run":
      return give(() => code.i32(0));
    case "_hash_seed":
    case "_cycles":
      return give(() => code.i64(0n));

    case "_atomic_load":
      return give(() => {
        all();
        code.memory("i64.load", 0);
      });
    case "_atomic_store":
      all();
      code.memory("i64.store", 0);
      return;
    case "_atomic_add":
    case "_atomic_put":
    case "_cell_put":
    case "_cell_add":
    case "_cell_add_monotonic":
    case "_cell_sub":
      return exchange(w, name, name.startsWith("_atomic") ? intType : type, args, dest);
    case "_atomic_swap":
    case "_cell_swap":
      return swap(w, name === "_atomic_swap" ? intType : type, args, dest);

    case "_gen_start":
      return w.pause(dest);
    case "_yield":
      return w.pause(dest, arg(0));
    case "_gen_ask": {
      const [it, to] = [arg(0), arg(1)];
      w.value(it);
      code.memory("i32.load", 8);
      w.value(to);
      code.memory("i32.store", gen.slot);
      return;
    }
    default:
      w.halt(`\`${name}\` is not available here`, span);
      for (const kind of module.kindOf(w.mono(dest.type)) ? [module.kindOf(w.mono(dest.type))] : []) if (kind) zero(code, kind);
      code.op("unreachable");
  }
}

function holdValue(w: FnWriter, op: Operand): number {
  const at = w.code.local("i32");
  w.value(op);
  w.code.set(at);
  return at;
}

function exit(w: FnWriter, args: Operand[]): void {
  for (const one of args) w.value(one);
  w.code.op("i32.wrap_i64").call(w.module.host("exit", ["i32"], [])).op("unreachable");
}

// Whether the result fits, or the nearest one that does.
function overflow(w: FnWriter, name: string, op: "+" | "-" | "*", type: Type & { kind: "int" }, args: Operand[], dest: Place): void {
  const { code, module } = w;
  const { min, max } = intRange(type);
  const [a, b, made] = [code.local("i64"), code.local("i64"), code.local("i64")];
  const [left, right] = args;
  if (!left || !right) throw new Error(`wasm: ${name} needs two numbers`);
  const isOver = (): void => {
    if (op === "*") {
      if (type.bits === 64) code.get(a).get(b).call(module.helper(type.isSigned ? "mulOver" : "mulOverU"));
      else {
        code.get(a).get(b).op("i64.mul");
        w.outside(type);
      }
      return;
    }
    code.get(a).get(b).op(op === "+" ? "i64.add" : "i64.sub").set(made);
    if (type.bits === 64) w.over(op, type, a, b, made);
    else {
      code.get(made);
      w.outside(type);
    }
  };
  w.give(dest, () => {
    w.value(left);
    code.set(a);
    w.value(right);
    code.set(b);
    if (name.startsWith("_over")) return isOver();
    isOver();
    const wrong = code.local("i32");
    code.set(wrong);
    // Without a sign only a sum is too big and only a difference is too small.
    if (!type.isSigned) code.i64(op === "+" ? max : 0n);
    else if (op === "+") code.i64(min).i64(max).get(a).i64(0n).op("i64.lt_s", "select");
    else code.i64(min).i64(max).get(a).get(b).op("i64.lt_s", "select");
    code.get(made).get(wrong).op("select");
    code.release("i32", wrong);
  });
  code.release("i64", a, b, made);
}

// One thread cannot disturb itself: what lay there is taken, and the new value takes its place.
function exchange(w: FnWriter, name: string, type: Type, args: Operand[], dest: Place): void {
  const { code, module } = w;
  const [cell, value] = args;
  const kind = module.kindOf(type);
  if (!cell || !value || !kind) throw new Error(`wasm: ${name} of ${showType(type)}`);
  const at = holdValue(w, cell);
  const [before, after] = [code.local(kind), code.local(kind)];
  w.value(value);
  code.set(after).get(at);
  load(module, code, type, 0);
  code.set(before).get(at);
  if (name.endsWith("_put")) code.get(after);
  else {
    code.get(before).get(after).op(name === "_cell_sub" ? "i64.sub" : "i64.add");
    if (type.kind === "int") w.wrapTo(type);
  }
  store(module, code, type, 0);
  w.give(dest, () => code.get(before));
  code.release(kind, before, after);
  code.release("i32", at);
}

function swap(w: FnWriter, type: Type, args: Operand[], dest: Place): void {
  const { code, module } = w;
  const [cell, expected, value] = args;
  if (!cell || !expected || !value) throw new Error("wasm: a swap needs three values");
  const at = holdValue(w, cell);
  const isSame = code.local("i32");
  code.get(at);
  load(module, code, type, 0);
  w.value(expected);
  w.compare("==", type);
  code.tee(isSame).open("if").get(at);
  w.value(value);
  store(module, code, type, 0);
  code.op("end");
  w.give(dest, () => code.get(isSame));
  code.release("i32", at, isSame);
}

function bitCast(w: FnWriter, from: Type, to: Type): void {
  const { code, module } = w;
  if (from.kind === "float" && to.kind === "float") return;
  if (from.kind === "float") {
    if (from.bits === 64) code.op("i64.reinterpret_f64");
    else code.op("i32.reinterpret_f32", "i64.extend_i32_u");
    if (to.kind === "int") w.wrapTo(to);
    return;
  }
  if (to.kind === "float") {
    if (to.bits === 64) code.op("f64.reinterpret_i64");
    else code.op("i32.wrap_i64", "f32.reinterpret_i32");
    return;
  }
  const [a, b] = [module.kindOf(from), module.kindOf(to)];
  if (a === "i32" && b === "i64") code.op("i64.extend_i32_u");
  else if (a === "i64" && b === "i32") code.op("i32.wrap_i64");
  else if (to.kind === "int") w.wrapTo(to);
}
