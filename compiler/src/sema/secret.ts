import { childrenOf, type Hir, type Pattern } from "./hir.ts";
import type { Adt } from "./defs.ts";
import { boolType, derefType, hasPart, type Type } from "./types.ts";

// Whether the value is marked `:secret`, lies in something that is, or has been made out of it. An answer to a question,
// a bool, gives nothing away. What a program has put into a variable of its own without the marker is no secret any more.
export function isSecret(hir: Hir): boolean {
  if (isVault(hir.type)) return true;
  switch (hir.kind) {
    case "local":
      return hir.local.isSecret === true;
    case "field":
      return isFieldSecret(hir.base, hir.variant, hir.index) || isSecret(hir.base);
    // Not the index: `names.(pin)` is a name.
    case "item":
      return isSecret(hir.base);
    case "call":
      // `:debug` hides such fields, JSON has them all.
      if (hir.fn.name === "to_json" && hir.fn.module.isStd && hir.typeArgs.some((type) => holdsSecret(type))) return true;
      return hir.type !== boolType && childrenOf(hir).some(isSecret);
    case "invoke":
      return hir.type !== boolType && childrenOf(hir).some(isSecret);
    case "compare":
      return false;
    default:
      return childrenOf(hir).some(isSecret);
  }
}

// `crypto.SecretBuf` is there for nothing but secrets.
function isVault(type: Type): boolean {
  const own = derefType(type);
  return own.kind === "adt" && own.def.name === "SecretBuf" && own.def.module.isStd;
}

function holdsSecret(type: Type, seen = new Set<Adt>()): boolean {
  return hasPart(type, (part) => {
    if (part.kind !== "adt" || part.def.module.isStd || seen.has(part.def)) return false;
    seen.add(part.def);
    return part.def.variants.some(({ fields }) => fields.some((field) => field.isSecret || holdsSecret(field.type, seen)));
  });
}

function isFieldSecret({ type }: Hir, variant: number, index: number): boolean {
  return type.kind === "adt" && type.def.variants[variant]?.fields[index]?.isSecret === true;
}

// The names in a pattern for the parts of a secret, and for fields that are one.
export function hideParts(pattern: Pattern, isHidden: boolean): void {
  if (pattern.kind === "bind" && isHidden) pattern.local.isSecret = true;
  if (pattern.kind !== "variant") return;
  const fields = pattern.type.kind === "adt" ? pattern.type.def.variants[pattern.variant]?.fields : undefined;
  pattern.fields.forEach((part, at) => hideParts(part, isHidden || fields?.[at]?.isSecret === true));
}
