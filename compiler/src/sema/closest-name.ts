// How many edits make one word of the other, or `limit` where it takes that many or more.
function editDistance(own: string[], wanted: string[], limit: number): number {
  if (Math.abs(own.length - wanted.length) >= limit) return limit;
  let before = wanted.map(() => limit);
  let row = [0, ...wanted.map((_, at) => at + 1)];
  let next = row.map(() => limit);
  let leastBefore = 0;
  for (let line = 1; line <= own.length; line++) {
    // A place whose two numbers are `limit` apart takes no fewer edits than that, so a narrow band of places is enough.
    const first = Math.max(1, line - limit + 1);
    next[first - 1] = first === 1 ? line : limit;
    let least = next[first - 1] ?? limit;
    for (let at = first; at <= Math.min(wanted.length, line + limit - 1); at++) {
      let edits = (row[at - 1] ?? limit) + (own[line - 1] === wanted[at - 1] ? 0 : 1);
      // Two neighbours that have changed places.
      if (line > 1 && at > 1 && own[line - 1] === wanted[at - 2] && own[line - 2] === wanted[at - 1]) edits = Math.min(edits, (before[at - 2] ?? limit) + 1);
      edits = Math.min(edits, (row[at] ?? limit) + 1, (next[at - 1] ?? limit) + 1);
      next[at] = edits;
      least = Math.min(least, edits);
    }
    // A row follows from the two before it, so from here on it can only be more.
    if (least >= limit && leastBefore >= limit) return limit;
    leastBefore = least;
    [before, row, next] = [row, next, before];
  }
  return Math.min(row[wanted.length] ?? limit, limit);
}

// The candidate that `name` may be a typo of: one or two edits away, and a swap of neighbours is one.
// In a short name two edits leave nothing of it: `foo` is no typo of `box`, nor `mesh` of `Hash`.
export function closestName(name: string, candidates: string[]): string | undefined {
  let closest: string | undefined;
  const own = Array.from(name);
  let least = own.length > 5 ? 3 : 2;
  for (const candidate of candidates) {
    // What is hidden inside the library is no advice.
    if (candidate.startsWith("_") && !name.startsWith("_")) continue;
    const other = Array.from(candidate);
    const distance = editDistance(own, other, least);
    if (distance < least && distance < Math.max(own.length, other.length)) {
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
