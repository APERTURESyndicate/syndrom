import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMac } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

type Block = { title: string; how: string; source: string; output: string | undefined };

// The programs of the introduction; the text right after one of them is what it prints.
function blocksOf(text: string): Block[] {
  const parts = [...text.matchAll(/^## (.*)$|^```synd ?(\w*)\n([^]*?)^```\n(?:\n```text\n([^]*?)^```)?/gm)];
  let title = "";
  return parts.flatMap(([, heading, how = "", source, output]) => {
    title = heading ?? title;
    return source === undefined ? [] : [{ title, how, source, output }];
  });
}

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-start-"));
});
afterAll(() => removeFolder(dir));

describe.each(["start.md", "start.ru.md"])("the examples from docs/%s work", (file) => {
  const blocks = blocksOf(readFileSync(join(import.meta.dir, "../docs", file), "utf8").replaceAll("\r\n", "\n"));

  test("every example says what it prints", () => {
    expect(blocks.length).toBeGreaterThan(12);
    expect(blocks.filter(({ how, output }) => how === "" && output === undefined)).toEqual([]);
  });

  test.each(blocks.map((block): [string, Block] => [block.title, block]))(
    "%s",
    (_, { how, source, output }) => {
      const cwd = mkdtempSync(join(dir, "own-"));
      // What the guide says about the library of C on other systems.
      writeFileSync(join(cwd, "example.synd"), isMac ? source.replace('"msvcrt.dll"', '"libc"') : source);
      const { stdout, stderr } = Bun.spawnSync([...command, how || "run", "example.synd"], { cwd, env: process.env });
      expect(stderr.toString()).toBe("");
      if (output !== undefined) expect(stdout.toString()).toBe(output);
    },
    60_000,
  );
});
