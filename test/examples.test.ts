// The programs in `examples` are read by people who learn: they have to be right without a warning.
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isMac } from "./host.ts";
import { command } from "./synd.ts";

const root = join(import.meta.dir, "..");
const examples = readdirSync(join(root, "examples")).filter((name) => name.endsWith(".synd"));

// They draw, and nothing draws on a Mac.
test.skipIf(isMac).each(examples)("examples/%s", (name) => {
  const done = Bun.spawnSync([...command, "check", join("examples", name)], { cwd: root });
  expect(done.stdout.toString() + done.stderr.toString()).toBe("");
  expect(done.exitCode).toBe(0);
});
