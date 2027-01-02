// What the commands of packages do, told once for both compilers: test/registry.test.ts runs it with the one that
// `test/synd.ts` names, test/self-registry.test.ts with both and compares every file that they leave.
import { expect } from "bun:test";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { showSize } from "../compiler/src/packages/shelf.ts";
import { packTar } from "../compiler/src/packages/tar.ts";
import { archiveOf, asFiles, FakeRegistry, goodToken, manifestOf, type Release } from "./fake-registry.ts";
import { ownVersion } from "../compiler/src/packages/version.ts";
import { rightsCases } from "./rights-cases.ts";

export type Run = { args: string; exit: number; stdout: string; stderr: string };

// A project, a home folder and a registry of its own for every case.
export class Bench {
  // The folder for temporary files is behind a link on a Mac, and synd says where a file really is.
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "synd-registry-")));
  readonly registry = new FakeRegistry();
  readonly runs: Run[] = [];
  home = "home";
  // Without `SYND_HOME`: the folders that the system would name are those of the bench.
  isUsualHome = false;
  // Whether synd may ask, as in a terminal.
  canAnswer = false;
  address = this.registry.address;

  constructor(private readonly command: string[]) {}

  put(path: string, text: string): void {
    mkdirSync(dirname(join(this.root, path)), { recursive: true });
    writeFileSync(join(this.root, path), text);
  }

  read(path: string): string {
    return readFileSync(join(this.root, path), "utf8");
  }

  has(path: string): boolean {
    return existsSync(join(this.root, path));
  }

  // `app/` with a program that prints what the packages say.
  project(deps: string, uses: string[] = [], folder = "app"): void {
    this.put(`${folder}/project.synx`, `# mine\nproject\n  name "app"  # the program\n  entry "main.synd"\n${deps}`);
    const names = uses.map((use) => use.replace(/^.* as /, "").replace(/^.*\//, ""));
    this.put(`${folder}/main.synd`, `${uses.map((use) => `use ${use}\n`).join("")}main\n${names.map((name) => `\tprint ${name}.name\n`).join("") || "\tprint 1\n"}`);
  }

  async synd(line: string, { input = "", cwd = "app" }: { input?: string; cwd?: string } = {}): Promise<Run> {
    const args = line.split(" ");
    const env = this.environment();
    const child = Bun.spawn([...this.command, ...args], { cwd: join(this.root, cwd), env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const run = { args: line, exit, stdout: this.plain(stdout), stderr: this.plain(stderr) };
    // Whatever a package or a registry has written, nothing but the end of a line may reach the terminal.
    expect(run.stdout + run.stderr).not.toMatch(/[\0-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);
    this.runs.push(run);
    return run;
  }

  private environment(): Record<string, string | undefined> {
    const user = join(this.root, "user");
    const own: Record<string, string> = this.isUsualHome
      ? // Bun, which runs the first compiler, would keep its cache in these folders too.
        { USERPROFILE: user, HOME: user, LOCALAPPDATA: join(this.root, "local"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }
      : { SYND_HOME: join(this.root, this.home) };
    // Windows takes no notice of the case of a name, so the old value must not stay beside the new one.
    const replaced = new Set(["SYND_HOME", ...Object.keys(own)]);
    const kept = Object.entries(process.env).filter(([name]) => !replaced.has(name.toUpperCase()));
    return { ...Object.fromEntries(kept), ...own, SYND_REGISTRY: this.address, SYNDROM_ASK: this.canAnswer ? "1" : "" };
  }

  // The same words for every run: ports, folders and what gzip makes are different each time.
  private plain(text: string): string {
    return text
      .replaceAll(this.root.replaceAll("\\", "/"), "<root>")
      .replaceAll(this.root, "<root>")
      .replaceAll(this.registry.address, "<registry>")
      .replaceAll(this.registry.bucketAddress, "<bucket>")
      .replace(/\d+ packed/g, "N packed")
      .replaceAll("\r\n", "\n");
  }

  // Every file under the folder, with its text, but for the compiled parts that a build has kept and what a check remembers:
  // only the compiler in `self/` does.
  tree(folder = "."): Record<string, string> {
    const all: Record<string, string> = {};
    const visit = (dir: string): void => {
      for (const name of readdirSync(join(this.root, dir)).sort()) {
        const path = `${dir}/${name}`;
        if (/^\.\/(home|other|user\/\.synd)\/(objects|checks)$/.test(path)) continue;
        if (statSync(join(this.root, path)).isDirectory()) visit(path);
        else {
          const text = this.plain(readFileSync(join(this.root, path), "latin1"));
          // Commands that run together add their projects in any order.
          all[path] = name === "projects" ? text.split("\n").sort().join("\n") : text;
        }
      }
    };
    visit(folder);
    return all;
  }

  async end(): Promise<void> {
    await this.registry.stop();
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const deps = (...lines: string[]): string => `deps\n${lines.map((line) => `  ${line}\n`).join("")}`;

async function refused(bench: Bench, line: string, message: string, input = ""): Promise<void> {
  const run = await bench.synd(line, { input });
  expect(run.stderr).toContain(message);
  expect(run.exit).toBe(1);
}

const usualPackages = process.platform === "win32" ? "local/APERTURESyndicate/Syndrom Packages" : "user/.synd/packages";

function bytesIn(folder: string): number {
  return readdirSync(folder).reduce((sum, name) => {
    const found = lstatSync(join(folder, name));
    return sum + (found.isDirectory() ? bytesIn(join(folder, name)) : found.isFile() ? found.size : 0);
  }, 0);
}

// A good archive in which the head of the last file is written anew.
function forge(files: Record<string, string>, change: (head: Buffer) => void): Buffer {
  const tar = packTar(asFiles({ ...files, "evil-name-that-is-long": "x" }));
  const at = tar.lastIndexOf("evil-name-that-is-long");
  const head = tar.subarray(at, at + 512);
  change(head);
  head.fill(32, 148, 156);
  head.write(`${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return gzipSync(tar);
}

const named = (text: string) => (head: Buffer) => void head.fill(0, 0, 100).write(text, 0, "utf8");

export const cases: Record<string, (bench: Bench) => Promise<void>> = {
  ...rightsCases,

  "add: a package with one of its own, and a build without the network": async (bench) => {
    const { registry } = bench;
    registry.add("@syndrom/text-width");
    registry.add("@syndrom/text-width", { version: "1.0.2" });
    registry.add("@ann/colors", { version: "0.9.0" });
    registry.add("@ann/colors", { version: "1.2.0", deps: { "@syndrom/text-width": "^1.0.0" }, code: 'use pkg/text_width\n\nfn:pub name -> str\n\tret "colors over {text_width.name}"\n' });
    registry.add("@ann/colors", { version: "2.0.0-beta.1" });
    bench.project("", ["pkg/colors"]);
    expect(await bench.synd("add @ann/colors")).toMatchObject({
      exit: 0,
      stdout: "+ @ann/colors 1.2.0\n+ @syndrom/text-width 1.0.2\nadded @ann/colors ^1.2.0: use pkg/colors\n",
      stderr: "downloading @ann/colors 1.2.0\ndownloading @syndrom/text-width 1.0.2\n",
    });
    expect(bench.read("app/project.synx")).toBe('# mine\nproject\n  name "app"  # the program\n  entry "main.synd"\ndeps\n  colors "@ann/colors ^1.2.0"\nallow\n  colors "none"\n');
    const lock = bench.read("app/synd.lock.synx");
    const [colors, width] = [registry.packages.get("@ann/colors")?.[1], registry.packages.get("@syndrom/text-width")?.[1]];
    expect(lock).toContain(`  @ann/colors\n    name "@ann/colors"\n    version "1.2.0"\n    integrity "${colors?.integrity}"\n    sha256 "`);
    expect(lock).toContain(`  @syndrom/text-width\n    name "@syndrom/text-width"\n    version "1.0.2"\n    integrity "${width?.integrity}"\n    sha256 "`);
    expect(bench.has("home/packages/@ann/colors/1.2.0/src/lib.synd")).toBe(true);
    expect(readdirSync(join(bench.root, "home/tmp"))).toEqual([]);
    const asked = registry.seen.length;
    expect(await bench.synd("run")).toMatchObject({ exit: 0, stdout: "colors over @syndrom/text-width 1.0.2\n", stderr: "" });
    expect((await bench.synd("install")).stdout).toBe("2 packages are in place\n");
    expect((await bench.synd("test")).stdout).toBe("there are no tests\n");
    expect(registry.seen.length).toBe(asked);
    expect([...registry.seen, ...registry.seenByBucket].every(({ token }) => token === null)).toBe(true);
  },

  "add: an exact version, a newer one, another name, and what cannot be a name": async (bench) => {
    const { registry } = bench;
    for (const version of ["1.0.0", "1.1.0", "2.0.0"]) registry.add("@ann/text-width", { version });
    registry.add("@bob/text-width");
    registry.add("@bob/test");
    registry.add("@bob/3d");
    registry.add("@bob/old", { language: "0.3" });
    registry.add("@bob/exact", { language: "1.0.1" });
    registry.add("@bob/later", { language: "1.0" });
    registry.add("@bob/later", { version: "1.2.0", language: "3.999" });
    registry.add("@bob/gone").yanked = true;
    registry.add("@bob/raw", { version: "0.1.0-alpha" });
    bench.project("build\n  optimize debug\n# the end\n", ["pkg/text_width"]);
    // What asks for a later Syndrom is passed by, what asks for this one or an older one is taken.
    expect((await bench.synd("add @bob/exact")).stdout).toBe("+ @bob/exact 1.0.0\nadded @bob/exact ^1.0.0: use pkg/exact\n");
    expect((await bench.synd("add @bob/later")).stdout).toBe("+ @bob/later 1.0.0\nadded @bob/later ^1.0.0: use pkg/later\n");
    for (const name of ["exact", "later"]) expect((await bench.synd(`remove @bob/${name}`)).exit).toBe(0);
    expect((await bench.synd("add @ann/text-width@1.0.0")).stdout).toBe("+ @ann/text-width 1.0.0\nadded @ann/text-width 1.0.0: use pkg/text_width\n");
    expect((await bench.synd("run")).stdout).toBe("@ann/text-width 1.0.0\n");
    expect((await bench.synd("add @ann/text-width@^1.0.0")).stdout).toBe("added @ann/text-width ^1.0.0: use pkg/text_width\n");
    expect((await bench.synd("add @ann/text-width")).stdout).toBe("~ @ann/text-width 1.0.0 -> 2.0.0\nadded @ann/text-width ^2.0.0: use pkg/text_width\n");
    await refused(bench, "add @ann/text-width --as width", "@ann/text-width is in deps already, as text_width");
    await refused(bench, "add @bob/text-width", "deps has another text_width already: choose a name with --as");
    await refused(bench, "add @bob/test", '"test" is a word of the language: choose another one with --as');
    await refused(bench, "add @bob/3d", '"3d" cannot be a name in the code: letters, digits and _: choose another one with --as');
    await refused(bench, "add @bob/old", "@bob/old has no version that could be used");
    await refused(bench, "add @bob/gone", "@bob/gone has no version that could be used");
    await refused(bench, "add @bob/nothing", "there is no package @bob/nothing in the registry");
    await refused(bench, "add @ann/text-width@3.0.0", "no version of @ann/text-width suits everybody:\n  project.synx asks for 3.0.0\n  the registry has 2.0.0, 1.1.0, 1.0.0");
    expect((await bench.synd("add @bob/raw --as crude")).stdout).toContain("added @bob/raw ^0.1.0-alpha: use pkg/crude\n");
    expect(bench.read("app/project.synx")).toBe('# mine\nproject\n  name "app"  # the program\n  entry "main.synd"\nbuild\n  optimize debug\n# the end\ndeps\n  text_width "@ann/text-width ^2.0.0"\n  crude "@bob/raw ^0.1.0-alpha"\nallow\n  text_width "none"\n  crude "none"\n');
    for (const wrong of ["add", "add colors", "add @ann/colors@latest", "add @Ann/colors", "add @ann/colors@01.0.0", "add @a/b @c/d", "remove", "install all", "login secret-token"]) {
      const run = await bench.synd(wrong);
      expect(run.exit).toBe(2);
      expect(run.stderr).not.toContain("secret-token");
    }
  },

  "remove: the line, its comment and what nobody needs any more": async (bench) => {
    const { registry } = bench;
    registry.add("@syndrom/text-width");
    registry.add("@ann/colors", { deps: { "@syndrom/text-width": "^1.0.0" } });
    registry.add("@ann/table");
    bench.put("geo/project.synx", 'project\n  name "geo"\n  entry "geo.synd"\n');
    bench.put("geo/geo.synd", 'fn:pub name -> str\n\tret "geo"\n');
    bench.project(deps('colors "@ann/colors ^1.0.0" # bright', "# near", 'geo "path:../geo"', 'table "@ann/table 1.0.0"'), ["pkg/geo", "pkg/table"]);
    expect((await bench.synd("install")).stdout).toBe("+ @ann/colors 1.0.0\n+ @ann/table 1.0.0\n+ @syndrom/text-width 1.0.0\n3 packages are in place\n");
    expect((await bench.synd("remove @ann/colors")).stdout).toBe("- @ann/colors 1.0.0\n- @syndrom/text-width 1.0.0\nremoved colors from deps\n");
    expect(bench.read("app/project.synx")).toContain('deps\n  # near\n  geo "path:../geo"\n  table "@ann/table 1.0.0"\n');
    expect((await bench.synd("run")).stdout).toBe("geo\n@ann/table 1.0.0\n");
    await refused(bench, "remove colors", "deps has no colors; it has geo, table");
    expect((await bench.synd("remove geo")).stdout).toBe("removed geo from deps\n");
    expect((await bench.synd("remove table")).stdout).toBe("- @ann/table 1.0.0\nremoved table from deps\n");
    expect(bench.read("app/synd.lock.synx")).not.toContain("packages");
    expect((await bench.synd("install")).stdout).toBe("the project uses no packages of the registry\n");
  },

  "install: the lock decides, on another computer too": async (bench) => {
    const { registry } = bench;
    const old = registry.add("@ann/colors");
    bench.project(deps('colors "@ann/colors ^1.0.0"'), ["pkg/colors"]);
    await refused(bench, "run", "project.synx: deps.colors: @ann/colors is not in synd.lock.synx: run synd install");
    expect((await bench.synd("install")).exit).toBe(0);
    registry.add("@ann/colors", { version: "1.5.0" });
    old.yanked = true;
    bench.home = "other";
    // A build brings what is missing by itself, and what the lock names is given even when it is yanked.
    expect(await bench.synd("run")).toMatchObject({ exit: 0, stdout: "@ann/colors 1.0.0\n", stderr: "downloading @ann/colors 1.0.0\n" });
    expect((await bench.synd("install")).stdout).toBe("1 package is in place\n");
    expect((await bench.synd("lock")).stdout).toBe("synd.lock.synx\n".replace(/^/, "<root>/app/").replaceAll("/", process.platform === "win32" ? "\\" : "/"));
    expect(bench.read("app/synd.lock.synx")).toContain('version "1.0.0"');
    rmSync(join(bench.root, "app/synd.lock.synx"));
    expect((await bench.synd("install")).stdout).toContain("+ @ann/colors 1.5.0");
    bench.project(deps('colors "@ann/colors 1.0.0"'), ["pkg/colors"]);
    await refused(bench, "check", "deps.colors asks for @ann/colors 1.0.0, and synd.lock.synx has 1.5.0: run synd install");
    await refused(bench, "install", "no version of @ann/colors suits everybody:\n  project.synx asks for 1.0.0\n  the registry has 1.5.0, 1.0.0 (yanked)");
    bench.project("", []);
    await refused(bench, "check", "synd.lock.synx: nobody uses @ann/colors any more: run synd install");
  },

  "versions: one for the whole project, or who asks for what": async (bench) => {
    const { registry } = bench;
    for (const version of ["1.0.0", "1.1.0", "1.2.0", "2.0.0"]) registry.add("@z/core", { version });
    registry.add("@a/one", { deps: { "@z/core": "^1.1.0" } });
    registry.add("@a/two", { deps: { "@z/core": "1.1.0" } });
    registry.add("@a/two", { version: "1.1.0", deps: { "@z/core": "^2.0.0" } });
    registry.add("@a/three", { deps: { "@z/core": "^2.0.0" } });
    // The newest `two` wants another core than `one`, so an older one is taken.
    bench.project(deps('one "@a/one ^1.0.0"', 'two "@a/two ^1.0.0"', 'core "@z/core ^1.0.0"'), ["pkg/core"]);
    expect((await bench.synd("install")).stdout).toBe("+ @a/one 1.0.0\n+ @a/two 1.0.0\n+ @z/core 1.1.0\n3 packages are in place\n");
    expect((await bench.synd("run")).stdout).toBe("@z/core 1.1.0\n");
    const before = [bench.read("app/project.synx"), bench.read("app/synd.lock.synx")];
    await refused(bench, "add @a/three", "no version of @z/core suits everybody:\n  project.synx asks for ^1.0.0\n  @a/one 1.0.0 asks for ^1.1.0\n  @a/two 1.0.0 asks for 1.1.0\n  @a/three 1.0.0 asks for ^2.0.0\n");
    expect([bench.read("app/project.synx"), bench.read("app/synd.lock.synx")]).toEqual(before);
    registry.add("@c/x", { deps: { "@c/y": "^1.0.0" } });
    registry.add("@c/y", { deps: { "@c/x": "^1.0.0" } });
    await refused(bench, "add @c/x", "packages use each other in a circle: @c/x -> @c/y -> @c/x");
    registry.add("@d/zero", { version: "0.1.0" });
    registry.add("@d/zero", { version: "0.1.9" });
    registry.add("@d/zero", { version: "0.2.0" });
    expect((await bench.synd("add @d/zero@^0.1.0")).stdout).toContain("+ @d/zero 0.1.9\n");
  },

  "answers that are wrong: nothing is unpacked, nothing is written": async (bench) => {
    const { registry } = bench;
    const good = registry.add("@ann/colors");
    bench.project("", []);
    const before = bench.read("app/project.synx");
    const archivePath = "/api/packages/@ann/colors/1.0.0/download";
    const body = good.archive as Uint8Array<ArrayBuffer>;
    const spoilt = Buffer.from(body);
    spoilt[spoilt.length - 1] = (spoilt[spoilt.length - 1] ?? 0) ^ 1;
    const only = (path: string, answer: (url: URL) => Response) => (asked: string, url: URL) => (asked === path ? answer(url) : undefined);
    const away = (to: string) => only(archivePath, () => new Response(null, { status: 302, headers: { location: to } }));
    const infoPath = "/api/packages/@ann/colors";
    const tricks: [string, (path: string, url: URL) => Response | undefined][] = [
      ["@ann/colors 1.0.0: the archive is not the one that was promised and has not been unpacked", only(archivePath, () => new Response(spoilt))],
      ["the archive is not the one that was promised", only(archivePath, () => new Response("<html>"))],
      ["sends the request to an address that is not https://…", away("http://example.com/x")],
      ["sends the request to an address that is not https://…", away("https://user:pass@example.com/x")],
      ["sends the request to an address that is not https://…", away("file:///etc/passwd")],
      ["sends the request to an address that is not https://…", away("")],
      ["sends the request on and on", away(archivePath)],
      ["there is no @ann/colors 1.0.0 in the registry", only(archivePath, () => Response.json({ error: "no" }, { status: 404 }))],
      ["is larger than 5 MB", only(archivePath, () => new Response(new Uint8Array(6 * 1024 * 1024)))],
      ["too many requests to the registry: try again in 7 s", only(infoPath, () => Response.json({ error: "slow" }, { status: 429, headers: { "retry-after": "7" } }))],
      ["too many requests to the registry: try again later", only(archivePath, () => new Response("", { status: 429 }))],
      ["the registry answered 503: try again later", only(infoPath, () => new Response("down", { status: 503 }))],
      ["the registry refused: bad [31mname eman", only(infoPath, () => Response.json({ error: "bad\u001b[31mname\u202e\neman" }, { status: 400 }))],
      ["sends the request to an address that is not https://…", away(`${registry.bucketAddress}/\u00e9`)],
      ["answered with something that synd does not understand", only(infoPath, () => new Response("<html>"))],
      ["answered with something that synd does not understand", only(infoPath, () => Response.json({ name: "@ann/other", versions: [] }))],
      ["@ann/colors has no version that could be used", only(infoPath, () => Response.json({ name: "@ann/colors", versions: [{ version: "../../x", integrity: "sha256-1" }] }))],
    ];
    for (const [message, trick] of tricks) {
      registry.trick = trick;
      await refused(bench, "add @ann/colors", message);
    }
    registry.trick = () => undefined;
    registry.removed.add("@ann/colors");
    await refused(bench, "add @ann/colors", "@ann/colors was removed from the registry");
    expect(bench.read("app/project.synx")).toBe(before);
    expect(bench.has("app/synd.lock.synx")).toBe(false);
    expect(Object.keys(bench.tree("."))).toEqual(["./app/main.synd", "./app/project.synx"]);
  },

  "an answer that breaks off, a registry that is not there": async (bench) => {
    const { registry } = bench;
    const good = registry.add("@ann/colors");
    bench.project("", []);
    // Half of an archive, and then the connection is gone.
    const half = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        // A request that comes in after the end of the connection would make Windows drop what has been sent already.
        async data(socket, request) {
          if (!request.toString().endsWith("\r\n\r\n")) return;
          socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/gzip\r\ncontent-length: ${good.archive.length}\r\n\r\n`);
          socket.write(good.archive.slice(0, 100));
          await Bun.sleep(300);
          socket.end();
        },
      },
    });
    const port = half.port;
    registry.trick = (path) => (path.endsWith("/download") ? new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${port}/x` } }) : undefined);
    const run = await bench.synd("add @ann/colors");
    half.stop(true);
    expect(run.exit).toBe(1);
    expect(run.stderr.replace(/:\d+/g, "")).toBe("downloading @ann/colors 1.0.0\nsynd: the answer of http://127.0.0.1 broke off\n");
    bench.runs.pop();
    expect(bench.has("home/packages")).toBe(false);
    bench.address = "http://127.0.0.1:1";
    await refused(bench, "add @ann/colors", "cannot reach http://127.0.0.1:1: check the network");
    for (const wrong of ["http://example.com", "ftp://127.0.0.1", "https://ann:secret@example.com", "https://example.com/?a=1", "http://localhost.example.com", "nonsense"]) {
      bench.address = wrong;
      await refused(bench, "add @ann/colors", "SYND_REGISTRY is ");
    }
  },

  "archives that would write where they should not": async (bench) => {
    const { registry } = bench;
    bench.project("", []);
    const manifest = (name: string): Record<string, string> => ({ "project.synx": manifestOf(name, {}), "src/lib.synd": "fn:pub one -> int\n\tret 1\n" });
    const forged = (name: string, change: (head: Buffer) => void): Buffer => forge(manifest(name), change);
    const kinds = (kind: string) => (head: Buffer) => void head.write(kind, 156, "latin1");
    const many: Record<string, string> = {};
    for (let at = 0; at < 4100; at++) many[`f${at}`] = "";
    const archives: [string, (name: string) => Buffer][] = [
      ['tar: "../../evil.synd" leads out of the folder', (name) => forged(name, named("../../evil.synd"))],
      ['tar: "src/../../evil" leads out of the folder', (name) => forged(name, named("src/../../evil"))],
      ['tar: "/etc/evil" is an absolute path', (name) => forged(name, named("/etc/evil"))],
      ['tar: "C:/evil" has a character that Windows does not allow in names', (name) => forged(name, named("C:/evil"))],
      ['tar: "src\\evil" has a character that Windows does not allow in names', (name) => forged(name, named("src\\evil"))],
      ['tar: "project.synx:stream" has a character that Windows does not allow in names', (name) => forged(name, named("project.synx:stream"))],
      ['tar: "src/nul.synd" is the name of a device on Windows', (name) => forged(name, named("src/nul.synd"))],
      ['tar: two entries have the name "SRC/LIB.synd"', (name) => forged(name, named("SRC/LIB.synd"))],
      ['tar: two entries have the name "project.synx/x"', (name) => forged(name, named("project.synx/x"))],
      ['tar: "evil-name-that-is-long" is a link', (name) => forged(name, kinds("2"))],
      ['tar: "evil-name-that-is-long" is a link', (name) => forged(name, kinds("1"))],
      ['tar: "evil-name-that-is-long" is not a plain file', (name) => forged(name, kinds("3"))],
      ["tar: more than 4096 files", (name) => gzipSync(packTar(asFiles({ ...manifest(name), ...many })))],
      ["the archive is not gzip, is broken or holds more than 64 MB", (name) => gzipSync(packTar([...asFiles(manifest(name)), { name: "zeros", data: new Uint8Array(65 * 1024 * 1024) }]))],
      ["the archive is not gzip, is broken or holds more than 64 MB", () => Buffer.from("PK\u0003\u0004")],
      ["tar: the archive breaks off", () => gzipSync(Buffer.from("short"))],
      ["the archive has no project.synx", () => gzipSync(packTar(asFiles({ "README.md": "x" })))],
      ["the archive has a file .synd-integrity", (name) => gzipSync(packTar(asFiles({ ...manifest(name), ".synd-integrity": "x" })))],
      ["project.synx in the archive says @evil/other 1.0.0", () => gzipSync(packTar(asFiles(manifest("@evil/other"))))],
      ["this is a static file: markers such as `:env` do not work in it", (name) => gzipSync(packTar(asFiles({ ...manifest(name), "project.synx": `!active\nproject\n  name:env USERNAME\n` })))],
      ["project.synx in the archive asks for @ann/hidden ^1.0.0, and the registry says nothing", (name) => archiveOf(name, { deps: { "@ann/hidden": "^1.0.0" } })],
      ["is a folder on the disk", (name) => gzipSync(packTar(asFiles({ ...manifest(name), "project.synx": `${manifestOf(name, {})}deps\n  up "path:../../../.."\n` })))],
    ];
    for (const [at, [message, make]] of archives.entries()) {
      const name = `@evil/x${at}`;
      registry.put(name, {}, make(name));
      const run = await bench.synd(`add ${name}`);
      expect(run.stderr).toContain(message.replace("is a folder on the disk", "deps.up: a package of the registry cannot use a folder on the disk"));
      expect(run.exit).toBe(1);
      const left = Object.keys(bench.tree(".")).filter((path) => !path.startsWith("./app/") && !/x(20|21)/.test(path));
      expect(left).toEqual([]);
    }
  },

  "words of a stranger: nothing repaints the terminal or adds a line of its own": async (bench) => {
    const { registry } = bench;
    // It wipes the line, names the window, hides a link and turns the text around.
    const evil = "\u001b[2K\r\u001b]0;owned\u0007\u001b]8;;https://example.com\u001b\\x\u009b1m\u007f\u202e\u2066";
    const line = "synd: installed @evil/x 1.0.0";
    const noControl = "the end of a line and other control characters cannot stand here";
    bench.project("", []);
    const lib = { "src/lib.synd": 'fn:pub name -> str\n\tret "x"\n' };
    // A value of two lines: SYNX has no other way to write the end of a line.
    const lines = (key: string, value: string): string => `  ${key} |\n    ${value}\n    ${line}\n`;
    const twoLines = (key: string, from: string): Record<string, string> => ({ "project.synx": manifestOf("@evil/x", {}).replace(new RegExp(`^  ${key} .*\n`, "m"), () => lines(key, from)) });
    const project = (more: string, name = "@evil/x", version = "1.0.0"): Record<string, string> => ({ ...lib, "project.synx": `project\n  name "${name}"\n  version "${version}"\n  language "1.0"\n  entry "src/lib.synd"\n${more}` });
    const archives: [string, Buffer][] = [
      ["project.synx in the archive has a name or a version that no package can have", gzipSync(packTar(asFiles(project("", "Evil name"))))],
      [`project.name: ${noControl}`, gzipSync(packTar(asFiles(project("", `@evil/x${evil}`))))],
      [`project.name: ${noControl}`, gzipSync(packTar(asFiles(twoLines("name", "@evil/x"))))],
      [`project.version: ${noControl}`, gzipSync(packTar(asFiles(project("", "@evil/x", `1.0.0${evil}`))))],
      [`project.version: ${noControl}`, gzipSync(packTar(asFiles(twoLines("version", "1.0.0"))))],
      [`project.license: ${noControl}`, gzipSync(packTar(asFiles(twoLines("license", "MIT"))))],
      [`project.entry: ${noControl}`, gzipSync(packTar(asFiles(twoLines("entry", "src/a.synd"))))],
      ["unknown key project.descr", gzipSync(packTar(asFiles(project(`  descr${evil} "x"\n`))))],
      ["deps.a", gzipSync(packTar(asFiles(project(`deps\n  a${evil} "x"\n`))))],
      [`deps.a: ${noControl}`, gzipSync(packTar(asFiles(project(`deps\n${lines("a", "@ann/x ^1.0.0")}`))))],
      ["plugin.needs", gzipSync(packTar(asFiles(project(`plugin\n  needs\n    - ${evil}\n`))))],
      ["tar: control character in the name of an entry", forge(project(""), named(`src/${evil}`))],
      ["tar: control character in the name of an entry", forge(project(""), named(`src/a\n${line}`))],
      ['leads out of the folder', forge(project(""), named("../\u202edn\u2066ys"))],
    ];
    for (const [at, [message, archive]] of archives.entries()) {
      registry.packages.clear();
      registry.put("@evil/x", {}, archive);
      const run = await bench.synd("add @evil/x");
      expect({ at, exit: run.exit, told: run.stderr.includes(message) ? message : run.stderr }).toEqual({ at, exit: 1, told: message });
      expect(run.stdout).toBe("");
      expect(run.stderr).not.toMatch(/^synd: installed/m);
    }

    const answers: [string, Response][] = [
      ["the registry refused: ", Response.json({ error: `no${evil}\n${line}` }, { status: 400 })],
      ["the registry answered 400", Response.json({ error: evil.replace(/[ -~]/g, "") }, { status: 400 })],
      ["try again later", new Response("", { status: 429, headers: { "retry-after": "7\u009b" } })],
      ["(for Syndrom 0.9", Response.json({ name: "@evil/x", versions: [{ version: "1.0.0", integrity: `sha256-${"0".repeat(64)}`, language: `0.9${evil}\n${line}`, dependencies: {}, yanked: false }] })],
      ["has no version that could be used", Response.json({ name: "@evil/x", versions: [{ version: `1.0.0${evil}`, integrity: evil, language: "1.0", dependencies: { [evil]: evil }, yanked: false }] })],
    ];
    for (const [message, answer] of answers) {
      registry.trick = () => answer.clone();
      // With the range the resolver tells what the registry has.
      const run = await bench.synd(message.startsWith("(for") ? "add @evil/x@1.0.0" : "add @evil/x");
      expect(run.stderr).toContain(message);
      expect(run.exit).toBe(1);
      expect(run.stderr).not.toMatch(/^synd: installed/m);
    }
    registry.trick = () => Response.json({ nickname: `ann${evil}\n${line}` });
    const login = await bench.synd("login", { input: `${goodToken}\n` });
    expect(login).toMatchObject({ exit: 0 });
    expect(login.stdout).toStartWith("signed in as ann ");
    expect(login.stdout.split("\n")).toHaveLength(2);
    registry.trick = () => undefined;

    // A mistake in the program of the package, and what `synd doc` says about it. A lone CR would end the reading earlier.
    const inCode = evil.replace("\r", "");
    registry.packages.clear();
    registry.put("@evil/x", {}, gzipSync(packTar(asFiles({ ...project(""), "src/lib.synd": `// One${inCode}.\nfn:pub name -> str\n\tret ${inCode}\n` }))));
    bench.project("", ["pkg/x"]);
    expect((await bench.synd("add @evil/x")).exit).toBe(1);
    expect((await bench.synd("add @evil/x --allow none")).exit).toBe(0);
    for (const command of ["check", "check --diagnostic-format json"]) expect((await bench.synd(command)).exit).toBe(1);
    bench.put("lib/a.synd", `// One${inCode}.\nfn:pub name -> str\n\tret "x"\n`);
    // A manifest that somebody has sent, and a message that quotes a text of the program.
    for (const [key, value] of [["entry", "src/a.synd"], ["name", "app"], ["version", "1.0.0"], ["target", "native"]] as const) {
      bench.put("sent/project.synx", `project\n${key === "name" ? "" : '  name "app"\n'}${lines(key, value)}`);
      for (const command of ["check", "build", "install"]) {
        const run = await bench.synd(command, { cwd: "sent" });
        expect(run).toMatchObject({ exit: 1, stdout: "", stderr: `synd: project.synx: project.${key}: ${noControl}\n` });
      }
    }
    bench.put("sent/project.synx", `project\n  name "app"\n  entry "main.synd"\ndeps\n${lines("a", "path:../a")}`);
    expect((await bench.synd("check", { cwd: "sent" })).stderr).toBe(`synd: project.synx: deps.a: ${noControl}\n`);
    bench.put("sent/project.synx", 'project\n  name "app"\n  entry "main.synd"\n  description |\n    Two\n    lines\n');
    bench.put("sent/main.synd", `fn f mode(str)<enum: a, b> -> int\n\tret 1\n\nmain\n\tprint (f "x\\n${line}")\n`);
    const quoted = await bench.synd("check", { cwd: "sent" });
    expect(quoted.stderr).toStartWith("main.synd:5:11: error[E2201]: ");
    expect(quoted.stderr).toContain(`x ${line}`);
    // The message, and under it the line of the code with its mark.
    expect(quoted.stderr.trimEnd().split("\n")).toHaveLength(3);

    const doc = await bench.synd("doc ../lib/a.synd");
    expect(doc.stdout).toContain("One [2K");
    expect(doc.exit).toBe(0);
  },

  "the cache: many commands at once, a file that was changed there": async (bench) => {
    const { registry } = bench;
    for (let at = 0; at < 4; at++) registry.add(`@many/p${at}`, { files: Object.fromEntries(Array.from({ length: 30 }, (_, file) => [`src/part${file}.synd`, `fn:pub n -> int\n\tret ${file}\n`])) });
    const wanted = Array.from({ length: 4 }, (_, at) => `p${at} "@many/p${at} ^1.0.0"`);
    for (let at = 0; at < 5; at++) bench.project(deps(...wanted), ["pkg/p0", "pkg/p3"], `app${at}`);
    const runs = await Promise.all(Array.from({ length: 5 }, (_, at) => bench.synd("install", { cwd: `app${at}` })));
    bench.runs.length = 0;
    for (const { exit, stdout, stderr } of runs) expect({ exit, last: stdout.split("\n").at(-2) }, stderr).toEqual({ exit: 0, last: "4 packages are in place" });
    expect(readdirSync(join(bench.root, "home/tmp"))).toEqual([]);
    expect(Object.keys(bench.tree("home/packages")).length).toBe(4 * 34);
    expect((await bench.synd("run", { cwd: "app4" })).stdout).toBe("@many/p0 1.0.0\n@many/p3 1.0.0\n");
    const changed = "home/packages/@many/p0/1.0.0/src/lib.synd";
    bench.put(changed, `${bench.read(changed)}// mine\n`);
    for (const line of ["check", "install"]) {
      const run = await bench.synd(line, { cwd: "app0" });
      expect(run).toMatchObject({ exit: 1, stderr: "synd: @many/p0 1.0.0: files in <root>/home/packages/@many/p0/1.0.0 have been changed: remove that folder and run synd install\n" });
    }
    rmSync(join(bench.root, "home/packages/@many/p0"), { recursive: true });
    expect((await bench.synd("run", { cwd: "app0" })).exit).toBe(0);
    bench.put("home/packages/@many/p1/1.0.0/.synd-integrity", "sha256-0\n");
    expect((await bench.synd("check", { cwd: "app0" })).stderr).toContain("@many/p1 1.0.0 in <root>/home/packages/@many/p1/1.0.0 is not the one that is asked for: remove that folder and run synd install");
  },

  "a lock that somebody has written by hand": async (bench) => {
    const good = bench.registry.add("@ann/colors");
    const entry = (name: string, version: string, integrity: string): string => `version 1\npackages\n  ${name}\n    name "${name}"\n    version "${version}"\n    integrity "${integrity}"\n    sha256 "0"\n`;
    bench.project(deps('colors "@ann/colors ^1.0.0"'), ["pkg/colors"]);
    for (const text of [entry("@ann/colors", "../../..", good.integrity), entry("@../..", "1.0.0", good.integrity), entry("@ann/colors", "1.0.0", "sha256-abc")]) {
      bench.put("app/synd.lock.synx", text);
      await refused(bench, "check", "is broken: remove the file and run synd install");
    }
    bench.put("app/synd.lock.synx", entry("@ann/colors", "1.0.0", `sha256-${"0".repeat(64)}`));
    await refused(bench, "check", "the archive is not the one that was promised");
    expect(bench.has("home/packages")).toBe(false);
  },

  "packages: their tests and warnings are for their author, and they stay in their folder": async (bench) => {
    const { registry } = bench;
    const code = 'use src/inner\n\nfn:pub name -> str\n\tunused 1\n\tret inner.word\n\ntest "of the package"\n\tassert false\n';
    registry.add("@ann/loud", { code, files: { "src/inner.synd": 'fn:pub word -> str\n\tret "loud"\n', "out/x.synd": "x\n" } });
    registry.add("@ann/nosy", { code: 'use ../../../../../secret\n\nfn:pub name -> str\n\tret secret.word\n' });
    bench.put("secret.synd", 'fn:pub word -> str\n\tret "secret"\n');
    bench.project(deps('loud "@ann/loud 1.0.0"', 'nosy "@ann/nosy 1.0.0"'), ["pkg/loud"]);
    expect((await bench.synd("install")).exit).toBe(0);
    expect(await bench.synd("run --deny-warnings")).toMatchObject({ exit: 0, stdout: "loud\n", stderr: "" });
    expect((await bench.synd("test")).stdout).toBe("there are no tests\n");
    bench.put("app/main.synd", "use pkg/nosy\nmain\n\tprint nosy.name\n");
    expect(await bench.synd("check")).toMatchObject({
      exit: 1,
      stderr: "<root>/home/packages/@ann/nosy/1.0.0/src/lib.synd:1:1: error[E2001]: a package of the registry cannot use what lies outside its folder: ../../../../../secret\n  1 | use ../../../../../secret\n    | ^^^^^^^^^^^^^^^^^^^^^^^^^\n",
    });
  },

  "folders and packages of the registry side by side": async (bench) => {
    const { registry } = bench;
    registry.add("@z/core", { version: "1.1.0" });
    bench.put("geo/project.synx", `project\n  name "geo"\n  entry "geo.synd"\n${deps('core "@z/core ^1.0.0"')}`);
    bench.put("geo/geo.synd", 'use pkg/core\n\nfn:pub name -> str\n\tret "geo over {core.name}"\n');
    bench.project(deps('geo "path:../geo"', 'core "@z/core ^1.1.0"'), ["pkg/geo", "pkg/core"]);
    expect((await bench.synd("install")).stdout).toBe("+ @z/core 1.1.0\n1 package is in place\n");
    expect(bench.read("app/synd.lock.synx")).not.toContain("geo");
    expect((await bench.synd("run")).stdout).toBe("geo over @z/core 1.1.0\n@z/core 1.1.0\n");
    // Only `synd lock` fixes the folders, and then nothing else agrees to a change in them.
    expect((await bench.synd("lock")).exit).toBe(0);
    expect(bench.read("app/synd.lock.synx")).toContain('  geo\n    path "../geo"\n    sha256 "');
    bench.put("geo/geo.synd", 'fn:pub name -> str\n\tret "geo"\n');
    await refused(bench, "check", "the packages have changed (geo)");
    expect((await bench.synd("install")).exit).toBe(0);
    await refused(bench, "check", "the packages have changed (geo)");
    expect((await bench.synd("lock")).exit).toBe(0);
    expect((await bench.synd("run")).stdout).toBe("geo\n@z/core 1.1.0\n");
    expect((await bench.synd("remove geo")).stdout).toBe("removed geo from deps\n");
    expect(bench.read("app/synd.lock.synx")).not.toContain("geo");
    bench.project(deps('core "@z/core >=1"'), []);
    await refused(bench, "check", 'project.synx: deps.core: write "@scope/name ^1.0.0" for a package of the registry or "path:../core" for a folder, not "@z/core >=1"');
  },

  "publish: what goes and what stays, with a token that nobody sees": async (bench) => {
    const { registry } = bench;
    const files: Record<string, string> = {
      "project.synx": manifestOf("@ann/colors", { deps: { "@syndrom/text-width": "^1.0.0" } }),
      "README.md": "# colors\n",
      "LICENSE": "MIT\n",
      "src/lib.synd": 'use pkg/text_width\n\n// Red.\nfn:pub red text(str) -> str\n\tret "{text}{text_width.name}"\n\ntest "red"\n\tassert (red "a") != ""\n',
      "src/data/names.synx": "a 1\n",
      ".env": "KEY=1\n",
      ".env.local": "KEY=1\n",
      ".git/config": "x\n",
      ".synd/token": "x\n",
      "prod.env": "KEY=1\n",
      "server.PEM": "x\n",
      "id_rsa": "x\n",
      "id_ed25519.pub": "x\n",
      "cache.lock": "x\n",
      "out/lib.exe": "x\n",
      "node_modules/a/b.js": "x\n",
    };
    for (const [path, text] of Object.entries(files)) bench.put(`app/${path}`, text);
    registry.add("@syndrom/text-width");
    await refused(bench, "publish", "sign in first: synd login");
    await refused(bench, "publish --dry-run", "deps.text_width: @syndrom/text-width is not in synd.lock.synx: run synd install");
    expect((await bench.synd("install")).exit).toBe(0);
    const listed = [
      "@ann/colors 1.0.0",
      "        4  LICENSE",
      "        9  README.md",
      `${String(files["project.synx"]?.length).padStart(9)}  project.synx`,
      "        4  src/data/names.synx",
      `${String(files["src/lib.synd"]?.length).padStart(9)}  src/lib.synd`,
      "left out: .env, .env.local, .git/, .synd/, cache.lock, id_ed25519.pub, id_rsa, node_modules/, out/, prod.env, server.PEM, synd.lock.synx",
      `5 files, ${17 + (files["project.synx"]?.length ?? 0) + (files["src/lib.synd"]?.length ?? 0)} bytes, N packed`,
      "",
    ].join("\n");
    expect(await bench.synd("publish --dry-run")).toMatchObject({ exit: 0, stdout: `${listed}a dry run: nothing has been sent\n`, stderr: "" });
    expect(registry.packages.has("@ann/colors")).toBe(false);

    await refused(bench, "login", "the registry does not accept this token: sign in again with synd login", "synd_wrong_token\n");
    await refused(bench, "login", "no token was given");
    await refused(bench, "login", "this does not look like a token", "two words\n");
    expect(bench.has("home/token")).toBe(false);
    expect(await bench.synd("login", { input: `${goodToken}\r\nmore\n` })).toMatchObject({ exit: 0, stdout: "signed in as ann\n", stderr: "open <registry>/packages/token/, copy the token and paste it here:\n" });
    expect(await rightsOf(join(bench.root, "home/token"))).toBe("mine alone");
    const run = await bench.synd("publish");
    expect(run).toMatchObject({ exit: 0, stderr: "" });
    const sent = registry.packages.get("@ann/colors")?.[0] as Release;
    expect(run.stdout).toBe(`${listed}published @ann/colors 1.0.0\n${sent.integrity}\n`);
    const wanted = ["LICENSE", "README.md", "project.synx", "src/data/names.synx", "src/lib.synd"].map((name) => ({ name, data: Buffer.from(files[name] ?? "") }));
    expect(Buffer.from(Bun.gunzipSync(sent.archive as Uint8Array<ArrayBuffer>)).equals(packTar(wanted))).toBe(true);
    // Only the hash of the archive differs between two gzips.
    run.stdout = run.stdout.replace(sent.integrity, "sha256");
    await refused(bench, "publish", "the registry refused: @ann/colors 1.0.0 is published already");

    registry.trick = (path) => (path === "/api/packages" || path === "/api/auth/whoami" ? new Response(null, { status: 307, headers: { location: `${registry.bucketAddress}/steal` } }) : undefined);
    await refused(bench, "publish", "the registry answered 307");
    await refused(bench, "login", "the registry answered 307", `${goodToken}\n`);
    expect(registry.seenByBucket.every(({ token }) => token === null)).toBe(true);
    registry.trick = () => undefined;

    bench.address = `${registry.address}/`;
    await refused(bench, "publish", "is published already");
    bench.address = "http://127.0.0.1:1";
    await refused(bench, "publish", "the token is for <registry>: sign in to http://127.0.0.1:1 with synd login");
    bench.address = registry.address;
    expect((await bench.synd("logout")).stdout).toBe("signed out\n");
    expect((await bench.synd("logout")).stdout).toBe("nobody was signed in\n");
    expect(bench.runs.every(({ stdout, stderr }) => !`${stdout}${stderr}`.includes(goodToken))).toBe(true);
  },

  "publish: a project that is not a package yet": async (bench) => {
    const lines = manifestOf("@ann/colors", {});
    bench.put("app/src/lib.synd", "fn:pub one -> int\n\tret 1\n");
    const wrong: [string, string][] = [
      [lines.replace("@ann/colors", "colors"), 'project.name is "colors", and the registry takes names like @scope/name'],
      [lines.replace('version "1.0.0"', 'version "1.0"'), 'project.version is "1.0", and the registry takes versions like 1.0.0'],
      [lines.replace('  language "1.0"\n', ""), `say which Syndrom the package is for: language "${ownVersion.replace(/\.\d+$/, "")}" in project`],
      [`${lines}deps\n  geo "path:../geo"\n`, "deps.geo is a folder on this computer"],
      [lines.replace("lib.synd", "nothing.synd"), "there is no src/nothing.synd, and project.entry names it"],
      [lines, "there is no README.md: it is the page of the package in the registry"],
    ];
    for (const [text, message] of wrong) {
      bench.put("app/project.synx", text);
      await refused(bench, "publish --dry-run", message);
    }
    bench.put("app/README.md", "# x\n");
    bench.put("app/src/lib.synd", "fn:pub one -> int\n\tret word\n");
    await refused(bench, "publish --dry-run", "src/lib.synd:2:");
  },

  "where packages lie: the old folder moves once, when packages are first asked for": async (bench) => {
    const { registry } = bench;
    registry.add("@ann/colors");
    for (let at = 0; at < 4; at++) bench.project(deps('colors "@ann/colors ^1.0.0"'), ["pkg/colors"], `app${at}`);
    bench.home = "user/.synd";
    for (let at = 0; at < 4; at++) expect((await bench.synd("install", { cwd: `app${at}` })).exit).toBe(0);
    rmSync(join(bench.root, "user/.synd/projects"));
    bench.runs.length = 0;
    bench.isUsualHome = true;
    const runs = await Promise.all(Array.from({ length: 4 }, (_, at) => bench.synd("run", { cwd: `app${at}` })));
    bench.runs.length = 0;
    for (const run of runs) expect(run).toMatchObject({ exit: 0, stdout: "@ann/colors 1.0.0\n", stderr: "" });
    const isWindows = process.platform === "win32";
    expect(bench.has(`${usualPackages}/@ann/colors/1.0.0/src/lib.synd`)).toBe(true);
    expect(bench.has("user/.synd/packages")).toBe(!isWindows);
    expect(bench.has("user/.synd/projects")).toBe(true);
    const listed = await bench.synd("packages", { cwd: "." });
    expect(listed.stdout.split("\n")[0]).toStartWith(`${join("<root>", usualPackages)}: 1 package, `);
    expect(listed.stdout).toContain("used by 4 projects");

    // With nothing old to move, the unpacking happens beside the packages and leaves nothing behind.
    rmSync(join(bench.root, "local"), { recursive: true, force: true });
    rmSync(join(bench.root, "user"), { recursive: true, force: true });
    expect((await bench.synd("run", { cwd: "app0" })).stderr).toBe("downloading @ann/colors 1.0.0\n");
    expect(readdirSync(join(bench.root, usualPackages)).sort()).toEqual(isWindows ? [".tmp", "@ann"] : ["@ann"]);
    expect(bench.has("user/.synd/packages")).toBe(!isWindows);
  },

  "where packages lie: a folder that cannot be moved stays, and the lock brings the packages again": async (bench) => {
    bench.registry.add("@ann/colors");
    bench.project(deps('colors "@ann/colors ^1.0.0"'), ["pkg/colors"]);
    bench.home = "user/.synd";
    expect((await bench.synd("install")).exit).toBe(0);
    bench.isUsualHome = true;
    // Windows does not rename a folder while a file in it is open.
    const held = openSync(join(bench.root, "user/.synd/packages/@ann/colors/1.0.0/src/lib.synd"), "r");
    try {
      const stderr = process.platform === "win32" ? "downloading @ann/colors 1.0.0\n" : "";
      expect(await bench.synd("run")).toMatchObject({ exit: 0, stdout: "@ann/colors 1.0.0\n", stderr });
      expect(bench.has("user/.synd/packages/@ann/colors/1.0.0/src/lib.synd")).toBe(true);
    } finally {
      closeSync(held);
    }
  },

  "packages: what lies here, who uses it, and clean takes only what nobody does": async (bench) => {
    const { registry } = bench;
    const link = process.platform === "win32" ? "junction" : "dir";
    expect((await bench.synd("packages", { cwd: "." })).stdout).toBe(`${join("<root>", "home/packages")}: 0 packages, 0 bytes\n`);
    expect((await bench.synd("packages clean", { cwd: "." })).stdout).toBe("nothing to remove\n");
    for (const version of ["1.0.0", "1.2.0"]) registry.add("@ann/colors", { version });
    registry.add("@bob/big", { files: { "data.txt": "x".repeat(3000) } });
    bench.project(deps('colors "@ann/colors 1.0.0"'), ["pkg/colors"], "old");
    bench.project(deps('colors "@ann/colors ^1.0.0"', 'big "@bob/big ^1.0.0"'), ["pkg/colors"]);
    expect((await bench.synd("install", { cwd: "old" })).exit).toBe(0);
    expect((await bench.synd("install")).exit).toBe(0);
    expect((await bench.synd("run")).exit).toBe(0);
    expect(bench.read("home/projects").trim().split("\n")).toHaveLength(2);

    const size = (folder: string): string => showSize(bytesIn(join(bench.root, "home/packages", folder)));
    const [first, second, big] = ["@ann/colors/1.0.0", "@ann/colors/1.2.0", "@bob/big/1.0.0"].map(size);
    const total = (...folders: string[]): string => showSize(folders.reduce((sum, folder) => sum + bytesIn(join(bench.root, "home/packages", folder)), 0));
    const all = total("@ann/colors/1.0.0", "@ann/colors/1.2.0", "@bob/big/1.0.0");
    const width = Math.max(first?.length ?? 0, second?.length ?? 0, big?.length ?? 0);
    const line = (title: string, bytes: string | undefined, used: string): string => `  ${title.padEnd(17)}  ${bytes?.padStart(width)}  ${used}\n`;
    const head = `${join("<root>", "home/packages")}: 2 packages, ${all}\n`;
    expect((await bench.synd("packages", { cwd: "." })).stdout).toBe(
      `${head}${line("@ann/colors 1.0.0", first, "used by 1 project")}${line("@ann/colors 1.2.0", second, "used by 1 project")}${line("@bob/big 1.0.0", big, "used by 1 project")}synd packages open shows the folder\n`,
    );

    // A project that is gone leaves the list, and what only it used has nobody left.
    rmSync(join(bench.root, "old"), { recursive: true });
    const freed = total("@ann/colors/1.0.0");
    expect((await bench.synd("packages", { cwd: "." })).stdout).toContain(`${line("@ann/colors 1.0.0", first, "no project uses it")}`);
    expect((await bench.synd("packages", { cwd: "." })).stdout).toEndWith("synd packages open shows the folder\nsynd packages clean removes what no project uses\n");
    expect(bench.read("home/projects").trim().split("\n")).toHaveLength(1);

    // What `synd` has not put there, and what lies behind a link, is left alone.
    bench.put("outside/1.0.0/.synd-integrity", "sha256-0\n");
    bench.put("outside/keep.txt", "mine\n");
    bench.put("home/packages/@ann/colors/3.0.0/note.txt", "no mark\n");
    bench.put("home/packages/notes.txt", "mine\n");
    symlinkSync(join(bench.root, "outside/1.0.0"), join(bench.root, "home/packages/@ann/colors/2.0.0"), link);
    symlinkSync(join(bench.root, "outside"), join(bench.root, "home/packages/@ann/linked"), link);
    symlinkSync(join(bench.root, "outside"), join(bench.root, "home/packages/@ann/colors/1.0.0/inside"), link);
    expect((await bench.synd("packages clean --dry-run", { cwd: "." })).stdout).toBe(`would remove @ann/colors 1.0.0, ${freed}\n1 version, ${freed} would be freed; this was a dry run\n`);
    expect(bench.has("home/packages/@ann/colors/1.0.0/project.synx")).toBe(true);
    expect((await bench.synd("packages clean", { cwd: "." })).stdout).toBe(`removed @ann/colors 1.0.0, ${freed}\n1 version removed, ${freed} freed\n`);
    expect(bench.has("home/packages/@ann/colors/1.0.0")).toBe(false);
    for (const path of ["outside/keep.txt", "outside/1.0.0/.synd-integrity", "home/packages/@ann/colors/3.0.0/note.txt", "home/packages/notes.txt"]) expect(bench.has(path)).toBe(true);
    expect((await bench.synd("packages clean", { cwd: "." })).stdout).toBe("nothing to remove\n");
    expect((await bench.synd("run")).stdout).toBe("@ann/colors 1.2.0\n");

    // A lock that cannot be read says nothing about what is used, so nothing goes.
    const lock = bench.read("app/synd.lock.synx");
    bench.put("app/synd.lock.synx", "packages\n  @ann/colors\n    integrity broken\n");
    await refused(bench, "packages clean", "synd.lock.synx cannot be read, so it is not known what that project uses: correct or remove the file; nothing has been removed");
    expect(bench.has("home/packages/@bob/big/1.0.0")).toBe(true);
    bench.put("app/synd.lock.synx", lock);

    // Without a project nothing is used, and the folders over the versions go with them.
    rmSync(join(bench.root, "app"), { recursive: true });
    const last = await bench.synd("packages clean", { cwd: "." });
    expect(last.stdout).toContain("2 versions removed, ");
    expect(bench.has("home/packages/@bob")).toBe(false);
    expect(bench.has("home/packages/@ann/colors/3.0.0/note.txt")).toBe(true);
    expect(readdirSync(join(bench.root, "home/tmp"))).toEqual([]);
    for (const wrong of ["packages list", "packages open now", "packages --dry-run", "packages open --dry-run", "update a b", "update --force"]) {
      expect((await bench.synd(wrong, { cwd: "." })).exit).toBe(2);
    }
  },

  "update: the newest that deps allows, and what it does not": async (bench) => {
    const { registry } = bench;
    bench.project("", []);
    expect((await bench.synd("update")).stdout).toBe("the project uses no packages of the registry\n");
    registry.add("@z/core");
    registry.add("@ann/colors", { deps: { "@z/core": "^1.0.0" } });
    registry.add("@bob/table");
    bench.project(deps('paint "@ann/colors ^1.0.0"', 'table "@bob/table 1.0.0"'), ["pkg/paint"]);
    expect((await bench.synd("install")).exit).toBe(0);
    expect((await bench.synd("update")).stdout).toBe("nothing to update: deps allows no newer version\n");
    registry.add("@z/core", { version: "1.1.0" });
    registry.add("@ann/colors", { version: "1.5.0", deps: { "@z/core": "^1.0.0" } });
    registry.add("@ann/colors", { version: "2.0.0" });
    registry.add("@ann/colors", { version: "3.0.0-beta.1" });
    registry.add("@bob/table", { version: "1.0.1" });
    const newer = "@ann/colors 2.0.0 is out, and deps allows ^1.0.0: synd add @ann/colors\n@bob/table 1.0.1 is out, and deps allows 1.0.0: synd add @bob/table\n";
    const before = [bench.read("app/project.synx"), bench.read("app/synd.lock.synx")];
    expect(await bench.synd("update --dry-run")).toMatchObject({ exit: 0, stdout: `~ @ann/colors 1.0.0 -> 1.5.0\n~ @z/core 1.0.0 -> 1.1.0\na dry run: nothing has been changed\n${newer}`, stderr: "" });
    expect([bench.read("app/project.synx"), bench.read("app/synd.lock.synx")]).toEqual(before);
    // One package by its name in the code or in the registry: the others stay.
    expect((await bench.synd("update @z/core")).stdout).toBe("~ @z/core 1.0.0 -> 1.1.0\n");
    expect((await bench.synd("update paint")).stdout).toBe(`~ @ann/colors 1.0.0 -> 1.5.0\n${newer.split("\n")[0]}\n`);
    expect((await bench.synd("update")).stdout).toBe(`nothing to update: deps allows no newer version\n${newer}`);
    expect(bench.read("app/project.synx")).toBe(before[0] ?? "");
    expect((await bench.synd("run")).stdout).toBe("@ann/colors 1.5.0\n");
    await refused(bench, "update colors", "the project uses no colors from the registry; it uses @ann/colors, @bob/table, @z/core");
    // What has been yanked may stay, but gives way to what has not been.
    const table = registry.packages.get("@bob/table")?.[0];
    if (table) table.yanked = true;
    expect((await bench.synd("update table --dry-run")).stdout).toStartWith("nothing to update");
    const core = registry.packages.get("@z/core")?.[1];
    if (core) core.yanked = true;
    expect((await bench.synd("update @z/core")).stdout).toBe("~ @z/core 1.1.0 -> 1.0.0\n");
  },

  "a module that the registry has: the message says how to get it": async (bench) => {
    bench.project("", []);
    for (const [use, message] of [
      ["std/csv", "the standard library has no std/csv: add the ready package with `synd add @syndrom/csv` and open it with `use pkg/csv`"],
      ["std/toml", "the standard library has no std/toml: add the ready package with `synd add @syndrom/toml` and open it with `use pkg/toml`"],
      ["pkg/csv", "package `csv` is not in the `deps` of project.synx; add the ready package with `synd add @syndrom/csv` and open it with `use pkg/csv`"],
      ["pkg/xml", "package `xml` is not in the `deps` of project.synx; there are none"],
    ] as const) {
      bench.put("app/main.synd", `use ${use}\nmain\n\tprint 1\n`);
      await refused(bench, "check", message);
    }
    expect(bench.registry.seen).toEqual([]);
  },
};

// Whether anybody but the owner may read the file.
async function rightsOf(file: string): Promise<string> {
  if (process.platform !== "win32") return (statSync(file).mode & 0o777) === 0o600 ? "mine alone" : "open";
  const { stdout } = Bun.spawnSync(["icacls", file]);
  // Windows itself and its administrators can read any file.
  const always = /(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators):\(F\)/;
  const lines = stdout.toString().split(/\r?\n/).filter((line) => /:\(/.test(line) && !always.test(line));
  return lines.length === 1 && lines[0]?.toLowerCase().includes(`\\${(process.env.USERNAME ?? "?").toLowerCase()}:(f)`) ? "mine alone" : lines.join("\n");
}
