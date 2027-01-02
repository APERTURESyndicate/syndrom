import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMac } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { hasLinux, linuxPath, linuxShell } from "./wsl.ts";
import { command, compileHot } from "./synd.ts";

const caseTimeoutMs = 120_000;

let dir = "";
beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), "synd-hot-"))));
afterAll(() => removeFolder(dir));

// A running program whose output is looked through as it comes.
class Running {
  private readonly child;
  private text = "";
  private from = 0;
  private wake = (): void => {};

  constructor(args: string[], env: Record<string, string> = {}, launch = command, cwd = dir) {
    this.child = Bun.spawn([...launch, ...args], { cwd, env: { ...process.env, ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void this.read(this.child.stdout);
    void this.read(this.child.stderr);
  }

  private async read(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      this.text += decoder.decode(chunk, { stream: true });
      this.wake();
    }
  }

  // Waits for a text after the last one that has been waited for.
  async until(part: string): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const at = this.text.indexOf(part, this.from);
      if (at >= 0) {
        this.from = at + part.length;
        return;
      }
      if (Date.now() > deadline) throw new Error(`there is no \`${part}\` in:\n${this.text.slice(this.from)}`);
      await Promise.race([new Promise<void>((resolve) => void (this.wake = resolve)), Bun.sleep(200)]);
    }
  }

  get all(): string {
    return this.text;
  }

  ended(): Promise<number> {
    return this.child.exited;
  }

  stop(): Promise<number> {
    this.child.kill();
    return this.child.exited;
  }
}

type Parts = { fields?: string; head?: string; step?: string; main?: string };

// The program goes on until its file `stop` appears.
const source = ({ fields = "", head = "state(State):mut", step = '"first {state.count}"', main = "" }: Parts = {}): string => `use std/fs

struct State
	count(int)
${fields}
fn helper -> str
	ret "helper"

fn:hot step ${head} -> str
	state.count += 1
	ret ${step}

fn:hot name n(int) -> str
	if n > 2
		ret name (n - 1)
	ret "name {n}"

main
	state State 0${fields === "" ? "" : ' "x"'}
	call(func<int, str>) name
	while !(fs.exists "stop-NAME" or true)
		text step state:mut
		print "{text}, {call 5}"
		sleep 30_ms
	print "end ${main}{state.count > 3}"
`;

