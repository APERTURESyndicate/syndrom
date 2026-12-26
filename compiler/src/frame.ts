// The line of the code that a message is about, and a mark under the place.
import { readFileSync } from "node:fs";
import type { Span } from "./diag.ts";

// How many signs of a long line are shown, how far from its beginning a place may be, and how much is left before it.
const mostShown = 100;
const farAway = 70;
const before = 50;

const odd = /[\0-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const joined = /[\u0300-\u036f\u200d\ufe0f]/;
const wide =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

// How many columns of a terminal a sign takes.
const widthOf = (sign: string): number => (joined.test(sign) ? 0 : wide.test(sign) ? 2 : 1);

// A sign as it is shown. In the space before a line a tab and a space look the same, so there they are drawn.
function cellOf(sign: string, isDrawn: boolean): [string, number] {
  if (sign === "\t") return [isDrawn ? "→   " : "    ", 4];
  if (sign === " " && isDrawn) return ["·", 1];
  return odd.test(sign) ? [" ", 1] : [sign, widthOf(sign)];
}

// The files are read once for all the messages of one command.
export class Frames {
  private readonly pages = new Map<string, string[]>();

  // Nothing for a file that is not there and for `.synx`: a file of settings may hold a secret.
  under({ file, line, col, len }: Span): string {
    if (!file.endsWith(".synd")) return "";
    const signs = [...(this.linesOf(file)[line - 1] ?? "").replace(/\r$/, "")];
    if (signs.length === 0) return "";
    const at = Math.max(0, Math.min(col - 1, signs.length));
    const found = signs.findIndex((sign) => sign !== " " && sign !== "\t");
    const lead = found < 0 ? signs.length : found;
    const isInLead = at < lead;
    let from = isInLead ? 0 : lead;
    if (at - from > farAway) from = at - before;
    const till = Math.min(from + mostShown, signs.length);
    const isCut = from > lead;
    let [shown, pad, marks] = [isCut ? "…" : "", isCut ? " " : "", ""];
    for (let i = from; i < till; i++) {
      const [cell, width] = cellOf(signs[i] ?? "", isInLead && i < lead);
      shown += cell;
      if (i < at) pad += " ".repeat(width);
      else if (i < at + Math.max(len, 1)) marks += "^".repeat(width);
    }
    if (till < signs.length) shown += "…";
    const number = String(line);
    return `\n  ${number} | ${shown.trimEnd()}\n  ${" ".repeat(number.length)} | ${pad}${marks || "^"}`;
  }

  // For lines that are in no file.
  know(file: string, text: string): void {
    this.pages.set(file, text.split("\n"));
  }

  // The same for a program that has stopped: the last line of what it wrote names the place.
  underTrap(output: string): string {
    const last = output.trimEnd().split("\n").at(-1) ?? "";
    const [, file = "", line, col] = /^(.+):(\d+):(\d+)$/.exec(last.slice(last.lastIndexOf(" at ") + 4)) ?? [];
    return last.startsWith("trap: ") ? this.under({ file, line: Number(line), col: Number(col), len: 1 }) : "";
  }

  private linesOf(file: string): string[] {
    const known = this.pages.get(file);
    if (known) return known;
    let lines: string[] = [];
    try {
      lines = readFileSync(file, "utf8").split("\n");
    } catch {
      // A file of the library that lies inside of the compiler, or one that is gone already.
    }
    this.pages.set(file, lines);
    return lines;
  }
}
