import { mkdir, mkdtemp, rename, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DiagError, type Diag } from "../diag.ts";
import { hostSystem } from "../system.ts";
import { link, type BuildOptions } from "./build.ts";
import { awaited } from "./child.ts";
import { compileHot, type HotBuild } from "./compile.ts";

// `synd run --hot`: the program runs, and after every change of a file its functions `:hot` are built anew and given to
// it. std/core/_hot.synd is the other side.

const pollMs = 100;

type HotOptions = BuildOptions & { onDiags: (diags: Diag[]) => void; say: (text: string) => void };

const timeOf = async (file: string): Promise<number> => (await stat(file).catch(() => undefined))?.mtimeMs ?? 0;
const timesOf = (files: string[]): Promise<number[]> => Promise.all(files.map(timeOf));
// For files that have just been read: one that has changed since `start` may have been read before that.
const timesSince = async (start: number, files: string[]): Promise<number[]> => (await timesOf(files)).map((time) => (time >= start ? -1 : time));

// Why the running program cannot take the new functions.
export function refusal(now: HotBuild, running: HotBuild): string | undefined {
  const named = (shapes: [string, string][]): string => shapes.map(([name]) => name.replace(/^.*\//, "")).join(", ");
  const old = "the program keeps running the old way; restart it";
  const gone = [...running.shapes].filter(([name]) => !now.shapes.has(name));
  if (gone.length > 0) return `${named(gone)}: no longer among the \`:hot\` functions, ${old}`;
  const changed = [...running.shapes].filter(([name, shape]) => now.shapes.get(name) !== shape);
  return changed.length > 0 ? `${named(changed)}: the parameters or types changed, ${old}` : undefined;
}

export async function linkModule(build: HotBuild, program: string, out: string, options: BuildOptions): Promise<void> {
  await link(build.module, out, { ...options, borrowed: { from: basename(program), names: build.shared } });
}

export async function runHot(file: string, exe: string, args: string[], options: HotOptions): Promise<number> {
  const { say, onDiags } = options;
  const start = Date.now();
  const running = compileHot(file, options.warn, options);
  options.onChecked?.();
  if (running.shapes.size === 0) say("there are no `:hot` functions: without the `fn:hot` or `ui:hot` marker nothing will change on the fly");
  await link(running.program, exe, options);
  const folder = await mkdtemp(join(dirname(exe), "hot-"));
  const child = awaited(Bun.spawn([exe, ...args], { env: { ...process.env, SYNDROM_HOT: folder }, stdin: "inherit", stdout: "inherit", stderr: "inherit" }));

  let files = running.files;
  let times = await timesSince(start, files);
  let number = 0;
  let asked: string[] = [];
  let isOver = false;
  const ended = child.exited.then((code) => {
    isOver = true;
    return code;
  });

  const replace = async (start: number): Promise<void> => {
    asked = [];
    const build = compileHot(file, options.warn, { ...options, onFile: (name) => void asked.push(name) });
    if (build.files.join("\n") !== files.join("\n")) {
      files = build.files;
      times = await timesSince(start, files);
    }
    const why = refusal(build, running);
    if (why !== undefined) {
      say(why);
      return;
    }
    const made = join(folder, `next${endingOf()}`);
    await linkModule(build, exe, made, options);
    if (isOver) return;
    // The program takes the file as soon as it sees it, so it appears whole.
    await rename(made, join(folder, `${++number}${endingOf()}`));
    const isMore = build.program.hot?.rest !== running.program.hot?.rest;
    say(`updated in ${Date.now() - start} ms${isMore ? "; what changed outside `:hot` takes effect after a restart" : ""}`);
  };

  while (!isOver) {
    await Promise.race([ended, Bun.sleep(pollMs)]);
    const now = await timesOf(files);
    if (isOver || now.every((time, at) => time === times[at])) continue;
    times = now;
    // Some editors delete a file and write it again.
    if (now[0] === 0) {
      say(`there is no file ${file}, the program keeps running the old way`);
      continue;
    }
    const start = Date.now();
    try {
      await replace(start);
    } catch (error) {
      // The mistake may be in a file that is new, or in the lack of one.
      const more = [...new Set(asked)].filter((name) => !files.includes(name));
      files = [...files, ...more];
      times = [...times, ...(await timesSince(start, more))];
      // The program goes on with what it has; the next change is another try.
      if (error instanceof DiagError) onDiags(error.diags);
      else say(error instanceof Error ? error.message : String(error));
    }
  }
  return ended;
}

const endingOf = (system = hostSystem): string => (system.family === "windows" ? ".dll" : ".so");

// `synd build --hot`: a program that can take modules, and `synd build --plugin`: one such module.
export async function buildHot(file: string, out: string, options: BuildOptions & { program?: string }): Promise<void> {
  const build = compileHot(file, options.warn, options);
  options.onChecked?.();
  await mkdir(dirname(resolve(out)), { recursive: true });
  if (options.program !== undefined) await linkModule(build, options.program, out, options);
  else await link(build.program, out, options);
}
