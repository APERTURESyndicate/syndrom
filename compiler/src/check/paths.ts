import type * as ast from "../parse/ast.ts";

// `std.fs` as it stands in the source.
export function pathOf(expr: ast.Expr): string {
  if (expr.kind === "name") return expr.name;
  if (expr.kind === "index") return `${pathOf(expr.base)}.${expr.at}`;
  return expr.kind === "field" ? `${pathOf(expr.base)}.${expr.name.name}` : "…";
}
