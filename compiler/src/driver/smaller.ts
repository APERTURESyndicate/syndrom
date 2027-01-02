// A test that makes its own values has failed: the runner looks for a smaller example that fails at the same place. The
// program itself makes the values and cuts them down, see std/core/_tries.synd; here is only what it is to try next. The
// numbers of the cuts are the same every time, so the answer is too, unless the time has run out.

const mostRuns = 300;
const mostMs = 10_000;
const mostShown = 200;

export const trySign = "\x1e";
export const afterSign = (text: string): string => text.slice(text.lastIndexOf(trySign) + 1);

export type Ended = { code: number; isHung: boolean; stderr: string };

// Where the program has stopped, `trap: … at main.synd:5:2`; another end is known by its code.
export function placeOf({ code, stderr }: Ended): string {
  const trap = afterSign(stderr).split("trap: ").at(-1) ?? "";
  return /^.* at (.*:\d+:\d+)$/m.exec(trap)?.[1] ?? `${code}`;
}

export class Search {
  private readonly cuts: number[] = [];
  private from = 0;
  // Whether something smaller has been found since all the cuts were last tried from the first one.
  private hasMoved = false;
  private isOver = false;
  private runs = 0;
  private readonly start = performance.now();

  constructor(
    private readonly turn: string,
    private readonly place: string,
  ) {}

  get leftMs(): number {
    return mostMs - (performance.now() - this.start);
  }

  // The way to the smallest example so far; nothing when the first one is still it.
  get found(): string | undefined {
    return this.cuts.length > 0 ? this.way : undefined;
  }

  // What the next process is to try; nothing when the search is over.
  next(): string | undefined {
    if (this.isOver || this.runs >= mostRuns || this.leftMs <= 0) return undefined;
    this.runs++;
    return `${this.way}:${this.from}`;
  }

  // The process has ended by itself when nothing else fails, and otherwise with the cut whose number it said last.
  hear(ended: Ended): void {
    const cut = Number.parseInt(ended.stderr.includes(trySign) ? afterSign(ended.stderr) : "", 10);
    if (ended.isHung) this.isOver = true;
    else if (ended.code === 0) {
      this.isOver = !this.hasMoved;
      this.hasMoved = false;
      this.from = 0;
    } else if (Number.isNaN(cut)) this.isOver = true;
    else if (this.isSame(ended)) {
      this.cuts.push(cut);
      this.from = cut;
      this.hasMoved = true;
    } else this.from = cut + 1;
  }

  isSame(ended: Ended): boolean {
    return !ended.isHung && ended.code !== 0 && placeOf(ended) === this.place;
  }

  private get way(): string {
    return [this.turn, ...this.cuts].join(".");
  }
}

// The line about a `test:instant` without values, which fails only when its tasks do not take turns as they usually do.
export function aboutOrder(turn: string, seed: number): string {
  return `the tasks took turns in another order (try ${Number(turn) + 1}, --seed ${seed})`;
}

// The line about the values that the search has begun with.
export function aboutFirst(values: string, turn: string, seed: number): string {
  const letters = Array.from(values);
  const shown = letters.length > mostShown ? `${letters.slice(0, mostShown).join("")}…` : values;
  return `the first that failed: ${shown} (try ${Number(turn) + 1}, --seed ${seed})`;
}
