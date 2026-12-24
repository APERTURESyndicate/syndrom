import { DiagError, type Span } from "../diag.ts";
import type * as ast from "../parse/ast.ts";
import { fail } from "../parse/cursor.ts";
import { placeIn } from "../parse/literal-place.ts";
import type { Hir } from "../sema/hir.ts";
import { isResult } from "../sema/solve.ts";
import { derefType, isAdt, showType } from "../sema/types.ts";
import { failQuietly } from "./cx.ts";
import { Exprs } from "./expr.ts";

type StrExpr = ast.ExprOf<"str">;

// What stands for `{…}` in the text of a query while it is looked through: a value and a quoted name.
const valueMark = "\0";
const nameMark = "\u0001";
// Computing at build time was stopped by its limits, not by a mistake.
const overLimit = /stopped: more than /;

// The literals of `:regex` and `:sql`. The library that will use them reads them while the program is built.
export abstract class Literals extends Exprs {
  // The ready-made automaton lies in the program; at run time it is only copied.
  regexOf(init: ast.Expr | undefined, span: Span): Hir {
    if (!init) fail("E1101", span, 'the `:regex` marker needs a pattern: num_re:regex raw "\\d+"');
    const count = init.kind === "str" ? init.parts.find((part) => "expr" in part && part.expr.kind === "int") : undefined;
    if (count) fail("E4001", count.span ?? init.span, 'a repeat count reads as interpolation here: write `raw "a{2}"` or `"a{{2}}"`');
    const pattern = this.program.evaluate(this.value(init, this.program.langType("str"), "a `:regex` pattern"), this.module);
    const read = this.callIn("std/regex", "_regex_parts", [], [this.borrow(pattern, false)], span);
    const parts = this.partsOf(read, init.span);
    const wrong = this.askText("std/regex", "_regex_problem", parts);
    if (wrong !== "") {
      const [, at, message = wrong] = /^pattern, character (\d+): ([^]*)$/.exec(wrong) ?? [];
      const isExact = at !== undefined && init.kind === "str" && init.parts.every((part) => "text" in part);
      fail("E4001", isExact ? placeIn(init, Number(at) - 1) : init.span, isExact ? `pattern: ${message}` : wrong);
    }
    return this.callIn("std/regex", "_regex_of", [], [this.borrow(parts, false)], span);
  }

  private partsOf(read: Hir, span: Span): Hir {
    try {
      return this.program.evaluate(read, this.module);
    } catch (error) {
      const isTooBig = error instanceof DiagError && error.diags.some(({ message }) => overLimit.test(message));
      if (isTooBig) fail("E4001", span, "the pattern is too big to be compiled together with the program: compile it at run time with `regex.compile:safe`");
      throw error;
    }
  }

  private askText(module: string, name: string, about: Hir): string {
    const answer = this.program.evaluate(this.callIn(module, name, [], [this.borrow(about, false)], about.span), this.module);
    if (answer.kind !== "str") throw new Error(`${name}: no text`);
    return answer.text;
  }

  sqlOf(init: ast.Expr | undefined, span: Span): Hir {
    if (!init) fail("E1101", span, 'the `:sql` marker needs a query: q:sql "SELECT name FROM players WHERE id = {id}"');
    if (init.kind !== "str") fail("E2101", init.span, "a `:sql` query is a string written right in the code: only there do interpolations become parameters; for text built at run time use `db.sql:safe text params`");
    return this.sqlQuery(init);
  }

  // A plain literal is a query without parameters; in one with `{…}` the author has to say that they are parameters.
  override sqlLiteral(expr: StrExpr): Hir {
    const hole = expr.parts.find((part) => "expr" in part);
    if (hole) fail("E2101", hole.span ?? expr.span, 'an interpolation in an ordinary string is a part of the text, not a parameter: build the query with the marker, `q:sql "… {id}"`, and pass `q`');
    return this.sqlQuery(expr);
  }

  // `db.sql "… {id}" […]`: nothing but a quoted name may go into the text itself.
  override checkSqlText(expr: ast.Expr | undefined): void {
    if (expr?.kind !== "str") return;
    for (const part of expr.parts) {
      if (!("expr" in part) || isAdt(derefType(this.expr(part.expr).type), "sqlname")) continue;
      fail("E2101", part.span ?? expr.span, 'a value is pasted into the text of the query: build it with the marker, `q:sql "… {id}"`; `db.name:safe` gives a table or column name');
    }
  }

  private sqlQuery(expr: StrExpr): Hir {
    const { span, parts } = expr;
    const strType = this.program.langType("str");
    const found = parts.map((part) => ("expr" in part ? { ...part, ...this.sqlValue(part.expr) } : part));
    const seen = found.map((part) => ("text" in part ? part.text : part.isName ? nameMark : valueMark)).join("");
    this.checkSql(expr, seen);
    const texts = found.map((part): StrExpr["parts"][number] => ("text" in part || part.isName ? part : { text: "?" }));
    const text = this.expr({ kind: "str", parts: texts, isRaw: expr.isRaw, span }, strType);
    const values = found.flatMap((part) => ("place" in part && !part.isName ? [this.sqlParam(part.place)] : []));
    const params = this.collection("list", this.program.langType("synxvalue"), values, span);
    return this.callIn("std/db", "_sql_query", [], [text, params], span);
  }

  private checkSql(expr: StrExpr, seen: string): void {
    const { parts, span } = expr;
    const own = parts.map((part) => ("text" in part ? part.text : "")).join("");
    if (own.includes(valueMark) || own.includes(nameMark)) fail("E1001", span, "the query has a control character in it");
    const wrong = this.askText("std/db", "_sql_problem", { kind: "str", text: seen, type: this.program.langType("str"), span });
    if (wrong === "") return;
    const [at, message = ""] = wrong.split("\u0001");
    fail("E7001", Number(at) < 0 ? span : placeIn(expr, Number(at)), `SQL: ${message}`);
  }

  private sqlValue(expr: ast.Expr): { place: Hir; isName: boolean } {
    const place = this.bare(this.expr(expr));
    if (place.type.kind === "error") failQuietly();
    if (isAdt(place.type, "sqlname")) return { place, isName: true };
    if (!this.solver.has(place.type, "_sqlvalue")) {
      if (isResult(place.type)) this.rejectWrapped(place, "an SQL parameter needs the value itself");
      const known = place.type.kind === "int" ? "an integer in SQL is at most an `int`, convert it with `to_int:safe`" : "numbers, bool, str, list<u8> and options of these work";
      fail("E2101", expr.span, `\`${showType(place.type)}\` cannot be an SQL parameter: ${known}`);
    }
    return { place, isName: false };
  }

  private sqlParam(place: Hir): Hir {
    const fn = this.solver.trait("_sqlvalue").methods.get("_to_sql");
    if (!fn) throw new Error("sqlParam: _SqlValue has no _to_sql");
    const args = [this.borrow(place, false)];
    return { kind: "call", fn, typeArgs: [place.type], args, type: this.program.langType("synxvalue"), span: place.span };
  }
}
