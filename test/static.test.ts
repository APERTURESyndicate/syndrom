// `static` in a `server` block. With SYND_SELF the compiler in `self/` has to say and serve the same.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const dir = join(root, "out", "static");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", ["bun", join(root, "compiler/src/cli.ts")]]];
if (self) compilers.push(["syndrom", [self]]);
const caseTimeoutMs = 120_000;

const put = (name: string, content: string | Uint8Array): void => {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), content);
};

// Longer than one piece of the file, so that it goes out in several.
const video = new Uint8Array(1_000_000).map((_, at) => at % 251);

let port = 0;

beforeAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });
  put("public/index.html", "<h1>home</h1>");
  put("public/video.mp4", video);
  put("public/styles/site.css", "a{}");
  put("public/docs/index.html", "docs");
  put("public/api", "a file that a route hides");
  put("public/.env", "SECRET=1");
  put("public/.git/config", "secret");
  put("secret/key.txt", "secret");
  symlinkSync(join(dir, "secret"), join(dir, "public/way-out"), "junction");
  put(
    "main.synd",
    `use std/net

main
	site embed_dir "public"
	server ${port}
		route get "/api" req
			ret "route"
		static "/disk" "public"
		static "/" site
`,
  );
  put("twice.synd", 'use std/net\n\nmain\n\tserver 1\n\t\tstatic "/a" "public"\n\t\tstatic "/a/" "public"\n');
  put("number.synd", 'use std/net\n\nmain\n\tserver 1\n\t\tstatic "/a" 5\n');
  put("computed.synd", 'use std/net\n\nmain\n\tat "/a"\n\tserver 1\n\t\tstatic at "public"\n');
  put("block.synd", 'use std/net\n\nmain\n\tserver 1\n\t\tstatic "/a" "public"\n\t\t\tprint 1\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.each(compilers)("static: %s", (kind, command) => {
  const env = { ...process.env, SYND_HOME: join(dir, "home") };
  const synd = (args: string[]) => Bun.spawnSync([...command, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });

  test(
    "the files of a folder and of the program",
    async () => {
      const exe = join(dir, `${kind}.exe`);
      const built = synd(["build", "main.synd", "--out", exe]);
      expect(built.stderr.toString()).toBe("");
      const server = Bun.spawn([exe], { cwd: dir, env, stdout: "ignore", stderr: "inherit" });
      const base = `http://127.0.0.1:${port}`;
      const get = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(base + path, { redirect: "manual", ...init });
        const data = new Uint8Array(await response.arrayBuffer());
        return { status: response.status, data, text: Buffer.from(data).toString(), header: (name: string) => response.headers.get(name) };
      };
      try {
        for (let left = 100; ; left--) {
          try {
            await get("/api");
            break;
          } catch (error) {
            if (left === 0) throw error;
            await Bun.sleep(50);
          }
        }
        // The route of the program comes before the file of the same address.
        expect((await get("/api")).text).toBe("route");
        expect((await get("/disk/api")).text).toBe("a file that a route hides");
        for (const at of ["/disk", ""]) {
          const page = await get(`${at}/`);
          expect([page.status, page.text, page.header("content-type")]).toEqual([200, "<h1>home</h1>", "text/html; charset=utf-8"]);
          expect((await get(`${at}/styles/site.css`)).header("content-type")).toBe("text/css; charset=utf-8");
          const moved = await get(`${at}/docs`);
          expect([moved.status, moved.header("location")]).toEqual([301, `${at}/docs/`]);
          expect((await get(`${at}/docs/`)).text).toBe("docs");

          const head = await get(`${at}/video.mp4`, { method: "HEAD" });
          expect([head.status, head.data.length, head.header("content-length"), head.header("accept-ranges")]).toEqual([200, 0, "1000000", "bytes"]);
          const whole = await get(`${at}/video.mp4`);
          expect([whole.status, whole.header("content-type")]).toEqual([200, "video/mp4"]);
          expect(Buffer.from(whole.data).equals(Buffer.from(video))).toBe(true);
          const part = await get(`${at}/video.mp4`, { headers: { range: "bytes=100000-199999" } });
          expect([part.status, part.header("content-range")]).toEqual([206, "bytes 100000-199999/1000000"]);
          expect(Buffer.from(part.data).equals(Buffer.from(video.subarray(100000, 200000)))).toBe(true);
          const last = await get(`${at}/video.mp4`, { headers: { range: "bytes=-3" } });
          expect([...last.data]).toEqual([...video.subarray(video.length - 3)]);
          const past = await get(`${at}/video.mp4`, { headers: { range: "bytes=1000000-" } });
          expect([past.status, past.header("content-range")]).toEqual([416, "bytes */1000000"]);
          // Another file than the one the part was asked of: all of it.
          expect((await get(`${at}/video.mp4`, { headers: { range: "bytes=0-1", "if-range": '"old"' } })).status).toBe(200);

          const tag = page.header("etag") ?? "";
          expect(tag).not.toBe("");
          const kept = await get(`${at}/`, { headers: { "if-none-match": `"other", W/${tag}` } });
          expect([kept.status, kept.data.length, kept.header("etag")]).toEqual([304, 0, tag]);
          expect((await get(`${at}/`, { headers: { "if-none-match": '"other"' } })).status).toBe(200);

          expect((await get(`${at}/video.mp4`, { method: "POST" })).status).toBe(405);
          expect((await get(`${at}/nothing`)).status).toBe(404);
          for (const bad of ["/.env", "/.git/config", "/%2eenv", "/%2egit/config", "/CON", "/nul.txt", "/com1", "/index.html::$DATA", "/index.html.", "/docs//index.html", "/GIT~1/config"]) {
            expect([at + bad, (await get(at + bad)).status]).toEqual([at + bad, 404]);
          }
          for (const bad of ["/..%2fsecret%2fkey.txt", "/styles%5c..%5c..%5csecret%5ckey.txt", "/%2e%2e%2fsecret/key.txt"]) {
            expect([at + bad, (await get(at + bad)).status]).toEqual([at + bad, 400]);
          }
        }
        // A link that leads out of the served folder is not followed on the disk. `embed_dir` has taken the file in while
        // building, where the link stayed inside of the project.
        expect((await get("/disk/way-out/key.txt")).status).toBe(404);
        const changed = (await get("/disk/")).header("last-modified") ?? "";
        expect(changed).toEndWith("GMT");
        expect((await get("/disk/", { headers: { "if-modified-since": changed } })).status).toBe(304);
      } finally {
        server.kill();
        await server.exited;
      }
    },
    caseTimeoutMs,
  );

  test.each([
    ["twice.synd", "line 5 already serves `/a`"],
    ["number.synd", "`static` serves a folder of the disk, written as a text, or what `embed_dir` gives, and this is `int`"],
    ["computed.synd", 'the address of `static` is a plain path such as "/assets"'],
    ["block.synd", 'a folder is served as `static "/assets" "public"`: it has no block'],
  ])(
    "%s is refused",
    (file, message) => {
      const run = synd(["check", file]);
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain(message);
    },
    caseTimeoutMs,
  );
});
