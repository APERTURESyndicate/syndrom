// The card that `synd new` puts into every project as AGENTS.md: an AI assistant copies what it shows, so all of it
// has to work.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const root = join(import.meta.dir, "..");
const card = readFileSync(join(root, "docs", "ai-card.md"), "utf8");

// `Prints: `one`, `two`.` after a program is what it prints, a line each.
const blocks = [...card.matchAll(/^## (.*)$|^```synd ?(\w*)\n([^]*?)^```\n(?:\n?Prints: `(.*)`\.\n)?/gm)];
let title = "";
const programs = blocks.flatMap(([, heading, how = "", source, said]): [string, string, string, string | undefined][] => {
  title = heading ?? title;
  return source === undefined ? [] : [[title, how, source, said === undefined ? undefined : `${said.split("`, `").join("\n")}\n`]];
});

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-card-"));
});
afterAll(() => removeFolder(dir));

test("the card is about a page, and every program says what it prints", () => {
  expect(card.split("\n").length).toBeLessThan(310);
  expect(programs.length).toBeGreaterThan(9);
  expect(programs.filter(([, how, , output]) => how === "" && output === undefined)).toEqual([]);
});

test.each(programs)(
  "%s",
  (_, how, source, output) => {
    const cwd = mkdtempSync(join(dir, "own-"));
    writeFileSync(join(cwd, "example.synd"), source);
    // The package comes from the folder of this repository instead of the registry.
    if (source.includes("use pkg/semver")) {
      writeFileSync(join(cwd, "project.synx"), `project\n  name "card"\ndeps\n  semver "path:${join(root, "packages", "semver").replaceAll("\\", "/")}"\n`);
    }
    const run = Bun.spawnSync([...command, how || "run", "example.synd"], { cwd, env: process.env });
    expect({ exit: run.exitCode, stderr: run.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    if (output !== undefined) expect(run.stdout.toString()).toBe(output);
  },
  60_000,
);
