// Shaders and translations: the compiler in `self/` has to find the same mistakes in them as the one in TypeScript, and to
// make the same trees and texts of HLSL and GLSL. What conformance/ does not have lies in test/self.
import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DiagError } from "../compiler/src/diag.ts";
import { checkProgram } from "../compiler/src/driver/compile.ts";
import { isLibrary } from "../compiler/src/habits.ts";
import { loadModules } from "../compiler/src/driver/load.ts";
import { readProject } from "../compiler/src/driver/project.ts";
import { systems } from "../compiler/src/system.ts";
import { buildSelf, sourcesOf } from "../tools/self-check.ts";
import { compareOutput } from "../tools/self-output.ts";
import { compareChecked } from "../tools/self-types.ts";
import { programs as habits } from "./self/habits.ts";
import { messageCases, spoiledCases, type Case } from "./self/message-cases.ts";
import { shaderPrograms } from "./self/shader-programs.ts";

const root = join(import.meta.dir, "..");
const folder = "out/self/cases";

beforeAll(() => {
  process.chdir(root);
  rmSync(folder, { recursive: true, force: true });
  buildSelf();
}, 180_000);

function put(path: string, text: string): string {
  const file = `${folder}/${path}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const putCase = ({ files, main, uses }: Case, at: number): string => {
  for (const [tag, lines] of Object.entries(files)) put(`messages/${at}/locales/${tag}.synx`, `${lines.join("\n")}\n`);
  return put(`messages/${at}/main.synd`, `${uses.join("\n")}\n\nmain\n${main.join("\n")}\n`);
};

const shaders = (): string[] => {
  const programs = sourcesOf(["conformance/fail"]).filter((path) => path.includes("/gpu-shader"));
  return [...programs, ...shaderPrograms.map((text, at) => put(`shaders/${at}.synd`, text))];
};

test("shaders", () => {
  const programs = shaders();
  expect(programs.length).toBeGreaterThan(shaderPrograms.length);
  expect(compareChecked(programs, "program", "shaders").wrong).toEqual([]);
}, 900_000);

// Cards take GLSL on Linux. The text of a shader lies in the code of the program.
test("shaders for Linux", () => {
  expect(shaders().flatMap((file) => compareOutput(file, "program", systems["linux-x64"]))).toEqual([]);
}, 900_000);

test("translations", () => {
  const paths = [...messageCases, ...spoiledCases(20, 7)].map(putCase);
  expect(compareChecked(paths, "program", "messages").wrong).toEqual([]);
}, 900_000);

// The library is checked whole: only its functions read the texts that are put into a program.
test("translations inside a program, its own and a package's", () => {
  const items = ["items", "  {n} plural", '  one "{n} item"', '  other "{n} items"', "  0 nothing"];
  const manifest = (name: string, ...deps: string[]): string => ["project", `  name "${name}"`, '  entry "src/main.synd"', ...deps, ""].join("\n");
  put("shop/project.synx", manifest("shop"));
  put("shop/src/main.synd", 'use src/locales/en.synx as lang\nuse std/i18n\n\nfn:pub items n(int) -> str\n\tret i18n.t lang.items n n\n');
  put("shop/src/locales/en.synx", ['title "Shop"', ...items].join("\n"));
  put("shop/src/locales/de.synx", ['title "Laden"', ...items].join("\n"));
  const names = ["own", "bare"];
  for (const name of names) put(`${name}/project.synx`, manifest(name, "deps", '  shop "path:../shop"'));
  put("own/src/locales/ru.synx", 'title "Program {n:number 2}"\nb |\n  {when:date long} {{}}\n  "b"\n');
  put("own/src/locales/en.synx", '{fallback} ru\ntitle "Program {n:number 2}"\n');
  put("own/src/main.synd", "use src/locales/ru.synx as lang\nuse pkg/shop\nuse std/i18n\n\nmain\n\tprint (i18n.t lang.title n 5)\n\tprint (shop.items 5)\n");
  put("bare/src/main.synd", "use pkg/shop\n\nmain\n\tprint (shop.items 5)\n");
  const load = (name: string) => {
    const project = readProject(join(root, folder, name));
    return loadModules(join(project.root, project.entry), project);
  };
  expect(compareChecked(names, "library", "packages", load).wrong).toEqual([]);
}, 240_000);

test("habits from other languages", () => {
  const library = readdirSync("std").flatMap((file) => (/^[a-z].*\.synd$/.test(file) ? [file.slice(0, -".synd".length)] : []));
  // `std/repl` is for the interactive mode alone.
  expect(library.filter((name) => !isLibrary(name))).toEqual(["repl"]);
  const files = habits.map(({ text }, at) => put(`habits/${at}.synd`, text));
  const messageOf = (file: string): string => {
    try {
      checkProgram(file);
      return "";
    } catch (error) {
      if (error instanceof DiagError) return error.diags[0]?.message ?? "";
      throw error;
    }
  };
  const missed = habits.flatMap(({ text, advice }, at) => {
    const message = messageOf(files[at] ?? "");
    return message.includes(advice) ? [] : [{ text, advice, message }];
  });
  expect(missed).toEqual([]);
  expect(files.flatMap((file) => compareOutput(file, "program"))).toEqual([]);
}, 900_000);
