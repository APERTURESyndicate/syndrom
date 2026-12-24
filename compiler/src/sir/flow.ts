import { nextOf, type SirFn } from "./sir.ts";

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
