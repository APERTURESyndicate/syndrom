// What `fmt`, `lint` and `doc` of the compiler in Syndrom say about files, against the one in TypeScript.
//   bun tools/self-texts.ts [fmt|lint|doc|page ...] [parts of paths] [--untidy N seed] [--words N seed]
//   bun tools/self-texts.ts library
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiagError, renderDiag, type Diag } from "../compiler/src/diag.ts";
import { docPage } from "../compiler/src/doc/html.ts";
import { documentFile, documentLibrary, documentStd } from "../compiler/src/doc/library.ts";
import { showDoc, showModules } from "../compiler/src/doc/text.ts";
import { formatSynx, readText } from "../compiler/src/fmt/command.ts";
import { formatSource } from "../compiler/src/fmt/format.ts";
import { lintPaths } from "../compiler/src/lint/command.ts";
import { hostSystem } from "../compiler/src/system.ts";
import { exe, randomFrom, sourcesOf, spoil } from "./self-check.ts";

const root = join(import.meta.dir, "..");
export const kinds = ["fmt", "lint", "doc", "page"] as const;
export type Kind = (typeof kinds)[number];

const shown = (diags: Diag[]): string => diags.map((diag) => `${renderDiag(diag)}\n`).join("");

const answers: Record<Kind, (path: string) => string> = {
  fmt: (path) => (path.endsWith(".synx") ? formatSynx(path, readText(path)) : formatSource(path, readText(path))),
  lint: (path) => shown(lintPaths([path], [])),
  doc: (path) => showDoc(documentFile(path)),
  page: (path) => docPage(path, [documentFile(path)]),
};

function answer(kind: Kind, path: string): string {
  try {
    return answers[kind](path);
  } catch (error) {
    if (error instanceof DiagError) return `!${shown(error.diags)}`;
    return `!synd: ${error instanceof Error ? error.message : String(error)}\n[1]\n`;
  }
}

function firstDifference(want: string, have: string): string {
  const [a, b] = [want.split("\n"), have.split("\n")];
  const at = a.findIndex((line, number) => line !== b[number]);
  const line = at < 0 ? a.length : at;
  return `${line + 1}: ${JSON.stringify(a[line])} | ${JSON.stringify(b[line])}`;
}

export function compareTexts(kind: Kind, paths: string[], id = "texts"): string[] {
  const folder = join(root, "out", "self", `${id}-${kind}-${process.pid}`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const outOf = (at: number): string => join(folder, `${at}.txt`);
  writeFileSync(join(folder, "list.txt"), paths.map((path, at) => `${path}\t${outOf(at)}`).join("\n"));
  const child = Bun.spawnSync([exe, "debug", "texts", kind, join(folder, "list.txt")], { cwd: root });
  if (child.exitCode !== 0) return [`${kind}: exit ${child.exitCode} ${child.stderr}`];
  const wrong = paths.flatMap((path, at) => {
    const [want, have] = [answer(kind, path), readFileSync(outOf(at), "utf8")];
    return want === have ? [] : [`${kind} ${path}: ${firstDifference(want, have)}`];
  });
  rmSync(folder, { recursive: true, force: true });
  return wrong;
}

// What `synd doc name` says about the library: every module, every type that programs know, and names that there are none of.
export function compareLibrary(): string[] {
  const modules = documentStd(hostSystem);
  const types = [...new Set(sourcesOf(["std/core"]).flatMap((path) => documentFile(path).items.map(({ name }) => name)))];
  const names = [...modules.map(({ path }) => path), ...types, "core", "int", "u8", "f32", "std/core/list", "std/nothing", "nothing", "a.b", "~"];
  const answers = names.map((name): [string, string | undefined] => {
    const found = documentLibrary(name, hostSystem);
    return [name, found && showDoc(found)];
  });
  answers.push(["std", showModules(modules)]);
  return answers.flatMap(([name, want]) => {
    const child = Bun.spawnSync([exe, "doc", name], { cwd: root });
    const have = child.stdout.toString().replaceAll("\r\n", "\n");
    if (want === undefined) return child.exitCode === 1 && have === "" ? [] : [`doc ${name}: exit ${child.exitCode}`];
    return want === have ? [] : [`doc ${name}: ${firstDifference(want, have)}`];
  });
}

// The same program written carelessly: blanks, blank lines, comments and markers in another order.
export function untidy(paths: string[], count: number, seed: number): string[] {
  const random = randomFrom(seed);
  const folder = join(root, "out", "self", "untidy");
  mkdirSync(folder, { recursive: true });
  const spoilLine = (line: string): string[] => {
    const what = random(12);
    if (what === 0) return [line, ""];
    if (what === 1) return [line, "", "", ""];
    if (what === 2) return [`${line}  \t`];
    if (what === 3) return [`${line}//why ${random(9)}`];
    if (what === 4) return ["  #note", line];
    if (what === 5) return [line.replace(/ /g, () => " ".repeat(1 + random(3)))];
    if (what === 6) return [line.replace(/([([]) ?/g, "$1 ").replace(/ ?([)\]])/g, " $1")];
    if (what === 7) return [line.replace(/ ?, ?/g, () => ",  ".slice(random(2), 1 + random(3)))];
    if (what === 8) return [line.replace(/:(\w+):(\w+)/, ":$2:$1")];
    if (what === 9) return [`${line}\r`];
    return [line];
  };
  return Array.from({ length: count }, (_, at) => {
    const lines = readFileSync(join(root, paths[random(paths.length)] ?? ""), "utf8").split("\n");
    const rate = 1 + random(12);
    const text = lines.flatMap((line) => (random(rate) === 0 ? spoilLine(line) : [line])).join("\n");
    writeFileSync(join(folder, `${at}.synd`), random(20) === 0 ? `\uFEFF${text}` : text);
    return `out/self/untidy/${at}.synd`;
  });
}

if (import.meta.main) {
  process.chdir(root);
  const words = process.argv.slice(2);
  if (words[0] === "library") {
    const wrong = compareLibrary();
    console.log([...wrong.slice(0, 15), `library: mismatches ${wrong.length}`].join("\n"));
    process.exit(wrong.length > 0 ? 1 : 0);
  }
  const chosen = kinds.filter((kind) => words.includes(kind));
  const numbersOf = (flag: string): [number, number] | undefined => {
    const at = words.indexOf(flag);
    return at < 0 ? undefined : [Number(words[at + 1]), Number(words[at + 2])];
  };
  const [careless, broken] = [numbersOf("--untidy"), numbersOf("--words")];
  const parts = words.filter((word) => !(kinds as readonly string[]).includes(word) && !word.startsWith("--") && !/^\d+$/.test(word));
  const known = sourcesOf(parts);
  const paths = careless ? untidy(known, ...careless) : broken ? spoil(known, ...broken, true) : known;
  for (const kind of chosen.length > 0 ? chosen : kinds) {
    const start = performance.now();
    const wrong = compareTexts(kind, paths);
    console.log(wrong.slice(0, 15).map((line) => line.slice(0, 400)).join("\n"));
    console.log(`${kind}: files ${paths.length}, mismatches ${wrong.length} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
    if (wrong.length > 0) process.exitCode = 1;
  }
}
