// Versions of packages, `1.4.2` or `1.4.2-beta.1`, and what a project asks for: one of them exactly or `^`.
export type Version = { numbers: [number, number, number]; tag: string[]; text: string };

export type Range = { isCaret: boolean; from: Version; text: string };

// The version of Syndrom itself.
export const ownVersion = "3.2.0";

// What a new project writes as its `language`.
export const languageVersion = ownVersion.replace(/\.\d+$/, "");

const pattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9A-Za-z.-]{1,64}))?$/;

export function parseVersion(text: string): Version | undefined {
  const [, major, minor, patch, tag] = pattern.exec(text) ?? [];
  if (major === undefined) return undefined;
  const parts = tag === undefined ? [] : tag.split(".");
  // `1.0.0-01` and `1.0.0-1` would be two names of one version.
  if (parts.some((part) => part === "" || /^0\d+$/.test(part))) return undefined;
  return { numbers: [Number(major), Number(minor), Number(patch)], tag: parts, text };
}

function comparePart(a: string, b: string): number {
  const [isNumber, isOther] = [/^\d+$/.test(a), /^\d+$/.test(b)];
  if (isNumber !== isOther) return isNumber ? -1 : 1;
  if (isNumber && a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// Below zero when `a` is the older one. A version with a tag comes before the same one without.
export function compareVersions(a: Version, b: Version): number {
  for (const [at, one] of a.numbers.entries()) {
    const other = b.numbers[at] ?? 0;
    if (one !== other) return one < other ? -1 : 1;
  }
  if (a.tag.length === 0 || b.tag.length === 0) return b.tag.length - a.tag.length;
  for (const [at, part] of a.tag.entries()) {
    const other = b.tag[at];
    if (other === undefined) return 1;
    const order = comparePart(part, other);
    if (order !== 0) return order;
  }
  return a.tag.length === b.tag.length ? 0 : -1;
}

const languageOf = (text: string): Version | undefined => parseVersion(text) ?? parseVersion(`${text}.0`) ?? parseVersion(`${text}.0.0`);

// `language "1.0"` and `language "3.1"` name the oldest Syndrom that will do. There has been no Syndrom 2: 1.x is older
// than 3.x, and most of what was written for it still builds.
export function isKnownLanguage(language: string): boolean {
  const own = parseVersion(ownVersion);
  const asked = languageOf(language);
  return !!own && !!asked && [1, own.numbers[0]].includes(asked.numbers[0]) && compareVersions(asked, own) <= 0;
}

export function parseRange(text: string): Range | undefined {
  const isCaret = text.startsWith("^");
  const from = parseVersion(isCaret ? text.slice(1) : text);
  return from && { isCaret, from, text };
}

// `^1.4.2` is 1.4.2 or later before 2.0.0. Before 1.0.0 the second number is the one that promises nothing.
export function isInRange(version: Version, { isCaret, from }: Range): boolean {
  if (!isCaret) return compareVersions(version, from) === 0;
  const [major, minor, patch] = version.numbers;
  if (major !== from.numbers[0] || (major === 0 && minor !== from.numbers[1])) return false;
  // An unfinished version is taken only by those who have asked for one of the same number.
  if (version.tag.length > 0 && (from.tag.length === 0 || minor !== from.numbers[1] || patch !== from.numbers[2])) return false;
  return compareVersions(version, from) >= 0;
}
