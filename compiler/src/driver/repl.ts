// The interactive mode: `synd` with nothing after it in a console. A session is one program that grows. It is built and
// run again for every line, with the earlier lines in silence. A line that reads or writes outside of the program is not
// run again: what its variables came to hold is written down in its place.
import { mkdtemp, rm } from "node:fs/promises";
import { readSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { version } from "../args.ts";
import { DiagError, renderDiag, type Diag } from "../diag.ts";
import { Frames } from "../frame.ts";
import { reachesOutside } from "../interp/purity.ts";
import type { Hir } from "../sema/hir.ts";
import { showType } from "../sema/types.ts";
import { hostSystem } from "../system.ts";
import { cleanLines, complain, say } from "../voice.ts";
import { link } from "./build.ts";
import { awaited } from "./child.ts";
import { checkProgram, emitProgram, type Checked } from "./compile.ts";
import type { Site } from "./load.ts";

const file = "synd-repl.synd";
// What errors call the lines that have just been typed.
const typed = "input.synd";

const help = `a line with an expression prints its value
a variable, fn, struct, enum, trait, impl and use are remembered
a block goes on at the \`. \` prompt and ends with an empty line
a line that reads or writes outside of the program is done once: of its values numbers, bools, texts and lists of them are kept
:clear forgets everything, :quit or Ctrl+D leaves, Ctrl+C drops what is typed`;

const itemLine = /^(use|fn|struct|enum|trait|impl|extern)([ :]|$)/;
const blockWord = /^(fn|struct|enum|trait|impl|extern|if|while|for|loop|match|unsafe|defer|every|server|undo|select|profile)([ :]|$)/;
const scalar = /^(int|i8|i16|i32|i64|u8|u16|u32|u64|float|f32|f64|bool|str)$/;
const listed = /^list<(int|i8|i16|i32|i64|u8|u16|u32|u64|float|f32|f64|bool|str)>$/;
const onlyCall = "only a call can stand on its own line";

type Lines = string[];
type Session = { items: Lines; history: Lines; variables: Map<string, string> };
type Program = { text: string; from: number; till: number };

// A block is what goes on in the lines below.
function goesOn(line: string): boolean {
  const code = line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\/\/.*/, "").trimEnd();
  let depth = 0;
  for (const sign of code) depth += "([{".includes(sign) ? 1 : ")]}".includes(sign) ? -1 : 0;
  if (depth > 0 || code.endsWith("=>") || / on_fail [\w_]+$/.test(code) || / match /.test(code)) return true;
  if (!blockWord.test(code)) return false;
  return !(/^(if|while|for|defer)[ :]/.test(code) && code.includes(" -> "));
}

// The items go first, then the earlier lines in silence, then those of this time, then what has to be told.
function programOf({ items, history }: Session, chunk: Lines, notes: Lines): Program {
  const uses = items.filter((line) => line.startsWith("use "));
  const before = ["use std/repl as synd_repl", ...uses, ...items.filter((line) => !line.startsWith("use ")), "synd_repl.mute true", ...history, "synd_repl.mute false"];
  return { text: [...before, ...chunk, ...notes].join("\n") + "\n", from: before.length + 1, till: before.length + chunk.length };
}

function check(program: Program, site: Site): Checked | Diag[] {
  try {
    return checkProgram(file, { ...site, isTest: true, opened: new Map([[resolve(file), program.text]]) });
  } catch (error) {
    if (error instanceof DiagError) return error.diags;
    throw error;
  }
}

// The errors of the typed lines, with the numbers that those lines have.
function report(diags: Diag[], program: Program, chunk: Lines): void {
  const frames = new Frames();
  frames.know(typed, chunk.join("\n"));
  for (const diag of diags) {
    const isTyped = diag.span.file === file && diag.span.line >= program.from && diag.span.line <= program.till;
    const span = isTyped ? { ...diag.span, file: typed, line: diag.span.line - program.from + 1 } : diag.span;
    // The other lines have no numbers that the one who types could know.
    const message = diag.message.replace(/ on line \d+/, "");
    complain(renderDiag({ ...diag, span, message }) + frames.under(span));
  }
}

type Variable = { name: string; type: string };

// What the typed lines declare for those below them.
function declared({ main }: Checked, program: Program): Variable[] {
  const made: Variable[] = [];
  const visit = (hir: Hir): void => {
    if (hir.kind === "block") hir.body.forEach(visit);
    if (hir.kind !== "let") return;
    const { name, type, span } = hir.local;
    if (span.file === file && span.line >= program.from && span.line <= program.till) made.push({ name, type: showType(type) });
  };
  if (main) visit(main.value);
  return made.filter(({ name }) => /^[a-zA-Z]\w*$/.test(name));
}

