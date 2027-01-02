// `synd new`. With SYND_SELF, or SYNDROM_SELF for all the tests of the commands, the compiler in `self/` is asked too
// and has to say and write the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exe } from "../tools/self-check.ts";
import { runInHiddenConsole } from "./hidden-console.ts";
import { isMac, isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";

const root = join(import.meta.dir, "..");
const timeoutMs = 120_000;
const templates = ["console", "game", "server", "window", "library"];

const compilers: [string, string[]][] = [["typescript", [process.execPath, join(root, "compiler", "src", "cli.ts")]]];
if (process.env.SYND_SELF !== undefined || process.env.SYNDROM_SELF !== undefined) compilers.push(["syndrom", [exe]]);

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-new-"));
});
afterAll(() => removeFolder(dir));

type Said = { exit: number | null; stdout: string; stderr: string };

function ask(command: string[], args: string[], cwd: string, input = ""): Said {
  const run = Bun.spawnSync([...command, ...args], { cwd, env: process.env, stdin: Buffer.from(input) });
  return { exit: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

const fresh = (): string => mkdtempSync(join(dir, "own-"));

// Every file and folder with what is in the files.
function tree(folder: string): Record<string, string> {
  const names = readdirSync(folder, { recursive: true, encoding: "utf8" }).sort();
  return Object.fromEntries(
    names.map((name) => {
      const path = join(folder, name);
      return [name.replaceAll("\\", "/"), statSync(path).isDirectory() ? "" : readFileSync(path).toString("base64")];
    }),
  );
}

// Each compiler in a folder of its own; what they say and leave behind has to be equal.
function both(args: string[], prepare: (cwd: string) => void = () => {}, at = ""): Said & { cwd: string } {
  const all = compilers.map(([, command]) => {
    const cwd = fresh();
    prepare(cwd);
    return { cwd, said: ask(command, args, join(cwd, at)) };
  });
  const [first, ...others] = all;
  if (!first) throw new Error("no compiler");
  for (const other of others) {
    expect(other.said).toEqual(first.said);
    expect(tree(other.cwd)).toEqual(tree(first.cwd));
  }
  return { ...first.said, cwd: first.cwd };
}

const sourceOf = (template: string): string => (template === "library" ? "src/lib.synd" : "src/main.synd");

test(
  "without --template the project is for the console",
  () => {
    const run = both(["new", "hello"]);
    expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(run.stdout).toBe(
      "new console project in hello:\n  .gitignore\n  AGENTS.md\n  README.md\n  project.synx\n  src/main.synd\n\nnext:\n  cd hello\n  synd run\nother templates: synd new <name> --template game|server|window|library\n",
    );
    const made = join(run.cwd, "hello");
    expect(readFileSync(join(made, "AGENTS.md"), "utf8")).toBe(readFileSync(join(root, "docs", "ai-card.md"), "utf8"));
    expect(readFileSync(join(made, "project.synx"), "utf8")).toContain('name "hello"');
    expect(readFileSync(join(made, ".gitignore"), "utf8")).toBe("out/\n");
  },
  timeoutMs,
);

test.each(templates)(
  "%s: both compilers write the same bytes",
  (template) => {
    const run = both(["new", "demo", "--template", template]);
    expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(Object.keys(tree(join(run.cwd, "demo")))).toContain(sourceOf(template));
  },
  timeoutMs,
);

describe.each(compilers)("the projects of the %s compiler", (_, command) => {
  function project(template: string): string {
    const cwd = fresh();
    expect(ask(command, ["new", "demo", "--template", template], cwd).exit).toBe(0);
    return join(cwd, "demo");
  }

  test.each(templates)(
    "%s: no warnings, formatted, tests pass",
    (template) => {
      const cwd = project(template);
      // A game and a window are only for the page there.
      if (isMac && ["game", "window"].includes(template)) {
        expect(ask(command, ["check"], cwd)).toMatchObject({ exit: 1, stderr: expect.stringContaining("error[E6001]: the module std/gpu does not work on macos-arm64 yet") });
        expect(ask(command, ["build", "--target", "wasm"], cwd)).toMatchObject({ exit: 0, stderr: "" });
        return;
      }
      expect(ask(command, ["check", "--deny-warnings"], cwd)).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(ask(command, ["fmt", "--check"], cwd)).toEqual({ exit: 0, stdout: "", stderr: "" });
      const tested = ask(command, ["test"], cwd);
      expect({ exit: tested.exit, stderr: tested.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(tested.stdout).toMatch(/\npassed: [1-9]\d*, failed: 0\n$/);
    },
    timeoutMs,
  );

  // They open a window, so they are built and not run.
  test.skipIf(!isWindows).each(["game", "window"])(
    "%s builds",
    (template) => {
      const cwd = project(template);
      expect(ask(command, ["build"], cwd)).toEqual({ exit: 0, stdout: "", stderr: "" });
      expect(existsSync(join(cwd, "out", "demo.exe"))).toBe(true);
    },
    timeoutMs,
  );

  test(
    "console: the game can be played",
    () => {
      const guesses = Array.from({ length: 100 }, (_, at) => at + 1).join("\n");
      const played = ask(command, ["run"], project("console"), `Ann\n${guesses}\n`);
      expect({ exit: played.exit, stderr: played.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(played.stdout).toStartWith("What is your name? Hello, Ann!");
      expect(played.stdout).toMatch(/That is it!\nAnn, you needed \d+ tries\.\n$/);
    },
    timeoutMs,
  );

  test(
    "server: answers and stops on Ctrl+C",
    async () => {
      const cwd = project("server");
      const port = await freePort();
      const env = { PORT: String(port) };
      const stop = fresh();
      const serve = isWindows
        ? runInHiddenConsole({ cmd: [...command, "run"], cwd, env, ctrlCAt: { folder: stop } })
        : interrupted([...command, "run"], cwd, env, stop);
      try {
        const base = `http://127.0.0.1:${port}`;
        expect(await (await reach(`${base}/hello/Ann`)).json()).toEqual({ message: "Hello, Ann!" });
        expect(await (await fetch(`${base}/`)).text()).toContain("/hello/Ann");
        expect(await (await fetch(`${base}/sum`, { method: "POST", body: '{"values": [1, 2, 3]}' })).json()).toEqual({ sum: 6 });
        expect((await fetch(`${base}/sum`, { method: "POST", body: "no" })).status).toBe(400);
      } finally {
        writeFileSync(join(stop, "now"), "");
      }
      const run = await serve;
      expect({ exit: run.exit, stdout: run.stdout }).toEqual({ exit: 0, stdout: `listening on http://127.0.0.1:${port}, Ctrl+C stops\nthe server has stopped\n` });
      // The body that is not JSON is noted in the log, and nothing else is.
      expect(run.stderr).toMatch(/^\S+ WARN {2}POST \/sum: JSON, [^\n]+\n$/);
    },
    timeoutMs,
  );

  test(
    "library: ready for the registry, and another project can use it",
    () => {
      const cwd = project("library");
      const sent = ask(command, ["publish", "--dry-run"], cwd);
      expect({ exit: sent.exit, stderr: sent.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(sent.stdout).toEndWith("a dry run: nothing has been sent\n");
      const user = join(cwd, "..", "user");
      mkdirSync(user);
      writeFileSync(join(user, "project.synx"), 'project\n  name "user"\ndeps\n  demo "path:../demo"\n');
      mkdirSync(join(user, "src"));
      writeFileSync(join(user, "src", "main.synd"), /```synd\n([^]*?)```/.exec(readFileSync(join(cwd, "README.md"), "utf8"))?.[1] ?? "");
      expect(ask(command, ["run"], user)).toEqual({ exit: 0, stdout: "AL\n", stderr: "" });
    },
    timeoutMs,
  );
});

test(
  "`.` makes the project in this empty folder; a repository does not count",
  () => {
    const run = both(["new", "."], (cwd) => mkdirSync(join(cwd, "here", ".git"), { recursive: true }), "here");
    expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(run.stdout).toStartWith("new console project in this folder:\n");
    expect(run.stdout).toContain("\nnext:\n  synd run\n");
    expect(readFileSync(join(run.cwd, "here", "project.synx"), "utf8")).toContain('name "here"');
  },
  timeoutMs,
);

test(
  "an empty folder that is there will do",
  () => {
    const run = both(["new", "demo"], (cwd) => mkdirSync(join(cwd, "demo")));
    expect(run.exit).toBe(0);
  },
  timeoutMs,
);

const filled = (cwd: string): void => {
  mkdirSync(join(cwd, "demo"));
  writeFileSync(join(cwd, "demo", "notes.txt"), "mine");
};
const file = (cwd: string): void => writeFileSync(join(cwd, "demo"), "mine");

test.each<[string, string[], number, string, ((cwd: string) => void)?]>([
  ["a folder with files", ["demo"], 1, "synd: the folder demo is not empty: a new project takes a new or an empty folder", filled],
  ["a file", ["demo"], 1, "synd: there is a file demo already", file],
  ["a path", ["a/b"], 1, 'synd: "a/b" cannot be the name of a project'],
  ["a folder above", [".."], 1, 'synd: ".." cannot be the name of a project'],
  ["a space", ["my game"], 1, 'synd: "my game" cannot be the name of a project'],
  ["a device", ["CON"], 1, 'synd: "CON" is a device of Windows'],
  ["capitals in a library", ["Demo", "--template", "library"], 1, 'synd: "Demo" cannot be the name of a library'],
  ["a word of the language in a library", ["match", "--template", "library"], 1, 'synd: "match" is a word of the language'],
  ["an unknown template", ["demo", "--template", "gmae"], 2, "synd: there is no template `gmae`; there are: console, game, server, window, library; did you mean `game`?"],
  ["no name", [], 2, "synd: synd new takes one name: synd new hello"],
  ["two names", ["a", "b"], 2, "synd: synd new takes one name: synd new hello"],
])(
  "refused without a trace: %s",
  (_, args, exit, message, prepare = () => {}) => {
    const run = both(["new", ...args], prepare);
    expect({ exit: run.exit, stdout: run.stdout }).toEqual({ exit, stdout: "" });
    expect(run.stderr).toStartWith(message);
    const before = fresh();
    prepare(before);
    expect(tree(run.cwd)).toEqual(tree(before));
  },
  timeoutMs,
);

test(
  "`.` in a folder with files is refused",
  () => {
    const run = both(["new", "."], filled, "demo");
    expect(run.exit).toBe(1);
    expect(run.stderr).toBe("synd: this folder is not empty: a new project takes a new or an empty folder\n");
  },
  timeoutMs,
);

test(
  "the help names the command",
  () => {
    const run = both(["new", "--help"]);
    expect(run.stdout).toStartWith("usage:\n  synd new <name> [--template console|game|server|window|library]\n");
  },
  timeoutMs,
);

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });
}

// The first answer comes after the server has been built.
async function reach(url: string): Promise<Response> {
  for (let left = 1000; ; left--) {
    try {
      return await fetch(url);
    } catch (error) {
      if (left === 0) throw error;
      await Bun.sleep(25);
    }
  }
}

// What Ctrl+C does in a terminal: the whole group of processes hears it.
async function interrupted(cmd: string[], cwd: string, env: Record<string, string>, stop: string): Promise<{ exit: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", detached: true });
  while (readdirSync(stop).length === 0 && child.exitCode === null) await Bun.sleep(5);
  process.kill(-child.pid, "SIGINT");
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}
