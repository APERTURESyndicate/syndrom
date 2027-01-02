import { intType, isFx, outOf, unitsOf, type Border, type Limit, type PlainLimit, type Type } from "../sema/types.ts";
import type { Operand, Place, Rvalue } from "./sir.ts";

// What the makers of the middle have in common.
type Hands = {
  place: (type: Type) => Place;
  set: (dest: Place, value: Rvalue) => void;
  call: (name: string, args: Operand[], dest: Place) => void;
};

// A back end knows limits of integers and of floats: those of an `Fx` and of a `decimal` are kept by `keepExact`.
export function plainOf(limit: Limit): PlainLimit {
  const { min, max } = limit;
  if (typeof min === "object" || typeof max === "object") throw new Error("lower: a limit of an exact number is left");
  return { ...limit, min, max };
}

const whole = (value: bigint): Operand => ({ kind: "const", value, type: intType });
const read = (place: Place): Operand => ({ kind: "copy", place, type: place.type });

const placesOf = (border: Border): bigint => (typeof border === "object" ? BigInt(border.places) : 0n);

// Goes on only when the number at the place is within the limit, and gives the number that goes on: an `Fx` by its steps,
// a `decimal` by comparing it with the ends as the library does, so neither of them goes through a `float`.
export function keepExact(from: Place, limit: Limit, { place, set, call }: Hands): Operand {
  const { type } = from;
  const { min, max, mode } = limit;
  const shown = outOf(limit).slice("value out of ".length);
  if (isFx(type)) {
    const bits = place(intType);
    const steps: PlainLimit = { ...limit, shown, min: min === undefined ? undefined : unitsOf(min), max: max === undefined ? undefined : unitsOf(max) };
    set(bits, { kind: "limit", arg: read({ ...from, proj: [...from.proj, { kind: "field", variant: 0, index: 0, type: intType }], type: intType }), limit: steps });
    const made = place(type);
    set(made, { kind: "make", variant: 0, fields: [read(bits)] });
    return read(made);
  }
  let left = from;
  for (const [border, end] of [[min, "min"], [max, "max"]] as const) {
    if (border === undefined) continue;
    const args = [read(left), whole(unitsOf(border)), whole(placesOf(border))];
    const answer = place(mode === "clamp" ? type : intType);
    call(mode !== "clamp" ? "_decimal_side" : end === "min" ? "_decimal_raised" : "_decimal_lowered", args, answer);
    if (mode === "clamp") left = answer;
    else set(place(intType), { kind: "limit", arg: read(answer), limit: { [end]: 0n, mode, shown, span: limit.span } });
  }
  return read(left);
}
