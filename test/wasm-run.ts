// Runs a WebAssembly program in a process of its own: a trap or an endless loop stays there.
//   bun test/wasm-run.ts <program.js> [number of a test...]
import { pathToFileURL } from "node:url";

const [file = "", ...tests] = process.argv.slice(2);
const { load, ProgramExit } = await import(pathToFileURL(file).href);

export type WasmRun = { exit: number; stdout: string; stderr: string };

async function run(env: Record<string, string>): Promise<WasmRun> {
  const said = { exit: 0, stdout: "", stderr: "" };
  const program = await load({
    env,
    stdin: "",
    files: {},
    stdout: (text: string) => void (said.stdout += text),
    stderr: (text: string) => void (said.stderr += text),
  });
  try {
    said.exit = program.main();
  } catch (error) {
    if (!(error instanceof ProgramExit)) throw error;
    said.exit = (error as { code: number }).code;
  }
  return said;
}

const runs: WasmRun[] = [];
for (const env of tests.length > 0 ? tests.map((at) => ({ SYNDROM_TEST: at })) : [{}]) runs.push(await run(env));
await Bun.write(Bun.stdout, JSON.stringify(runs));
// Bun 1.3.10 sometimes never ends by itself after a WebAssembly program, about once in 300 runs.
process.exit(0);
