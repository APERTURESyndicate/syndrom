import { nextOf, type SirFn, type SirStmt } from "./sir.ts";

// A set of small numbers.
export class Bits {
  private readonly words: Uint32Array;

  constructor(size: number, from?: Bits) {
    this.words = from ? from.words.slice() : new Uint32Array((size + 31) >>> 5);
  }

  copy(): Bits {
    return new Bits(0, this);
  }

  has(at: number): boolean {
    return ((this.words[at >>> 5] ?? 0) & (1 << (at & 31))) !== 0;
  }

  add(at: number): void {
    this.words[at >>> 5] = (this.words[at >>> 5] ?? 0) | (1 << (at & 31));
  }

  delete(at: number): void {
    this.words[at >>> 5] = (this.words[at >>> 5] ?? 0) & ~(1 << (at & 31));
  }

  // Returns whether anything was new.
  addAll(other: Bits): boolean {
    let isChanged = false;
    for (let at = 0; at < this.words.length; at++) {
      const old = this.words[at] ?? 0;
      const all = (old | (other.words[at] ?? 0)) >>> 0;
      if (all !== old) {
        this.words[at] = all;
        isChanged = true;
      }
    }
    return isChanged;
  }
}

export function previousOf(sir: SirFn): number[][] {
  const previous: number[][] = sir.blocks.map(() => []);
  sir.blocks.forEach((block, at) => {
    for (const to of nextOf(block.term)) previous[to]?.push(at);
  });
  return previous;
}

export type Loop = { head: number; body: Set<number> };

// Loops that have no other loop inside, by their first blocks.
export function innermostLoops(sir: SirFn): Loop[] {
  // A way back leads to a block whose own ways are still being followed; -(at + 1) stands for the end of `at`.
  const back = new Map<number, number[]>();
  const open = sir.blocks.map(() => false);
  const seen = sir.blocks.map(() => false);
  const queue = [0];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    const block = sir.blocks[at];
    if (at < 0) open[-at - 1] = false;
    if (!block || seen[at]) continue;
    seen[at] = true;
    open[at] = true;
    const next = nextOf(block.term);
    for (const to of next) if (open[to]) back.set(to, [...(back.get(to) ?? []), at]);
    queue.push(-at - 1, ...next);
  }
  const previous = previousOf(sir);
  const loops = [...back].map(([head, ends]) => {
    const body = new Set([head]);
    const more = [...ends];
    for (let at = more.pop(); at !== undefined; at = more.pop()) {
      if (body.has(at)) continue;
      body.add(at);
      more.push(...(previous[at] ?? []));
    }
    return { head, body };
  });
  const isInnermost = ({ head, body }: Loop): boolean => !loops.some((other) => other.head !== head && body.has(other.head));
  return loops.filter(isInnermost).sort((a, b) => a.head - b.head);
}

// Runs `pass` over the blocks until nothing changes: `links` tells which blocks to look at again after a change.
export function settle(count: number, links: (at: number) => number[], isForward: boolean, pass: (at: number) => boolean): void {
  const waiting = new Set<number>();
  for (let at = 0; at < count; at++) waiting.add(isForward ? at : count - 1 - at);
  while (waiting.size > 0) {
    for (const at of waiting) {
      waiting.delete(at);
      if (pass(at)) for (const other of links(at)) waiting.add(other);
    }
  }
}

// So many calls make a function long: what LLVM copies into it from others costs it more than time in proportion.
const LONG = 100;

// By blocks, whether they run at most once in a call of a long function; nothing when the function is not long.
export function callsOnce(sir: SirFn): boolean[] | undefined {
  const isCall = ({ kind }: SirStmt): boolean => kind === "call" || kind === "invoke" || kind === "drop";
  const calls = sir.blocks.map((block) => block.stmts.filter(isCall).length);
  if (calls.reduce((all, one) => all + one, 0) < LONG) return undefined;
  const once = outsideLoops(sir);
  const count = calls.reduce((all, one, at) => (once[at] ? all + one : all), 0);
  return count >= LONG ? once : undefined;
}

// By blocks, whether they can be reached and never come round to themselves.
function outsideLoops(sir: SirFn): boolean[] {
  // Where the ways out of the blocks have all been followed, one after another; -(at + 1) stands for the end of `at`.
  const order: number[] = [];
  const seen = sir.blocks.map(() => false);
  const queue = [0];
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    const block = sir.blocks[at];
    if (at < 0) order.push(-at - 1);
    if (!block || seen[at]) continue;
    seen[at] = true;
    queue.push(-at - 1, ...nextOf(block.term));
  }
  // Taken from the last one, what leads to a block and has not been taken yet lies in one loop with it.
  const previous = previousOf(sir);
  const once = sir.blocks.map(() => false);
  for (const start of order.toReversed()) {
    if (!seen[start]) continue;
    seen[start] = false;
    queue.push(start);
    once[start] = !previous[start]?.includes(start);
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      for (const from of previous[at] ?? []) {
        if (!seen[from]) continue;
        seen[from] = false;
        once[start] = false;
        queue.push(from);
      }
    }
  }
  return once;
}
