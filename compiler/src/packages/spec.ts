import { reservedWords } from "../lex/token.ts";
import { parseRange, type Range } from "./version.ts";

// What `deps` says about a package of the registry: `"@ann/colors ^1.0.0"`.
export type Need = { name: string; range: Range };

// What the lock says about it: the one version, the hash of its archive and the digest of its sources.
export type Fixed = { name: string; version: string; integrity: string; digest: string };

export const isPackageName = (text: string): boolean => /^@[a-z0-9][-a-z0-9]{0,38}\/[a-z0-9][-a-z0-9]{0,63}$/.test(text);

export const isIntegrity = (text: string): boolean => /^sha256-[0-9a-f]{64}$/.test(text);

export function parseNeed(text: string): Need | undefined {
  const [name = "", asked = "", ...rest] = text.split(" ").filter((part) => part !== "");
  const range = rest.length === 0 && isPackageName(name) ? parseRange(asked) : undefined;
  return range && { name, range };
}

export const showNeed = ({ name, range }: Need): string => `${name} ${range.text}`;

// The name in the code: `text-width` cannot be one.
export const aliasOf = (name: string): string => name.slice(name.indexOf("/") + 1).replaceAll("-", "_");

export function whyNoAlias(alias: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) return `"${alias}" cannot be a name in the code: letters, digits and _`;
  return reservedWords.has(alias) ? `"${alias}" is a word of the language` : undefined;
}