const isKept = (type: string): boolean => scalar.test(type) || listed.test(type);

function notesOf({ name, type }: Variable): Lines {
  if (scalar.test(type)) return [`synd_repl.note "${name}" "{${name}}"`];
  return [`synd_repl.note "${name}" ""`, `for synd_item in ${name}`, `\tsynd_repl.note "+${name}" "{synd_item}"`];
}

function literal(value: string, type: string): string | undefined {
  if (type === "str") {
    const escaped = value.replace(/[\\"{}]|[\0-\x1f\x7f]/g, (sign) => {
      if (sign === "\\" || sign === '"') return `\\${sign}`;
      if (sign === "{" || sign === "}") return sign + sign;
      return sign === "\n" ? "\\n" : sign === "\t" ? "\\t" : sign === "\r" ? "\\r" : `\\u{${sign.charCodeAt(0).toString(16)}}`;
    });
    return `"${escaped}"`;
  }
  if (type === "bool") return value;
  if (type.startsWith("f")) return /^-?\d+(\.\d+)?(e[+-]?\d+)?$/.test(value) ? (/[.e]/.test(value) ? value : `${value}.0`) : undefined;
  return value;
}

const note = /\x1e([^\x1e\x1f]*)\x1f([^\x1e]*)\x1e/g;

// Builds the program and runs it with the console of the session. What it has noted is taken out of its errors.
async function run(checked: Checked, program: Program, site: Site, folder: string): Promise<{ isOk: boolean; notes: [string, string][] }> {
  const system = site.system ?? hostSystem;
  const exe = join(folder, `session${system.exe}`);
  await link(emitProgram(checked, site), exe, { release: false, workDir: folder, system });
  const ignore = (): void => {};
  // Ctrl+C ends the program of the line, and the session goes on.
  process.on("SIGINT", ignore);
  const child = awaited(Bun.spawn([exe], { stdin: "inherit", stdout: "inherit", stderr: "pipe" }));
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  process.off("SIGINT", ignore);
  const notes = [...stderr.matchAll(note)].map(([, name = "", value = ""]): [string, string] => [name, value]);
  const said = stderr.replace(note, "").replace(new RegExp(`${file.replace(".", "\\.")}:(\\d+):`, "g"), (_, line) => `${typed}:${Number(line) - program.from + 1}:`);
  if (said) process.stderr.write(said);
  return { isOk: code === 0, notes };
}

