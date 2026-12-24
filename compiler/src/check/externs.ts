// What a function of `extern "c"` takes and gives back. C knows nothing of the types of the language, so a text or a list
// would arrive there as the bytes of its own structure.
import { fail } from "../parse/cursor.ts";
import type { Program } from "../sema/collect.ts";
import { showType, substitute, substOf, type Type } from "../sema/types.ts";

export function checkExterns(program: Program): void {
  for (const fn of program.fns) {
    if (!fn.extern || fn.module.isStd) continue;
    program.attempt(() => {
      for (const { name, type, span } of fn.params) if (!isForC(type)) fail("E2101", span, `the parameter \`${name}\`${lack(type)}`);
      if (fn.ok.kind !== "unit" && !isForC(fn.ok)) fail("E2101", fn.span, `the result${lack(fn.ok)}`);
    });
  }
}

const lack = (type: Type): string => ` of type \`${showType(type)}\` cannot be passed to C: numbers, bool and ptr<…> work, and so do structs of them marked \`:repr_c\` and enums without fields`;

function isForC(type: Type): boolean {
  if (["int", "float", "bool", "ptr"].includes(type.kind)) return true;
  if (type.kind !== "adt" || !type.def.markers.has("repr_c")) return false;
  // C has numbers for the variants and nothing for what they carry.
  if (type.def.kind === "enum") return type.def.variants.every(({ fields }) => fields.length === 0);
  const subst = substOf(type.def.params, type.args);
  return type.def.variants.every(({ fields }) => fields.every((field) => isPartForC(substitute(field.type, subst))));
}

// An array lies in a structure of C, though it is never passed alone.
const isPartForC = (type: Type): boolean => (type.kind === "array" ? isPartForC(type.item) : isForC(type));
