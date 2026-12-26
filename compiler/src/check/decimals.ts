import { isAdt, type LangType, type Type } from "../sema/types.ts";

// Numbers of std/core/_decimal: `price(decimal) 19.99` keeps the digits of the source, and no float is made of them.

const mostPlaces = 18;
const top = 10n ** BigInt(mostPlaces);

export function isDecimal(type: Type): type is LangType {
  return isAdt(type, "decimal");
}

export type Digits = { units: bigint; places: number };

// The digits of a literal, or nothing when it has more of them than fit. The sign is there only in data files.
export function digitsOf(text: string): Digits | undefined {
  const [, sign, whole = "0", part = "", power = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text.replaceAll("_", "")) ?? [];
  let units = BigInt(whole + part);
  let places = part.length - Number(power);
  if (units === 0n) return { units, places: Math.min(Math.max(places, 0), mostPlaces) };
  while (places > 0 && units % 10n === 0n && (places > mostPlaces || units >= top)) {
    units /= 10n;
    places -= 1;
  }
  while (places < 0 && units < top) {
    units *= 10n;
    places += 1;
  }
  if (units >= top || places > mostPlaces) return undefined;
  return { units: sign ? -units : units, places };
}
