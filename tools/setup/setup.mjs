// Puts `synd` on the PATH of a GitHub runner: finds the release, compares the file with the SHA-256 that GitHub keeps of
// it, and unpacks it. action.yml runs it with the Node of the runner, so it needs nothing else.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const { env } = process;
const api = env.SYND_RELEASES_API ?? "https://api.github.com/repos/APERTURESyndicate/syndrom/releases";

class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};

const files = { "Linux X64": "linux-x64.tar.gz", "macOS ARM64": "macos-arm64.tar.gz", "Windows X64": "windows-x64-setup.exe" };

async function load(url, headers = {}) {
  for (let left = 3; ; left--) {
    try {
      const answer = await fetch(url, { headers });
      if (answer.ok) return Buffer.from(await answer.arrayBuffer());
      if (answer.status < 500 && answer.status !== 429) refuse(`${url} answers ${answer.status}`);
      if (left === 0) refuse(`${url} answers ${answer.status}`);
    } catch (error) {
      if (error instanceof Refused || left === 0) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, (4 - left) * 2000));
  }
}

const numbers = (version) => version.split(".").map(Number);
const isNewer = (one, other) => {
  const [a, b] = [numbers(one), numbers(other)];
  const at = a.findIndex((number, at) => number !== b[at]);
  return at >= 0 && a[at] > b[at];
};

// The newest release that fits and has a file for this system.
async function findRelease(want, file) {
  // The token of another server must not leave it.
  const isGitHub = (env.GITHUB_SERVER_URL ?? "https://github.com") === "https://github.com";
  const token = isGitHub && env.INPUT_TOKEN;
  const list = await load(`${api}?per_page=100`, { accept: "application/vnd.github+json", ...(token && { authorization: `Bearer ${token}` }) });
  let best;
  for (const { tag_name, draft, prerelease, assets } of JSON.parse(list.toString())) {
    const version = /^v(\d+\.\d+\.\d+)$/.exec(tag_name)?.[1];
    if (!version || draft || prerelease) continue;
    if (want !== "latest" && version !== want && !version.startsWith(`${want}.`)) continue;
    const asset = assets.find(({ name }) => name === `syndrom-${version}-${file}`);
    if (asset && (!best || isNewer(version, best.version))) best = { version, url: asset.browser_download_url, digest: asset.digest };
  }
  return best ?? refuse(`there is no release ${want} for ${env.RUNNER_OS}`);
}

const run = (program, args, options) => {
  const { status, error } = spawnSync(program, args, { stdio: ["pipe", "inherit", "inherit"], ...options });
  if (error || status !== 0) refuse(`${program} ended with ${error?.message ?? `the code ${status}`}`);
};

const hasClang = () =>
  (env.PATH ?? "").split(delimiter).some((folder) => existsSync(join(folder, "clang"))) ||
  (existsSync("/usr/lib") && readdirSync("/usr/lib").some((name) => name.startsWith("llvm-") && existsSync(`/usr/lib/${name}/bin/clang`)));

async function setUp() {
  const want = (env.INPUT_VERSION || "latest").replace(/^v/, "");
  if (!/^(latest|\d+(\.\d+){0,2})$/.test(want)) refuse("a version is written 3, 3.0, 3.0.0 or latest");
  const system = `${env.RUNNER_OS} ${env.RUNNER_ARCH}`;
  const file = files[system] ?? refuse(`there is no release for ${system}, only for Linux X64 and Windows X64`);
  const isWindows = env.RUNNER_OS === "Windows";
  if (env.RUNNER_OS === "Linux" && !hasClang()) refuse("on Linux synd needs clang 18 or newer: sudo apt-get install -y clang");

  const { version, url, digest } = await findRelease(want, file);
  const folder = isWindows ? join(env.LOCALAPPDATA, "Programs", "Syndrom") : join(env.RUNNER_TOOL_CACHE ?? env.RUNNER_TEMP, "syndrom", version, env.RUNNER_ARCH.toLowerCase());
  if (isWindows || !existsSync(join(folder, "synd"))) {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) refuse(`GitHub does not say the SHA-256 of ${url}`);
    const bytes = await load(url);
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) refuse(`the file has another SHA-256 than GitHub says: ${url}`);
    if (isWindows) {
      const path = join(mkdtempSync(join(env.RUNNER_TEMP, "syndrom-")), file);
      writeFileSync(path, bytes);
      run(path, ["/S"]);
    } else {
      mkdirSync(folder, { recursive: true });
      run("tar", ["-xz", "--strip-components", "1"], { cwd: folder, input: bytes });
    }
  }
  appendFileSync(env.GITHUB_PATH, `${folder}\n`);
  appendFileSync(env.GITHUB_OUTPUT, `version=${version}\n`);
  console.log(`Syndrom ${version} is in ${folder}`);
}

try {
  await setUp();
} catch (error) {
  console.log(`::error::syndrom: ${error.message}`);
  process.exitCode = 1;
}
