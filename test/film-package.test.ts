// @syndrom/film as it is used: the example of five seconds is built, then asked for a frame, for the film with and
// without ffmpeg, and for a preview in a window that nobody sees. No sound is played.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const root = join(import.meta.dir, "..");
const caseTimeoutMs = 240_000;

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-film-"));
  cpSync(join(root, "packages", "film"), join(dir, "film"), { recursive: true });
});
afterAll(() => removeFolder(dir));

// A window needs a screen, and Windows is where the tests have one.
test.skipIf(!isWindows)(
  "a frame, the film without ffmpeg and a hidden preview",
  () => {
    const place = join(dir, "film", "examples", "hello");
    const program = join(dir, "hello.exe");
    const built = Bun.spawnSync([...command, "build", "src/main.synd", "--release", "--out", program], { cwd: place });
    expect(built.stderr.toString("utf8")).toBe("");
    expect(built.exitCode).toBe(0);
    const film = (args: string[], env: Record<string, string> = {}) => {
      const run = Bun.spawnSync([program, ...args], { cwd: place, env: { ...process.env, SYNDROM_GPU: "warp", ...env }, timeout: 120_000, windowsHide: true });
      return { exit: run.exitCode, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") };
    };

    expect(film(["--frame", "90"]).exit).toBe(0);
    const png = readFileSync(join(place, "out", "frame-90.png"));
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 720]);

    // A `PATH` with nothing in it: there is no ffmpeg to find.
    const silent = film(["--render", "out/short.mp4"], { PATH: dir, Path: dir });
    expect(silent.exit).toBe(0);
    expect(silent.stdout).toContain("ffmpeg is not in PATH");
    expect(readdirSync(join(place, "out", "short.mp4.frames")).length).toBe(150);
    expect(readFileSync(join(place, "out", "short.mp4.wav")).length).toBe(44 + 5 * 48000 * 4);
    expect(existsSync(join(place, "out", "short.mp4"))).toBe(false);

    expect(film(["--hidden"]).exit).toBe(0);
    const wrong = film(["--nope"]);
    expect([wrong.exit, wrong.stderr.includes("unknown word")]).toEqual([1, true]);

    if (!Bun.which("ffmpeg")) return;
    expect(film(["--render"]).exit).toBe(0);
    expect(readFileSync(join(place, "out", "film.mp4")).subarray(4, 8).toString()).toBe("ftyp");
  },
  caseTimeoutMs,
);
