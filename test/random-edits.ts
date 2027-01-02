// Random edits of a program, the way people make them: inside a body, in a head, a name, a line that moves, a comment, a
// function that goes to another file, and back again. `test/self-again.test.ts` asks the compiler after each of them.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Random = { below: (limit: number) => number; one: <T>(all: readonly T[]) => T };

export function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  const below = (limit: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
  return { below, one: (all) => all[below(all.length)]! };
}

export type Files = Record<string, string>;

export function readFiles(folder: string, ending = /\.(synd|synx|txt)$/): Files {
  const names = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => ending.test(name));
  return Object.fromEntries(names.sort().map((name) => [name.replaceAll("\\", "/"), readFileSync(join(folder, name), "utf8")]));
}

export function writeFiles(folder: string, files: Files, before: Files = {}): void {
  for (const name of Object.keys(before)) if (!(name in files)) rmSync(join(folder, name), { force: true });
  for (const [name, text] of Object.entries(files)) {
    if (before[name] === text) continue;
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
}

const isTabbed = (line: string): boolean => line.startsWith("\t") && line.trim() !== "";
const isFnHead = (line: string): boolean => /^fn[ :]/.test(line);
const word = /\b[a-z][A-Za-z_0-9]+\b/g;

// The lines of a block that begins at `from`, with the empty ones after it.
function blockAt(lines: string[], from: number): number {
  let to = from + 1;
  while (to < lines.length && (lines[to]!.startsWith("\t") || lines[to] === "")) to++;
  return to;
}

type Edit = (lines: string[], random: Random, all: { files: Files; name: string }) => string[] | undefined;

const pick = (lines: string[], random: Random, isGood: (line: string) => boolean): number | undefined => {
  const good = lines.flatMap((line, at) => (isGood(line) ? [at] : []));
  return good.length === 0 ? undefined : random.one(good);
};

const change = (lines: string[], at: number | undefined, edit: (line: string) => string): string[] | undefined => (at === undefined ? undefined : lines.with(at, edit(lines[at]!)));

const edits: Record<string, Edit> = {
  number: (lines, random) => change(lines, pick(lines, random, (line) => isTabbed(line) && /\d/.test(line)), (line) => line.replace(/\d+/, () => String(random.below(99) + 1))),
  "top number": (lines, random) => change(lines, pick(lines, random, (line) => /^[A-Z_]+:const.*\d/.test(line)), (line) => line.replace(/\d+(?!.*\d)/, () => String(random.below(9) + 1))),
  text: (lines, random) => change(lines, pick(lines, random, (line) => /"[a-z ]+"/.test(line)), (line) => line.replace(/"[a-z ]+"/, () => `"${random.one(["one", "a longer one", ""])}"`)),
  "type mistake": (lines, random) => change(lines, pick(lines, random, (line) => isTabbed(line) && /\d/.test(line)), (line) => line.replace(/\d+/, '"wrong"')),
  "another name": (lines, random) => {
    const names = lines.join("\n").match(word) ?? [];
    return change(lines, pick(lines, random, (line) => isTabbed(line) && word.test(line)), (line) => {
      const found = line.match(word) ?? [];
      const from = found.length === 0 ? "" : random.one(found);
      return line.replace(from, names.length === 0 ? from : random.one(names));
    });
  },
  "unused variable": (lines, random) => {
    const at = pick(lines, random, isTabbed);
    return at === undefined ? undefined : lines.toSpliced(at, 0, `${/^\t+/.exec(lines[at]!)![0]}spare${random.below(99)} ${random.below(99)}`);
  },
  // What matters to whoever computes with this function while the program is built, and to the rights of a package.
  "does something": (lines, random) => {
    const at = pick(lines, random, isTabbed);
    const what = random.one(["print 1", 'spare_ env "HOME"', 'spare_ read_file:safe "x" or ""', "exit 1", "sleep 1"]);
    return at === undefined ? undefined : lines.toSpliced(at, 0, `${/^\t+/.exec(lines[at]!)![0]}${what}`);
  },
  "calls another function": (lines, random, { files }) => {
    const at = pick(lines, random, isTabbed);
    const heads = lines.flatMap((line) => /^fn\S* ([a-z]\w*)/.exec(line)?.[1] ?? []);
    const elsewhere = Object.entries(files).flatMap(([name, text]) => [...text.matchAll(/^fn:pub\S* ([a-z]\w*)/gm)].map(([, one]) => `${name.slice(name.lastIndexOf("/") + 1).replace(".synd", "")}.${one}`));
    const name = random.one([...heads, ...heads, ...elsewhere, "main"]);
    return at === undefined ? undefined : lines.toSpliced(at, 0, `${/^\t+/.exec(lines[at]!)![0]}spare_ ${name}${random.one(["", " 1", " 1 2"])}`);
  },
  // The types are right here, and only the search for owners finds the mistake.
  "given away twice": (lines, random) => {
    const at = pick(lines, random, isTabbed);
    const indent = at === undefined ? "" : /^\t+/.exec(lines[at]!)![0];
    const name = `gone${random.below(99)}`;
    return at === undefined ? undefined : lines.toSpliced(at, 0, `${indent}${name} "{6}"`, `${indent}_given ${name}:own`, `${indent}print ${name}.len`);
  },
  "delete a line": (lines, random) => {
    const at = pick(lines, random, isTabbed);
    return at === undefined ? undefined : lines.toSpliced(at, 1);
  },
  "repeat a line": (lines, random) => {
    const at = pick(lines, random, isTabbed);
    return at === undefined ? undefined : lines.toSpliced(at, 0, lines[at]!);
  },
  "move a line": (lines, random) => {
    const at = pick(lines, random, isTabbed);
    if (at === undefined || !isTabbed(lines[at + 1] ?? "")) return undefined;
    return lines.with(at, lines[at + 1]!).with(at + 1, lines[at]!);
  },
  "broken line": (lines, random) => change(lines, pick(lines, random, isTabbed), (line) => `${line} ((`),
  "deeper line": (lines, random) => change(lines, pick(lines, random, isTabbed), (line) => `\t${line}`),
  comment: (lines, random) => lines.toSpliced(random.below(lines.length + 1), 0, `${random.one(["", "\t", "\t\t"])}// ${random.one(["why", "a note", "fn f"])} ${random.below(99)}`),
  "edit a comment": (lines, random) => change(lines, pick(lines, random, (line) => line.trim().startsWith("//")), (line) => `${line} more`),
  "empty line": (lines, random) => lines.toSpliced(random.below(lines.length + 1), 0, ""),
  "line on top": (lines) => ["// A line on top moves all the others.", ...lines],
  "delete a function": (lines, random) => {
    const at = pick(lines, random, isFnHead);
    return at === undefined ? undefined : lines.toSpliced(at, blockAt(lines, at) - at);
  },
  "new function": (lines, random) => [...lines, `fn:pub extra${random.below(20)} a(int) -> int`, `\tret a + ${random.below(9)}`, ""],
  "new constant": (lines, random) => [...lines, `EXTRA_${random.below(20)}:const:pub ${random.below(9)}`, ""],
  "swap functions": (lines, random) => {
    const at = pick(lines, random, isFnHead);
    if (at === undefined) return undefined;
    const middle = blockAt(lines, at);
    if (!isFnHead(lines[middle] ?? "")) return undefined;
    const end = blockAt(lines, middle);
    return [...lines.slice(0, at), ...lines.slice(middle, end), ...lines.slice(at, middle), ...lines.slice(end)];
  },
  "rename a function here": (lines, random) => {
    const at = pick(lines, random, isFnHead);
    const name = at === undefined ? undefined : /^fn\S* ([a-z]\w*)/.exec(lines[at]!)?.[1];
    return name === undefined ? undefined : lines.join("\n").replace(new RegExp(`\\b${name}\\b`, "g"), `${name}_new`).split("\n");
  },
  "rename only the head": (lines, random) => change(lines, pick(lines, random, isFnHead), (line) => line.replace(/^(fn\S* [a-z]\w*)/, "$1_other")),
  "another parameter": (lines, random) => change(lines, pick(lines, random, isFnHead), (line) => (line.includes(" ->") ? line.replace(" ->", " more_(int) ->") : `${line} more_(int)`)),
  "another type": (lines, random) => change(lines, pick(lines, random, (line) => isFnHead(line) || /^\t[a-z]\w*\([a-z]/.test(line)), (line) => line.replace(/\b(int|str|float|bool)\b/, () => random.one(["int", "str", "float", "bool"]))),
  "a number for a type": (lines, random) => change(lines, pick(lines, random, (line) => /<(\d+|int|T|N)>/.test(line)), (line) => line.replace(/<(\d+|int|T|N)>/, () => `<${random.one(["16", "int", "T", "N"])}>`)),
  "another marker": (lines, random) => change(lines, pick(lines, random, isFnHead), (line) => line.replace(/^fn(\S*)/, (_, had: string) => `fn${random.one([":inline", ":comptime", ":safe", ""])}${had}`)),
  "without pub": (lines, random) => change(lines, pick(lines, random, (line) => line.includes(":pub")), (line) => line.replace(":pub", "")),
  "delete a top line": (lines, random) => {
    const at = pick(lines, random, (line) => /^(use|[A-Z_]+:const)/.test(line));
    return at === undefined ? undefined : lines.toSpliced(at, 1);
  },
};

// One edit of one file, or of two. None when this one does not fit.
export function editOnce(files: Files, random: Random): { what: string; files: Files } | undefined {
  const sources = Object.keys(files).filter((name) => name.endsWith(".synd"));
  const name = random.one(sources);
  const lines = files[name]!.split("\n");
  const others = Object.keys(files).filter((one) => one.endsWith(".txt"));
  const kind = random.below(40);
  if (kind === 0 && others.length > 0) {
    const other = random.one(others);
    return { what: `the embedded ${other}`, files: { ...files, [other]: `${files[other]}${random.below(99)}\n` } };
  }
  if (kind === 1) {
    const at = pick(lines, random, isFnHead);
    const target = random.one(sources);
    if (at === undefined || target === name) return undefined;
    const to = blockAt(lines, at);
    return {
      what: `a function goes from ${name} to ${target}`,
      files: { ...files, [name]: lines.toSpliced(at, to - at).join("\n"), [target]: `${files[target]}\n${lines.slice(at, to).join("\n")}\n` },
    };
  }
  if (kind === 2 && sources.length > 2) {
    const { [name]: gone, ...rest } = files;
    return gone === undefined ? undefined : { what: `${name} is gone`, files: rest };
  }
  const what = random.one(Object.keys(edits));
  const made = edits[what]!(lines, random, { files, name });
  const text = made?.join("\n");
  return text === undefined || text === files[name] ? undefined : { what: `${what} in ${name}`, files: { ...files, [name]: text } };
}
