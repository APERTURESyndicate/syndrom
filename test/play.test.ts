import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Order, Said } from "../compiler/src/play/session.ts";
import { buildPlay } from "../tools/build-play.ts";
import { parseExpect, saidByHost } from "./expect.ts";
import { play } from "./play.ts";
import { missingRun } from "./wasm-missing.ts";

// The programs of the conformance tests checked and run as on the page of the site, without LLVM.
const root = join(import.meta.dir, "..");
const [part = 0, parts = 1] = (process.env.SYNDROM_TEST_PART ?? "0/1").split("/").map(Number);
const only = process.env.SYNDROM_TEST_ONLY;
const slowMs = 60_000;

const previousCwd = process.cwd();
beforeAll(() => process.chdir(root));
afterAll(() => process.chdir(previousCwd));

function sources(folder: string): string[] {
  const names = readdirSync(join(root, folder)).filter((name) => name.endsWith(".synd")).sort();
  return names.map((name) => name.slice(0, -".synd".length)).filter((name, at) => (only ? name === only : at % parts === part));
}

const isNotHere = (mistakes: { code: string }[]): boolean => mistakes.length > 0 && mistakes.every(({ code }) => code === "E6001");

describe("the playground runs", () => {
  for (const name of sources("conformance/run").filter((one) => !missingRun.includes(one))) {
    test(name, () => {
      const wanted = parseExpect(readFileSync(`conformance/run/${name}.expect`, "utf8"));
      const { mistakes, exit, stdout, stderr } = play(`conformance/run/${name}.synd`, "run");
      expect(mistakes).toEqual([]);
      expect({ stdout, exit }).toEqual({ stdout: wanted.stdout, exit: wanted.exit });
      expect(stderr).toStartWith(saidByHost(wanted.stderr) ?? "");
    }, slowMs);
  }
});

describe("the playground tests", () => {
  for (const name of sources("conformance/std")) {
    test(name, () => {
      const { mistakes, tests = [] } = play(`conformance/std/${name}.synd`, "test");
      if (isNotHere(mistakes)) return;
      expect(mistakes).toEqual([]);
      expect(tests.filter(({ isOk }) => !isOk)).toEqual([]);
    }, slowMs);
  }
});

// The file that the page loads, in a thread as there.
describe.if(part === 0 && !only)("the thread of the page", () => {
  let worker: Worker;
  let file = "";
  const got: Said[] = [];
  let wake = (): void => {};

  const ask = (order: Order): void => {
    got.length = 0;
    worker.postMessage(order);
  };
  // Everything up to the first message of one of these kinds.
  const until = async (...kinds: string[]): Promise<Said[]> => {
    while (!got.some(({ kind }) => kinds.includes(kind))) await new Promise<void>((resolve) => (wake = resolve));
    return got.slice();
  };
  const textOf = (said: Said[]): string => said.map((one) => (one.kind === "text" ? one.text : "")).join("");
  const run = (text: string, more: Partial<Extract<Order, { kind: "play" }>> = {}): void =>
    ask({ kind: "play", mode: "run", entry: "main.synd", files: { "main.synd": text }, ...more });

  beforeAll(async () => {
    file = await buildPlay(join(root, "out", "play-test"));
    worker = new Worker(file);
    worker.onmessage = ({ data }: { data: Said }) => {
      got.push(data);
      wake();
    };
    await until("ready");
  }, slowMs);
  afterAll(() => worker.terminate());

  test("a program and its code", async () => {
    run('main\n\tprint "Привет"\n\texit 3\n');
    const said = await until("done");
    expect(textOf(said)).toBe("Привет\n");
    expect(said.at(-1)).toMatchObject({ kind: "done", exit: 3, mistakes: [], warnings: [] });
  });

  test("a mistake with its line", async () => {
    run("main\n\tx 5\n\tprint y\n");
    const [done] = await until("done");
    expect(done).toMatchObject({ kind: "done", mistakes: [{ code: "E2001", span: { file: "main.synd", line: 3, col: 8 }, frame: expect.stringContaining("print y") }] });
  });

  test("files that use each other, and one that is not there", async () => {
    const files = { "main.synd": "use shapes/square\nmain\n\tprint (square.area 4)\n", "shapes/square.synd": "fn:pub area side(int) -> int\n\tret side * side\n" };
    run("", { files });
    expect(textOf(await until("done"))).toBe("16\n");
    run("", { files: { "main.synd": files["main.synd"] } });
    expect((await until("done")).at(-1)).toMatchObject({ mistakes: [{ message: expect.stringContaining("there is no file shapes/square") }] });
  });

  test("a program waits for its input and goes on with the same chance and the same clock", async () => {
    run('main\n\tfirst rand (1..1000000000)\n\tname input "name? "\n\tprint "{name} {first}"\n\tage(int) input "age? "\n\tprint "{age + 1} {first}"\n');
    expect(textOf(await until("ask"))).toBe("name? ");
    ask({ kind: "input", text: "Ann\n" });
    const second = textOf(await until("ask"));
    expect(second).toMatch(/^Ann \d+\nage\? $/);
    ask({ kind: "input", text: "41\n" });
    const last = await until("done");
    expect(textOf(last)).toBe(`42 ${second.split(/[ \n]/)[1]}\n`);
    expect(last.at(-1)).toMatchObject({ exit: 0 });
  });

  test("a program reads the files of the page, and writes its own anew in every run", async () => {
    const text = 'main\n\tprint (read_file:safe "notes.txt" or "none")\n\tappend_file:safe "log.txt" "x" or exit 1\n\tname input "name? "\n\tprint name (read_file:safe "log.txt" or "none")\n';
    run(text, { files: { "main.synd": text, "notes.txt": "one" } });
    expect(textOf(await until("ask"))).toBe("one\nname? ");
    ask({ kind: "input", text: "Ann\n" });
    expect(textOf(await until("done"))).toBe("Ann x\n");
  });

  test("tests, one of them wrong", async () => {
    run('test "good"\n\tassert 1 + 1 == 2\ntest "bad"\n\tassert 1 + 1 == 3\n', { mode: "test" });
    const [done] = await until("done");
    expect(done).toMatchObject({ tests: [{ title: "good", isOk: true }, { title: "bad", isOk: false, said: expect.stringContaining("main.synd:4:2") }] });
  });

  test("a bench is not a test", async () => {
    run('bench "sum"\n\tprint "never"\ntest "good"\n\tassert 1 + 1 == 2\n', { mode: "test" });
    const said = await until("done");
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ tests: [{ title: "good", isOk: true }] });
  });

  test("a flood of output ends the program", async () => {
    run('main\n\tloop\n\t\tprint "again and again and again"\n');
    const said = await until("done");
    expect(textOf(said)).toEndWith("the program is stopped: it has written more than 4 MB\n");
    expect(said.length).toBeLessThan(2000);
  });

  test("what a page has not", async () => {
    run('use std/net\nmain\n\tprint "x"\n');
    expect((await until("done"))[0]).toMatchObject({ mistakes: [{ code: "E6001", message: "the module std/net does not work in the playground" }] });
    run("main\n\tt task print 1\n");
    expect((await until("done"))[0]).toMatchObject({ mistakes: [{ code: "E6001", message: "task: tasks do not work in the playground yet" }] });
  });

  test("the formatter", async () => {
    ask({ kind: "format", file: "main.synd", text: "main\n\tx  5+1\n\tprint   x\n" });
    expect((await until("formatted"))[0]).toEqual({ kind: "formatted", mistakes: [], text: "main\n\tx 5+1\n\tprint x\n" });
  });
});
