import type { Hold } from "../sir/sir.ts";

// Which calls may be left in the middle. A cancelled task is cut short only where it waits, and under `_guarded` a trap
// cuts short what runs there, so a check stands only after calls that can come to one of the two: through functions they
// name, function values and tables of a `dyn`. That is known when the whole program has been written down, so until then
// the text has marks in these places.
export class Cuts {
  private readonly waits = new Reach();
  private readonly traps = new Reach();
  private readonly keys: string[] = [];

  addWait(symbol: string): void {
    this.waits.add(symbol);
  }

  addTrap(symbol: string): void {
    this.traps.add(symbol);
  }

  // Who is left in the middle when what it calls is.
  addCall(from: string, to: string): void {
    this.waits.link(from, to);
  }

  addRisk(from: string, to: string): void {
    this.traps.link(from, to);
  }

  private site(key: string): number {
    return this.keys.push(key) - 1;
  }

  // Around a call during which the task cannot be cancelled. `exit` looks only at the low half of the word that counts
  // such calls, so those of a `defer` go to the high half.
  whole(key: string, hold: Hold): { open: string; close: string } {
    const at = this.site(key);
    const by = hold === "whole" ? 1 : 2 ** 32;
    return { open: `;whole ${by} ${at}`, close: `;whole -${by} ${at}` };
  }

  // Around a call in which a trap still ends the program: whoever calls cannot be left in the middle.
  firm(key: string): { open: string; close: string } {
    const at = this.site(key);
    return { open: `;firm 1 ${at}`, close: `;firm -1 ${at}` };
  }

  // The end of a block that a call has filled: what may cut it short, a wait, a trap or both.
  check(key: string, to: string, unwind: string, by: { wait: boolean; trap: boolean }): string {
    return `br label %${to} ;check ${this.site(key)} ${unwind} ${by.wait ? 1 : 0}${by.trap ? 1 : 0}`;
  }

  // Puts code in the place of the marks; for a debugger the line stands behind them.
  apply(parts: string[]): string[] {
    this.waits.settle();
    this.traps.settle();
    const has = (all: Reach, at: string): boolean => all.has(this.keys[Number(at)] ?? "");
    return parts.map((part) => {
      let count = 0;
      return part
        .replace(/^ {2};whole (-?\d+) (\d+)$/gm, (_, by: string, at: string) => (has(this.waits, at) ? `  call void @syn_shield(i64 ${by})` : ""))
        .replace(/^ {2};firm (-?1) (\d+)$/gm, (_, by: string, at: string) => (has(this.traps, at) ? `  call void @syn_firm(i64 ${by})` : ""))
        .replace(/^ {2}br label %(\w+) ;check (\d+) (\w+) (\d)(\d)/gm, (_, to: string, at: string, unwind: string, wait: string, trap: string) => {
          if (!(wait === "1" && has(this.waits, at)) && !(trap === "1" && has(this.traps, at))) return `  br label %${to}`;
          const cut = `%cut${count++}`;
          return `  ${cut} = call i1 @syn_is_cut()\n  br i1 ${cut}, label %${unwind}, label %${to}, !prof !0`;
        });
    });
  }
}

// All that leads to some places, by keys: functions, kinds of function values, table entries.
class Reach {
  private readonly callers = new Map<string, Set<string>>();
  private readonly found = new Set<string>();

  add(key: string): void {
    this.found.add(key);
  }

  link(from: string, to: string): void {
    const known = this.callers.get(to) ?? new Set<string>();
    known.add(from);
    this.callers.set(to, known);
  }

  settle(): void {
    for (const key of this.found) for (const caller of this.callers.get(key) ?? []) this.found.add(caller);
  }

  has(key: string): boolean {
    return this.found.has(key);
  }
}
