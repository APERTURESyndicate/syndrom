// The packages of the repository in packages/: each is put together as `synd publish` does it, comes to a stranger
// through a registry, passes its own tests there, and the examples of its README print what the README says.
import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { testPackages } from "../tools/packages.ts";
import { command } from "./synd.ts";

const root = join(import.meta.dir, "..");

test("packages: archives, tests and the examples of README.md", async () => {
  const folders = readdirSync(join(root, "packages")).sort();
  const tested = await testPackages([], command);
  expect(tested.filter(({ isGood }) => !isGood).map(({ output }) => output)).toEqual([]);
  expect(tested.map(({ name }) => name)).toEqual(folders.map((folder) => `@syndrom/${folder}`));
  for (const folder of folders) {
    expect(existsSync(join(root, "packages", folder, "LICENSE"))).toBe(true);
    expect(existsSync(join(root, "out", "packages", `${folder}-1.0.0.tar.gz`))).toBe(true);
  }
}, 600_000);
