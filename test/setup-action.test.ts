// tools/setup/setup.mjs, which action.yml runs: it is given a small copy of the list of releases.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packTar } from "../compiler/src/packages/tar.ts";

const root = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "synd-setup-"));
const archive = Bun.gzipSync(new Uint8Array(packTar([{ name: "syndrom/synd", data: new TextEncoder().encode("the compiler") }])));
const digest = `sha256:${new Bun.CryptoHasher("sha256").update(archive).digest("hex")}`;
const release = (site: string, version: string, more = {}, sum: string | null = digest): object => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  assets: [
    { name: "notes.txt", browser_download_url: "http://localhost:1/", digest: null },
    ...["linux-x64", "macos-arm64"].map((system) => ({ name: `syndrom-${version}-${system}.tar.gz`, browser_download_url: `${site}/file`, digest: sum })),
  ],
  ...more,
});
const server = Bun.serve({
  port: 0,
  fetch({ url }): Response {
    const { pathname, origin } = new URL(url);
    if (pathname === "/file") return new Response(archive);
    const [draft, early, unsaid, wrong] = [{ draft: true }, { prerelease: true }, null, `sha256:${"0".repeat(64)}`];
    const all: [string, object?, (string | null)?][] = [["3.0.0"], ["3.0.11", draft], ["3.0.10"], ["3.0.9"], ["4.0.0", early], ["1.1.0", {}, unsaid], ["2.0.0", {}, wrong]];
    return Response.json(all.map(([version, more, sum]) => release(origin, version, more, sum)));
  },
});
afterAll(() => {
  void server.stop(true);
  rmSync(work, { recursive: true, force: true });
});

async function setUp(version: string, more: Record<string, string> = {}) {
  const folder = mkdtempSync(join(work, "run-"));
  const [path, output] = [join(folder, "path"), join(folder, "output")];
  for (const file of [path, output]) writeFileSync(file, "");
  // A clang for the search: whether it is one is not asked.
  writeFileSync(join(folder, "clang"), "");
  // Windows may call it `Path`, and of two the first one counts.
  const others = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"));
  const env = { ...others, PATH: `${folder}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`, INPUT_VERSION: version, INPUT_TOKEN: "", RUNNER_OS: "Linux", RUNNER_ARCH: "X64", RUNNER_TEMP: folder, RUNNER_TOOL_CACHE: join(folder, "cache"), GITHUB_PATH: path, GITHUB_OUTPUT: output, SYND_RELEASES_API: `${server.url}releases`, ...more };
  const child = Bun.spawn(["node", join(root, "tools/setup/setup.mjs")], { env, stdout: "pipe", stderr: "inherit" });
  const said = (await new Response(child.stdout).text()).trim();
  return { code: await child.exited, said, path: readFileSync(path, "utf8").trim(), output: readFileSync(output, "utf8").trim() };
}

test.each([
  ["latest", "3.0.10"],
  ["", "3.0.10"],
  ["3", "3.0.10"],
  ["v3.0", "3.0.10"],
  ["3.0.0", "3.0.0"],
])("the action: %p is %s", async (want, version) => {
  const { code, said, path, output } = await setUp(want);
  expect({ code, said, output }).toEqual({ code: 0, said: `Syndrom ${version} is in ${path}`, output: `version=${version}` });
  expect(readFileSync(join(path, "synd"), "utf8")).toBe("the compiler");
});

test("the action on a Mac, which has LLVM in the archive", async () => {
  const { code, path, output } = await setUp("3.0", { RUNNER_OS: "macOS", RUNNER_ARCH: "ARM64" });
  expect({ code, output }).toEqual({ code: 0, output: "version=3.0.10" });
  expect(path.replaceAll("\\", "/")).toEndWith("/syndrom/3.0.10/arm64");
  expect(readFileSync(join(path, "synd"), "utf8")).toBe("the compiler");
});

test.each([
  ["4", {}, "there is no release 4 for Linux"],
  ["3.0.11", {}, "there is no release 3.0.11 for Linux"],
  ["3; id", {}, "a version is written 3, 3.0, 3.0.0 or latest"],
  ["1.1.0", {}, "GitHub does not say the SHA-256 of "],
  ["2.0.0", {}, "the file has another SHA-256 than GitHub says: "],
  ["latest", { RUNNER_OS: "macOS", RUNNER_ARCH: "X64" }, "there is no release for macOS X64, only for Linux X64 and Windows X64"],
])("the action refuses %p", async (want, more, why) => {
  const { code, said, path } = await setUp(want, more);
  expect(said).toStartWith(`::error::syndrom: ${why}`);
  expect({ code, path }).toEqual({ code: 1, path: "" });
});
