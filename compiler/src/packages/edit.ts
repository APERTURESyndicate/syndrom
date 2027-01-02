// Changes of `deps` and `allow` in `project.synx` that leave everything else as the owner has written it.
export type Section = "deps" | "allow";

type Line = { text: string; indent: string; key: string };

// Which lines are data: neither empty, nor a comment, nor inside `###`.
function readLines(source: string): Line[] {
  let isHidden = false;
  return source.split("\n").map((text) => {
    const body = text.trim();
    const isEdge = body === "###";
    if (isEdge) isHidden = !isHidden;
    const isData = !isHidden && !isEdge && body !== "" && !body.startsWith("#") && !body.startsWith("//");
    const indent = text.slice(0, text.length - text.trimStart().length);
    return { text, indent: isData ? indent : "", key: isData ? (body.split(/[ \t:[]/)[0] ?? "") : "" };
  });
}

// The section: the number of its line and the numbers of the lines with its keys.
function findSection(lines: Line[], name: Section): { at: number; keys: number[] } | undefined {
  const at = lines.findIndex(({ key, indent }) => key === name && indent === "");
  if (at < 0) return undefined;
  const keys: number[] = [];
  for (const [far, { key, indent }] of lines.slice(at + 1).entries()) {
    if (key === "") continue;
    if (indent === "") break;
    keys.push(at + 1 + far);
  }
  return { at, keys };
}

// The value of a line, with its quotes and without what follows it.
function withValue({ text, indent, key }: Line, value: string): string {
  const from = indent.length + key.length;
  const gap = text.slice(from).length - text.slice(from).trimStart().length;
  const old = text.slice(from + gap);
  const closing = old.startsWith('"') ? old.indexOf('"', 1) : -1;
  const comment = closing < 0 ? old.search(/ (?:#|\/\/)/) : -1;
  const size = closing >= 0 ? closing + 1 : comment >= 0 ? comment : old.trimEnd().length;
  return `${text.slice(0, from + gap)}"${value}"${old.slice(size)}`;
}

export function setKey(source: string, name: Section, alias: string, value: string): string {
  const lines = readLines(source);
  const isWindows = /^[^\n]*\r\n/.test(source);
  const end = isWindows ? "\r" : "";
  const section = findSection(lines, name);
  const texts = lines.map(({ text }) => text);
  const old = section?.keys.find((at) => lines[at]?.key === alias);
  if (old !== undefined) {
    const line = lines[old];
    if (line) texts[old] = withValue(line, value);
    return texts.join("\n");
  }
  // The answers about the packages stand under the packages.
  const above = section ?? (name === "allow" ? findSection(lines, "deps") : undefined);
  const indent = lines[above?.keys[0] ?? -1]?.indent || lines.find((line) => line.indent !== "")?.indent || "  ";
  const added = [...(section ? [] : [name]), `${indent}${alias} "${value}"`];
  if (above) {
    const after = above.keys.at(-1) ?? above.at;
    const isLast = after === texts.length - 1;
    // The last line of a file may have no end.
    if (isLast) texts[after] += end;
    texts.splice(after + 1, 0, ...added.map((text, at) => (isLast && at === added.length - 1 ? text : text + end)));
    return texts.join("\n");
  }
  const start = source === "" || source.endsWith("\n") ? source : `${source}${end}\n`;
  return `${start}${added.map((text) => `${text}${end}\n`).join("")}`;
}

export function dropKey(source: string, name: Section, alias: string): string {
  const lines = readLines(source);
  const section = findSection(lines, name);
  const at = section?.keys.find((one) => lines[one]?.key === alias);
  if (!section || at === undefined) return source;
  const texts = lines.map(({ text }) => text);
  texts.splice(at, 1);
  // A heading over nothing goes too, unless a comment is left under it.
  const next = lines.findIndex(({ key }, far) => far > section.at && far !== at && key !== "");
  const isBare = lines.slice(section.at + 1, next < 0 ? undefined : next).every(({ text }, far) => section.at + 1 + far === at || text.trim() === "");
  if (section.keys.length === 1 && isBare) texts.splice(section.at, 1);
  return texts.join("\n");
}

// The heading, its keys and what stands between them.
export function dropSection(source: string, name: Section): string {
  const lines = readLines(source);
  const section = findSection(lines, name);
  if (!section) return source;
  const texts = lines.map(({ text }) => text);
  texts.splice(section.at, (section.keys.at(-1) ?? section.at) - section.at + 1);
  return texts.join("\n");
}
