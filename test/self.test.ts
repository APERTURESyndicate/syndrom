// The compiler in `self/` has to read programs as the one in TypeScript does, mistakes included.
import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { buildSelf, compare, sourcesOf, spoil } from "../tools/self-check.ts";
import { compareCollected } from "../tools/self-collect.ts";
import { compareLibrary, compareTexts, kinds, untidy } from "../tools/self-texts.ts";

const root = join(import.meta.dir, "..");

beforeAll(() => {
  process.chdir(root);
  buildSelf();
}, 120_000);

test("the words of all files", async () => {
  expect(await compare("tokens", sourcesOf(), "tokens")).toEqual([]);
}, 60_000);

test("the trees of all files", async () => {
  expect(await compare("ast", sourcesOf(), "ast")).toEqual([]);
}, 60_000);

test("spoiled programs: the errors are the same", async () => {
  expect(await compare("ast", spoil(sourcesOf(["conformance"]), 1500, 11), "fuzz")).toEqual([]);
  expect(await compare("ast", spoil(sourcesOf(["conformance"]), 3000, 12, true), "fuzz")).toEqual([]);
}, 60_000);

// Every program takes the library with it, so only some of them are compared here: tools/self-collect.ts compares all.
test("declarations: the same tables and the same errors", () => {
  const programs = sourcesOf(["conformance"]).filter((_, at) => at % 12 === 0);
  expect(compareCollected(programs, "test")).toEqual([]);
  expect(compareCollected(spoil(programs, 24, 5, true), "test")).toEqual([]);
}, 120_000);

test("fmt, lint and doc: the same answers", () => {
  for (const kind of kinds) expect(compareTexts(kind, sourcesOf(), "test")).toEqual([]);
  const [careless, broken] = [untidy(sourcesOf(), 300, 5), spoil(sourcesOf(["conformance"]), 300, 9, true, "texts")];
  for (const kind of ["fmt", "lint", "doc"] as const) expect(compareTexts(kind, [...careless, ...broken], "test")).toEqual([]);
}, 120_000);

test("doc: the library", () => {
  expect(compareLibrary()).toEqual([]);
}, 120_000);