async function evaluate(session: Session, chunk: Lines, site: Site, folder: string): Promise<void> {
  const first = chunk[0] ?? "";
  if (itemLine.test(first)) {
    const program = programOf({ ...session, history: [] }, [], []);
    const isUse = first.startsWith("use ");
    const items = isUse ? [...chunk, ...session.items] : [...session.items, ...chunk];
    const whole = programOf({ items, history: [], variables: new Map() }, [], []);
    const answer = check(whole, site);
    if (!Array.isArray(answer)) return void (session.items = items);
    // The item stands among the others: its errors are counted from its first line.
    const from = whole.text.split("\n").indexOf(first) + 1;
    return report(answer, { ...program, from, till: from + chunk.length - 1 }, chunk);
  }
  // An expression is a line that `print` takes.
  const tries = chunk.length === 1 ? [[`print (${first})`], chunk] : [chunk];
  let lines = chunk;
  let program = programOf(session, chunk, []);
  let checked: Checked | Diag[] = [];
  let refused: [Diag[], Program] | undefined;
  for (const [at, tried] of tries.entries()) {
    [lines, program] = [tried, programOf(session, tried, [])];
    checked = check(program, site);
    if (!Array.isArray(checked)) break;
    const isCallWanted = checked.some((diag) => diag.message.includes(onlyCall));
    if (at === 0 || !isCallWanted) refused = [checked, program];
  }
  if (Array.isArray(checked)) return refused && report(refused[0], refused[1], chunk);
  const made = declared(checked, program);
  if (!reachesOutside(checked, file, program.from, program.till)) {
    if ((await run(checked, program, site, folder)).isOk) {
      session.history.push(...lines);
      for (const { name, type } of made) session.variables.set(name, type);
    }
    return;
  }
  // What the line may have changed and what it has made: each has to be written down, or it is gone.
  const code = chunk.join("\n");
  const touched = [...session.variables].map(([name, type]) => ({ name, type })).filter(({ name }) => new RegExp(`(?<![\\w.])${name}(?!\\w)`).test(code));
  const wanted: Variable[] = [];
  let notes: Lines = [];
  for (const variable of [...made, ...touched]) {
    if (!isKept(variable.type)) continue;
    const more = [...notes, ...notesOf(variable)];
    // One that the line has given away cannot be read any more.
    if (Array.isArray(check(programOf(session, lines, more), site))) continue;
    notes = more;
    wanted.push(variable);
  }
  program = programOf(session, lines, notes);
  const whole = check(program, site);
  if (Array.isArray(whole)) return report(whole, program, chunk);
  const result = await run(whole, program, site, folder);
  if (!result.isOk) return;
  const lost = made.filter((one) => !wanted.includes(one)).map(({ name }) => name);
  for (const variable of wanted) {
    const { name, type } = variable;
    const values = result.notes.filter(([of]) => of === name || of === `+${name}`);
    const item = listed.exec(type)?.[1];
    const parts = values.filter(([of]) => of === (item ? `+${name}` : name)).map(([, value]) => literal(value, item ?? type));
    const value = parts.includes(undefined) || values.length === 0 ? undefined : item ? `[${parts.join(", ")}]` : parts[0];
    const isNew = made.includes(variable);
    const line = isNew ? `${name}(${type}) ${value}` : `${name} = ${value}`;
    if (value !== undefined && !Array.isArray(check(programOf(session, [line], []), site))) {
      session.history.push(line);
      session.variables.set(name, type);
    } else if (isNew) lost.push(name);
  }
  const changed = touched.filter(({ type }) => !isKept(type)).map(({ name }) => name);
  if (lost.length > 0) say(`not kept: ${lost.join(", ")}. Of a line that reads or writes outside only numbers, bools, texts and lists of them are kept`);
  if (changed.length > 0) say(`what this line has changed in ${changed.join(", ")} is not kept`);
}

// The next line: nothing at the end of the input, `null` when Ctrl+C has dropped it. A console is read by `readline`;
// a pipe is read byte by byte, so that the rest of it stays for the program of the session.
async function readLine(prompt: string): Promise<string | null | undefined> {
  if (process.stdin.isTTY) {
    return new Promise((done) => {
      const line = createInterface({ input: process.stdin, output: process.stdout });
      const give = (answer: string | null | undefined): void => {
        done(answer);
        line.close();
      };
      line.once("line", give);
      line.once("SIGINT", () => {
        process.stdout.write("\n");
        give(null);
      });
      line.once("close", () => done(undefined));
      line.setPrompt(prompt);
      line.prompt();
    });
  }
  process.stdout.write(prompt);
  const bytes: number[] = [];
  const byte = new Uint8Array(1);
  for (;;) {
    let got = 0;
    try {
      got = readSync(0, byte, 0, 1, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
        await Bun.sleep(5);
        continue;
      }
      if ((error as NodeJS.ErrnoException).code !== "EOF") throw error;
    }
    if (got === 0 && bytes.length === 0) return undefined;
    if (got === 0 || byte[0] === 10) return new TextDecoder().decode(new Uint8Array(bytes)).replace(/\r$/, "");
    bytes.push(byte[0] ?? 0);
  }
}

export async function runRepl(site: Site): Promise<number> {
  const folder = await mkdtemp(join(tmpdir(), "syndrom-repl-"));
  const fresh = (): Session => ({ items: [], history: [], variables: new Map() });
  let session = fresh();
  console.log(cleanLines(`${version}, :help shows the commands`));
  try {
    for (;;) {
      const line = await readLine("> ");
      if (line === undefined) break;
      if (line === null || line.trim() === "") continue;
      if (line.startsWith(":")) {
        const command = line.trim();
        if (command === ":quit") break;
        if (command === ":help") console.log(cleanLines(help));
        else if (command === ":clear") session = fresh();
        else say(`there is no command ${command}; there are :help, :clear and :quit`);
        continue;
      }
      const chunk = [line.trimEnd()];
      let isDropped = false;
      while (goesOn(line)) {
        const next = await readLine(". ");
        isDropped = next === null;
        if (!next || next.trim() === "") break;
        chunk.push(next.trimEnd());
      }
      if (!isDropped) await evaluate(session, chunk, site, folder);
    }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
  return 0;
}
