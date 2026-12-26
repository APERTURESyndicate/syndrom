// `embed_text`, `embed_file` and `embed_dir`. With SYND_SELF the compiler in `self/` has to say and do the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = join(root, "out", "embed");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", ["bun", join(root, "compiler/src/cli.ts")]]];
if (self) compilers.push(["syndrom", [self]]);
const caseTimeoutMs = 120_000;

const put = (name: string, content: string | Uint8Array): void => {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), content);
};

// More than the text of a program holds: the assembler reads it from a file.
const big = new Uint8Array(3 * 1024 * 1024).map((_, at) => (at * 7919) % 251);
const longText = "line of a long text\n".repeat(10_000);

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  put("assets/page.html", "<h1>{hello}</h1>\n");
  put("assets/empty", "");
  put("assets/logo.bin", new Uint8Array([0, 255, 2]));
  put("assets/sub/deep/a.txt", "a");
  put("assets/sub/b.txt", "bb");
  put("assets/.env", "SECRET=1");
  put("big/data.bin", big);
  put("big/text.txt", longText);
  put(
    "main.synd",
    `PAGE:const embed_text "assets/page.html"

fn:comptime logo_size -> int
	ret (embed_file "assets/logo.bin").len

LOGO_SIZE:const logo_size

main
	print PAGE.len PAGE
	logo embed_file "assets/logo.bin"
	logo add 7
	print logo LOGO_SIZE (embed_file "assets/logo.bin") (embed_file "assets/empty").len
	for name, data in embed_dir "assets"
		print name data.len
	data embed_file "big/data.bin"
	sum 0
	for byte in data
		sum += byte.to_int or 0
	text embed_text "big/text.txt"
	print data.len sum text.len ((embed_text "big/text.txt") == text)
`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function synd(command: string[], args: string[]): { exit: number | null; stdout: string; stderr: string } {
  const run = Bun.spawnSync([...command, ...args], { cwd: dir, env: { ...process.env, SYND_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const clean = (bytes: Buffer): string => bytes.toString("utf8").replaceAll("\r\n", "\n");
  return { exit: run.exitCode, stdout: clean(run.stdout), stderr: clean(run.stderr) };
}

const sum = big.reduce((total, byte) => total + byte, 0);
const expected = [
  "17 <h1>{hello}</h1>",
  "",
  "[0, 255, 2, 7] 3 [0, 255, 2] 0",
  "empty 0",
  "logo.bin 3",
  "page.html 17",
  "sub/b.txt 2",
  "sub/deep/a.txt 1",
  `${big.length} ${sum} ${longText.length} true`,
  "",
].join("\n");

describe.each(compilers)("%s", (_, command) => {
  test(
    "the files are in the program",
    () => {
      expect(synd(command, ["run", "main.synd"])).toEqual({ exit: 0, stdout: expected, stderr: "" });
      expect(synd(command, ["run", "main.synd", "--release"])).toEqual({ exit: 0, stdout: expected, stderr: "" });
    },
    caseTimeoutMs,
  );
});

const mistakes: [string, string, string][] = [
  ["a typo", 'embed_file "assets/logo.bim"', 'there is no file `assets/logo.bim`; did you mean "assets/logo.bin"?'],
  ["a folder that is not there", 'embed_dir "assetz"', 'there is no folder `assetz`; did you mean "assets"?'],
  ["other letters", 'embed_file "Assets/logo.bin"', 'upper and lower case matter in a path: embed_file "assets/logo.bin"'],
  ["above the folder", 'embed_file "../../package.json"', "`../../package.json` lies outside the folder of the project"],
  ["from the root", 'embed_file "/etc/hosts"', "starts at the folder of this file"],
  ["a backslash", 'embed_file "assets\\\\logo.bin"', 'a path is written with `/`: embed_file "assets/logo.bin"'],
  ["not UTF-8", 'embed_text "assets/logo.bin"', "`assets/logo.bin` is not UTF-8 text: `embed_file` takes any file"],
  ["a file for a folder", 'embed_dir "assets/page.html"', "is a file, and `embed_dir` wants a folder"],
  ["a folder for a file", 'embed_file "assets"', "is a folder: `embed_dir` puts a whole folder into the program"],
  ["a path that is computed", "embed_file name", "reads the file while the program is built: write the path as a text"],
  ["two paths", 'embed_file "a" "b"', "`embed_file` takes one path"],
];

test(
  "a mistake is named at the path, the same by both",
  () => {
    for (const [name, call, message] of mistakes) {
      put("wrong.synd", `main\n\tname "assets/page.html"\n\tx ${call}\n\tprint x.len name\n`);
      const said = compilers.map(([, command]) => synd(command, ["check", "wrong.synd"]));
      expect(said[0]?.stderr, name).toContain(message);
      expect(said[0]?.stderr, name).toStartWith("wrong.synd:3:");
      for (const other of said.slice(1)) expect(other, name).toEqual(said[0] ?? other);
    }
  },
  caseTimeoutMs,
);

test(
  "a function of the program with such a name comes first",
  () => {
    put("own.synd", 'fn embed_text path(str) -> str\n\tret "own {path}"\n\nmain\n\tprint (embed_text "x")\n');
    for (const [, command] of compilers) expect(synd(command, ["run", "own.synd"]).stdout).toBe("own x\n");
  },
  caseTimeoutMs,
);

test(
  "a package takes what it embeds with it, and says so when it cannot",
  () => {
    put("pack/project.synx", '!active\nproject\n\tname "@ann/pack"\n\tversion "1.0.0"\n\tlanguage "3.0"\n\tentry "src/lib.synd"\n');
    put("pack/README.md", "# pack\n");
    put("pack/src/page.html", "hi");
    put("pack/src/key.pem", "not a key");
    for (const [, command] of compilers) {
      put("pack/src/lib.synd", 'fn:pub page -> str\n\tret embed_text "page.html"\n');
      const run = (): { exit: number | null; stdout: string; stderr: string } => {
        const child = Bun.spawnSync([...command, "publish", "--dry-run"], { cwd: join(dir, "pack"), env: { ...process.env, SYND_HOME: join(dir, "home") } });
        return { exit: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
      };
      expect(run().stdout).toContain("src/page.html");
      put("pack/src/lib.synd", 'fn:pub page -> str\n\tret embed_text "key.pem"\n');
      const refused = run();
      expect(refused.exit).toBe(1);
      expect(refused.stderr).toContain("src/key.pem is built into the program with `embed_…`, but the package leaves it out");
    }
  },
  caseTimeoutMs,
);

test(
  "check --watch sees a change of an embedded file and a file that has appeared in a folder",
  async () => {
    put("watched/main.synd", 'main\n\tfor name, _ in embed_dir "public"\n\t\tprint name\n\tprint (embed_text "page.txt")\n');
    for (const [, command] of compilers) {
      put("watched/public/one.txt", "1");
      put("watched/page.txt", "page");
      rmSync(join(dir, "watched/public/two.txt"), { force: true });
      const watcher = Bun.spawn([...command, "check", "watched/main.synd", "--watch"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const reader = watcher.stdout.getReader();
      const next = async (): Promise<string> => new TextDecoder().decode((await reader.read()).value);
      expect(await next()).toContain("no errors");
      await Bun.sleep(300);
      put("watched/page.txt", "another page");
      expect(await next()).toContain("no errors");
      await Bun.sleep(300);
      put("watched/public/two.txt", "2");
      expect(await next()).toContain("no errors");
      watcher.kill();
      await watcher.exited;
    }
  },
  caseTimeoutMs,
);
