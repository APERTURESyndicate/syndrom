import { describe, test } from "bun:test";
import { Bench, cases } from "./registry-cases.ts";
import { command } from "./synd.ts";

describe.concurrent("packages of the registry", () => {
  for (const [title, run] of Object.entries(cases)) {
    test(title, async () => {
      const bench = new Bench(command);
      try {
        await run(bench);
      } finally {
        await bench.end();
      }
    }, 180_000);
  }
});
