// Both compilers go through the same cases of packages and must say the same and leave the same files behind.
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildSelf, exe } from "../tools/self-check.ts";
import { Bench, cases } from "./registry-cases.ts";

beforeAll(buildSelf, 180_000);

describe.concurrent("packages of the registry in both compilers", () => {
  for (const [title, run] of Object.entries(cases)) {
    test(title, async () => {
      const ts = new Bench([process.execPath, join(import.meta.dir, "..", "compiler", "src", "cli.ts")]);
      const self = new Bench([exe]);
      try {
        await run(self);
        await run(ts);
        expect(self.runs).toEqual(ts.runs);
        expect(self.tree()).toEqual(ts.tree());
      } finally {
        await Promise.all([self.end(), ts.end()]);
      }
    }, 300_000);
  }
});
