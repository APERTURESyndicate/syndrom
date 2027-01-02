import { seesInside, type Adt, type Module } from "./defs.ts";
import { isAdt, showType, substitute, substOf, type Type } from "./types.ts";

// What a test can make by itself, `test "…" heroes(list<Hero>)`: std/core/_tries.synd does it.

const mostItems = 6;
// These may be empty, whatever they are made for.
const emptied = ["list", "set", "map", "option", "str"];
const known = [...emptied, "box", "shared", "fx", "decimal"];
const inHand = "make it in the test out of them";

// Why a test cannot make such a value, or nothing when it can. `hasKey` says whether a type can be a key of a map.
export function whyNotMade(type: Type, module: Module, hasKey: (type: Type) => boolean): string | undefined {
  const wrong = reasonOf(type, undefined, module, hasKey, new Set());
  return wrong && `a test makes numbers, \`bool\`, \`str\`, lists, maps, sets, \`option\`, and structures and enumerations of them, but ${wrong}`;
}

function reasonOf(type: Type, place: string | undefined, module: Module, hasKey: (type: Type) => boolean, seen: Set<Type>): string | undefined {
  if (seen.has(type)) return undefined;
  seen.add(type);
  const all = (parts: Type[], where = place): string | undefined => {
    for (const part of parts) {
      const wrong = reasonOf(part, where, module, hasKey, seen);
      if (wrong) return wrong;
    }
    return undefined;
  };
  const other = `${place ?? "this"} is \`${showType(type)}\`: ${inHand}`;
  switch (type.kind) {
    case "int":
    case "float":
    case "bool":
    case "error":
      return undefined;
    case "tuple":
      return type.items.length > mostItems ? other : all(type.items);
    case "array":
      return all([type.item]);
    case "adt": {
      const { def, args } = type;
      if (def.module.isStd) {
        if (!known.some((lang) => isAdt(type, lang))) return other;
        const [key] = args;
        if (key && (isAdt(type, "map") || isAdt(type, "set")) && !hasKey(key)) return `\`${showType(key)}\` cannot be in a \`${def.name}\`: it needs \`impl Hash\` and \`impl Eq\``;
        return all(args);
      }
      const subst = substOf(def.params, args);
      for (const { name, fields } of def.variants) {
        const title = def.kind === "enum" ? `${def.name}.${name}` : def.name;
        for (const field of fields) {
          if (!field.isPub && def.kind === "struct" && !seesInside(module, def.module)) return `field \`${field.name}\` of \`${title}\` is private to its module: ${inHand}`;
          const wrong = all([substitute(field.type, subst)], `field \`${field.name}\` of \`${title}\``);
          if (wrong) return wrong;
        }
      }
      return simplestOf(def) === undefined ? `a \`${def.name}\` always has another one inside, without an end` : undefined;
    }
    default:
      return other;
  }
}

const simplest = new WeakMap<Adt, { variant: number | undefined }>();

// The variant that is made of the fewest values inside of one another, so that a tree can end; nothing when there is
// none. Of a structure it is zero.
export function simplestOf(adt: Adt): number | undefined {
  const before = simplest.get(adt);
  if (before) return before.variant;
  const around = new Set([adt]);
  for (const one of around) for (const field of one.variants.flatMap(({ fields }) => fields)) for (const part of adtsIn(field.type)) around.add(part);
  // Each round finds the types that can be made out of those of the rounds before.
  const made = new Map<Adt, number>();
  const canMake = (type: Type): boolean => {
    if (type.kind === "tuple") return type.items.every(canMake);
    if (type.kind === "array") return canMake(type.item);
    if (type.kind !== "adt" || emptied.some((lang) => isAdt(type, lang))) return true;
    return (type.def.module.isStd || made.has(type.def)) && type.args.every(canMake);
  };
  for (let size = -1; size < made.size; ) {
    size = made.size;
    const found = [...around].flatMap((one): [Adt, number][] => {
      const at = made.has(one) ? -1 : one.variants.findIndex(({ fields }) => fields.every(({ type, limit }) => canMake(type) && (!limit?.min || !isAdt(type, "list") || type.args.every(canMake))));
      return at < 0 ? [] : [[one, at]];
    });
    for (const [one, at] of found) made.set(one, at);
  }
  for (const one of around) simplest.set(one, { variant: made.get(one) });
  return made.get(adt);
}

function adtsIn(type: Type): Adt[] {
  if (type.kind === "tuple") return type.items.flatMap(adtsIn);
  if (type.kind === "array") return adtsIn(type.item);
  if (type.kind !== "adt") return [];
  return [...(type.def.module.isStd ? [] : [type.def]), ...type.args.flatMap(adtsIn)];
}
