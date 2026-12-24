import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runTests } from "../compiler/src/driver/test.ts";
import { worksHere } from "./host.ts";

const root = join(import.meta.dir, "..");
const folder = "conformance/std";
const caseTimeoutMs = 120_000;

// Trap messages repeat the path of the source as it was given.
const previousCwd = process.cwd();
beforeAll(() => process.chdir(root));
afterAll(() => process.chdir(previousCwd));

// `bun run test` gives every process its own part of the files.
const [part = 0, parts = 1] = (process.env.SYNDROM_TEST_PART ?? "0/1").split("/").map(Number);
const files = readdirSync(join(root, folder)).filter((name) => name.endsWith(".synd")).sort();

for (const file of files.filter((name, at) => at % parts === part && worksHere(readFileSync(join(root, folder, name), "utf8")))) {
  for (const release of [false, true]) {
    test.concurrent(
      `${file} (${release ? "release" : "debug"})`,
      async () => {
        const failed: string[] = [];
        const results = await runTests(`${folder}/${file}`, {
          release,
          onResult: ({ title, line, isOk, output }) => {
            if (!isOk) failed.push(`${file}:${line} \`${title}\`\n${output}`);
          },
        });
        expect(failed).toEqual([]);
        expect(results.length).toBeGreaterThan(0);
      },
      caseTimeoutMs,
    );
  }
}
