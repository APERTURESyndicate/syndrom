import { DiagError, type Diag, type Span } from "../diag.ts";
import { showType, type Type, type TypeParam } from "./types.ts";

// `struct Grid<N>`: that `N` is a number is told by how it is used, `array<int, N>` or `N - 1`. The place of the use
// may be read later than `Grid<16>`, or lie in another function, so a pair that says nothing yet waits.
type Pair = { param: TypeParam; arg: Type; owner: string; span: Span };

// What `array<int, N>` and `N - 1` ask of `N`, and what `list<T>` asks of `T`.
export const sizePlace: TypeParam = { id: -1, name: "", bounds: [], role: "size" };
export const typePlace: TypeParam = { id: -2, name: "", bounds: [], role: "type" };

export class Sizes {
  private waiting: Pair[] = [];
  private readonly diags: Diag[] = [];

  // `arg` stands where `param` is declared.
  link(param: TypeParam, arg: Type | undefined, owner: string, span: Span): void {
    if (!arg || arg.kind === "error") return;
    const pair = { param, arg, owner, span };
    const answer = settle(pair);
    if (answer === "wrong") throw new DiagError([mistake(pair)]);
    if (answer === "unknown") this.waiting.push(pair);
  }

  // The mistakes of the pairs that have waited.
  wrong(): Diag[] {
    for (let left = -1; left !== this.waiting.length; ) {
      left = this.waiting.length;
      this.waiting = this.waiting.filter((pair) => {
        const answer = settle(pair);
        if (answer === "wrong") this.diags.push(mistake(pair));
        return answer === "unknown";
      });
    }
    return this.diags;
  }
}

function settle({ param, arg }: Pair): "right" | "wrong" | "unknown" {
  const role = arg.kind === "param" ? arg.param.role : arg.kind === "count" ? "size" : "type";
  if (!param.role) return "unknown";
  if (role) return role === param.role ? "right" : "wrong";
  if (arg.kind === "param") arg.param.role = param.role;
  return "right";
}

function mistake({ param, arg, owner, span }: Pair): Diag {
  const given = showType(arg);
  const wanted = param.role === "size" ? "a number" : "a type";
  const isNamed = arg.kind === "param";
  const found = param.role === "size" ? "a type" : "a number";
  const message = param.name === "" ? `\`${given}\` is ${found} here, not ${wanted}` : `\`${param.name}\` of \`${owner}\` is ${wanted}, and \`${given}\` is ${found}${isNamed || param.role !== "size" ? "" : `: \`${owner}<16>\``}`;
  return { code: "E2101", span, message };
}
