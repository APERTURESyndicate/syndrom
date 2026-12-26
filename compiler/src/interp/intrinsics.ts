import type { Span } from "../diag.ts";
import { showType, unitType, type Type } from "../sema/types.ts";
import type { Operand, Place } from "../sir/sir.ts";
import type { FnCompiler, Get, Scalar } from "./machine.ts";
import { convertNumber, fusedAdd, roundEven, roundFloat, wrapInt } from "./numbers.ts";

// What an intrinsic does with the world outside the computation; the rest can be done at build time.
export const outsideIntrinsics: ReadonlyMap<string, string> = new Map([
  ["_stdout_put", "printing to the screen"],
  ["_stdout_flush", "printing to the screen"],
  ["_stdout_mute", "printing to the screen"],
  ["_stderr_put", "printing to the screen"],
  ["_exit", "exiting the program"],
  ["_quit", "exiting the program"],
  ["_abort", "exiting the program"],
  ["_globals", "the state of the program"],
  ["_words", "working with tasks"],
  ["_gen_start", "a function with `yield`"],
  ["_yield", "a function with `yield`"],
  ["_gen_ask", "a function with `yield`"],
  ["_run", "working with tasks"],
  ["_begin", "working with tasks"],
  ["_ask_proc", "calling a C library"],
  ["_breaker", "working with tasks"],
  ["_break_note", "working with programs"],
  ["_raise", "working with tasks"],
  ["_place", "working with tasks"],
  ["_trap_at", "working with tasks"],
  ["_cell_put", "working with tasks"],
  ["_cell_swap", "working with tasks"],
  ["_cell_add", "working with tasks"],
  ["_cell_sub", "working with tasks"],
  ["_cell_add_monotonic", "working with tasks"],
  ["_fence", "working with tasks"],
  ["_cycles", "the CPU clock"],
]);

const wrapping: Record<string, (a: bigint, b: bigint) => bigint> = {
  _wrap_add: (a, b) => a + b,
  _wrap_sub: (a, b) => a - b,
  _wrap_mul: (a, b) => a * b,
  _and: (a, b) => a & b,
  _or: (a, b) => a | b,
  _xor: (a, b) => a ^ b,
};
const exact: Record<string, (a: bigint, b: bigint) => bigint> = {
  _over_add: (a, b) => a + b,
  _over_sub: (a, b) => a - b,
  _over_mul: (a, b) => a * b,
  _sat_add: (a, b) => a + b,
  _sat_sub: (a, b) => a - b,
};
const ofFloats: Record<string, (x: number, y: number) => number> = {
  _sqrt: (x) => Math.sqrt(x),
  _floor: (x) => Math.floor(x),
  _ceil: (x) => Math.ceil(x),
  _round: (x) => roundEven(x),
  _trunc: (x) => Math.trunc(x),
  _abs: (x) => Math.abs(x),
  _copysign: (x, y) => (y < 0 || Object.is(y, -0) ? -Math.abs(x) : Math.abs(x)),
};

type Run = (fp: number) => void;

