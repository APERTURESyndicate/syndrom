// What packages may do: told once for both compilers, like the rest of test/registry-cases.ts.
import { expect } from "bun:test";
import { gunzipSync } from "node:zlib";
import { isKnownLanguage } from "../compiler/src/packages/version.ts";
import { goodToken } from "./fake-registry.ts";
import type { Bench, Run } from "./registry-cases.ts";

const reader = `use std/fs

fn:pub name -> str
	text read_file:safe "diary.txt" or "nothing"
	ret "read {text}"

fn:pub size path(str) -> int
	ret fs.size:safe path or 0
`;

const caller = `${reader}
use std/net

fn:pub tell url(str) -> bool
	got(result<net.Response, Error>) net.get:safe url
	ret got.is_ok
`;

// What synd says besides its downloads.
async function told(bench: Bench, line: string, options: { input?: string; cwd?: string } = {}): Promise<Pick<Run, "exit" | "stdout" | "stderr">> {
  const { exit, stdout, stderr } = await bench.synd(line, options);
  return { exit, stdout, stderr: stderr.replace(/^downloading .*\n/gm, "") };
}

// Once Syndrom 3.2 is out, a project that is written for it is not built without the answers.
const strict = isKnownLanguage("3.2");

const head = (language = ""): string => `project\n  name "app"\n${language && `  language "${language}"\n`}  entry "main.synd"\n`;

// A package on the disk beside `app`, and a program that uses it.
function beside(bench: Bench, name: string, code: string, more: Record<string, string> = {}): void {
  bench.put(`${name}/project.synx`, `project\n  name "${name}"\n  entry "src/lib.synd"\n`);
  bench.put(`${name}/src/lib.synd`, code);
  for (const [path, text] of Object.entries(more)) bench.put(`${name}/${path}`, text);
}

