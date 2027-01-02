// The second check of a program answers from what the first one has found. Here it is made after every one of many random
// edits and has to say what a check from the beginning says, letter for letter.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSelf, exe } from "../tools/self-check.ts";
import { notes, shop, values } from "./again-programs.ts";
import { editOnce, randomFrom, readFiles, writeFiles, type Files } from "./random-edits.ts";
import { removeFolder } from "./remove.ts";

const longTimeoutMs = 600_000;
// More edits for a night: SYNDROM_EDITS=10 makes ten times as many, and SYNDROM_SEED begins with other ones.
const times = Number(process.env.SYNDROM_EDITS ?? 1);
const firstSeed = Number(process.env.SYNDROM_SEED ?? 1);

let dir = "";

beforeAll(() => {
  buildSelf();
  dir = mkdtempSync(join(tmpdir(), "synd-again-"));
}, 180_000);
afterAll(() => removeFolder(dir));

type Said = { exit: number | null; stdout: string; stderr: string };
type Fast = Said & { how: string };

const envOf = (home: string, more: Record<string, string>): Record<string, string | undefined> => ({ ...process.env, SYND_HOME: join(dir, home), ...more });

async function run(cwd: string, home: string, args: string[], more: Record<string, string>): Promise<Said> {
  const child = Bun.spawn([exe, ...args], { cwd, env: envOf(home, more), stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exit, stdout, stderr };
}

const full = (cwd: string, entry: string): Promise<Said> => run(cwd, "nobody", ["check", entry], { SYNDROM_AGAIN: "off" });

async function fast(cwd: string, entry: string, home = "home"): Promise<Fast> {
  const said = await run(cwd, home, ["check", entry], { SYNDROM_AGAIN: "show" });
  const [, how = "", stderr = said.stderr] = /^check: ([^\n]*)\n([^]*)$/.exec(said.stderr) ?? [];
  return { ...said, stderr, how };
}

// ---- The comparison ----

type Count = { edits: number; same: number; short: number; whole: number; wrong: number };

async function compareEdits(name: string, folder: string, entry: string, seed: number, edits: number, home = `home-${name}-${seed}`): Promise<Count> {
  const random = randomFrom(seed);
  const start = readFiles(folder);
  const count: Count = { edits: 0, same: 0, short: 0, whole: 0, wrong: 0 };
  let good = start;
  let now = start;
  const ask = async (what: string): Promise<boolean> => {
    const [want, got] = await Promise.all([full(folder, entry), fast(folder, entry, home)]);
    const { how, ...said } = got;
    if (how === "nothing has changed") count.same++;
    else if (how.startsWith("without ")) count.short++;
    else count.whole++;
    if (want.exit !== 0) count.wrong++;
    if (JSON.stringify(said) !== JSON.stringify(want)) throw new Error(`${name}, seed ${seed}, edit ${count.edits} (${what}), ${how}\n---- from the beginning: ${want.exit}\n${want.stdout}${want.stderr}\n---- again: ${said.exit}\n${said.stdout}${said.stderr}\nthe files are in ${folder}`);
    return want.exit === 0;
  };
  expect(await full(folder, entry)).toMatchObject({ exit: 0, stdout: "" });
  await ask("nothing yet");
  while (count.edits < edits) {
    const edit = editOnce(now, random);
    if (!edit) continue;
    count.edits++;
    writeFiles(folder, edit.files, now);
    now = edit.files;
    const isFine = await ask(edit.what);
    if (isFine) good = now;
    // Two mistakes at once sometimes, but mostly the mistake is undone or the program is made right from the start again.
    else if (random.below(3) > 0) {
      const back = random.below(6) === 0 ? start : good;
      writeFiles(folder, back, now);
      now = back;
      if (random.below(4) === 0) await ask("undone");
    }
  }
  return count;
}

const put = (folder: string, files: Files): string => {
  writeFiles(join(dir, folder), files);
  return join(dir, folder);
};

describe("random edits", () => {
  for (const part of [0, 1, 2]) {
    test.concurrent(
      `a project of many kinds of things, part ${part + 1}`,
      async () => {
        const seed = firstSeed * 1000 + part;
        const files = Object.entries({ app: shop, notes }).flatMap(([folder, all]) => Object.entries(all).map(([name, text]) => [`${folder}/${name}`, text] as const));
        const count = await compareEdits("shop", put(`shop-${seed}`, Object.fromEntries(files)), "app/main.synd", seed, 130 * times);
        console.log(`shop ${seed}: ${JSON.stringify(count)}`);
        expect(count.short).toBeGreaterThan(count.edits / 4);
      },
      longTimeoutMs * times,
    );
  }

  for (const part of [0, 1, 2]) {
    test.concurrent(
      `values of the build, part ${part + 1}`,
      async () => {
        const seed = firstSeed * 1000 + part;
        const count = await compareEdits("values", put(`values-${seed}`, values), "main.synd", seed, 130 * times);
        console.log(`values ${seed}: ${JSON.stringify(count)}`);
        expect(count.short).toBeGreaterThan(count.edits / 6);
      },
      longTimeoutMs * times,
    );
  }

  // One file each, with everything that the language has. Those with `!script` have no bodies to leave out.
  const single = ["run", "std"].flatMap((kind) => Object.entries(readFiles(`conformance/${kind}`, /^[^\\/]+\.synd$/))).filter(([, text]) => !text.startsWith("!script"));
  for (const part of [0, 1, 2]) {
    test.concurrent(
      `programs of conformance, part ${part + 1}`,
      async () => {
        const total: Count = { edits: 0, same: 0, short: 0, whole: 0, wrong: 0 };
        for (const [at, [name, text]] of single.entries()) {
          if (at % 3 !== part || (at + firstSeed) % 4 !== 0) continue;
          const folder = put(`single-${part}/${name.replace(".synd", "")}`, { [name]: text });
          if ((await full(folder, name)).exit !== 0) continue;
          const count = await compareEdits(name, folder, name, firstSeed * 1000 + at, 8 * times, `home-single-${part}`);
          for (const key of Object.keys(total) as (keyof Count)[]) total[key] += count[key];
        }
        console.log(`single ${part}: ${JSON.stringify(total)}`);
        expect(total.short).toBeGreaterThan(0);
      },
      longTimeoutMs * times,
    );
  }

  test(
    "the compiler itself",
    async () => {
      const count = await compareEdits("self", put("self", readFiles("self", /^(?!out).*\.(synd|synx)$/)), "main.synd", firstSeed * 1000, 30 * times);
      console.log(`self: ${JSON.stringify(count)}`);
      expect(count.short).toBeGreaterThan(0);
    },
    longTimeoutMs * times,
  );
});

describe("what lies in SYND_HOME/checks", () => {
  const program: Files = {
    "main.synd": 'use parts\n\nmain\n\tprint (parts.twice 2)\n\tspare 1\n',
    "parts.synd": "fn:pub twice a(int) -> int\n\tret a * 2\n\nfn:pub thrice a(int) -> int\n\tret a * 3\n",
  };
  const warning = "main.synd:5:2: warning[W2001]";
  const pagesOf = (home: string): string[] => readdirSync(join(dir, home, "checks")).map((name) => join(dir, home, "checks", name));

  test("the same answer with its warnings, and the lines move with the text", async () => {
    const folder = put("lines", program);
    const first = await fast(folder, "main.synd", "lines-home");
    expect({ ...first, stderr: "" }).toEqual({ exit: 0, stdout: "", how: "from the beginning", stderr: "" });
    expect(first.stderr).toStartWith(warning);
    const second = await fast(folder, "main.synd", "lines-home");
    expect(second).toEqual({ ...first, how: "nothing has changed" });
    writeFileSync(join(folder, "main.synd"), `// one more\n// and another\n${program["main.synd"]}`);
    const moved = await fast(folder, "main.synd", "lines-home");
    expect(moved.how).toBe("without 2 bodies");
    expect(moved.stderr).toBe(first.stderr.replace("main.synd:5:2", "main.synd:7:2").replace("  5 |", "  7 |"));
  });

  test("a mistake is told again, and goes when it is put right", async () => {
    const folder = put("mistake", program);
    await fast(folder, "main.synd", "mistake-home");
    writeFileSync(join(folder, "parts.synd"), program["parts.synd"]!.replace("a * 3", 'a * "3"'));
    const wrong = await fast(folder, "main.synd", "mistake-home");
    expect({ exit: wrong.exit, how: wrong.how }).toEqual({ exit: 1, how: "without 1 bodies" });
    expect(wrong.stderr).toStartWith("parts.synd:5:");
    expect(await fast(folder, "main.synd", "mistake-home")).toEqual({ ...wrong, how: "nothing has changed" });
    writeFileSync(join(folder, "parts.synd"), program["parts.synd"]!);
    expect(await fast(folder, "main.synd", "mistake-home")).toMatchObject({ exit: 0, stderr: expect.stringContaining(warning) });
  });

  test("a page that is cut short, spoiled or another's is as good as none", async () => {
    const folder = put("spoiled", program);
    const first = await fast(folder, "main.synd", "spoiled-home");
    const other = put("spoiled-other", { "main.synd": "main\n\tprint 1\n" });
    const edited = program["parts.synd"]!.replace("a * 3", "a * 4");
    const ways: Record<string, (page: string) => void> = {
      "cut short": (page) => truncateSync(page, Math.floor(statSync(page).size / 2)),
      empty: (page) => truncateSync(page, 0),
      "one byte": (page) => {
        const bytes = readFileSync(page);
        bytes[bytes.length - 9]! ^= 0x40;
        writeFileSync(page, bytes);
      },
      noise: (page) => writeFileSync(page, Uint8Array.from({ length: 5000 }, (_, at) => (at * 37) % 251)),
      "from another program": (page) => {
        const theirs = pagesOf("spoiled-other-home").find((one) => one.endsWith(page.slice(page.lastIndexOf("."))))!;
        copyFileSync(theirs, page);
      },
    };
    await fast(other, "main.synd", "spoiled-other-home");
    for (const [way, spoil] of Object.entries(ways)) {
      for (const page of pagesOf("spoiled-home")) spoil(page);
      const again = await fast(folder, "main.synd", "spoiled-home");
      expect({ way, ...again }).toEqual({ way, ...first });
      for (const page of pagesOf("spoiled-home").filter((one) => one.endsWith(".bodies"))) spoil(page);
      writeFileSync(join(folder, "parts.synd"), edited);
      expect({ way, ...(await fast(folder, "main.synd", "spoiled-home")) }).toEqual({ way, ...first });
      writeFileSync(join(folder, "parts.synd"), program["parts.synd"]!);
      await fast(folder, "main.synd", "spoiled-home");
    }
  });

  test("a home that cannot be written to only takes the speed away", async () => {
    const folder = put("no-home", program);
    writeFileSync(join(dir, "a-file"), "");
    for (const _ of [1, 2]) expect(await fast(folder, "main.synd", "a-file")).toMatchObject({ exit: 0, how: "from the beginning", stderr: expect.stringContaining(warning) });
  });

  test("checks at once do not disturb each other", async () => {
    const folder = put("at-once", program);
    const want = await full(folder, "main.synd");
    for (const text of [program["parts.synd"]!, `${program["parts.synd"]}\nfn:pub more -> int\n\tret 1\n`, program["parts.synd"]!.replace("a * 2", "a + a")]) {
      writeFileSync(join(folder, "parts.synd"), text);
      const all = await Promise.all(Array.from({ length: 6 }, () => fast(folder, "main.synd", "at-once-home")));
      for (const { how: _, ...said } of all) expect(said).toEqual(want);
    }
    expect(pagesOf("at-once-home").filter((page) => !/\.(answer|bodies)$/.test(page))).toEqual([]);
  });

  test("another project, folder, name of the entry or text of the library is another question", async () => {
    const files: Files = { ...program, "project.synx": 'project\n  name "one"\n  entry "main.synd"\n' };
    const folder = put("question", files);
    await fast(folder, "main.synd", "question-home");
    expect((await fast(folder, "main.synd", "question-home")).how).toBe("nothing has changed");
    expect((await fast(folder, "./main.synd", "question-home")).how).toBe("from the beginning");
    expect((await fast(put("question-copy", files), "main.synd", "question-home")).how).toBe("from the beginning");
    // The word in `project.synx` is not known, and that is said as if nothing was remembered.
    writeFileSync(join(folder, "project.synx"), `${files["project.synx"]}deps\n  nowhere "path:../nowhere"\n`);
    const { how: _, ...said } = await fast(folder, "main.synd", "question-home");
    expect(said).toEqual(await full(folder, "main.synd"));
  });

  test("a file that appears, goes or is embedded counts too", async () => {
    const folder = put("embedded", { "main.synd": 'TEXT:const (embed_text "a.txt")\n\nmain\n\tprint TEXT\n\tfor one:ref in embed_dir "pages"\n\t\tprint one.path\n', "a.txt": "a", "pages/one.txt": "1" });
    const ask = async (): Promise<string> => {
      const { how, ...said } = await fast(folder, "main.synd", "embedded-home");
      expect(said).toEqual(await full(folder, "main.synd"));
      return how;
    };
    await ask();
    expect(await ask()).toBe("nothing has changed");
    writeFileSync(join(folder, "a.txt"), "b");
    expect(await ask()).not.toBe("nothing has changed");
    writeFileSync(join(folder, "pages", "two.txt"), "2");
    expect(await ask()).not.toBe("nothing has changed");
    expect(await ask()).toBe("nothing has changed");
    await removeFolder(join(folder, "a.txt"));
    expect(await ask()).not.toBe("nothing has changed");
    mkdirSync(join(folder, "a.txt"));
    expect(await ask()).not.toBe("nothing has changed");
  });

  test("nobody's pages go after a week", async () => {
    const folder = put("old", program);
    await fast(folder, "main.synd", "old-home");
    const pages = pagesOf("old-home");
    const half = join(dir, "old-home", "checks", "0123.answer.9f9f9f9f");
    writeFileSync(half, "half");
    const at = (days: number): Date => new Date(Date.now() - days * 86_400_000);
    for (const page of pages) utimesSync(page, at(8), at(8));
    utimesSync(half, at(2), at(2));
    await fast(put("old-other", { "main.synd": "main\n\tprint 1\n" }), "main.synd", "old-home");
    for (const page of [...pages, half]) expect({ page, isThere: existsSync(page) }).toEqual({ page, isThere: false });
    expect(pagesOf("old-home").length).toBe(2);
  });
});
