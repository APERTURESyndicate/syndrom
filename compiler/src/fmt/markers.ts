import { isSign, type Word } from "./spacing.ts";

// The orders of markers. A chain with a marker that is not listed for its target stays as written.
const orders = {
  declaration: "const var shadow input words map set atomic strict clamp wrap regex sql secret".split(" "),
  field: "private const required secret strict clamp wrap".split(" "),
  fn: "pub safe async comptime hot inline profile export repr_c fastmath shader compute".split(" "),
  struct: "pub synx json copy debug repr_c packed align allow_extra".split(" "),
};

type Marker<T> = { name: string; words: T[] };

// The index after the bracket that closes the one at `from`.
function skipPair(words: Word[], from: number, open: string, close: string): number {
  let depth = 0;
  for (let at = from; at < words.length; at++) {
    if (isSign(words[at], open)) depth++;
    else if (isSign(words[at], close) && --depth === 0) return at + 1;
  }
  return words.length;
}

function isGlued(words: Word[], at: number, sign: string): boolean {
  return isSign(words[at], sign) && words[at]?.spaceBefore === false;
}

function readMarker<T extends Word>(words: T[], at: number): Marker<T> | undefined {
  const name = words[at + 1];
  if (!isGlued(words, at, ":") || name?.spaceBefore !== false || (name.kind !== "id" && name.kind !== "kw")) return undefined;
  const end = isGlued(words, at + 2, "<") ? skipPair(words, at + 2, "<", ">") : at + 2;
  return { name: name.text, words: words.slice(at, end) };
}

// Where the marker chain of a declaration starts, and which order it follows.
function findChain(words: Word[], isField: boolean): { from: number; order: string[] } | undefined {
  const [first] = words;
  if (first?.kind === "kw" && (first.text === "fn" || first.text === "struct")) return { from: 1, order: orders[first.text] };
  // `:time 5` begins with a colon of its own.
  const at = isSign(first, ":") ? 1 : 0;
  if (words[at]?.kind !== "id") return undefined;
  let from = at + 1;
  if (isGlued(words, from, "(")) from = skipPair(words, from, "(", ")");
  else if (isField) return undefined;
  if (from > at + 1 && isGlued(words, from, "<")) from = skipPair(words, from, "<", ">");
  return { from, order: isField ? orders.field : orders.declaration };
}

export function sortMarkers<T extends Word>(words: T[], isField: boolean): T[] {
  const chain = findChain(words, isField);
  if (!chain) return words;
  const markers: Marker<T>[] = [];
  let end = chain.from;
  for (let marker = readMarker(words, end); marker; marker = readMarker(words, end)) {
    markers.push(marker);
    end += marker.words.length;
  }
  if (markers.length < 2 || markers.some(({ name }) => !chain.order.includes(name))) return words;
  const sorted = [...markers].sort((a, b) => chain.order.indexOf(a.name) - chain.order.indexOf(b.name));
  return [...words.slice(0, chain.from), ...sorted.flatMap((marker) => marker.words), ...words.slice(end)];
}
