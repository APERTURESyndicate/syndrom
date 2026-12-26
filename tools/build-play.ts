// Makes the checker and the maker of WebAssembly into one file for a thread of a page: out/play/synd-play.js.
//   bun tools/build-play.ts [folder]
import { mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { BunPlugin } from "bun";
import { stdFiles } from "../std/index.ts";

const root = join(import.meta.dir, "..");
const page = (name: string): string => join(root, "compiler/src/play/page", name);
const standIns: Record<string, string> = { "node:fs": page("disk.ts"), "node:path": page("path.ts"), "node:crypto": page("hash.ts") };
// What is only for other systems is left out: the modules are named in messages, but nobody reads them.
const needed = new Set(Object.values(stdFiles.wasm));

const forPage: BunPlugin = {
  name: "for a page",
  setup(build) {
    build.onResolve({ filter: /^node:/ }, ({ path }) => {
      const found = standIns[path];
      if (!found) throw new Error(`build-play: nothing stands in for ${path}`);
      return { path: found };
    });
    build.onLoad({ filter: /\.(synd|ll)$/ }, async ({ path }) => {
      const text = await Bun.file(path).text();
      return { contents: needed.has(text) ? text : "\n", loader: "text" };
    });
  },
};

export async function buildPlay(folder: string): Promise<string> {
  mkdirSync(folder, { recursive: true });
  const built = await Bun.build({
    entrypoints: [page("worker.ts")],
    target: "browser",
    format: "iife",
    minify: true,
    plugins: [forPage],
    define: { "process.platform": '"linux"', "process.arch": '"x64"' },
  });
  const [file] = built.outputs;
  if (!built.success || !file) throw new Error(built.logs.map(String).join("\n"));
  const to = join(folder, "synd-play.js");
  await Bun.write(to, file);
  return to;
}

if (import.meta.main) {
  const to = await buildPlay(resolve(Bun.argv[2] ?? join(root, "out/play")));
  const bytes = await Bun.file(to).bytes();
  console.log(`${basename(to)}: ${Math.round(bytes.length / 1024)} KB, ${Math.round(Bun.gzipSync(bytes).length / 1024)} KB on the way`);
}
