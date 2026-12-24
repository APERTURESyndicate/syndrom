import { checkFn } from "../check/stmt.ts";
import { DiagError, type Diag } from "../diag.ts";
import type { Program } from "../sema/collect.ts";
import type { Fn } from "../sema/defs.ts";
import type { Body } from "../sema/hir.ts";
import { checkBorrows } from "./borrow.ts";
import { lowerBody, type Source } from "./lower.ts";
import { settleMoves } from "./moves.ts";
import type { SirFn } from "./sir.ts";

// The middle form of every function that is needed, made once.
export class SirStore {
  private readonly made = new Map<Fn, SirFn>();
  readonly diags: Diag[] = [];

  constructor(readonly program: Program) {}

  // What has been made already.
  known(fn: Fn): SirFn | undefined {
    return this.made.get(fn);
  }

  of(fn: Fn): SirFn {
    const known = this.made.get(fn);
    if (known) return known;
    const before = this.program.diags.length;
    checkFn(this.program, fn);
    const { body, module, typeParams, name, ret, span } = fn;
    // Its mistakes are reported already, and there is nothing whole to lower.
    if (fn.state === "failed") throw new DiagError(this.program.diags.slice(before));
    if (!body) throw new Error(`\`${name}\` has no body`);
    const sir = this.lower(body, { name, module, typeParams, ret, span, fn });
    this.made.set(fn, sir);
    return sir;
  }

  lower(body: Body, source: Source): SirFn {
    const sir = lowerBody(this.program, body, source);
    this.settle(sir);
    return sir;
  }

  private settle(sir: SirFn): void {
    const moves = settleMoves(sir);
    // Where a value is used after it has gone, the loans say nothing new.
    const diags = moves.length > 0 ? moves : checkBorrows(sir, this.program.solver);
    if (diags.length > 0 && sir.module.isStd) throw new DiagError(diags);
    this.diags.push(...diags);
    for (const { stmts } of sir.blocks) {
      for (const stmt of stmts) if (stmt.kind === "assign" && stmt.value.kind === "closure") this.settle(stmt.value.body);
    }
  }
}
