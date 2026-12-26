// `synd packages open` opens a window, so only the choice of the program is looked at, in both compilers.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openerOf } from "../compiler/src/packages/shelf.ts";

const root = join(import.meta.dir, "..");

test("packages open: the program that shows a folder", () => {
  expect(openerOf("windows-x64", "C:/a b/c", "C:\\Windows")).toEqual(["C:\\Windows\\explorer.exe", "C:\\a b\\c"]);
  expect(openerOf("macos-arm64", "/home/a b", "")).toEqual(["open", "/home/a b"]);
  expect(openerOf("linux-x64", "/home/a b", "")).toEqual(["xdg-open", "/home/a b"]);
});

test("packages open: the second compiler chooses the same", async () => {
  const child = Bun.spawn([process.execPath, join(root, "compiler", "src", "cli.ts"), "test", "packages/opener.synd"], { cwd: join(root, "self"), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, stderr, isPassed: stdout.includes("passed: 1, failed: 0") }).toEqual({ exit: 0, stderr: "", isPassed: true });
}, 120_000);
