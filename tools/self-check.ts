// Compares the compiler in `self/` with the one in TypeScript: bun tools/self-check.ts tokens [parts of paths]
import { Glob } from "bun";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dump, readSelf } from "./self-dump.ts";

const root = join(import.meta.dir, "..");
// The objects that the compiler keeps for its next build stay out of the home of the person who works here. Bun gives a
// child these variables only when it is told to: `env: process.env`.
process.env.SYND_HOME ??= join(root, "out", "home");
// `bun run test` builds the compiler once for all the tests and names it in SYND_SELF.
export const exe = process.env.SYND_SELF ?? join(root, "self", "out", process.platform === "win32" ? "synd.exe" : "synd");

export function buildSelf(): void {
  if (process.env.SYND_SELF !== undefined) return;
  const child = Bun.spawnSync([process.execPath, "compiler/src/cli.ts", "build", "self/main.synd", "--release", "--out", exe], { cwd: root });
  if (child.exitCode !== 0) throw new Error(`self/main.synd: ${child.stdout}${child.stderr}`);
}

export function sourcesOf(parts: string[] = []): string[] {
  const all = ["std", "conformance", "self", "bench", "test"].flatMap((folder) => [...new Glob("**/*.synd").scanSync({ cwd: join(root, folder) })].map((name) => `${folder}/${name.replaceAll("\\", "/")}`));
  return all.filter((path) => parts.length === 0 || parts.some((part) => path.includes(part))).sort();
}

// The two write some floats and control characters differently.
const tidy = (line: string): string =>
  line
    .replace(/^( *float \S+ \S+ )(\S+)$/, (_, head: string, value: string) => head + Number(value))
    .replaceAll("\\u0008", "\\b")
    .replaceAll("\\u000c", "\\f");

export async function compare(what: string, paths: string[], id = "check"): Promise<string[]> {
  const folder = join(root, "out", "self");
  mkdirSync(folder, { recursive: true });
  const [list, out] = [join(folder, `${id}.list`), join(folder, `${id}.out`)];
  writeFileSync(list, paths.join("\n"));
  const child = Bun.spawnSync([exe, "debug", what, list, out], { cwd: root });
  if (child.exitCode !== 0) return [`exit ${child.exitCode}: ${child.stdout}${child.stderr}`];
  const theirs = new Map((await Bun.file(out).text()).split(/^=== /m).slice(1).map((one) => [one.slice(0, one.indexOf("\n")), one.slice(one.indexOf("\n") + 1)]));
  return paths.flatMap((path) => {
    const [want, got] = [dump(what, path), readSelf(what, theirs.get(path) ?? "")].map((text) => text.split("\n").map(tidy)) as [string[], string[]];
    const at = want.findIndex((line, index) => line !== got[index]);
    if (at < 0 && want.length === got.length) return [];
    const line = at < 0 ? want.length : at;
    return [`${path}: line ${line + 1} of ${want.length}\n  ts:   ${want[line]?.slice(0, 300)}\n  self: ${got[line]?.slice(0, 300)}`];
  });
}

// Sources with a few characters spoiled: both have to find the same mistakes.
const pieces = ["\t", " ", "\n", '"', '"""', "{", "}", "(", ")", "[", "]", "\\", "\\u{1F600}", "\\u{D800}", ":", "::", "#", "//", "1", "0x", "0b2", "1e5", "1.5e", "9_", "_ms", "18446744073709551616", "1e999", "é", "e\u0301", "\u00a0", "\r", "\r\n", "!", "!script", "!has", "raw ", "if", "fn", "main", ".", "..", "->", "=>", "<", ">", "=", "€", "\0", "$", "@", ","];
export type Random = (limit: number) => number;

// The product is taken exactly: rounded, it soon goes round in a short circle, and who waits for a certain number waits for ever.
export function randomFrom(seed: number): Random {
  let state = seed;
  return (limit) => (state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff) % limit;
}

function spoilText(text: string, random: Random): string {
  for (let left = 1 + random(4); left > 0; left--) {
    const [where, what] = [random(text.length + 1), random(3)];
    const piece = pieces[random(pieces.length)] ?? "";
    text = text.slice(0, where) + (what === 0 ? "" : piece) + text.slice(where + (what === 1 ? 0 : 1 + random(3)));
  }
  return text;
}

const wordsOf = (text: string): string[] => text.match(/"(?:[^"\\\n]|\\.)*"|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_"]+|"|[^\S\n]+|\n\t*/gu) ?? [];
const isGap = (word: string): boolean => /^\s/.test(word);

// Words are taken away, repeated, put in place of others: the indents stay, so the mistakes are those of the parser.
function spoilWords(text: string, random: Random): string {
  const words = wordsOf(text);
  const any = (): number => {
    for (;;) {
      const at = random(words.length);
      if (!isGap(words[at] ?? "")) return at;
    }
  };
  if (words.every(isGap)) return text;
  for (let left = 1 + random(3); left > 0; left--) {
    const [at, from, what] = [any(), any(), random(5)];
    const word = words[from] ?? "";
    if (what === 0) words[at] = "";
    else if (what === 1) words[at] = word;
    else if (what === 2) words[at] += ` ${word}`;
    else if (what === 3) words[at] += word;
    else words[at + 1] = words[at + 1] === " " ? "" : ` ${words[at + 1] ?? ""}`;
    if (words.every(isGap)) break;
  }
  return words.join("");
}

export function spoil(paths: string[], count: number, seed: number, isByWords = false, id = "fuzz"): string[] {
  const random = randomFrom(seed);
  const folder = join(root, "out", "self", id);
  mkdirSync(folder, { recursive: true });
  return Array.from({ length: count }, (_, at) => {
    const lines = readFileSync(join(root, paths[random(paths.length)] ?? ""), "utf8").split("\n");
    let from = random(lines.length);
    let to = from + 5 + random(30);
    if (isByWords) {
      const isTop = (line: string | undefined): boolean => line === undefined || /^[^\s/]/.test(line);
      while (from > 0 && !isTop(lines[from])) from--;
      to = from + 1;
      while (to < lines.length && (to < from + 12 || !isTop(lines[to]))) to++;
    }
    const piece = lines.slice(from, to).join("\n");
    writeFileSync(join(folder, `${at}.synd`), isByWords ? spoilWords(piece, random) : spoilText(piece, random));
    return `out/self/${id}/${at}.synd`;
  });
}

if (import.meta.main) {
  process.chdir(root);
  const [what = "tokens", ...parts] = process.argv.slice(2);
  // `--fuzz 500 7`: so many spoiled sources, made from this number; `--words 500 7` spoils whole words.
  const isFuzz = parts[0] === "--fuzz" || parts[0] === "--words";
  const paths = isFuzz ? spoil(sourcesOf(["conformance"]), Number(parts[1] ?? 500), Number(parts[2] ?? 1), parts[0] === "--words") : sourcesOf(parts);
  const start = performance.now();
  const wrong = await compare(what, paths);
  console.log(wrong.slice(0, 12).join("\n"));
  console.log(`${what}: files ${paths.length}, mismatches ${wrong.length} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
  process.exit(wrong.length === 0 ? 0 : 1);
}
