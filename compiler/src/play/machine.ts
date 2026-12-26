import type { Span } from "../diag.ts";
import { fusedAdd } from "../interp/numbers.ts";
import type { Built } from "../wasm/module.ts";
import type { Host } from "./host.ts";

// Runs what `WasmModule` has made. Nothing outlives a run: the next one gets a memory of its own.

// The program has ended by itself.
class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

class Trap extends Error {
  constructor(
    readonly reason: string,
    readonly span?: Span,
    readonly isAtEnd = false,
  ) {
    super(reason);
  }
}

// `isAtEnd`: the program has come to its end, and the code it gave is no code.
export type Stopped = { reason: string; span?: Span; isAtEnd?: boolean };
export type Ended = { code: number; trap?: Stopped };

const encoder = new TextEncoder();
const trapCode = 101;
const f32 = { kind: "float", bits: 32, key: "f32" } as const;
const f64 = { kind: "float", bits: 64, key: "f64" } as const;

export class Runner {
  private readonly module: WebAssembly.Module;

  constructor(private readonly built: Built) {
    this.module = new WebAssembly.Module(new Uint8Array(built.bytes));
  }

  run(name: string, host: Host): Ended {
    try {
      return { code: this.call(name, host) };
    } catch (error) {
      if (error instanceof Exit) return { code: error.code };
      const trap = trapOf(error);
      if (!trap) throw error;
      const { reason, span, isAtEnd } = trap;
      return { code: trapCode, trap: { reason, isAtEnd, ...(span && { span }) } };
    }
  }

  private call(name: string, host: Host): number {
    const { built } = this;
    let memory = new WebAssembly.Memory({ initial: 0 });
    let kept = new Uint8Array();
    const { files } = host;
    const bytes = (at: number, size: number | bigint): Uint8Array => new Uint8Array(memory.buffer, at >>> 0, Number(size));
    const text = (at: number, size: number | bigint): string => new TextDecoder().decode(bytes(at, size));
    const placeOf = (at: number): Span | undefined => built.places[at - 1];
    const imports = {
      host: {
        halt: (reason: number, place: number) => {
          throw new Trap(built.reasons[reason] ?? "", placeOf(place));
        },
        trap: (at: number, size: number, place: number) => {
          throw new Trap(text(at, size), placeOf(place));
        },
        exit: (code: number) => {
          throw new Exit(code & 0xff);
        },
        write: (which: number, at: number, size: number) => (which === 1 ? host.out : host.err)(bytes(at, size).slice()),
        rest: (a: number, b: number) => a % b,
        fma: (a: number, b: number, c: number) => fusedAdd(a, b, c, f64),
        fmaf: (a: number, b: number, c: number) => fusedAdd(a, b, c, f32),
      },
      // `std/os/wasm*`: a whole number of any size is a bigint here.
      syndrom: {
        now: host.now,
        clock: host.clock,
        offset: (seconds: number) => BigInt(host.offset(seconds)),
        sleep: host.sleep,
        entropy: (at: number, size: bigint) => host.entropy(bytes(at, size)),
        read: (at: number, size: bigint) => {
          const got = host.read(Number(size));
          bytes(at, got.length).set(got);
          return BigInt(got.length);
        },
        ask: (what: bigint, at: number, size: bigint) => {
          const answer = what === 3n ? files.why : host.ask(Number(what), text(at, size));
          if (answer === undefined) return -1n;
          kept = encoder.encode(answer);
          return BigInt(kept.length);
        },
        answer: (at: number) => bytes(at, kept.length).set(kept),
        file_open: (at: number, size: bigint, how: bigint) => BigInt(files.start(text(at, size), Number(how))),
        file_read: (file: bigint, at: number, size: bigint) => {
          const part = files.read(Number(file), Number(size));
          bytes(at, part.length).set(part);
          return BigInt(part.length);
        },
        file_write: (file: bigint, at: number, size: bigint) => BigInt(files.write(Number(file), bytes(at, size))),
        file_seek: (file: bigint, distance: bigint, from: bigint) => BigInt(files.seek(Number(file), Number(distance), Number(from))),
        file_size: (file: bigint) => BigInt(files.size(Number(file))),
        file_flush: () => 0n,
        file_close: (file: bigint) => BigInt(files.close(Number(file))),
      },
    };
    const { exports } = new WebAssembly.Instance(this.module, imports);
    if (exports.memory instanceof WebAssembly.Memory) ({ memory } = exports);
    const { [name]: start, status } = exports;
    if (typeof start !== "function") throw new Error(`the program has no \`${name}\``);
    const code = start();
    const asked = status instanceof WebAssembly.Global ? Number(status.value) : -1;
    if (asked >= 0) return asked;
    if (typeof code === "bigint" && (code < 0n || code > 255n)) throw new Trap("exit code out of range 0..255", undefined, true);
    return Number(code ?? 0);
  }
}

// What the engine says by itself is a trap as well: the stack of calls is its own.
function trapOf(error: unknown): Trap | undefined {
  if (error instanceof Trap) return error;
  if (error instanceof RangeError) return new Trap("stack overflow");
  if (error instanceof WebAssembly.RuntimeError) return new Trap(/stack/i.test(error.message) ? "stack overflow" : error.message);
  return undefined;
}