export function compileIntrinsic(c: FnCompiler, name: string, typeArgs: Type[], args: Operand[], dest: Place, span: Span): Run {
  const { machine, memory } = c;
  const [type = unitType, other = unitType] = typeArgs;
  const { size, align } = machine.layouts.of(type.kind === "count" ? unitType : type);
  const to = c.address(dest);
  const result = c.mono(dest.type);
  const arg = (at: number): Operand => {
    const found = args[at];
    if (!found) throw new Error(`interp: ${name} needs more arguments`);
    return found;
  };
  const big = (at: number): ((fp: number) => bigint) => c.value(arg(at)) as (fp: number) => bigint;
  const num = (at: number): ((fp: number) => number) => c.value(arg(at)) as (fp: number) => number;
  const count = (at: number): ((fp: number) => number) => {
    const value = big(at);
    return (fp) => Number(value(fp));
  };
  const give = (value: Get): Run => {
    const store = machine.storer(result);
    return (fp) => store(to(fp), value(fp));
  };
  const always = (value: Scalar): Run => give(() => value);

  const outside = outsideIntrinsics.get(name);
  if (outside) return () => c.halt(`not available at build time: ${outside}`, span);

  const wrap = wrapping[name];
  if (wrap && type.kind === "int") {
    const [a, b] = [big(0), big(1)];
    return give((fp) => wrapInt(wrap(a(fp), b(fp)), type));
  }
  const full = exact[name];
  if (full && type.kind === "int") {
    const [a, b] = [big(0), big(1)];
    const isQuestion = name.startsWith("_over");
    const [low, high] = type.isSigned ? [-(1n << BigInt(type.bits - 1)), (1n << BigInt(type.bits - 1)) - 1n] : [0n, (1n << BigInt(type.bits)) - 1n];
    return give((fp) => {
      const value = full(a(fp), b(fp));
      if (isQuestion) return value < low || value > high;
      return value < low ? low : value > high ? high : value;
    });
  }
  if (name === "_abs" && type.kind === "int") {
    const a = big(0);
    return give((fp) => {
      const value = a(fp);
      return value < 0n ? wrapInt(-value, type) : value;
    });
  }
  const float = ofFloats[name];
  if (float && type.kind === "float") {
    const [x, y] = [num(0), args.length > 1 ? num(1) : () => 0];
    return give((fp) => roundFloat(float(x(fp), y(fp)), type));
  }

  switch (name) {
    case "_fma": {
      const [a, b, x] = [num(0), num(1), num(2)];
      if (type.kind !== "float") throw new Error("interp: _fma works with fractional numbers");
      return give((fp) => fusedAdd(a(fp), b(fp), x(fp), type));
    }
    case "_shl":
    case "_shr": {
      const [a, by] = [big(0), big(1)];
      if (type.kind !== "int") throw new Error(`interp: ${name} works with integers`);
      const far = BigInt(type.bits);
      return give((fp) => {
        const shift = by(fp);
        if (shift < 0n || shift >= far) return 0n;
        return name === "_shl" ? wrapInt(a(fp) << shift, type) : a(fp) >> shift;
      });
    }
    case "_mul_high": {
      const [a, b] = [big(0), big(1)];
      return give((fp) => (a(fp) * b(fp)) >> 64n);
    }
    case "_leading_zeros": {
      const a = big(0);
      return give((fp) => BigInt(a(fp) === 0n ? 64 : 64 - a(fp).toString(2).length));
    }
    case "_trailing_zeros": {
      const a = big(0);
      return give((fp) => {
        const value = a(fp);
        return value === 0n ? 64n : BigInt((value & -value).toString(2).length - 1);
      });
    }
    case "_count_ones": {
      const a = big(0);
      return give((fp) => BigInt(a(fp).toString(2).replaceAll("0", "").length));
    }
    case "_cast": {
      const a = c.value(arg(0));
      return give((fp) => convertNumber(a(fp), other, type));
    }
    case "_bit_cast": {
      const a = c.value(arg(0));
      const [store, load] = [machine.storer(other), machine.loader(type)];
      const scratch = memory.alloc(8, 8);
      return give((fp) => {
        store(scratch, a(fp));
        return load(scratch);
      });
    }

    case "_alloc": {
      const items = count(0);
      return give((fp) => memory.alloc(items(fp) * size, align));
    }
    case "_realloc": {
      const [data, old, items] = [num(0), count(1), count(2)];
      return give((fp) => {
        const [from, before, after] = [data(fp), old(fp) * size, items(fp) * size];
        const at = memory.alloc(after, align);
        memory.copy(at, from, Math.min(before, after));
        memory.release(from, before, align);
        return at;
      });
    }
    case "_free": {
      const [data, items] = [num(0), count(1)];
      return (fp) => memory.release(data(fp), items(fp) * size, align);
    }
    case "_null":
      return always(0);
    case "_at": {
      const [data, at] = [num(0), count(1)];
      return give((fp) => data(fp) + at(fp) * size);
    }
    case "_ptr_diff": {
      const [from, till] = [num(0), num(1)];
      return give((fp) => (size === 0 ? 0n : BigInt((till(fp) - from(fp)) / size)));
    }
    case "_is_null": {
      const data = num(0);
      return give((fp) => data(fp) === 0);
    }
    case "_cell_load":
    case "_cell_load_monotonic":
    case "_cell_load_acquire":
    case "_load": {
      const from = num(0);
      return (fp) => memory.copy(to(fp), from(fp), size);
    }
    case "_cell_store":
    case "_cell_store_monotonic":
    case "_cell_store_release":
    case "_store": {
      const at = num(0);
      const put = c.put(arg(1));
      return (fp) => put(fp, at(fp));
    }
    case "_ref":
    case "_ref_mut":
    case "_addr":
    case "_addr_mut":
    case "_ptr_cast":
      return give(num(0));
    case "_drop_at": {
      const at = num(0);
      return (fp) => machine.release(at(fp), type);
    }
    case "_forget":
      return () => undefined;
    case "_copy_mem": {
      const [at, from, items] = [num(0), num(1), count(2)];
      return (fp) => {
        const bytes = items(fp) * size;
        machine.spend(bytes >> 6);
        memory.copy(at(fp), from(fp), bytes);
      };
    }
    case "_zero_mem": {
      const [at, items] = [num(0), count(1)];
      return (fp) => {
        const from = at(fp);
        const bytes = items(fp) * size;
        machine.spend(bytes >> 6);
        memory.bytes.fill(0, from, from + bytes);
      };
    }
    case "_compare_mem": {
      const [a, b, items] = [num(0), num(1), count(2)];
      return give((fp) => {
        const [from, till, bytes] = [a(fp), b(fp), items(fp)];
        machine.spend(bytes >> 6);
        return memory.compare(from, till, bytes);
      });
    }
    case "_load64": {
      const from = num(0);
      return give((fp) => memory.view.getBigUint64(from(fp), true));
    }

    case "_size_of":
      return always(BigInt(size));
    case "_needs_drop":
      return always(machine.program.solver.needsDrop(type));
    case "_is_copy":
      return always(machine.program.solver.isCopy(type));
    case "_is_float":
      return always(type.kind === "float");
    case "_is_signed":
      return always(type.kind === "float" || (type.kind === "int" && type.isSigned));
    case "_bits_of":
      return always(BigInt(size * 8));
    case "_type_name": {
      const at = memory.str(showType(type));
      return (fp) => memory.copy(to(fp), at, 24);
    }
    case "_count":
      if (type.kind !== "count") throw new Error("interp: not a size");
      return always(BigInt(type.value));

    case "_trap": {
      const reason = c.addressOf(arg(0));
      return (fp) => {
        const at = reason(fp);
        c.halt(memory.text(memory.pointer(at), Number(memory.view.getBigInt64(at + 8, true))), span);
      };
    }
    // The order of a map does not depend on the seed, so any will do.
    case "_hash_seed":
      return always(0n);
    case "_at_build":
      return always(true);
    case "_atomic_add": {
      const [data, by] = [num(0), big(1)];
      return give((fp) => {
        const at = data(fp);
        const before = memory.view.getBigInt64(at, true);
        memory.view.setBigInt64(at, before + by(fp), true);
        return before;
      });
    }
    case "_atomic_load": {
      const data = num(0);
      return give((fp) => memory.view.getBigInt64(data(fp), true));
    }
    case "_atomic_store": {
      const [data, value] = [num(0), big(1)];
      return (fp) => memory.view.setBigInt64(data(fp), value(fp), true);
    }
    case "_atomic_swap": {
      const [data, expected, value] = [num(0), big(1), big(2)];
      return give((fp) => {
        const at = data(fp);
        const isSame = memory.view.getBigInt64(at, true) === expected(fp);
        if (isSame) memory.view.setBigInt64(at, value(fp), true);
        return isSame;
      });
    }
    default:
      return () => c.halt(`\`${name}\` is not available at build time`, span);
  }
}