describe.skipIf(isMac)("hot reloading", () => {
  test("dyn both outside and inside `:hot`: the tables are not mixed up, and the kind of a function does not change from build to build", () => {
    const file = join(dir, "voices.synd");
    const lines = [
      "trait Voice", "\tfn say self:ref -> str", "",
      "struct Cat", "\tname(str)", "",
      "struct Dog", "\tage(int)", "",
      "impl Voice for Cat", "\tfn say self:ref -> str", '\t\tret "meow {self.name}"', "",
      "impl Voice for Dog", "\tfn say self:ref -> str", '\t\tret "woof {self.age}"', "",
      "fn:hot speak who(dyn<Voice>) -> str", "\town(dyn<Voice>) Dog 3", '\tret "{who.say} {own.say}"', "",
      "main", '\tcat(dyn<Voice>) Cat "Molly"', "\tprint (cat.say)", "\tprint (speak cat)", "",
    ];
    writeFileSync(file, lines.join("\n"));
    const [first, second] = [compileHot(file), compileHot(file)];
    const names = first.ll.match(/^@table\.\w+(?= = )/gm) ?? [];
    expect(names.length).toBe(2);
    expect(new Set(names).size).toBe(2);
    expect(second.shapes).toEqual(first.shapes);
  });

  test(
    "synd run --hot: a new function, an error in the code, other parameters, an edit outside `:hot`",
    async () => {
      const file = join(dir, "game.synd");
      const put = (parts?: Parts): void => writeFileSync(file, source(parts).replace("NAME", "game"));
      put();
      const run = new Running(["run", "--hot", "game.synd"]);
      await run.until("first 2, name 2");
      put({ step: '"second {state.count}, {helper}"' });
      await run.until("hot: updated in");
      await run.until("helper, name 2");
      put({ step: "state.nothing" });
      await run.until("game.synd:11:12: error[E2001]");
      await run.until("second");
      put({ head: "state(State):mut other(int) 1" });
      await run.until("hot: game.step: the parameters or types changed");
      await run.until("second");
      put({ fields: "\tname(str)\n" });
      await run.until("hot: game.step: the parameters or types changed");
      put({ step: '"third"', main: "other " });
      await run.until("what changed outside `:hot` takes effect after a restart");
      await run.until("third");
      writeFileSync(join(dir, "stop-game"), "");
      expect(await run.ended()).toBe(0);
      await run.until("end true");
      expect(run.all).not.toContain("trap");
    },
    caseTimeoutMs,
  );

  test(
    "synd run --hot: an error in a new file, a file that does not exist yet, a removed function and a removed file",
    async () => {
      const make = (use: string, word: string, head = "fn:hot word"): string => `use std/fs
${use}
${head} -> str
	ret ${word}

main
	while !(fs.exists "stop-more" or true)
		print "word {word}"
		sleep 30_ms
`;
      const file = join(dir, "more.synd");
      writeFileSync(file, make("", '"first"'));
      const run = new Running(["run", "--hot", "more.synd"]);
      await run.until("word first");
      writeFileSync(join(dir, "more_a.synd"), "fn:pub text -> str\n\tret nothing\n");
      writeFileSync(file, make("use more_a\n", "more_a.text"));
      await run.until("more_a.synd:2:6: error[E2001]");
      writeFileSync(join(dir, "more_a.synd"), 'fn:pub text -> str\n\tret "second"\n');
      await run.until("word second");
      writeFileSync(file, make("use more_b\n", "more_b.text"));
      await run.until("there is no file more_b");
      writeFileSync(join(dir, "more_b.synd"), 'fn:pub text -> str\n\tret "third"\n');
      await run.until("word third");
      writeFileSync(file, make("", '"without a marker"', "fn word"));
      await run.until("hot: more.word: no longer among the `:hot` functions, the program keeps running the old way");
      await run.until("word third");
      unlinkSync(file);
      await run.until("hot: there is no file more.synd, the program keeps running the old way");
      writeFileSync(file, make("", '"last"'));
      await run.until("word last");
      writeFileSync(join(dir, "stop-more"), "");
      expect(await run.ended()).toBe(0);
    },
    caseTimeoutMs,
  );

  test(
    "synd check --watch waits for an edit in the file with the error and in the one that does not exist",
    async () => {
      const file = join(dir, "seen.synd");
      writeFileSync(file, "use seen_a\n\nmain\n\tprint seen_a.text\n");
      writeFileSync(join(dir, "seen_a.synd"), "fn:pub text -> str\n\tret nothing\n");
      const run = new Running(["check", "--watch", "seen.synd"]);
      await run.until("seen_a.synd:2:6: error[E2001]");
      writeFileSync(join(dir, "seen_a.synd"), 'fn:pub text -> str\n\tret "a"\n');
      await run.until("no errors");
      writeFileSync(file, "use seen_b\n\nmain\n\tprint seen_b.text\n");
      await run.until("there is no file seen_b");
      writeFileSync(join(dir, "seen_b.synd"), 'fn:pub text -> str\n\tret "b"\n');
      await run.until("no errors");
      unlinkSync(file);
      await run.until("synd: there is no file seen.synd");
      writeFileSync(file, "main\n\tprint 1\n");
      await run.until("no errors");
      await run.stop();
    },
    caseTimeoutMs,
  );

  test(
    "synd build --hot and --plugin: tasks, closures and a foreign module",
    async () => {
      // The first version has neither tasks nor closures.
      const make = (body: string, more = ""): string => `use std/fs

fn:hot work xs(list<int>):own${more} -> list<int>
\t${body}

main
\txs(list<int>) [1, 2]
\twhile !(fs.exists "stop-tasks" or true)
\t\txs = work xs:own
\t\tprint xs
\t\tsleep 30_ms
`;
      const withTask = make("job task slow 5\n\tadd await job or 0\n\tret xs map (fn x(int) => x + add)\n\nfn slow n(int) -> int\n\tsleep 5_ms\n\tret n");
      const file = join(dir, "tasks.synd");
      const exe = process.platform === "win32" ? "tasks.exe" : "tasks";
      const ending = process.platform === "win32" ? "dll" : "so";
      const build = async (...args: string[]): Promise<void> => {
        const run = new Running(["build", ...args, "tasks.synd"]);
        expect(await run.ended()).toBe(0);
        expect(run.all).toBe("");
      };
      writeFileSync(file, make("ret xs"));
      await build("--hot");
      const run = new Running([], { SYNDROM_HOT: dir }, [join(dir, "out", exe)]);
      await run.until("[1, 2]");
      writeFileSync(file, withTask);
      await build("--plugin", "--out", `1.${ending}`);
      await run.until("[6, 7]");
      await run.until("[11, 12]");
      writeFileSync(file, make("ret xs", " by(int) 1"));
      await build("--plugin", "--release", "--out", `2.${ending}`);
      await run.until("the `:hot` functions have different parameters or types; a restart is needed");
      await run.until("[");
      writeFileSync(file, `${make("ret xs").replace("fn:hot work", "fn work")}\nfn:hot other\n\tpass\n`);
      await build("--plugin", "--out", `3.${ending}`);
      await run.until("it lacks a `:hot` function that the program has; a restart is needed");
      await run.until("[");
      writeFileSync(join(dir, "stop-tasks"), "");
      expect(await run.ended()).toBe(0);
    },
    caseTimeoutMs,
  );

  test.skipIf(process.platform !== "win32")(
    "ui:hot: another tree and handler, while what was typed, the focus and the cursor stay as long as the field is at the same place of the tree",
    async () => {
      const make = (body: string, { above = "", params = "" } = {}): string => `use std/fs
use std/gpu
use std/io
use std/ui

struct Note
	name(str)
	count(int)
${above}
ui Line text(str)
	label text

ui:hot Panel note(Note):mut${params}
	panel title "Edit"
${body}

main
	win gpu.window:safe "Panel" 400 300 hidden true vsync false or (exit 1)
	note Note "ab" 0
	step 0
	before 0
	fixed_step 20 _dt
		step += 1
		if step == 2
			ui.click win "ab"
		elif step == 4
			win.send_key "Home"
		elif step > 5
			for view in ["one", "two", "three"]
				if (ui.find view).is_some
					print "{view}: typing {note.name.len > before}, at the start {note.name ends "ab"}, clicked {note.count}"
			io.flush
			before = note.name.len
			win.send_text "-"
			if fs.exists "click-panel" or false
				fs.remove "click-panel" or unit
				ui.click win "Next"
	frame _dt
		draw_ui Panel note:mut
		gpu.present win
		if fs.exists "stop-panel" or true
			break
`;
      const file = join(dir, "panel.synd");
      const button = (by: number): string => `\t\tbutton "Next"\n\t\t\tnote.count += ${by}`;
      const second = `\t\tdivider\n\t\tLine "two"\n\t\tinput note.name:mut\n${button(100)}`;
      const third = `\t\tLine "three"\n\t\trow\n\t\t\tinput note.name:mut\n${button(100)}`;
      writeFileSync(file, make(`\t\tLine "one"\n\t\tinput note.name:mut\n${button(1)}`));
      const run = new Running(["run", "--hot", "panel.synd"], { SYNDROM_GPU: "warp" });
      await run.until("one: typing true, at the start true, clicked 0");
      writeFileSync(file, make(second, { above: "\n// Everything below has moved.\n" }));
      await run.until("hot: updated in");
      await run.until("two: typing true, at the start true, clicked 0");
      await run.until("two: typing true, at the start true, clicked 0");
      writeFileSync(file, make(third));
      await run.until("three: typing false, at the start true, clicked 0");
      writeFileSync(join(dir, "click-panel"), "");
      await run.until("three: typing false, at the start true, clicked 100");
      writeFileSync(file, make(third, { params: " by(int) 1" }));
      await run.until("hot: panel.Panel: the parameters or types changed");
      await run.until("three: typing false, at the start true, clicked 100");
      writeFileSync(join(dir, "stop-panel"), "");
      expect(await run.ended()).toBe(0);
    },
    caseTimeoutMs,
  );

  test.skipIf(!hasLinux)(
    "Linux: a module that was in the folder before the start, and a task in it",
    async () => {
      const make = (step: string): string => `struct State
	count(int)

fn:hot step state(State):mut -> int
	${step}
	ret state.count

main
	state State 0
	first step state:mut
	print "{first} {step state:mut}"
`;
      const file = join(dir, "linux.synd");
      const build = async (...args: string[]): Promise<void> => expect(await new Running(["build", "--target", "linux-x64", ...args, "linux.synd"]).ended()).toBe(0);
      writeFileSync(file, make("state.count += 1"));
      await build("--hot");
      writeFileSync(file, make("job task slow 10\n\tstate.count += await job or 0") + "\nfn slow n(int) -> int\n\tsleep 5_ms\n\tret n\n");
      await build("--plugin", "--out", "linux.so");
      const work = linuxPath(dir);
      const script = `set -e; work=$(mktemp -d); mkdir "$work/m"; cp "${work}/out/linux" "$work/run"; chmod +x "$work/run"; "$work/run"; cp "${work}/linux.so" "$work/m/1.so"; SYNDROM_HOT="$work/m" "$work/run"; rm -r "$work"`;
      writeFileSync(join(dir, "linux.sh"), `${script}\n`);
      // WSL keeps the folder that it was started in.
      const run = new Running([`${work}/linux.sh`], {}, linuxShell, import.meta.dir);
      expect(await run.ended()).toBe(0);
      await run.until("1 2\n10 20\n");
    },
    caseTimeoutMs,
  );
});
