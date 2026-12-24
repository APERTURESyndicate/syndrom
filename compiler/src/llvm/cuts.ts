// Which calls a cancelled task may leave in the middle. A task is cut short only where it waits, so a check stands
// only after calls that can come to a wait: through functions they name, function values and tables of a `dyn`.
// That is known when the whole program has been written down, so until then the text has marks in these places.
export class Cuts {
  // Who is left in the middle when the function with this key is: functions, kinds of function values, table entries.
  private readonly callers = new Map<string, Set<string>>();
  private readonly waits = new Set<string>();
  private readonly keys: string[] = [];

  addWait(symbol: string): void {
    this.waits.add(symbol);
  }

  addCall(from: string, to: string): void {
    const known = this.callers.get(to) ?? new Set<string>();
    known.add(from);
    this.callers.set(to, known);
  }

  private site(key: string): number {
    return this.keys.push(key) - 1;
  }

  // Around a call that has to end before the task can be cancelled.
  whole(key: string): { open: string; close: string } {
    const at = this.site(key);
    return { open: `;whole 1 ${at}`, close: `;whole -1 ${at}` };
  }

  // The end of a block that a call has filled.
  check(key: string, to: string, unwind: string): string {
    return `br label %${to} ;check ${this.site(key)} ${unwind}`;
  }

  private settle(): void {
    for (const symbol of this.waits) for (const caller of this.callers.get(symbol) ?? []) this.waits.add(caller);
  }

  // Puts code in the place of the marks.
  apply(parts: string[]): string[] {
    this.settle();
    const isCut = (at: string): boolean => this.waits.has(this.keys[Number(at)] ?? "");
    return parts.map((part) =>
      part
        .replace(/^ {2};whole (-?1) (\d+)$/gm, (_, by: string, at: string) => (isCut(at) ? `  call void @syn_shield(i64 ${by})` : ""))
        .replace(/^ {2}br label %(\w+) ;check (\d+) (\w+)$/gm, (_, to: string, at: string, unwind: string) => {
          if (!isCut(at)) return `  br label %${to}`;
          return `  %cut${at} = call i1 @syn_is_cut()\n  br i1 %cut${at}, label %${unwind}, label %${to}, !prof !0`;
        }),
    );
  }
}
