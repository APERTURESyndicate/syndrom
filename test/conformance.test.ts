import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DiagError, type Diag, renderDiag } from "../compiler/src/diag.ts";
import { buildExe } from "../compiler/src/driver/build.ts";
import { checkProgram } from "../compiler/src/driver/compile.ts";
import { systems } from "../compiler/src/system.ts";
import { parseExpect } from "./expect.ts";
import { worksHere } from "./host.ts";
import { runExe } from "./run-exe.ts";

const root = join(import.meta.dir, "..");
// `bun run test` gives every process its own part of the programs: "0/3", "1/3", "2/3".
const [part = 0, parts = 1] = (process.env.SYNDROM_TEST_PART ?? "0/1").split("/").map(Number);
const caseTimeoutMs = 30_000;
// Shorter than the case timeout so that a hung program is killed and reported with its output.
const runTimeoutMs = 10_000;

function listCases(folder: string): string[] {
  const dir = join(root, folder);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".synd"))
    .map((file) => file.slice(0, -".synd".length))
    .sort()
    .filter((_, at) => at % parts === part);
}

function readLf(path: string): string {
  return readFileSync(join(root, path), "utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
}

function renderDiags(diags: Diag[]): string {
  return diags.map(renderDiag).join("\n");
}

function diagsOf(src: string): Diag[] {
  try {
    // Some modules are only for Windows so far.
    checkProgram(src, worksHere(readLf(src)) ? {} : { system: systems["windows-x64"] });
    return [];
  } catch (error) {
    if (error instanceof DiagError) return error.diags;
    throw error;
  }
}

async function buildCase(src: string, exe: string, release: boolean): Promise<void> {
  try {
    await buildExe(src, exe, { release });
  } catch (error) {
    if (error instanceof DiagError) throw new Error(renderDiags(error.diags));
    throw error;
  }
}

// Sources are passed relative to the repository root because trap messages repeat the path as given.
const previousCwd = process.cwd();
beforeAll(() => process.chdir(root));
afterAll(() => process.chdir(previousCwd));

test("the conformance folders are in place", () => {
  expect(existsSync(join(root, "conformance/run"))).toBe(true);
  expect(existsSync(join(root, "conformance/fail"))).toBe(true);
});

describe("run", () => {
  for (const name of listCases("conformance/run").filter((name) => worksHere(readLf(`conformance/run/${name}.synd`)))) {
    const src = `conformance/run/${name}.synd`;
    const onlyDebug = readLf(src).split("\n", 1)[0]?.trim() === "// only debug";
    for (const mode of onlyDebug ? ["debug"] : ["debug", "release"]) {
      const title = `${name} (${mode})`;
      test.concurrent(
        title,
        async () => {
          const wanted = parseExpect(readLf(`conformance/run/${name}.expect`));
          const exe = join(root, "out", "conformance", `${name}-${mode}.exe`);
          mkdirSync(join(root, "out", "conformance"), { recursive: true });
          rmSync(exe, { force: true });
          await buildCase(src, exe, mode === "release");
          const run = await runExe(exe, { timeoutMs: runTimeoutMs });
          const stdout = run.stdout.toString("utf8");
          const stderr = run.stderr.toString("utf8");
          expect({ exit: run.exit, stdout: stdout.replaceAll("\r\n", "\n") }, stderr).toEqual({
            exit: wanted.exit,
            stdout: wanted.stdout,
          });
          // Without a `stderr: ` line any output there is a failure, including cmd refusing to launch the exe.
          if (wanted.stderr === undefined) expect(stderr).toBe("");
          else expect(stderr.replaceAll("\r\n", "\n")).toStartWith(wanted.stderr);
        },
        caseTimeoutMs,
      );
    }
  }
});

describe("fail", () => {
  for (const name of listCases("conformance/fail")) {
    test(
      name,
      () => {
        const src = `conformance/fail/${name}.synd`;
        const code = /^\/\/ expect (E\d{4})$/.exec(readLf(src).split("\n", 1)[0]?.trim() ?? "")?.[1];
        if (code === undefined) throw new Error(`${src}: the first line must be \`// expect EXXXX\``);
        const diags = diagsOf(src);
        expect(diags[0]?.code, renderDiags(diags)).toBe(code);
        // The second line may have the text itself, where the advice in it is what the example is about.
        const says = /^\/\/ says (.+)$/.exec(readLf(src).split("\n", 2)[1] ?? "")?.[1];
        if (says !== undefined) expect(diags[0]?.message).toBe(says);
      },
      caseTimeoutMs,
    );
  }
});
