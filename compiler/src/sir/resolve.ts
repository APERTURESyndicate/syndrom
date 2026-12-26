import type { Program } from "../sema/collect.ts";
import type { Fn } from "../sema/defs.ts";
import { showType, type Type } from "../sema/types.ts";
import type { Glue } from "./glue.ts";

// What a call means once the types are known.
export type Resolved =
  | { kind: "intrinsic"; name: string }
  | { kind: "foreign" }
  | { kind: "fn"; fn: Fn; typeArgs: Type[] }
  // An operation of a `dyn`: its number in the table.
  | { kind: "virtual"; index: number }
  // An operation that the type has by itself.
  | { kind: "glue"; what: Glue; type: Type };

export function resolveCall(program: Program, fn: Fn, typeArgs: Type[]): Resolved {
  if (fn.intrinsic) return { kind: "intrinsic", name: fn.intrinsic };
  if (fn.extern) return { kind: "foreign" };
  if (fn.owner?.kind !== "trait") return { kind: "fn", fn, typeArgs };
  const { trait } = fn.owner;
  const [self, ...rest] = typeArgs;
  const args = rest.splice(0, trait.params.length);
  if (!self) throw new Error(`resolve: ${trait.name}.${fn.name} is called without a type`);
  const proof = program.solver.prove(self, trait, args);
  if (proof?.kind === "impl") {
    const own = proof.impl.methods.get(fn.name)?.[0];
    // The body that stands in the contract itself.
    if (!own && fn.decl) return { kind: "fn", fn, typeArgs };
    if (!own) throw new Error(`resolve: ${trait.name} for ${showType(self)} has no ${fn.name}`);
    return { kind: "fn", fn: own, typeArgs: [...proof.args, ...rest] };
  }
  if (proof?.kind === "bound" && self.kind === "dyn") return { kind: "virtual", index: [...trait.methods.keys()].indexOf(fn.name) };
  if (proof?.kind === "derived") return { kind: "glue", what: fn.name as Glue, type: self };
  throw new Error(`resolve: ${showType(self)} has no ${trait.name}`);
}
