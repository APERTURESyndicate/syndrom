// Programs made by chance: build time, a debug program and a release program agree about every answer and every stop.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPrograms, writeProgram } from "../tools/random-programs.ts";
import { removeFolder } from "./remove.ts";

const folder = mkdtempSync(join(tmpdir(), "synd-random-"));
afterAll(() => removeFolder(folder));

test("random programs: at build time, in debug and in release the same", async () => {
  const { path, cases, refused } = writeProgram(folder, 1, 80);
  expect(refused).toEqual([]);
  const { answers, stops, wrong } = await runPrograms(folder, path, cases);
  expect(wrong).toEqual([]);
  // Both kinds have to be there for the check to mean anything.
  expect(answers).toBeGreaterThan(80);
  expect(stops).toBeGreaterThan(40);
}, 180_000);
