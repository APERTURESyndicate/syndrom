import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { Synx } from "@aperturesyndicate/synx-format";
import { buildExe } from "../compiler/src/driver/build.ts";
import { removeFolder } from "./remove.ts";
import { runExe } from "./run-exe.ts";

// The examples of the format itself: the library has to read them as every other implementation does.
const root = join(import.meta.dir, "..");
const format = process.env.SYNX_FORMAT ?? join(root, "../synx/format");
const synxCases = join(format, "tests/conformance/cases");
const synxlCases = join(format, "tests/conformance-synxl/cases");
const buildTimeoutMs = 120_000;
const runTimeoutMs = 30_000;

// These use markers that the library does not carry out: it has to say so and not to leave them out.
const unsupported = new Set(["101", "106", "107", "108", "111", "113", "114"]);

const names = (folder: string, ending: string): string[] =>
  existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(ending)).map((file) => file.slice(0, -ending.length)).sort() : [];
const answer = (path: string): string => readFileSync(path, "utf8").trimEnd();

describe.skipIf(!existsSync(synxCases))("the examples of the SYNX format", () => {
  let dir = "";
  let exe = "";
  let count = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "synd-synx-"));
    exe = join(dir, "parity.exe");
    await buildExe(join(root, "test/synx-parity.synd"), exe, { release: true });
  }, buildTimeoutMs);
  afterAll(() => removeFolder(dir));

  async function run(jobs: string[][]): Promise<string[]> {
    const list = join(dir, `list-${count++}`);
    writeFileSync(list, jobs.map((job) => job.join("\t")).join("\n"));
    const done = await runExe(exe, { argsLine: `"${list}"`, timeoutMs: runTimeoutMs });
    expect({ exit: done.exit, stderr: done.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    return done.stdout.toString().split("\u0001\n").slice(0, -1);
  }

  const isActive = (name: string): boolean => Number(name.slice(0, 3)) >= 100;
  const cases = names(synxCases, ".synx");
  const file = (name: string): string => join(synxCases, `${name}.synx`);

  test("SYNX: the same canonical JSON", async () => {
    const got = await run(cases.map((name) => [/^!tool/m.test(readFileSync(file(name), "utf8")) ? "tool" : "synx", file(name)]));
    const wrong: string[] = [];
    cases.forEach((name, at) => {
      const want = answer(join(synxCases, `${name}.expected.json`));
      const mine = got[at] ?? "";
      if (unsupported.has(name.slice(0, 3))) {
        if (!/^ERR Decode: .*is not supported/.test(mine)) wrong.push(`${name}: an error about a marker is needed, but this is ${mine}`);
      } else if (/"[A-Z]+_ERR: /.test(want)) {
        if (!mine.startsWith("ERR Decode: ")) wrong.push(`${name}: an error is needed, but this is ${mine}`);
      } else if (mine !== want) wrong.push(`${name}\n  expected  ${want}\n  got       ${mine}`);
    });
    expect(wrong).toEqual([]);
    expect(cases.length).toBeGreaterThan(30);
  });

  const plain = cases.filter((name) => !isActive(name));

  test("SYNX: what was written is read back", async () => {
    const got = await run(plain.map((name) => ["again", file(name), join(dir, `${name}.synx`)]));
    expect(got.filter((line) => line.startsWith("ERR"))).toEqual([]);
    // And by the implementation in TypeScript as well.
    for (const name of plain) expect(Synx.parse(readFileSync(join(dir, `${name}.synx`), "utf8"))).toEqual(Synx.parse(readFileSync(file(name), "utf8")));
  });

  test("SYNXB: files both ways, the content is the same to the byte", async () => {
    expect(await run(plain.map((name) => ["pack", file(name), join(dir, `${name}.mine`)]))).toEqual(plain.map(() => "ok"));
    for (const name of plain) writeFileSync(join(dir, `${name}.theirs`), Synx.compile(readFileSync(file(name), "utf8")));
    const read = await run(plain.map((name) => ["unpack", join(dir, `${name}.theirs`)]));
    const straight = await run(plain.map((name) => ["synx", file(name)]));
    plain.forEach((name, at) => {
      const mine = readFileSync(join(dir, `${name}.mine`));
      const theirs = readFileSync(join(dir, `${name}.theirs`));
      expect(read[at]).toBe(straight[at] ?? "");
      expect(Synx.parse(Synx.decompile(mine))).toEqual(Synx.parse(readFileSync(file(name), "utf8")));
      // The streams differ as those of any two compressors do; what they hold must not.
      expect(inflateRawSync(mine.subarray(11)).toString("hex")).toBe(inflateRawSync(theirs.subarray(11)).toString("hex"));
    });
  });

  test("SYNXL: records, remarks and refusals", async () => {
    const all = names(synxlCases, ".synxl");
    const got = await run(all.map((name) => ["synxl", join(synxlCases, `${name}.synxl`)]));
    const wrong: string[] = [];
    all.forEach((name, at) => {
      // The rules of the fields are always checked here; the format does so on request only.
      const mine = (got[at] ?? "").replace(/\nConstraintViolation .*/g, "").trimEnd();
      const base = join(synxlCases, name);
      if (existsSync(`${base}.expected.error`)) {
        if (!mine.startsWith("ERR ")) wrong.push(`${name}: expected \`refused\`, found \`\`${mine}`);
        return;
      }
      const notes = existsSync(`${base}.expected.diagnostics`) ? answer(`${base}.expected.diagnostics`) : "";
      const want = `${answer(`${base}.expected.json`)}\n${notes}`.trimEnd();
      if (mine !== want) wrong.push(`${name}\n  expected  ${want}\n  got       ${mine}`);
    });
    expect(wrong).toEqual([]);
    expect(all.length).toBeGreaterThan(50);
  });
});
