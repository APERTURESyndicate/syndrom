import type { Diag } from "../diag.ts";
import type * as ast from "../parse/ast.ts";

const isUpper = (name: string): boolean => /^\p{Lu}/u.test(name);

// Whether the value is there at once: no call that could wait stands in it.
function isReady(expr: ast.Expr): boolean {
  switch (expr.kind) {
    case "name":
    case "int":
    case "float":
    case "measure":
    case "bool":
    case "none":
    case "unit":
      return true;
    case "str":
      return expr.parts.every((part) => !("expr" in part));
    case "field":
      return isReady(expr.base);
    case "list":
    case "tuple":
      return expr.items.every(isReady);
    case "seq": {
      const { head, args } = expr;
      const only = args[0]?.value;
      if (args.length === 1 && only?.kind === "name" && only.name === "clone") return isReady(head);
      return makes(head) && args.every(({ value }) => isReady(value));
    }
    default:
      return false;
  }
}

// `Player …`, `shop.Item<int> …`, `some …`: a value is put together, nothing is called.
function makes(head: ast.Expr): boolean {
  if (head.kind === "generic") return makes(head.base);
  if (head.kind === "field") return isUpper(head.name.name);
  return head.kind === "name" && (isUpper(head.name) || head.name === "some" || head.name === "ok");
}

// A task belongs to the function it is written in: at the end of the body nobody is left to wait for it.
export function lostTasks(body: ast.Stmt[]): Diag[] {
  const found: Diag[] = [];
  const last = body.at(-1);
  let at = body.length - (last?.kind === "ret" && last.values.every(isReady) ? 2 : 1);
  for (; at >= 0; at--) {
    const stmt = body[at];
    if (stmt?.kind !== "task" && stmt?.kind !== "every") break;
    const message = `\`${stmt.kind}\` stops when the function ends, and nothing after it waits: start it in the function that goes on, or keep the job (\`job task f x\`)`;
    found.push({ code: "W8009", span: stmt.span, message });
  }
  return found;
}
