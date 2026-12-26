import type { Span } from "../diag.ts";
import { showType, unitType, type Type } from "../sema/types.ts";
import type { Operand, Place } from "../sir/sir.ts";
import type { Address, FnEmitter } from "./fn.ts";

const wrapping: Record<string, string> = { _wrap_add: "add", _wrap_sub: "sub", _wrap_mul: "mul", _and: "and", _or: "or", _xor: "xor", _shl: "shl" };
const overflowing: Record<string, string> = { _over_add: "add", _over_sub: "sub", _over_mul: "mul" };
const saturating: Record<string, string> = { _sat_add: "add.sat", _sat_sub: "sub.sat" };
const ofFloats: Record<string, string> = {
  _sqrt: "sqrt",
  _floor: "floor",
  _ceil: "ceil",
  _round: "roundeven",
  _trunc: "trunc",
  _abs: "fabs",
  _copysign: "copysign",
  _fma: "fma",
};

// The operations of `std/core/_intrinsics.synd`.
export function emitIntrinsic(e: FnEmitter, name: string, typeArgs: Type[], args: Operand[], dest: Place, span: Span): void {
  const [type = unitType, other = unitType] = typeArgs;
  const { size, align } = e.layout(type.kind === "count" ? unitType : type);
  const to = (): Address => e.placeAddress(dest);
  const value = (at: number): string => {
    const arg = args[at];
    if (!arg) throw new Error(`emit: ${name} needs more arguments`);
    return e.value(arg);
  };
  const pointed = (at: number): Address => ({ base: value(at), offset: 0, align });
  // Gives the answer: a number or an address of the type that the variable has.
  const give = (text: string): void => e.storeValue(text, e.mono(dest.type), to());
  const flag = (isTrue: boolean): void => give(String(isTrue));
  const arg = (at: number): Operand => {
    const found = args[at];
    if (!found) throw new Error(`emit: ${name} needs more arguments`);
    return found;
  };
  const ll = (): string => {
    const scalar = e.scalar(type);
    if (!scalar) throw new Error(`emit: ${name} of ${showType(type)}`);
    return scalar;
  };
  // A bool is a byte in memory and a bit outside of it.
  const wide = (at: number): string => (type.kind === "bool" ? e.temp(`zext i1 ${value(at)} to i8`) : value(at));
  const narrow = (byte: string): string => (type.kind === "bool" ? e.temp(`trunc i8 ${byte} to i1`) : byte);
  const order = (start: string): string => (name.startsWith(start) ? name.slice(start.length) : "seq_cst");
  // One thread cannot disturb itself.
  const isAlone = !e.module.program.hasTasks;
  const isSigned = type.kind === "int" && type.isSigned;
  const sign = isSigned ? "s" : "u";
  const bytes = (at: number): string => (size === 1 ? value(at) : e.temp(`mul nuw i64 ${value(at)}, ${size}`));

  const plain = wrapping[name];
  if (plain) return give(e.temp(`${plain} ${ll()} ${value(0)}, ${value(1)}`));
  const over = overflowing[name];
  if (over) {
    const pair = e.intrinsic(`${sign}${over}.with.overflow`, ll(), [value(0), value(1)], `{ ${ll()}, i1 }`);
    return give(e.temp(`extractvalue { ${ll()}, i1 } ${pair}, 1`));
  }
  const saturated = saturating[name];
  if (saturated) return give(e.intrinsic(`${sign}${saturated}`, ll(), [value(0), value(1)]));
  if (name === "_abs" && type.kind === "int") {
    return give(isSigned ? e.intrinsic("smax", ll(), [value(0), e.temp(`sub ${ll()} 0, ${value(0)}`)]) : value(0));
  }
  const float = ofFloats[name];
  if (float) return give(e.intrinsic(float, ll(), args.map((_, at) => value(at))));

  switch (name) {
    case "_alloc":
      return give(e.temp(`call ptr @syn_alloc(i64 ${value(0)}, i64 ${size}, i64 ${align})`));
    case "_realloc":
      return give(e.temp(`call ptr @syn_realloc(ptr ${value(0)}, i64 ${value(1)}, i64 ${value(2)}, i64 ${size}, i64 ${align})`));
    case "_free":
      return e.line(`call void @syn_free(ptr ${value(0)}, i64 ${value(1)}, i64 ${size}, i64 ${align})`);
    case "_null":
      return give("null");
    case "_at":
      return give(e.temp(`getelementptr inbounds [${size} x i8], ptr ${value(0)}, i64 ${value(1)}`));
    case "_ptr_diff": {
      if (size === 0) return give("0");
      const from = e.temp(`ptrtoint ptr ${value(0)} to i64`);
      const far = e.temp(`sub i64 ${e.temp(`ptrtoint ptr ${value(1)} to i64`)}, ${from}`);
      return give(e.temp(`sdiv exact i64 ${far}, ${size}`));
    }
    case "_is_null":
      return give(e.temp(`icmp eq ptr ${value(0)}, null`));
    case "_load":
      if (size === 0) return;
      if (e.scalar(type)) return give(e.loadValue(pointed(0), type));
      return e.copyMemory(to(), pointed(0), type);
    case "_store":
      return size === 0 ? undefined : e.put(pointed(0), arg(1));
    case "_ref":
    case "_ref_mut":
    case "_addr":
    case "_addr_mut":
    case "_ptr_cast":
      return give(value(0));
    case "_drop_at":
      return e.release(pointed(0), type);
    case "_forget":
      return;
    case "_copy_mem":
      if (size === 0) return;
      e.module.declare("llvm.memmove.p0.p0.i64", "declare void @llvm.memmove.p0.p0.i64(ptr, ptr, i64, i1)");
      return e.line(
        `call void @llvm.memmove.p0.p0.i64(ptr align ${align} ${value(0)}, ptr align ${align} ${value(1)}, i64 ${bytes(2)}, i1 false)`,
      );
    case "_zero_mem":
      if (size === 0) return;
      e.module.declare("llvm.memset.p0.i64", "declare void @llvm.memset.p0.i64(ptr, i8, i64, i1)");
      return e.line(`call void @llvm.memset.p0.i64(ptr align ${align} ${value(0)}, i8 0, i64 ${bytes(1)}, i1 false)`);
    case "_compare_mem":
      return give(e.temp(`sext i32 ${e.temp(`call i32 @memcmp(ptr ${value(0)}, ptr ${value(1)}, i64 ${value(2)})`)} to i64`));
    case "_load64":
      return give(e.load("i64", { base: value(0), offset: 0, align: 1 }));
    case "_size_of":
      return give(String(size));
    case "_needs_drop":
      return flag(e.module.needsDrop(type));
    case "_is_copy":
      return flag(e.module.program.solver.isCopy(type));
    case "_is_float":
      return flag(type.kind === "float");
    case "_is_signed":
      return flag(isSigned || type.kind === "float");
    case "_bits_of":
      return give(String(size * 8));
    case "_type_name":
      return e.put(to(), { kind: "str", text: showType(type), type: e.module.program.langType("str") });
    case "_count":
      if (type.kind !== "count") throw new Error("emit: not a size");
      return give(String(type.value));
    case "_cast":
      return give(e.convert(value(0), other, type));
    case "_bit_cast":
      return give(bitCast(e, value(0), e.scalar(other), e.scalar(type)));
    case "_mul_high": {
      const [a, b] = [e.temp(`zext i64 ${value(0)} to i128`), e.temp(`zext i64 ${value(1)} to i128`)];
      return give(e.temp(`trunc i128 ${e.temp(`lshr i128 ${e.temp(`mul nuw i128 ${a}, ${b}`)}, 64`)} to i64`));
    }
    case "_shr":
      return give(e.temp(`${isSigned ? "ashr" : "lshr"} ${ll()} ${value(0)}, ${value(1)}`));
    case "_leading_zeros":
    case "_trailing_zeros": {
      const full = `llvm.${name === "_leading_zeros" ? "ctlz" : "cttz"}.i64`;
      e.module.declare(full, `declare i64 @${full}(i64, i1)`);
      return give(e.temp(`call i64 @${full}(i64 ${value(0)}, i1 false)`));
    }
    case "_count_ones":
      return give(e.intrinsic("ctpop", "i64", [value(0)]));
    case "_trap":
    case "_trap_at": {
      const from = e.addressOf(arg(0));
      const data = e.load("ptr", from);
      const length = e.load("i64", e.at(from, 8));
      const place = name === "_trap" ? e.location(span) : value(1);
      return e.trapAt(data, length, place);
    }
    case "_place":
      return give(e.location(span));
    case "_stdout_put":
      return e.line(`call void @syn_put(ptr ${value(0)}, i64 ${value(1)})`);
    case "_stdout_flush":
      return e.line("call void @syn_flush()");
    case "_stdout_mute":
      return e.line(`store i32 ${e.temp(`select i1 ${value(0)}, i32 3, i32 0`)}, ptr @out_mode`);
    case "_stderr_put":
      return e.line(`call void @syn_put_error(ptr ${value(0)}, i64 ${value(1)})`);
    case "_quit":
      if (e.module.program.canQuit) return e.line(`call void @syn_quit(i64 ${value(0)})`);
      return e.line(`call void @syn_exit(i32 ${e.temp(`trunc i64 ${value(0)} to i32`)})`);
    case "_exit":
      return e.line(`call void @syn_exit(i32 ${e.temp(`trunc i64 ${value(0)} to i32`)})`);
    case "_abort":
      return e.line("call void @syn_abort()");
    case "_globals":
      return give("@syn_globals");
    case "_hash_seed":
      return give(e.load("i64", { base: "@syn_hash_seed", offset: 0, align: 8 }));
    case "_atomic_add":
      if (isAlone) {
        const old = e.load("i64", { base: value(0), offset: 0, align: 8 });
        e.store("i64", e.temp(`add i64 ${old}, ${value(1)}`), { base: value(0), offset: 0, align: 8 });
        return give(old);
      }
      return give(e.temp(`atomicrmw add ptr ${value(0)}, i64 ${value(1)} seq_cst`));
    case "_atomic_load":
      return give(e.temp(`load atomic i64, ptr ${value(0)} seq_cst, align 8`));
    case "_atomic_store":
      return e.line(`store atomic i64 ${value(1)}, ptr ${value(0)} seq_cst, align 8`);
    case "_atomic_swap": {
      const pair = e.temp(`cmpxchg ptr ${value(0)}, i64 ${value(1)}, i64 ${value(2)} seq_cst seq_cst`);
      return give(e.temp(`extractvalue { i64, i1 } ${pair}, 1`));
    }
    case "_atomic_put":
      return give(e.temp(`atomicrmw xchg ptr ${value(0)}, i64 ${value(1)} seq_cst`));
    case "_cell_load":
    case "_cell_load_monotonic":
    case "_cell_load_acquire":
      return give(narrow(e.temp(`load atomic ${ll()}, ptr ${value(0)} ${order("_cell_load_")}, align ${align}`)));
    case "_cell_store":
    case "_cell_store_monotonic":
    case "_cell_store_release":
      return e.line(`store atomic ${ll()} ${wide(1)}, ptr ${value(0)} ${order("_cell_store_")}, align ${align}`);
    case "_cell_add_monotonic":
      return give(e.temp(`atomicrmw add ptr ${value(0)}, ${ll()} ${value(1)} monotonic`));
    case "_fence":
      return e.line("fence seq_cst");
    case "_cell_put":
      return give(narrow(e.temp(`atomicrmw xchg ptr ${value(0)}, ${ll()} ${wide(1)} seq_cst`)));
    case "_cell_add":
    case "_cell_sub":
      return give(e.temp(`atomicrmw ${name.slice(6)} ptr ${value(0)}, ${ll()} ${value(1)} seq_cst`));
    case "_cell_swap": {
      const pair = e.temp(`cmpxchg ptr ${value(0)}, ${ll()} ${wide(1)}, ${ll()} ${wide(2)} seq_cst seq_cst`);
      return give(e.temp(`extractvalue { ${ll()}, i1 } ${pair}, 1`));
    }
    case "_has_tasks":
      return flag(e.module.program.hasTasks);
    case "_has_guard":
      return flag(e.module.program.hasGuard);
    case "_is_profiled":
      return flag(e.module.program.isProfiled);
    case "_is_traced":
      return flag(e.module.program.isTraced);
    case "_calls":
      return give(e.temp("load ptr, ptr @syn_calls, align 8"));
    case "_set_calls":
      return e.line(`store ptr ${value(0)}, ptr @syn_calls, align 8`);
    case "_at_build":
      return flag(false);
    case "_cycles":
      return give(e.temp("call i64 @syn_cycles()"));
    case "_noted":
    case "_noted_all":
    case "_profile_breaker":
    case "_break_note":
      return give(`@syn${name}`);
    case "_words":
      return give(e.temp("call ptr @syn_words()"));
    case "_run":
      return give(e.temp(`call i1 @syn_run(ptr ${value(0)})`));
    case "_begin":
      return give("@syn_begin");
    case "_gen_start":
      return give(e.startGen());
    case "_yield":
      return give(e.giveOut(arg(0)));
    case "_gen_ask": {
      e.module.declare("llvm.coro.promise", "declare ptr @llvm.coro.promise(ptr, i32, i1)");
      const gen = e.load("ptr", { base: value(0), offset: 8, align: 8 });
      return e.line(`store ptr ${value(1)}, ptr ${e.temp(`call ptr @llvm.coro.promise(ptr ${gen}, i32 8, i1 false)`)}, align 8`);
    }
    case "_ask_proc":
      return give("@syn_ask_proc");
    case "_breaker":
      return give("@syn_breaker");
    case "_window_proc":
      return give("@syn_window_proc");
    // The way out is laid by the function around it.
    case "_raise":
      return;
    default:
      throw new Error(`emit: the intrinsic ${name} is not implemented`);
  }
}

function bitCast(e: FnEmitter, value: string, from: string | undefined, to: string | undefined): string {
  if (!from || !to) throw new Error("emit: _bit_cast works with numbers and pointers");
  if (from === to) return value;
  if (from === "ptr") return e.temp(`ptrtoint ptr ${value} to ${to}`);
  if (to === "ptr") return e.temp(`inttoptr ${from} ${value} to ptr`);
  return e.temp(`bitcast ${from} ${value} to ${to}`);
}
