// Two files of JSON that should say the same: whole numbers are compared exactly, a field that is `null` may be missing,
// and the order of the keys does not matter.
//   bun tools/json-diff.ts a.json b.json [most]
import { readFileSync } from "node:fs";

export const readJson = (path: string): unknown => parseJson(readFileSync(path, "utf8"));

// Whole numbers that JavaScript would round become texts.
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/([:,[])(-?\d{16,})(?=[,}\]])/g, '$1"#$2"'));
  } catch {
    // A string has something like that in it, and the quotes have spoiled it.
    return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|(?<![\d.])-?\d{16,}(?![\d.eE])/g, (one) => (one.startsWith('"') ? one : `"#${one}"`)));
  }
}

export function differences(a: unknown, b: unknown, most = 20): string[] {
  const found: string[] = [];
  const show = (value: unknown): string => (JSON.stringify(value) ?? "no").slice(0, 160);
  const walk = (x: unknown, y: unknown, path: string): void => {
    if (found.length >= most || Object.is(x ?? null, y ?? null)) return;
    if (typeof x !== "object" || typeof y !== "object" || !x || !y || Array.isArray(x) !== Array.isArray(y)) {
      found.push(`${path}: ${show(x)} | ${show(y)}`);
      return;
    }
    const [left, right] = [x as Record<string, unknown>, y as Record<string, unknown>];
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) walk(left[key], right[key], `${path}.${key}`);
  };
  walk(a, b, "");
  return found;
}

if (import.meta.main) {
  const [a, b, most] = process.argv.slice(2);
  if (!a || !b) throw new Error("json-diff: a.json b.json");
  const found = differences(readJson(a), readJson(b), Number(most ?? 20));
  for (const line of found) console.log(line);
  console.log(found.length === 0 ? "identical" : `differences: ${found.length}`);
}
