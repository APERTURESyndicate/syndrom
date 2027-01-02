// The compiler in `self/` has to say about programs what the one in TypeScript says, and to make the same code of them.
import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { writeProgram } from "../tools/random-programs.ts";
import { buildSelf } from "../tools/self-check.ts";
import { compareOutput } from "../tools/self-output.ts";

const root = join(import.meta.dir, "..");

beforeAll(buildSelf, 180_000);

// In processes of their own, side by side: the compiler in TypeScript works in one thread.
async function each(tool: string, args: string[], count: number): Promise<void> {
  const parts = Array.from({ length: count }, async (_, at) => {
    const child = Bun.spawn([process.execPath, `tools/${tool}.ts`, ...args, "--part", `${at + 1}/${count}`], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return code === 0 ? "" : out + err;
  });
  expect((await Promise.all(parts)).join("")).toBe("");
}

test("the code of programs and tests on every system", () => each("self-output", ["--system", "windows-x64,linux-x64,macos-arm64,wasm"], 3), 900_000);

test("the code for hot reloading: a program and a module", () => each("self-output", ["test/self/", "conformance/run/ui", "--hot", "--system", "windows-x64,linux-x64"], 2), 120_000);

test("a release with names and lines for a profiler", () => each("self-output", ["test/self/", "conformance/run/", "--named"], 3), 300_000);
test("the code for a debugger", () => each("self-output", ["test/self/", "conformance/run/", "--debug", "--system", "windows-x64,linux-x64"], 3), 300_000);

test("modules of WebAssembly made without LLVM", () => each("self-output", ["conformance/run", "conformance/std", "conformance/wasm", "--wasm"], 4), 300_000);

test("random programs", () => {
  const { path } = writeProgram(join(root, "out", "self", "random"), 500, 60);
  expect(compareOutput(path, "program")).toEqual([]);
}, 120_000);

test("code with the profiler", () => each("self-output", ["conformance/run", "--profiled"], 2), 120_000);

test("errors that must be found", () => each("self-output", ["conformance/fail"], 2), 120_000);

test("spoiled programs: the same errors and trees", async () => {
  await each("self-types", ["conformance", "--fuzz", "400", "31"], 2);
}, 900_000);

test("the bodies of the whole library", () => each("self-types", ["conformance/run/hello.synd", "--library"], 1), 120_000);
