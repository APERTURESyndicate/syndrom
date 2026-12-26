// Stands in for `node:fs` where there is no disk: the files are those that the page has given.
import { resolve } from "./path.ts";

let files = new Map<string, Uint8Array>();

export function setFiles(given: Record<string, string>): void {
  files = new Map(Object.entries(given).map(([path, text]) => [resolve(path), new TextEncoder().encode(text)]));
}

type Stats = { size: number; isFile: () => boolean; isDirectory: () => boolean };

const inside = (folder: string): string => (folder === "/" ? "/" : `${folder}/`);

function find(path: string): Stats | undefined {
  const full = resolve(path);
  const bytes = files.get(full);
  if (bytes) return { size: bytes.length, isFile: () => true, isDirectory: () => false };
  const isFolder = full === "/" || [...files.keys()].some((name) => name.startsWith(inside(full)));
  return isFolder ? { size: 0, isFile: () => false, isDirectory: () => true } : undefined;
}

const missing = (path: string): Error => Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });

export function statSync(path: string, options: { throwIfNoEntry?: boolean } = {}): Stats | undefined {
  const found = find(path);
  if (!found && options.throwIfNoEntry !== false) throw missing(path);
  return found;
}

export const existsSync = (path: string): boolean => find(path) !== undefined;

export function readFileSync(path: string, encoding?: string): Uint8Array | string {
  const bytes = files.get(resolve(path));
  if (!bytes) throw missing(path);
  return encoding ? new TextDecoder().decode(bytes) : bytes.slice();
}

export function readdirSync(path: string): string[] {
  const folder = inside(resolve(path));
  const names = [...files.keys()].filter((name) => name.startsWith(folder)).map((name) => name.slice(folder.length).split("/")[0] ?? "");
  return [...new Set(names)].sort();
}

// There are no links.
export const realpathSync = Object.assign((path: string): string => resolve(path), { native: (path: string): string => resolve(path) });
