// The compiler in `self/` has to lower programs to the same middle form as the one in TypeScript, and to find the same
// mistakes of ownership in them.
import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { buildSelf } from "../tools/self-check.ts";

const root = join(import.meta.dir, "..");
beforeAll(buildSelf, 180_000);

const compare = async (kinds: string): Promise<{ code: number; text: string }> => {
  const child = Bun.spawn(["bun", "tools/self-sir.ts", kinds], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, text: out + err };
};

test("intermediate code, ownership errors and number bounds", async () => {
  const all = await Promise.all(["std,ranges", "run,bench,fail", "tests,spoiled"].map(compare));
  for (const { code, text } of all) if (code !== 0) expect(text).toBe("");
}, 900_000);
