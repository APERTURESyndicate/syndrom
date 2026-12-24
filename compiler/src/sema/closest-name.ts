function editDistance(from: string, to: string): number {
  const wanted = Array.from(to);
  const own = Array.from(from);
  let before: number[] = [];
  let row = [0, ...wanted.map((_, at) => at + 1)];
  own.forEach((char, line) => {
    const next = [line + 1];
    wanted.forEach((other, at) => {
      const replaced = (row[at] ?? 0) + (char === other ? 0 : 1);
      const isSwap = line > 0 && at > 0 && char === wanted[at - 1] && own[line - 1] === other;
      const swapped = isSwap ? (before[at - 1] ?? 0) + 1 : replaced;
      next.push(Math.min(replaced, swapped, (row[at + 1] ?? 0) + 1, (next[at] ?? 0) + 1));
    });
    before = row;
    row = next;
  });
  return row.at(-1) ?? 0;
}

// The candidate that `name` may be a typo of: one or two edits away, and a swap of neighbours is one.
// In a name of up to three letters two edits leave nothing of it: `foo` is no typo of `box`, nor `x` of `f`.
export function closestName(name: string, candidates: string[]): string | undefined {
  let closest: string | undefined;
  let least = Array.from(name).length > 3 ? 3 : 2;
  for (const candidate of candidates) {
    // What is hidden inside the library is no advice.
    if (candidate.startsWith("_") && !name.startsWith("_")) continue;
    const distance = editDistance(name, candidate);
    if (distance < least && distance < Math.max(Array.from(name).length, Array.from(candidate).length)) {
      closest = candidate;
      least = distance;
    }
  }
  return closest;
}

// The same as the end of a message.
export function nearHint(name: string, candidates: Iterable<string>, mark = ""): string {
  const near = closestName(name, [...candidates]);
  return near === undefined ? "" : `; did you mean \`${mark}${near}\`?`;
}

// The methods that modules of the library add to the types of the language: they are there only for whoever has such a
// module. test/names.test.ts keeps the list true.
export const addedMethods: Record<string, { module: string; names: string[] }> = {
  str: { module: "std/text", names: "byte code cut from_hex graphemes index_of is_digit is_letter is_lower is_upper lines normalize pad_center pad_left pad_right to_hex trim_end trim_start words".split(" ") },
  int: { module: "std/math", names: "bit_and bit_not bit_or bit_xor count_ones leading_zeros rotate_left rotate_right shift_left shift_right trailing_zeros".split(" ") },
};

// `text.is_digit c`, where the module gives a method: `c.is_digit`.
export const isAddedBy = (module: string, name: string): boolean =>
  Object.values(addedMethods).some((added) => added.module === module && added.names.includes(name));

// `use std/text`, if that is all that `name` lacks.
export function moduleOf(type: string, name: string): string | undefined {
  const added = addedMethods[type];
  return added?.names.includes(name) ? added.module : undefined;
}
