// The interactive mode of `synd`. `SYNDROM_REPL=1` lets a pipe take the place of the console; a line is written only
// after the prompt for it, so that what is left in the pipe is for the program of the session. With SYND_SELF the
// compiler in `self/` has to say and do the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 600_000;
const answerMs = 90_000;
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", command], ...(self === undefined ? [] : [["syndrom", [self]] as [string, string[]]])];

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-repl-"));
});
afterAll(() => removeFolder(dir));

const prompt = /(^|\n)([>.] |[^\n]*\? )$/;

// What the session says to every line, up to the next prompt: `> `, `. ` or a question of the program that ends in `? `.
async function session(compiler: string[], lines: string[], cwd = dir): Promise<{ answers: string[]; exit: number }> {
  const [exe = "", ...args] = compiler;
  const child = spawn(exe, args, { cwd, env: { ...process.env, SYNDROM_REPL: "1" }, stdio: "pipe" });
  let seen = "";
  let at = 0;
  let wake = (): void => {};
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (piece: string) => {
      seen += piece.replaceAll("\r\n", "\n");
      wake();
    });
  }
  const closed = new Promise<number>((done) => child.on("close", (code) => done(code ?? -1)));
  const answer = async (): Promise<string> => {
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`no prompt; so far: ${JSON.stringify(seen)}`)), answerMs);
      wake = (): void => {
        if (!prompt.test(seen.slice(at))) return;
        clearTimeout(timer);
        done();
      };
      wake();
    });
    const said = seen.slice(at);
    at = seen.length;
    return said;
  };
  try {
    const answers: string[] = [await answer()];
    for (const line of lines) {
      child.stdin.write(`${line}\n`);
      // After `:quit` there is no next prompt.
      if (line !== ":quit") answers.push(await answer());
    }
    child.stdin.end();
    const exit = await closed;
    answers.push(seen.slice(at));
    return { answers, exit };
  } finally {
    child.kill();
  }
}

// The answers without the prompts that end them.
const told = (answers: string[]): string[] => answers.map((text) => text.replace(/(^|\n)[>.] $/, "$1"));

for (const [name, compiler] of compilers) {
  test(
    `${name}: expressions, variables, items and blocks`,
    async () => {
      const lines = ["x 5", "x + 1", "fn double n(int) -> int", "\tret n * 2", "", "double x", "xs(list<int>) []", "xs add 3", "xs", "for v in xs", "\tprint v", "", "struct P", "\ta(int)", "", "p P x", "p", "bad +", "x", "x 7", "print \"once\"", "z 1 / 0", "z", ":help", ":no", ":clear", "x", ":quit"];
      const run = await session(compiler, lines);
      const answers = told(run.answers);
      expect(run.exit).toBe(0);
      expect(answers[0]).toMatch(/^synd [\d.]+, :help shows the commands\n$/);
      const said = (line: string, from = 0): string | undefined => answers[lines.indexOf(line, from) + 1];
      expect([said("x 5"), said("x + 1"), said("double x"), said("xs"), said("p")]).toEqual(["", "6\n", "10\n", "[3]\n", "P(a: 5)\n"]);
      // The empty line ends the block, and the loop runs.
      expect(answers[lines.indexOf("\tprint v") + 2]).toBe("3\n");
      expect(said("bad +")).toBe("input.synd:1:5: error[E1101]: a value is expected, not `+`\n  1 | bad +\n    |     ^\n");
      expect(said("x", lines.indexOf("bad +"))).toBe("5\n");
      expect(said("x 7")).toStartWith("input.synd:1:1: error[E2001]: `x` is already declared: ");
      expect([said("print \"once\""), said("z 1 / 0"), said("z")]).toEqual(["once\n", "trap: division by zero at input.synd:1:3\n", expect.stringContaining("unknown name `z`")]);
      expect(said(":help")).toContain("a line with an expression prints its value\n");
      expect(said(":no")).toBe("there is no command :no; there are :help, :clear and :quit\n");
      expect(said("x", lines.indexOf(":clear"))).toStartWith("input.synd:1:1: error[E2001]: unknown name `x`");
    },
    caseTimeoutMs,
  );

  test(
    `${name}: what comes from outside is asked for once`,
    async () => {
      writeFileSync(join(dir, "log.txt"), "");
      const lines = [
        'name input "Name? "',
        'Ann "A" {x} \\',
        'print "hi {name}"',
        'words [(input "Word? ")]',
        "one",
        'words add (input "Word? ")',
        "two",
        "words",
        'append_file "log.txt" "written\\n" or unit',
        'ratio ((input "Number? ").to_float or 0.0)',
        "2",
        "ratio",
        'body (read_file "log.txt" or "")',
        'write_file "log.txt" "changed" or unit',
        "body.len",
        "use std/time",
        "start time.now",
        "m(map<str, int>) []",
        'm set (read_file "log.txt" or "") 1',
        "m.len",
      ];
      const run = await session(compiler, lines);
      const answers = told(run.answers);
      const said = (line: string): string | undefined => answers[lines.indexOf(line) + 1];
      expect(said('print "hi {name}"')).toBe('hi Ann "A" {x} \\\n');
      expect([said("words"), said("ratio"), said("body.len"), said("m.len")]).toEqual(["[one, two]\n", "2.0\n", "8\n", "0\n"]);
      expect(said("start time.now")).toStartWith("not kept: start. ");
      expect(said('m set (read_file "log.txt" or "") 1')).toBe("what this line has changed in m is not kept\n");
      expect(readFileSync(join(dir, "log.txt"), "utf8")).toBe("changed");
      // Ctrl+D, or the end of the input, ends the session.
      expect(run.exit).toBe(0);
    },
    caseTimeoutMs,
  );
}

test(
  "without a console and without the variable `synd` shows its usage",
  () => {
    for (const [, compiler] of compilers) {
      const env = { ...process.env, SYNDROM_REPL: undefined };
      const run = Bun.spawnSync(compiler, { cwd: dir, env, stdin: Buffer.from("x 5\n") });
      expect(run.exitCode).toBe(2);
      expect(run.stdout.toString() + run.stderr.toString()).toContain("synd run [file]");
    }
  },
  caseTimeoutMs,
);
