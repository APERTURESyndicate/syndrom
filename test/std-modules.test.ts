import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runTests } from "../compiler/src/driver/test.ts";
import { worksHere } from "./host.ts";

const root = join(import.meta.dir, "..");
const folder = "conformance/std";
const caseTimeoutMs = 120_000;

// Trap messages repeat the path of the source as it was given.
const previousCwd = process.cwd();
beforeAll(() => {
  process.chdir(root);
  // Some of the tests write there.
  mkdirSync("out", { recursive: true });
});
afterAll(() => process.chdir(previousCwd));

// `bun run test` gives every process its own part of the files.
const [part = 0, parts = 1] = (process.env.SYNDROM_TEST_PART ?? "0/1").split("/").map(Number);
const files = readdirSync(join(root, folder)).filter((name) => name.endsWith(".synd")).sort();

for (const file of files.filter((name, at) => at % parts === part && worksHere(readFileSync(join(root, folder, name), "utf8")))) {
  // One build after the other: both open the same ports.
  test.concurrent(
    file,
    async () => {
      const failed: string[] = [];
      for (const release of [false, true]) {
        const results = await runTests(`${folder}/${file}`, {
          release,
          onResult: ({ title, line, isOk, output }) => {
            if (!isOk) failed.push(`${file}:${line} \`${title}\` (${release ? "release" : "debug"})\n${output}`);
          },
        });
        expect(results.length).toBeGreaterThan(0);
      }
      expect(failed).toEqual([]);
    },
    2 * caseTimeoutMs,
  );
}