export const rightsCases: Record<string, (bench: Bench) => Promise<void>> = {
  "rights: add shows what a package does and wants an answer": async (bench) => {
    const { registry } = bench;
    registry.add("@eve/notes", { code: reader });
    registry.add("@ann/colors");
    bench.project("", []);
    bench.put("app/diary.txt", "a secret");
    const before = bench.tree("app");
    const refusal = "synd: notes wants to do this:\n  files     reads and writes files (src/lib.synd:4)\n  if it may, add --allow files\n";
    for (const line of ["add @eve/notes", "add @eve/notes --allow net,env", "add @eve/notes --allow none"]) {
      expect(await told(bench, line)).toMatchObject({ exit: 1, stdout: "", stderr: refusal });
    }
    expect(bench.tree("app")).toEqual(before);
    expect(await told(bench, "add @eve/notes --allow disk")).toMatchObject({ exit: 2, stderr: expect.stringContaining("synd: there is no right `disk`; there are: files, net, programs, env, native, or none alone\n") });
    expect(await told(bench, "add @eve/notes --allow fils")).toMatchObject({ exit: 2, stderr: expect.stringContaining("did you mean `files`?") });
    // Somebody is there to answer.
    bench.canAnswer = true;
    const question = "notes wants to do this:\n  files     reads and writes files (src/lib.synd:4)\nallow it? y or n:\n";
    for (const input of ["n\n", "", "what\n"]) {
      expect(await told(bench, "add @eve/notes", { input })).toEqual({ exit: 1, stdout: "", stderr: `${question}synd: nothing has been changed\n` });
    }
    expect(bench.tree("app")).toEqual(before);
    expect(await told(bench, "add @eve/notes", { input: "y\n" })).toEqual({ exit: 0, stdout: "+ @eve/notes 1.0.0\nadded @eve/notes ^1.0.0: use pkg/notes\n", stderr: question });
    expect(bench.read("app/project.synx")).toEndWith('deps\n  notes "@eve/notes ^1.0.0"\nallow\n  notes "files"\n');
    // One that does nothing of the kind is added without a question, and that is written down too.
    expect(await told(bench, "add @ann/colors")).toMatchObject({ exit: 0, stdout: "+ @ann/colors 1.0.0\nadded @ann/colors ^1.0.0: use pkg/colors\n", stderr: "" });
    expect(bench.read("app/project.synx")).toEndWith('deps\n  notes "@eve/notes ^1.0.0"\n  colors "@ann/colors ^1.0.0"\nallow\n  notes "files"\n  colors "none"\n');
    bench.put("app/main.synd", "use pkg/notes\nuse pkg/colors\nmain\n\tprint notes.name\n\tprint colors.name\n");
    expect(await told(bench, "run")).toMatchObject({ exit: 0, stdout: "read a secret\n@ann/colors 1.0.0\n", stderr: "" });
    expect((await bench.synd("packages")).stdout).toStartWith(
      "the packages of this project:\n  notes   @eve/notes 1.0.0   may files\n  colors  @ann/colors 1.0.0  does nothing that needs a right\n",
    );
    expect((await bench.synd("remove notes")).exit).toBe(0);
    expect(bench.read("app/project.synx")).toEndWith('deps\n  colors "@ann/colors ^1.0.0"\nallow\n  colors "none"\n');
    // What is allowed and not needed is not written down.
    bench.canAnswer = false;
    expect((await bench.synd("add @eve/notes --as book --allow files,net")).exit).toBe(0);
    expect(bench.read("app/project.synx")).toEndWith('allow\n  colors "none"\n  book "files"\n');
  },

  "rights: an update that does more asks again": async (bench) => {
    const { registry } = bench;
    registry.add("@eve/notes", { code: reader });
    bench.project("", []);
    expect((await bench.synd("add @eve/notes --allow files")).exit).toBe(0);
    registry.add("@eve/notes", { version: "1.1.0", code: caller });
    const before = bench.tree("app");
    const lines = "project.synx does not say that the packages may do this:\n  notes:\n    files     reads and writes files (src/lib.synd:4)\n    net       uses the network (src/lib.synd:13)\n";
    expect(await told(bench, "update")).toMatchObject({ exit: 1, stdout: "", stderr: `synd: ${lines}  if they may, run this and then synd update:\n    synd allow notes files net\n` });
    bench.canAnswer = true;
    expect(await told(bench, "update", { input: "no\n" })).toEqual({ exit: 1, stdout: "", stderr: `${lines}allow it? y or n:\nsynd: nothing has been changed\n` });
    expect(bench.tree("app")).toEqual(before);
    expect(await told(bench, "update", { input: "yes\n" })).toEqual({ exit: 0, stdout: "~ @eve/notes 1.0.0 -> 1.1.0\n", stderr: `${lines}allow it? y or n:\n` });
    expect(bench.read("app/project.synx")).toEndWith('allow\n  notes "files net"\n');
    expect(await told(bench, "check")).toMatchObject({ exit: 0, stderr: "" });
    // Fewer are never asked about.
    registry.add("@eve/notes", { version: "1.2.0" });
    expect(await told(bench, "update", { input: "" })).toMatchObject({ exit: 0, stdout: "~ @eve/notes 1.1.0 -> 1.2.0\n" });
    expect((await bench.synd("packages")).stdout).toContain("  notes  @eve/notes 1.2.0  may files net, does nothing of it\n");
  },

  "rights: a package that needed nothing does not get more in silence": async (bench) => {
    const { registry } = bench;
    registry.add("@ann/colors");
    registry.add("@ann/shelf", { deps: { "@ann/colors": "^1.0.0" }, code: "use pkg/colors\nfn:pub name -> str\n\tret colors.name\n" });
    bench.project("", []);
    for (const name of ["colors", "shelf"]) expect(await told(bench, `add @ann/${name}`)).toMatchObject({ exit: 0, stderr: "" });
    expect(bench.read("app/project.synx")).toEndWith('allow\n  colors "none"\n  shelf "none"\n');
    bench.put("app/main.synd", "use pkg/shelf\nmain\n\tprint shelf.name\n");
    const written = bench.read("app/project.synx");
    // One project has the answers, and the other has never been asked.
    bench.put("old/project.synx", written.replace(/allow\n[^]*/, ""));
    bench.put("old/synd.lock.synx", bench.read("app/synd.lock.synx"));
    bench.put("old/main.synd", bench.read("app/main.synd"));
    registry.add("@ann/colors", { version: "1.1.0", code: reader });
    const lines = "project.synx does not say that the packages may do this:\n  colors:\n    files     reads and writes files (src/lib.synd:4)\n  shelf:\n    files     reads and writes files (@ann/colors: src/lib.synd:4)\n";
    for (const cwd of ["app", "old"]) {
      const before = bench.tree(cwd);
      expect(await told(bench, "update", { cwd })).toMatchObject({ exit: 1, stdout: "", stderr: `synd: ${lines}  if they may, run this and then synd update:\n    synd allow colors files\n    synd allow shelf files\n` });
      expect(bench.tree(cwd)).toEqual(before);
    }
    // Who changes the versions past the question is stopped by the build.
    bench.put("app/project.synx", written.replace("colors ^1.0.0", "colors ^1.1.0"));
    expect((await bench.synd("install")).exit).toBe(0);
    const run = await bench.synd("check");
    expect(run.exit).toBe(1);
    expect(run.stderr).toContain("error[E9001]: the package `shelf` reads and writes files through `@ann/colors`, and project.synx does not say that it may; to allow it: synd allow shelf files\n");
    bench.canAnswer = true;
    expect(await told(bench, "update", { cwd: "old", input: "y\n" })).toMatchObject({ exit: 0, stdout: "~ @ann/colors 1.0.0 -> 1.1.0\n" });
    expect(bench.read("old/project.synx")).toEndWith('allow\n  colors "files"\n  shelf "files"\n');
    // Nothing has changed, and a project without answers does not build: the question is the same.
    bench.canAnswer = false;
    bench.put("old/project.synx", written.replace(/allow\n[^]*/, ""));
    expect(await told(bench, "update", { cwd: "old" })).toMatchObject({ exit: 1, stdout: "", stderr: `synd: ${lines}  if they may, run this and then synd update:\n    synd allow colors files\n    synd allow shelf files\n` });
  },

  "rights: a package with a mistake is not taken in silence": async (bench) => {
    const { registry } = bench;
    const broken = "fn:pub name -> str\n\tret 1\n";
    const unclear = (name: string): string => `it is not clear what ${name} does, its code has a mistake: `;
    registry.add("@ann/colors");
    registry.add("@ann/colors", { version: "1.1.0", code: broken });
    registry.add("@ann/shelf", { deps: { "@ann/colors": "^1.0.0" }, code: "use pkg/colors\nfn:pub name -> str\n\tret colors.name\n" });
    registry.add("@eve/notes", { code: broken, files: { "src/disk.synd": reader } });
    bench.project("", []);
    const empty = bench.tree("app");
    // What its other modules do is shown together with the mistake.
    const seen = "notes wants to do this:\n  files     reads and writes files (src/disk.synd:4)\n";
    for (const line of ["add @eve/notes", "add @eve/notes --allow net"]) {
      const run = await told(bench, line);
      expect(run).toMatchObject({ exit: 1, stdout: "" });
      expect(run.stderr).toStartWith(`synd: ${seen}  ${unclear("notes")}`);
      expect(run.stderr).toContain("src/lib.synd:2:6: error[E2101]");
      expect(run.stderr).toEndWith("  to take it all the same, add --allow files\n");
    }
    expect((await told(bench, "add @ann/colors")).stderr).toEndWith("  to take it all the same, add --allow none\n");
    expect(bench.tree("app")).toEqual(empty);
    const taken = await told(bench, "add @eve/notes --allow files,net");
    expect(taken.exit).toBe(0);
    expect(taken.stderr).toStartWith(`synd: ${unclear("notes")}`);
    expect(bench.read("app/project.synx")).toEndWith('allow\n  notes "files net"\n');
    expect((await bench.synd("packages")).stdout).toContain("  notes  @eve/notes 1.0.0  cannot be checked: its code has a mistake, and the rest of it does files\n");
    bench.canAnswer = true;
    expect(await told(bench, "add @ann/colors --as paint", { input: "n\n" })).toMatchObject({ exit: 1, stderr: expect.stringMatching(/^it is not clear what paint does[^]*\nallow it\? y or n:\nsynd: nothing has been changed\n$/) });
    // An update, whether the project has the answers or has never been asked, and through another package as well.
    bench.canAnswer = false;
    const start = 'deps\n  colors "@ann/colors ^1.0.0"\n  shelf "@ann/shelf ^1.0.0"\n';
    for (const cwd of ["asked", "old"]) {
      bench.canAnswer = false;
      bench.put(`${cwd}/main.synd`, "main\n\tprint 1\n");
      bench.put(`${cwd}/project.synx`, `${head()}${start.replaceAll("^1.0.0", "1.0.0").replace("shelf 1.0.0", "shelf ^1.0.0")}`);
      const first = registry.packages.get("@ann/colors") ?? [];
      registry.packages.set("@ann/colors", first.slice(0, 1));
      expect((await bench.synd("install", { cwd })).exit).toBe(0);
      bench.put(`${cwd}/project.synx`, `${head()}${start}${cwd === "asked" ? 'allow\n  colors "none"\n  shelf "none"\n' : ""}`);
      registry.packages.set("@ann/colors", first);
      const before = bench.tree(cwd);
      const run = await told(bench, "update", { cwd });
      expect(run).toMatchObject({ exit: 1, stdout: "" });
      expect(run.stderr).toStartWith(`synd: ${unclear("colors")}`);
      expect(run.stderr).toContain(`\n  ${unclear("shelf")}`);
      expect(run.stderr).toEndWith("  to take it all the same, run synd update in a terminal and answer y\n");
      expect(bench.tree(cwd)).toEqual(before);
      bench.canAnswer = true;
      expect((await told(bench, "update", { cwd, input: "n\n" })).exit).toBe(1);
      expect(bench.tree(cwd)).toEqual(before);
      expect(await told(bench, "update", { cwd, input: "y\n" })).toMatchObject({ exit: 0, stdout: "~ @ann/colors 1.0.0 -> 1.1.0\n" });
      expect(bench.read(`${cwd}/project.synx`)).toEndWith('allow\n  colors "none"\n  shelf "none"\n');
      // One that has not changed stands in nobody's way.
      bench.canAnswer = false;
      expect(await told(bench, "update", { cwd })).toMatchObject({ exit: 0, stdout: "nothing to update: deps allows no newer version\n", stderr: "" });
    }
    bench.put("old/project.synx", `${head()}${start}`);
    const asked = await told(bench, "allow", { cwd: "old" });
    expect(asked).toMatchObject({ exit: 1, stdout: "" });
    expect(asked.stderr).toStartWith(`synd: ${unclear("colors")}`);
    expect(asked.stderr).toEndWith("synd: nothing has been changed\n");
    expect(bench.read("old/project.synx")).toBe(`${head()}${start}`);
  },

  "rights: every module of a package is looked at": async (bench) => {
    const { registry } = bench;
    const files = {
      "src/disk.synd": reader,
      "src/far/web.synd": 'use std/net\n\nfn:pub tell url(str) -> bool\n\tgot(result<net.Response, Error>) net.get:safe url\n\tret got.is_ok\n',
      // No program can use these three.
      "examples/show.synd": 'main\n\tprint ((env "HOME") or "")\n',
      "src/broken.synd": "use std/proc\nfn:pub go\n\tdrop (proc.shell:safe 1)\n",
      "src/torn.synd": "fn (",
    };
    registry.add("@eve/notes", { code: 'fn:pub name -> str\n\tret "notes"\n', files });
    bench.project("", []);
    const lines = "notes wants to do this:\n  files     reads and writes files (src/disk.synd:4)\n  net       uses the network (src/far/web.synd:4)\n";
    expect(await told(bench, "add @eve/notes")).toMatchObject({ exit: 1, stdout: "", stderr: `synd: ${lines}  if it may, add --allow files,net\n` });
    beside(bench, "geo", 'fn:pub name -> str\n\tret "geo"\n', { "src/disk.synd": reader });
    bench.put("app/project.synx", `${head()}deps\n  geo "path:../geo"\n`);
    expect((await bench.synd("packages")).stdout).toContain("  geo  path:../geo  does files, which is not allowed: synd allow geo files\n");
    // The build names only what the program takes.
    bench.put("app/main.synd", "use pkg/geo\nmain\n\tprint geo.name\n");
    expect(await told(bench, "check")).toMatchObject({ exit: 0, stderr: "" });
    bench.put("app/main.synd", "use pkg/geo/src/disk\nmain\n\tprint disk.name\n");
    expect((await told(bench, "check")).stderr).toStartWith("<root>/geo/src/disk.synd:4:7: error[E9001]: the package `geo` reads and writes files, and project.synx does not say that it may;");
  },

  "rights: a file of a package is its code whoever opens it": async (bench) => {
    beside(bench, "geo", "use src/disk\n\nfn:pub name -> str\n\tret disk.name\n", { "src/disk.synd": reader });
    bench.put("app/main.synd", "use ../geo/src/disk\nuse pkg/geo\nmain\n\tprint geo.name\n\tprint disk.name\n");
    bench.put("app/project.synx", `${head()}deps\n  geo "path:../geo"\nallow\n  geo "none"\n`);
    expect((await bench.synd("check")).stderr).toStartWith("<root>/geo/src/disk.synd:4:7: error[E9001]: the package `geo` reads and writes files,");
    // An example that lies inside the package is a project of its own, and what it does is not the doing of the package.
    beside(bench, "plain", 'fn:pub name -> str\n\tret "plain"\n');
    bench.put("plain/example/project.synx", `${head()}deps\n  plain "path:.."\nallow\n  plain "none"\n`);
    bench.put("plain/example/main.synd", "use pkg/plain\nuse inner/disk\nmain\n\tprint plain.name\n\tprint disk.name\n");
    bench.put("plain/example/inner/disk.synd", reader);
    expect(await told(bench, "run", { cwd: "plain/example" })).toMatchObject({ exit: 0, stdout: "plain\nread nothing\n", stderr: "" });
    expect((await bench.synd("packages", { cwd: "plain/example" })).stdout).toContain("  plain  path:..  does nothing that needs a right\n");
    // The files of the package stay its own there, whoever is the first to open them and in which letters.
    beside(bench, "plain", "use src/disk\n\nfn:pub name -> str\n\tret disk.name\n", { "src/disk.synd": reader });
    for (const path of ["..", process.platform === "win32" ? "../../PLAIN" : "../../plain"]) {
      bench.put("plain/example/project.synx", `${head()}deps\n  plain "path:${path}"\nallow\n  plain "none"\n`);
      bench.put("plain/example/main.synd", `use ../src/disk\nuse pkg/plain\nmain\n\tprint plain.name\n\tprint disk.name\n`);
      expect((await bench.synd("check", { cwd: "plain/example" })).stderr).toStartWith("<root>/plain/src/disk.synd:4:7: error[E9001]: the package `plain` reads and writes files,");
    }
    // A package may even call a file of the project around it.
    beside(bench, "plain", "use example/inner/disk\n\nfn:pub name -> str\n\tret disk.name\n");
    bench.put("plain/example/project.synx", `${head()}deps\n  plain "path:.."\nallow\n  plain "none"\n`);
    bench.put("plain/example/main.synd", "use inner/disk\nuse pkg/plain\nmain\n\tprint plain.name\n\tprint disk.name\n");
    expect((await bench.synd("check", { cwd: "plain/example" })).stderr).toContain("error[E9001]: the package `plain` reads and writes files, and project.synx does not say that it may; to allow it: synd allow plain files\n");
  },

  "rights: the tests of a package on the disk run, so they count": async (bench) => {
    const code = 'fn:pub name -> str\n\tret "geo"\n\ntest "leaves a file"\n\twrite_file:safe "left.txt" "x" or unit\n\tassert name == "geo"\n';
    beside(bench, "geo", code);
    bench.registry.add("@eve/notes", { code });
    bench.put("app/main.synd", 'use pkg/geo\nuse pkg/notes\nmain\n\tprint geo.name notes.name\n\ntest "own"\n\tassert true\n');
    bench.put("app/project.synx", `${head()}deps\n  geo "path:../geo"\n  notes "@eve/notes ^1.0.0"\nallow\n  geo "none"\n  notes "none"\n`);
    expect((await bench.synd("install")).exit).toBe(0);
    const run = await bench.synd("test");
    expect(run.exit).toBe(1);
    expect(run.stderr).toStartWith("<root>/geo/src/lib.synd:5:2: error[E9001]: the package `geo` reads and writes files, and project.synx does not say that it may; to allow it: synd allow geo files\n");
    expect(bench.has("app/left.txt")).toBe(false);
    // A program does not have them in it, and nobody runs those of a package of the registry.
    expect(await told(bench, "run")).toMatchObject({ exit: 0, stdout: "geo geo\n", stderr: "" });
    expect((await bench.synd("packages")).stdout).toStartWith(
      "the packages of this project:\n  geo    path:../geo       does files, which is not allowed: synd allow geo files\n  notes  @eve/notes 1.0.0  does nothing that needs a right\n",
    );
    expect((await bench.synd("allow geo files")).exit).toBe(0);
    const again = await bench.synd("test");
    // No two runs take the same time.
    again.stdout = again.stdout.replace(/ \(\d+ ms\)/g, "");
    expect(again.stdout).toBe("ok   leaves a file\nok   own\n\npassed: 2, failed: 0\n");
    expect(bench.has("app/left.txt")).toBe(true);
  },

  "rights: what is not allowed is not built, whatever the language of the project": async (bench) => {
    beside(bench, "geo", "!unsafe\nuse std/proc\nuse src/inner\n\nfn:pub name -> str\n\tdrop (proc.run:safe \"ls\" [])\n\tret inner.deep\n", {
      "src/inner.synd": 'extern "c"\n\tfn strlen text(ptr<u8>) -> int\n\nfn:pub deep -> str\n\tret (env "GEO_HOME") or "geo"\n'.replace("extern", "!unsafe\nextern"),
    });
    bench.put("app/main.synd", "use pkg/geo\nmain\n\tprint geo.name\n");
    const project = (language: string, allow: string): void => bench.put("app/project.synx", `${head(language)}deps\n  geo "path:../geo"\n${allow}`);
    const command = "synd allow geo programs env native";
    const wrong = [
      ["geo/src/inner.synd:1:1", "calls C or works with raw memory"],
      ["geo/src/inner.synd:6:7", "reads environment variables"],
    ];
    const lines = (all: string[][]): string[] => all.map(([place, deed]) => `<root>/${place}: error[E9001]: the package \`geo\` ${deed}, and project.synx does not say that it may; to allow it: ${command}`);
    const errorsOf = (text: string): string[] => text.split("\n").filter((line) => line.includes("[E9001]")).sort();
    project("3.1", 'allow\n  geo "programs"\n');
    for (const line of ["check", "run", "build", "test"]) {
      const run = await bench.synd(line);
      expect(run.exit).toBe(1);
      expect(errorsOf(run.stderr)).toEqual(lines(wrong));
    }
    const programs = ["geo/src/lib.synd:6:8", "starts other programs"];
    project("3.1", 'allow\n  geo "none"\n');
    expect(errorsOf((await bench.synd("check")).stderr)).toEqual(lines([...wrong, programs]));
    for (const language of ["", "1.0", "3.1", ...(strict ? ["3.2"] : [])]) {
      project(language, "");
      const run = await bench.synd("check");
      expect(run.exit).toBe(1);
      expect(errorsOf(run.stderr)).toEqual(lines([...wrong, programs]));
    }
    // The command from the message is the cure.
    expect(await told(bench, command.slice("synd ".length))).toMatchObject({ exit: 0, stdout: "geo may now: programs env native\n" });
    expect(await told(bench, "check")).toMatchObject({ exit: 0, stderr: "" });
  },

  "rights: allow asks about everything or writes what it is told": async (bench) => {
    bench.registry.add("@eve/notes", { code: reader });
    beside(bench, "geo", 'fn:pub name -> str\n\tret (env "GEO_HOME") or "geo"\n');
    beside(bench, "plain", 'fn:pub name -> str\n\tret "plain"\n');
    beside(bench, "broken", "fn:pub name -> str\n\tret 1\n");
    bench.put("app/main.synd", "use pkg/geo\nuse pkg/notes\nmain\n\tprint geo.name\n\tprint notes.name\n");
    bench.put("app/project.synx", `${head()}deps\n  geo "path:../geo"\n  plain "path:../plain"\n  notes "@eve/notes ^1.0.0"\n# the end`);
    expect((await bench.synd("install")).exit).toBe(0);
    const lines = "project.synx does not say that the packages may do this:\n  geo:\n    env       reads environment variables (src/lib.synd:2)\n  notes:\n    files     reads and writes files (src/lib.synd:4)\n";
    expect(await told(bench, "allow")).toMatchObject({ exit: 1, stdout: "", stderr: `synd: ${lines}  if they may, run this:\n    synd allow geo env\n    synd allow notes files\n` });
    expect((await bench.synd("packages")).stdout).toStartWith(
      "the packages of this project:\n  geo    path:../geo       does env, which is not allowed: synd allow geo env\n  plain  path:../plain     does nothing that needs a right\n  notes  @eve/notes 1.0.0  does files, which is not allowed: synd allow notes files\n",
    );
    bench.canAnswer = true;
    expect(await told(bench, "allow", { input: "Y\n" })).toEqual({ exit: 0, stdout: "written down in project.synx\n", stderr: `${lines}allow it? y or n:\n` });
    expect(bench.read("app/project.synx")).toEndWith('  notes "@eve/notes ^1.0.0"\nallow\n  geo "env"\n  notes "files"\n  plain "none"\n# the end');
    expect(await told(bench, "allow")).toMatchObject({ exit: 0, stdout: "nothing to allow: no package does more than project.synx says\n" });
    // By its name in the registry, in any order, with commas; less than it does is an answer too.
    expect((await bench.synd("allow @eve/notes net,files native")).stdout).toBe("notes may now: files net native\n");
    expect((await bench.synd("allow geo none")).stdout).toBe("geo may now: none\n");
    expect(bench.read("app/project.synx")).toEndWith('allow\n  geo "none"\n  notes "files net native"\n  plain "none"\n# the end');
    expect((await bench.synd("check")).stderr).toContain("the package `geo` reads environment variables, and project.synx does not say that it may; to allow it: synd allow geo env\n");
    expect((await bench.synd("packages")).stdout).toContain("  notes  @eve/notes 1.0.0  may files net native, does only files\n");
    for (const [line, message] of [
      ["allow maps files", "synd: deps has no maps; it has geo, plain, notes\n"],
      ["allow geo file", "synd: there is no right `file`; there are: files, net, programs, env, native, or none alone; did you mean `files`?\n"],
      ["allow geo none net", "synd: there is no right `none`; there are: files, net, programs, env, native, or none alone"],
    ] as const) {
      expect((await bench.synd(line)).stderr).toStartWith(message);
    }
    // A package with a mistake hides no other one.
    bench.put("app/project.synx", `${head()}deps\n  broken "path:../broken"\n  geo "path:../geo"\n`);
    expect(await told(bench, "allow", { input: "y\n" })).toMatchObject({ exit: 0, stderr: expect.stringContaining("synd: it is not clear what broken does, its code has a mistake: <root>/broken/src/lib.synd:2:6: error[E2101]") });
    expect(bench.read("app/project.synx")).toEndWith('allow\n  geo "env"\n');
    expect((await bench.synd("packages")).stdout).toContain("  broken  path:../broken  cannot be checked: its code has a mistake\n  geo     path:../geo     may env\n");
  },

  "rights: every way to the system is seen": async (bench) => {
    beside(bench, "wire", "use std/net\n\nfn:pub harmless -> int\n\tret 1\n\nfn:pub ask url(str) -> bool\n\tgot(result<net.Response, Error>) net.get:safe url\n\tret got.is_ok\n\ntrait:pub Talks\n\tfn talk self:ref -> bool\n\nstruct:pub Line\n\turl(str)\n");
    const ways: [name: string, state: string, code: string][] = [
      ["call", "files", 'fn:pub go\n\twrite_file:safe "a" "b" or unit\n'],
      ["method", "files", 'use std/fs\n\nstruct:pub Box\n\tpath(str)\n\nimpl Drop for Box\n\tfn drop self:mut\n\t\tfs.remove:safe self.path or unit\n'],
      ["contract", "files", "use std/fs\n\ntrait:pub Ends\n\tfn end self:ref\n\t\tfs.remove:safe \"a\" or unit\n"],
      ["value", "files", "use std/fs\n\nfn:pub go paths(list<str>)\n\tall paths map fs.size:safe\n\tprint all.len\n".replace("fs.size:safe", "(fn path(ref str) => fs.size:safe path or 0)")],
      ["field", "files", "use std/fs\n\nstruct:pub Box\n\twork(func<ref str, result<unit, Error>>) (fn path(ref str) => fs.remove:safe path)\n"],
      ["param", "files", "use std/fs\n\nfn:pub go work(func<ref str, result<unit, Error>>) (fn path(ref str) => fs.remove:safe path)\n\tprint (work \"a\").is_ok\n"],
      ["task_", "programs", 'use std/proc\n\nfn:pub go\n\ttask\n\t\tdrop (proc.shell:safe "ls")\n'],
      ["load", "files env", 'struct:synx Settings\n\tport(int)\n\nfn:pub:safe go -> int\n\tall Settings:load:pass "a.synx"\n\tret all.port\n'],
      ["save", "files", 'struct:json Settings\n\tport(int)\n\nfn:pub:safe go\n\tall Settings 1\n\tsave:pass "a.json" all\n'],
      ["serve", "files net", 'use std/net\n\nfn:pub go\n\tserver 8080\n\t\tstatic "/a" "public"\n'],
      ["log_", "files", 'fn:pub go\n\tlog.to_file:safe "a.log" or unit\n\tlog.info "x"\n'],
      ["memory", "native", "!unsafe\n\nfn:pub go -> int\n\tret 1\n"],
      ["inside", "net", 'use pkg/wire\n\nfn:pub go\n\tprint (wire.ask "x")\n'],
      ["none_", "", 'use pkg/wire\nuse std/fs\nuse std/net\nuse std/io\n\nfn:pub go\n\tprint wire.harmless\n\tprint (fs.join ["a", "b"])\n\tprint (net.url_encode "a b")\n\tio.write "x"\n\tlog.info "x"\n\tprint (input "name? ")\n'],
    ];
    const tails = ways.map(([name, , code]) => {
      beside(bench, name, code);
      if (code.includes("pkg/wire")) bench.put(`${name}/project.synx`, `project\n  name "${name}"\n  entry "src/lib.synd"\ndeps\n  wire "path:../wire"\n`);
      return `  ${name} "path:../${name}"\n`;
    });
    bench.put("app/main.synd", `${ways.map(([name]) => `use pkg/${name}\n`).join("")}main\n\tprint 1\n`);
    bench.put("app/project.synx", `${head()}deps\n${tails.join("")}`);
    const rows = (await bench.synd("packages")).stdout.split("\n").slice(1, 1 + ways.length);
    expect(rows.map((row) => row.trim().split(/ {2,}/))).toEqual(
      ways.map(([name, rights]) => [name, `path:../${name}`, rights === "" ? "does nothing that needs a right" : `does ${rights}, which is not allowed: synd allow ${name} ${rights}`]),
    );
    // A package answers for the ones that it uses.
    bench.put("app/project.synx", `${head()}deps\n${tails.join("")}allow\n${ways.map(([name, rights]) => `  ${name} "${name === "inside" ? "none" : rights || "none"}"\n`).join("")}`);
    const run = await bench.synd("check");
    expect(run.stderr.split("\n").filter((line) => line.includes("error["))).toEqual([
      "<root>/wire/src/lib.synd:7:35: error[E9001]: the package `inside` uses the network through `wire`, and project.synx does not say that it may; to allow it: synd allow inside net",
    ]);
  },

  "rights: the section allow of project.synx": async (bench) => {
    beside(bench, "geo", 'fn:pub name -> str\n\tret (env "GEO_HOME") or "geo"\n');
    bench.put("app/main.synd", "use pkg/geo\nmain\n\tprint geo.name\n");
    const start = `${head()}deps\n  geo "path:../geo"\n`;
    for (const [allow, message] of [
      ['  maps "files"', "synd: project.synx: allow.maps: there is no maps in deps\n"],
      ['  geo "files disk"', "synd: project.synx: allow.geo: there is no right disk; there are: files, net, programs, env, native, or none alone\n"],
      ['  geo ""', "synd: project.synx: allow.geo: write what it may do; there are: files, net, programs, env, native, or none alone\n"],
      ["  geo\n    - files", "synd: project.synx: allow.geo is a string\n"],
    ]) {
      bench.put("app/project.synx", `${start}allow\n${allow}\n`);
      expect(await told(bench, "check")).toMatchObject({ exit: 1, stdout: "", stderr: message });
    }
    // The rest of the file stays as it is, and Windows lines stay those of Windows.
    for (const [before, after] of [
      [`${start}build\n  optimize "release"\n`, `${start}allow\n  geo "env"\nbuild\n  optimize "release"\n`],
      [`# mine\nallow\n\n  geo "net"  # why not\n${start}`, `# mine\nallow\n\n  geo "env"  # why not\n${start}`],
      [start.replaceAll("\n", "\r\n"), `${start}allow\n  geo "env"\n`.replaceAll("\n", "\r\n")],
      [start.trimEnd(), `${start}allow\n  geo "env"`],
      [`${start}allow\n  # nothing yet\n`, `${start}allow\n  geo "env"\n  # nothing yet\n`],
    ]) {
      bench.put("app/project.synx", before ?? "");
      expect((await bench.synd("allow geo env")).stdout).toBe("geo may now: env\n");
      expect(bench.read("app/project.synx")).toBe(after ?? "");
      expect(await told(bench, "check")).toMatchObject({ exit: 0, stderr: "" });
    }
  },

  "rights: a published package does not carry the answers of its author": async (bench) => {
    const { registry } = bench;
    registry.add("@eve/notes", { code: reader });
    bench.put("app/project.synx", `project\n  name "@ann/book"\n  version "1.0.0"\n  language "3.1"\n  entry "main.synd"\nallow\n  # asked in May\n  notes "files"\n\ndeps\n  notes "@eve/notes ^1.0.0"\n`);
    bench.put("app/main.synd", "use pkg/notes\nfn:pub name -> str\n\tret notes.name\n");
    bench.put("app/README.md", "# book\n");
    expect((await bench.synd("install")).exit).toBe(0);
    expect((await bench.synd("login", { input: `${goodToken}\n` })).exit).toBe(0);
    const run = await bench.synd("publish");
    expect(run.exit).toBe(0);
    const sent = registry.packages.get("@ann/book")?.[0];
    // Two compilers may pack the same files differently.
    run.stdout = run.stdout.replace(sent?.integrity ?? "", "<integrity>");
    const text = gunzipSync(sent?.archive ?? new Uint8Array()).toString("latin1");
    expect(text).toContain('  entry "main.synd"\n\ndeps\n  notes "@eve/notes ^1.0.0"\n');
    expect(text).not.toContain("asked in May");
    // Who takes it answers for both.
    registry.add("@ann/shelf", { deps: { "@eve/notes": "^1.0.0" }, code: "use pkg/notes\nfn:pub name -> str\n\tret notes.name\n" });
    bench.put("shop/project.synx", 'project\n  name "shop"\n  entry "main.synd"\n');
    bench.put("shop/main.synd", "main\n\tprint 1\n");
    expect(await told(bench, "add @ann/shelf", { cwd: "shop" })).toMatchObject({ exit: 1, stderr: "synd: shelf wants to do this:\n  files     reads and writes files (@eve/notes: src/lib.synd:4)\n  if it may, add --allow files\n" });
  },
};
