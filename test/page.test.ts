import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DiagError, renderDiag } from "../compiler/src/diag.ts";
import { systems } from "../compiler/src/system.ts";
import { browserPath, openBrowser, type Browser, type Tab } from "./browser.ts";
import { parseExpect } from "./expect.ts";
import { buildExe, buildQuick, buildTests } from "./synd.ts";
import type { WasmRun } from "./wasm-run.ts";

// What draws, in a browser that nobody sees: the same tests as on a computer.
const root = join(import.meta.dir, "..");
const system = systems.wasm;
const only = process.env.SYNDROM_TEST_ONLY;
const out = join(root, "out", "page");

const explain = (error: unknown): string => (error instanceof DiagError ? error.diags.map(renderDiag).join("\n") : String(error));

// Without the tests that need tasks: a page has one thread.
function withoutTasks(name: string, needs: RegExp): string {
  const blocks = readFileSync(join(root, "conformance/std", `${name}.synd`), "utf8").split(/^(?=test ")/m);
  const file = join(out, `${name}.synd`);
  writeFileSync(file, blocks.filter((block) => !block.startsWith("test ") || !needs.test(block)).join(""));
  return file;
}

const runner = `
import { load, ProgramExit } from "./PROGRAM.js";
// By the numbers of tests; a program that is not one has none.
window.runs = async (tests) => {
  const runs = [];
  for (const at of tests) {
    const said = { exit: 0, stdout: "", stderr: "" };
    runs.push(said);
    try {
      const { main } = await load({ env: at === null ? {} : { SYNDROM_TEST: String(at) }, stdin: "", files: {}, stdout: (text) => void (said.stdout += text), stderr: (text) => void (said.stderr += text) });
      said.exit = await main();
    } catch (error) {
      said.exit = error instanceof ProgramExit ? error.code : -1;
      if (said.exit === -1) said.stderr += error.stack;
    }
  }
  return runs;
};`;

// The page is one file: the picture and the sound are in it.
const game = `!script
use std/audio
use std/gpu

win gpu.window:pass "Game" 400 200
hero gpu.load_texture:pass "hero.png"
hit audio.load:pass "./hit.wav"
at 50.0
typed ""
on key_press "Escape"
	break
on text_input text
	typed add text
frame dt
	if gpu.key_down "Right"
		at = (at + 400.0 * dt) min 300.0
	gpu.clear (color "#102030")
	gpu.draw_sprite hero (vec2 40 40) size (vec2 40 40)
	gpu.draw_rect (vec2 at 100) (vec2 50 50) (color "#00ff00")
	if gpu.button "Play" (vec2 200 20) (vec2 100 40) paint (color "#0000ff")
		audio.play hit
		typed add "!"
	if typed == "!x"
		gpu.draw_rect (vec2 100 20) (vec2 40 40) (color "#ffff00")
	gpu.present win
print "over"
`;
const red = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==", "base64");

// A tenth of a second of the loudest sound there is.
function wave(): Uint8Array {
  const size = 800;
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + size, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(8000, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write("data", 36);
  head.writeUInt32LE(size, 40);
  return Buffer.concat([head, Buffer.from(Array.from({ length: size }, (_, at) => (at % 20 < 10 ? 255 : 0)))]);
}

// How loud each part is that the page gives to the browser. The sound card opens slowly here, as it does on some machines,
// and the first sound, which is shorter, has to be heard all the same.
const listener = `
window.loudness = [];
window.AudioContext = class extends AudioContext {
  made = performance.now();
  get state() {
    return performance.now() - this.made < 700 ? "suspended" : super.state;
  }
};
const start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (when) {
  loudness.push(Math.max(...this.buffer.getChannelData(0)));
  return start.call(this, when);
};`;

describe.skipIf(browserPath === undefined)("programs in a page", () => {
  let browser: Browser;
  let server: ReturnType<typeof Bun.serve>;
  const previousCwd = process.cwd();

  beforeAll(async () => {
    process.chdir(root);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const name = new URL(request.url).pathname.slice(1);
        if (!name.startsWith("run/")) {
          const file = Bun.file(join(out, name));
          return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
        }
        const code = runner.replace("PROGRAM", name.slice("run/".length));
        return new Response(`<!doctype html><meta charset="utf-8"><base href="/"><script type="module">${code}</script>`, { headers: { "content-type": "text/html" } });
      },
    });
    browser = await openBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.stop(true);
    process.chdir(previousCwd);
  });

  async function runIn(id: string, tests: (number | null)[]): Promise<WasmRun[]> {
    const tab: Tab = await browser.page(`http://127.0.0.1:${server.port}/run/${id}`);
    await tab.until("window.runs !== undefined");
    const runs = (await tab.run(`runs(${JSON.stringify(tests)})`)) as WasmRun[];
    await tab.close();
    return runs;
  }

  const runs = ["audio-limit", "ui-covered", "ui-same-key", "ui-spec"].filter((name) => !only || name === only).flatMap((name) => ["debug", "quick"].map((way) => [name, way] as const));
  test.each(runs)("conformance/run/%s, %s", async (name, way) => {
    const [source, file] = [`conformance/run/${name}.synd`, join(out, `${name}.wasm`)];
    await (way === "quick" ? buildQuick(source, file, { system }) : buildExe(source, file, { release: false, system }));
    const wanted = parseExpect(readFileSync(join(root, "conformance/run", `${name}.expect`), "utf8").replaceAll("\r\n", "\n"));
    const [said] = await runIn(name, [null]);
    expect({ exit: said?.exit, stdout: said?.stdout }).toEqual({ exit: wanted.exit, stdout: wanted.stdout });
  }, 60_000);

  const names = "gpu gpu-3d gpu-button gpu-capture gpu-errors gpu-fit gpu-loop gpu-polygon gpu-shader gpu-wait gpu-write ui ui-draw ui-edge ui-keys ui-look ui-text audio".split(" ");
  const builds = names.filter((name) => !only || name === only).flatMap((name) => [false, true].map((release) => [name, release ? "release" : "debug"] as const));
  test.each(builds)("conformance/std/%s, %s", async (name, kind) => {
    const id = `${name}-${kind}`;
    const file = withoutTasks(name, /\b(?:task|chan<)/);
    const tests = await buildTests(file, join(out, `${id}.wasm`), { release: kind === "release", system }).catch((error) => {
      throw new Error(explain(error));
    });
    const runs = await runIn(id, tests.map((_, at) => at));
    const wrong = runs.flatMap((said, at) => (said.exit === 0 ? [] : [`\`${tests[at]?.title}\`: exit ${said.exit}\n${said.stdout.slice(-1000)}\n${said.stderr.slice(0, 1500)}`]));
    expect(wrong.join("\n")).toBe("");
  }, 120_000);

  test.skipIf(only !== undefined).each(["release", "quick"])("a game is one page: a picture, a sound, the mouse and the keys, %s", async (way) => {
    const folder = join(out, "game");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "game.synd"), game);
    writeFileSync(join(folder, "hero.png"), red);
    writeFileSync(join(folder, "hit.wav"), wave());
    if (way === "quick") await buildQuick(join(folder, "game.synd"), join(out, "game.wasm"), { system });
    else await buildExe(join(folder, "game.synd"), join(out, "game.wasm"), { release: true, system });
    const tab = await browser.page("about:blank", 800, 600);
    await tab.before(listener);
    await tab.open(pathToFileURL(join(out, "game.html")).href);
    // The picture is twice as large here and stands in the middle: 100 pixels are left above it.
    const point = (x: number, y: number): [number, number] => [x * 2, 100 + y * 2];
    const look = (): Promise<unknown> => tab.colors([10, 10], point(5, 5), point(50, 50), point(60, 110), point(340, 110), point(210, 25), point(120, 40));
    const expectColors = async (...wanted: string[]): Promise<void> => {
      const seen = await look();
      // What a person would have seen says more than seven points.
      if (!Bun.deepEquals(seen, wanted)) writeFileSync(join(out, `game-${way}.png`), await tab.shot());
      expect(seen).toEqual(wanted);
    };
    await tab.until("document.querySelector('canvas')?.width === 400");
    await Bun.sleep(300);
    expect(await tab.run("document.title")).toBe("Game");
    await expectColors("000000", "102030", "ff0000", "00ff00", "102030", "0000ff", "102030");
    await tab.key("down", "ArrowRight", 39);
    await Bun.sleep(900);
    await tab.key("up", "ArrowRight", 39);
    const [x, y] = point(250, 40);
    await tab.mouse("move", x, y);
    await tab.mouse("down", x, y);
    await tab.mouse("up", x, y);
    await Bun.sleep(100);
    await tab.key("down", "x", 88);
    await tab.key("up", "x", 88);
    await tab.mouse("move", ...point(5, 190));
    await tab.until("loudness.some((one) => one > 0.5)");
    await Bun.sleep(100);
    await expectColors("000000", "102030", "ff0000", "102030", "00ff00", "0000ff", "ffff00");
    await tab.key("down", "Escape", 27);
    await tab.until("!document.getElementById('told').hidden");
    expect(await tab.run("document.querySelector('#told span').textContent")).toBe("The program has ended.");
    await tab.close();
    expect(browser.said).toContain("over");
  }, 60_000);

  test.skipIf(only !== undefined)("the page says what a program has ended with, and what it cannot do", async () => {
    const said = async (name: string, lines: string[]): Promise<unknown> => {
      writeFileSync(join(out, `${name}.synd`), ["!script", "use std/gpu", 'win gpu.window:pass "Short" 100 100', ...lines, ""].join("\n"));
      await buildExe(join(out, `${name}.synd`), join(out, `${name}.wasm`), { release: true, system });
      const tab = await browser.page(pathToFileURL(join(out, `${name}.html`)).href);
      await tab.until("document.getElementById('told')?.hidden === false");
      const text = await tab.run("document.querySelector('#told span').textContent");
      await tab.close();
      return text;
    };
    expect(await said("trap", ["frame _dt", "\tgpu.present win", '\tassert 1 == 2'])).toStartWith("trap: assertion failed: 1 == 2 at ");
    expect(await said("compute", ["_numbers(gpu.Buffer<i32>) gpu.buffer:pass 8", "gpu.present win"])).toBe("error: `gpu.buffer` and `gpu.dispatch` do not work in a browser: WebGL cannot compute");
    expect(await said("lost", ['_hero gpu.load_texture:pass "nobody.png"', "gpu.present win"])).toContain("nobody.png: there is no such file");
  }, 60_000);
});
