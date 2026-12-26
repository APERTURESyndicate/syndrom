// Text as UTF-8, without what only Bun and Node have: the checker works inside of a page too.
const encoder = new TextEncoder();

export const utf8Of = (text: string): Uint8Array => encoder.encode(text);
export const utf8Size = (text: string): number => encoder.encode(text).length;

// By bytes, as the programs compare: the order of UTF-16 differs for signs outside of the first plane.
export function compareUtf8(a: string, b: string): number {
  const [x, y] = [utf8Of(a), utf8Of(b)];
  const at = x.findIndex((byte, index) => byte !== y[index]);
  return at < 0 ? x.length - y.length : (x[at] ?? 0) - (y[at] ?? -1);
}
