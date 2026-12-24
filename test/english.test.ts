// The compiler, the library and the tools speak English: Cyrillic is let in only where it is the data itself.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const folders = ["compiler", "self", "std", "tools", "editors"];
// Built files and pictures are not sources.
const skipped = /(^|[\\/])(out|node_modules)([\\/]|$)|\.(png|ico|bmp|exe|pdb|obj|dll)$/;
const allowed = new Set([
  // Currency signs and the rules of plural of the languages that std/i18n knows.
  "std/_i18n_data.synd",
  // Folders and users with names that are not Latin.
  "tools/installer/path-test.ps1",
  "tools/installer/setup-test.ts",
]);

test("no Cyrillic in the compiler, the library, the tools and the editors", () => {
  const found = folders.flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll("\\", "/"))
      .filter((path) => !skipped.test(path) && !allowed.has(path))
      .flatMap((path) =>
        readFileSync(join(root, path), "utf8")
          .split("\n")
          .flatMap((line, at) => (/[\u0400-\u04FF]/.test(line) ? [`${path}:${at + 1}: ${line.trim()}`] : [])),
      ),
  );
  expect(found).toEqual([]);
});
