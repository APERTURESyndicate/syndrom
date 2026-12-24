import { partType, type Type } from "../sema/types.ts";
import type { Layouts, Piece } from "./layout.ts";

// How a structure or an array travels in a call of C.
export type Passing =
  // In registers; the offsets are those in the structure.
  | { kind: "pieces"; pieces: Piece[] }
  // As one value of LLVM, which never splits it between the registers and the stack; `size` is what the copy needs.
  | { kind: "whole"; ll: string; size: number }
  // The callee gets the address of a copy.
  | { kind: "address" }
  // The copy itself lies among the arguments on the stack.
  | { kind: "stack" };

export type Abi = "win64" | "sysv" | "darwin" | "wasm";

// Hands out the registers for the arguments of one call.
export class Registers {
  private whole = 6;
  private fractions = 8;

  constructor(
    private readonly abi: Abi,
    private readonly layouts: Layouts,
  ) {}

  scalar(ll: string): void {
    if (ll === "float" || ll === "double") this.fractions--;
    else this.whole--;
  }

  argument(type: Type): Passing {
    const { size } = this.layouts.of(type);
    if (this.abi === "wasm") return onlyNumber(this.layouts, type) ?? { kind: "address" };
    if (this.abi === "darwin") return appleArgument(this.layouts, type);
    if (this.abi === "win64") return fitsRegister(size) ? { kind: "pieces", pieces: [wholePiece(0, size)] } : { kind: "address" };
    const pieces = eightbytes(this.layouts, type);
    const fractions = pieces?.filter((piece) => isFraction(piece.ll)).length ?? 0;
    const whole = (pieces?.length ?? 0) - fractions;
    if (!pieces || fractions > Math.max(this.fractions, 0) || whole > Math.max(this.whole, 0)) return { kind: "stack" };
    this.fractions -= fractions;
    this.whole -= whole;
    return { kind: "pieces", pieces };
  }

  // What does not come back in registers is written by the callee to an address, which takes a register itself.
  result(type: Type): Passing {
    const { size } = this.layouts.of(type);
    const only = this.abi === "wasm" ? onlyNumber(this.layouts, type) : undefined;
    if (only) return only;
    if (this.abi === "win64" && fitsRegister(size)) return { kind: "pieces", pieces: [wholePiece(0, size)] };
    const pieces = this.abi === "sysv" ? eightbytes(this.layouts, type) : this.abi === "darwin" ? appleResult(this.layouts, type) : undefined;
    if (pieces) return { kind: "pieces", pieces };
    this.whole--;
    return { kind: "address" };
  }
}

const fitsRegister = (size: number): boolean => [1, 2, 4, 8].includes(size);

const wholePiece = (offset: number, size: number): Piece => ({ offset, ll: `i${size * 8}`, size });

const isFraction = (ll: string): boolean => ll === "float" || ll === "double" || ll.startsWith("<");

// WebAssembly: a structure with one number in it is that number.
function onlyNumber(layouts: Layouts, type: Type): Passing | undefined {
  const [only, other] = leavesOf(layouts, type, 0);
  return only && !other ? { kind: "pieces", pieces: [only] } : undefined;
}

// System V: a structure of at most 16 bytes goes by its halves; one of fractions alone goes into a register for those.
function eightbytes(layouts: Layouts, type: Type): Piece[] | undefined {
  const { size } = layouts.of(type);
  if (size > 16) return undefined;
  const leaves = leavesOf(layouts, type, 0);
  // Packed fields that do not lie on their own borders stay in memory.
  if (leaves.some((leaf) => leaf.offset % leaf.size !== 0)) return undefined;
  const pieces: Piece[] = [];
  for (let offset = 0; offset < size; offset += 8) {
    const mine = leaves.filter((leaf) => leaf.offset >= offset && leaf.offset < offset + 8);
    const bytes = Math.min(8, size - offset);
    const [first] = mine;
    if (!first || mine.some((leaf) => !isFraction(leaf.ll))) pieces.push(wholePiece(offset, bytes));
    else pieces.push({ offset, ll: mine.length === 2 ? "<2 x float>" : first.ll, size: bytes });
  }
  return pieces;
}

// Apple silicon. Up to four fractions of one kind go into the registers for those.
function onlyFractions(layouts: Layouts, type: Type): Piece[] | undefined {
  const leaves = leavesOf(layouts, type, 0);
  const [first] = leaves;
  if (!first || leaves.length > 4 || !isFraction(first.ll)) return undefined;
  return leaves.every(({ ll, offset }, at) => ll === first.ll && offset === at * first.size) ? leaves : undefined;
}

// Anything else of at most 16 bytes goes as whole words; what is larger - as the address of a copy.
function appleArgument(layouts: Layouts, type: Type): Passing {
  const { size, align } = layouts.of(type);
  const fractions = onlyFractions(layouts, type);
  if (fractions) return { kind: "whole", ll: `[${fractions.length} x ${fractions[0]?.ll}]`, size };
  if (size > 16) return { kind: "address" };
  if (align === 16) return { kind: "whole", ll: "i128", size: 16 };
  return size > 8 ? { kind: "whole", ll: "[2 x i64]", size: 16 } : { kind: "whole", ll: "i64", size: 8 };
}

function appleResult(layouts: Layouts, type: Type): Piece[] | undefined {
  const { size } = layouts.of(type);
  const fractions = onlyFractions(layouts, type);
  if (fractions || size > 16) return fractions;
  return size > 8 ? [wholePiece(0, 8), wholePiece(8, size - 8)] : [wholePiece(0, size)];
}

// C functions with arguments of any number and kind, and how many are named: Apple silicon takes the others from the
// stack alone, so the compiler has to know them by name.
const variadic: Record<string, number> = {
  ...named(1, "printf scanf sqlite3_config sqlite3_mprintf syscall wprintf"),
  ...named(2, "asprintf curl_easy_getinfo curl_easy_setopt curl_multi_setopt curl_share_setopt dprintf execl execle execlp"),
  ...named(2, "fcntl fprintf fscanf fwprintf ioctl open sem_open shm_open sprintf sqlite3_db_config sscanf syslog"),
  ...named(3, "openat semctl snprintf sqlite3_snprintf swprintf"),
};

function named(count: number, names: string): Record<string, number> {
  return Object.fromEntries(names.split(" ").map((name) => [name, count]));
}

// How many arguments of a call are named when the others have to be told apart.
export function namedArguments(abi: Abi, symbol: string): number | undefined {
  return abi === "darwin" && Object.hasOwn(variadic, symbol) ? variadic[symbol] : undefined;
}

// The numbers that a value consists of.
function leavesOf(layouts: Layouts, type: Type, base: number): Piece[] {
  const layout = layouts.of(type);
  if (layout.size === 0) return [];
  const ll = layouts.scalar(type);
  if (ll) return [{ offset: base, ll, size: layout.size }];
  if (type.kind === "array") {
    const one = layouts.of(type.item).size;
    return Array.from({ length: layout.size / one }, (_, at) => leavesOf(layouts, type.item, base + at * one)).flat();
  }
  if (type.kind === "tuple" || (type.kind === "adt" && type.def.kind !== "enum")) {
    const offsets = layout.variants[0] ?? [];
    return offsets.flatMap((offset, at) => leavesOf(layouts, partType(type, 0, at), base + offset));
  }
  return Array.from({ length: Math.ceil(layout.size / 8) }, (_, at) => wholePiece(base + at * 8, Math.min(8, layout.size - at * 8)));
}
