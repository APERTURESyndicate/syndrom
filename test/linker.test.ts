// A release carries the linker of LLVM once, under its plain name. With SYND_SELF the compiler in `self/` has to find it too.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { hostSystem } from "../compiler/src/system.ts";
import { removeFolder } from "./remove.ts";

const isWindows = process.platform === "win32";
const suffix = isWindows ? ".exe" : "";
const real = dirname(findToolchain(hostSystem.family).clang);
const compilers = [[process.execPath, join(import.meta.dir, "..", "compiler", "src", "cli.ts")], ...(process.env.SYND_SELF ? [[process.env.SYND_SELF]] : [])];
let dir = "";
let bare = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-linker-"));
  bare = join(dir, "llvm");
  mkdirSync(bare);
  // A link needs rights that Windows does not give to everybody.
  for (const name of [`clang${suffix}`, `lld${suffix}`]) (isWindows ? copyFileSync : symlinkSync)(join(real, name), join(bare, name));
  writeFileSync(join(dir, "hello.synd"), 'main\n\tprint "hello"\n');
});
afterAll(() => removeFolder(dir));

// Homebrew keeps the linker in a folder of its own.
test.skipIf(!existsSync(join(real, `lld${suffix}`)))(
  "one file of the linker is enough for every system",
  async () => {
    const build = async (compiler: string[], target: string, name: string, more: Record<string, string>): Promise<Buffer> => {
      const out = join(dir, name, `hello${target.startsWith("windows") ? ".exe" : target === "wasm" ? ".wasm" : ""}`);
      const env = { ...process.env, SYND_HOME: join(dir, `home-${name}`), ...more };
      const child = Bun.spawn([...compiler, "build", "hello.synd", "--release", "--target", target, "--out", out], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      const [said, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect({ target, said, exit }).toEqual({ target, said: "", exit: 0 });
      return readFileSync(out);
    };
    for (const [at, compiler] of compilers.entries()) {
      await Promise.all(
        ["windows-x64", "linux-x64", "macos-arm64", "wasm"].map(async (target) => {
          const [usual, plain] = await Promise.all([build(compiler, target, `${at}-usual-${target}`, {}), build(compiler, target, `${at}-plain-${target}`, { SYNDROM_LLVM: bare })]);
          expect({ target, isSame: plain.equals(usual) }).toEqual({ target, isSame: true });
        }),
      );
    }
  },
  120_000,
);
