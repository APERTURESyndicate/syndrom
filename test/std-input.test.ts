// Standard input by bytes and the waiting for it: a test block has no input, so these programs get theirs from here.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { buildExe } from "./synd.ts";

const caseTimeoutMs = 60_000;
const ending = process.platform === "win32" ? ".exe" : "";
let folder = "";

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "synd-input-"));
});
afterAll(() => removeFolder(folder));

const bytes = `use std/io

fn:safe look
	print (io.read_line:pass or "-")
	first io.read:pass 5
	print "{first.len} {first to_text:safe or "?"}"
	print (io.read_line:pass or "-")
	rest io.read:pass 1000000
	print rest.len
	print (io.has_input 0)
	print (io.read:pass 3).len
	print (io.read:safe -1).is_err
`;

const waiting = `use std/io
use std/time

fn:safe look
	watch time.start
	print (io.has_input 50)
	print (watch.elapsed_ms >= 45.0)
	io.write "ready\\n"
	print (io.has_input 20000)
	print (io.read_line:pass or "-")
	print (io.has_input 20000)
	print (io.read:pass 1).len
`;

const plain = "\nmain\n\tlook:safe or unit\n";
const inTask = "\nmain\n\tjob task look:safe\n\tawait job or unit\n";

for (const { how, main } of [
  { how: "just", main: plain },
  { how: "in a task", main: inTask },
]) {
  for (const release of [false, true]) {
    const name = `${main === plain ? "plain" : "task"}-${release ? "release" : "debug"}`;
    async function start(what: string, text: string): Promise<Bun.Subprocess<"pipe", "pipe", "pipe">> {
      const file = join(folder, `${what}-${name}.synd`);
      writeFileSync(file, text + main);
      await buildExe(file, `${file}${ending}`, { release });
      return Bun.spawn([`${file}${ending}`], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    }

    test(
      `input in bytes and lines mixed, ${how}, ${release ? "release" : "debug"}`,
      async () => {
        const child = await start("bytes", bytes);
        child.stdin.write("строка\nпя\nхвост\r\n");
        child.stdin.write(new Uint8Array(200_000).fill(255));
        await child.stdin.end();
        const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        expect({ stdout, stderr }).toEqual({ stdout: "строка\n5 пя\n\nхвост\n200000\ntrue\n0\ntrue\n", stderr: "" });
      },
      caseTimeoutMs,
    );

    test(
      `waiting for input, ${how}, ${release ? "release" : "debug"}`,
      async () => {
        const child = await start("waiting", waiting);
        const reader = child.stdout.getReader();
        let stdout = "";
        while (!stdout.includes("ready")) stdout += Buffer.from((await reader.read()).value ?? []).toString();
        child.stdin.write("answer\n");
        await child.stdin.flush();
        while (!stdout.includes("answer")) stdout += Buffer.from((await reader.read()).value ?? []).toString();
        await child.stdin.end();
        for (let part = await reader.read(); !part.done; part = await reader.read()) stdout += Buffer.from(part.value).toString();
        expect(stdout).toBe("false\ntrue\nready\ntrue\nanswer\ntrue\n0\n");
      },
      caseTimeoutMs,
    );
  }
}

const questions = `main
	name input "Name: "
	print "hi {name}"
	if (input "More? ") == "da"
		print "more"
	print (confirm "Sure? ")
	print (choose "Color" ["red", "blue"])
	print (choose "Size" [10, 20])
	input "Press Enter"
	age(int) input "Age: "
	print (age + 1)
	level(int)<1..10> input "Level: "
	pet(str)<enum: cat, dog> input "Pet: "
	city:input "City: "
	print level pet city
	input name.len
	confirm 5
	choose confirm + input
	print input confirm choose
`;

const answered = `Name: hi Ann
More? more
Sure? please answer yes or no
Sure? true
Color
1. red
2. blue
> please enter a number from 1 to 2
> blue
Size
1. 10
2. 20
> 10
Press EnterAge: \`ten\` is not int
Age: 42
Level: the value is out of bounds
Level: Pet: the value is out of bounds
Pet: City: 7 dog Tallinn
3 5 8
`;

for (const release of [false, true]) {
  test(
    `questions, ${release ? "release" : "debug"}`,
    async () => {
      const file = join(folder, `questions-${release}.synd`);
      writeFileSync(file, questions);
      await buildExe(file, `${file}${ending}`, { release });
      const answers = ["Ann", "da", "maybe", "Да", "3", "blue", "1", "", "ten", "41", "11", "7", "cow", "dog", "Tallinn"];
      const child = Bun.spawn([`${file}${ending}`], { stdin: new Blob([`${answers.join("\n")}\n`]), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ stdout: stdout.replaceAll("\r\n", "\n"), stderr }).toEqual({ stdout: answered, stderr: "" });
    },
    caseTimeoutMs,
  );
}
