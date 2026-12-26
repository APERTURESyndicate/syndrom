import type { Diag } from "../diag.ts";
import { Frames } from "../frame.ts";
import { formatSource } from "../fmt/format.ts";
import { Files } from "./files.ts";
import type { Host } from "./host.ts";
import { prepare, type PlayMode, type Ready, type Told } from "./play.ts";

// What a page and the thread with the compiler say to each other. The page cannot be asked for a line of input while the
// program stands still, so the program stops there, and when the line has come it runs again from its beginning: with the
// same clock and the same chance, and without a word of what has been said already.

export type Order =
  | { kind: "play"; mode: PlayMode; files: Record<string, string>; entry: string; args?: string[]; language?: string }
  // A part of the input, with the end of its line; the last one says that nothing more will come.
  | { kind: "input"; text: string; isLast?: boolean }
  | { kind: "format"; file: string; text: string };

export type Mistake = Diag & { frame: string };
export type Said =
  | { kind: "text"; to: "out" | "err"; text: string }
  | { kind: "ask" }
  | { kind: "done"; mistakes: Mistake[]; warnings: Mistake[]; exit?: number; tests?: Told[]; ms: number }
  | { kind: "formatted"; text?: string; mistakes: Mistake[] };

// The program wants more input than there is.
class Wanting extends Error {}
class Flood extends Error {}

const mostOutput = 4 << 20;
const mostKept = 1 << 20;
// So many pieces of output are told at once, one by one; after that they are gathered.
const manyPieces = 500;
const gatherMs = 40;
const gatherBytes = 1 << 15;

export class Session {
  private ready: Ready | undefined;
  private order: Extract<Order, { kind: "play" }> | undefined;
  private input = new Uint8Array();
  private isInputOver = false;
  // What the clock and the chance have said so far.
  private readonly kept: { numbers: number[]; chances: Uint8Array[]; isFull: boolean } = { numbers: [], chances: [], isFull: false };
  private shown = 0;

  constructor(
    private readonly say: (said: Said) => void,
    private readonly setFiles: (files: Record<string, string>) => void,
  ) {}

  take(order: Order): void {
    if (order.kind === "format") return this.format(order.file, order.text);
    if (order.kind === "input") {
      const more = new TextEncoder().encode(order.text);
      const input = new Uint8Array(this.input.length + more.length);
      input.set(this.input);
      input.set(more, this.input.length);
      const before = this.input.length;
      this.input = input;
      this.isInputOver = order.isLast ?? false;
      return this.run(before);
    }
    this.order = order;
    this.input = new Uint8Array();
    this.isInputOver = false;
    Object.assign(this.kept, { numbers: [], chances: [], isFull: false });
    this.shown = 0;
    this.setFiles(order.files);
    const started = performance.now();
    this.ready = prepare(order.entry, order.mode);
    const { mistakes, warnings, start } = this.ready;
    if (start) this.run(0);
    else this.say({ kind: "done", mistakes: framed(mistakes), warnings: framed(warnings), ms: performance.now() - started });
  }

  private format(file: string, text: string): void {
    this.setFiles({ [file]: text });
    const { mistakes } = prepare(file, "parse");
    this.say({ kind: "formatted", mistakes: framed(mistakes), ...(mistakes.length === 0 && { text: formatSource(file, text) }) });
  }

  private run(replayed: number): void {
    const { ready, order } = this;
    if (!ready?.start || !order) return;
    const told = new Teller(this.say, this.shown);
    const started = performance.now();
    const warnings = framed(ready.warnings);
    try {
      const { exit, tests } = ready.start(this.host(told, order, replayed));
      told.flush();
      this.say({ kind: "done", mistakes: [], warnings, ms: performance.now() - started, ...(exit !== undefined && { exit }), ...(tests && { tests }) });
    } catch (error) {
      told.flush();
      if (error instanceof Wanting && !this.kept.isFull) {
        this.shown = told.size;
        this.say({ kind: "ask" });
        return;
      }
      if (!(error instanceof Wanting || error instanceof Flood)) throw error;
      const why = error instanceof Flood ? "it has written more than 4 MB" : "it has run too long before it asked for input";
      this.say({ kind: "text", to: "err", text: `the program is stopped: ${why}\n` });
      this.say({ kind: "done", mistakes: [], warnings, ms: performance.now() - started, exit: 101 });
    }
  }

  private host(told: Teller, order: Extract<Order, { kind: "play" }>, replayed: number): Host {
    const { kept, input } = this;
    let [number, chance, read] = [0, 0, 0];
    // What has happened already is not waited for again.
    const isReplay = (): boolean => read < replayed;
    const recall = (get: () => number): number => {
      const known = kept.numbers[number++];
      if (known !== undefined) return known;
      const value = get();
      if (kept.numbers.length < mostKept) kept.numbers.push(value);
      else kept.isFull = true;
      return value;
    };
    return {
      // Every run begins with the files as the page has them.
      files: new Files(order.files),
      out: (bytes) => told.tell("out", bytes),
      err: (bytes) => told.tell("err", bytes),
      read: (size) => {
        const part = input.subarray(read, read + size);
        if (part.length === 0 && !this.isInputOver) throw new Wanting();
        read += part.length;
        return part;
      },
      now: () => recall(() => performance.now()),
      clock: () => recall(() => Date.now()),
      offset: (seconds) => {
        const minutes = new Date(seconds * 1000).getTimezoneOffset();
        return Number.isNaN(minutes) ? 0 : -minutes * 60;
      },
      // A thread of a page has nothing better to wait with.
      sleep: (ms) => {
        if (isReplay()) return;
        told.flush();
        const end = performance.now() + ms;
        while (performance.now() < end);
      },
      entropy: (to) => {
        const known = kept.chances[chance++];
        if (known) return to.set(known);
        crypto.getRandomValues(to);
        if (kept.chances.length < mostKept) kept.chances.push(to.slice());
        else kept.isFull = true;
      },
      ask: (what) => (what === 0 ? (order.args ?? []).map((arg) => `${arg}\0`).join("") : what === 2 ? (order.language ?? "en") : undefined),
    };
  }
}

const framed = (diags: Diag[]): Mistake[] => {
  const frames = new Frames();
  return diags.map((diag) => ({ ...diag, frame: frames.under(diag.span) }));
};

// Gives the page what the program writes, but for the first `skipped` bytes: it has them. Signs are never cut in halves.
class Teller {
  size = 0;
  private pieces = 0;
  private last = 0;
  private waiting: { to: "out" | "err"; text: string } | undefined;
  private readonly decoders = { out: new TextDecoder(), err: new TextDecoder() };

  constructor(
    private readonly say: (said: Said) => void,
    private readonly skipped: number,
  ) {}

  tell(to: "out" | "err", bytes: Uint8Array): void {
    const known = Math.min(Math.max(this.skipped - this.size, 0), bytes.length);
    this.size += bytes.length;
    const text = this.decoders[to].decode(bytes.subarray(known), { stream: true });
    if (this.waiting && this.waiting.to !== to) this.flush();
    if (this.waiting) this.waiting.text += text;
    else this.waiting = { to, text };
    const isTime = ++this.pieces < manyPieces || this.waiting.text.length > gatherBytes || performance.now() - this.last > gatherMs;
    if (isTime) this.flush();
    if (this.size > mostOutput) throw new Flood();
  }

  flush(): void {
    if (this.waiting && this.waiting.text !== "") this.say({ kind: "text", ...this.waiting });
    this.waiting = undefined;
    this.last = performance.now();
  }
}
