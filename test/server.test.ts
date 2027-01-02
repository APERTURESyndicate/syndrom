import { dlopen } from "bun:ffi";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInHiddenConsole } from "./hidden-console.ts";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { hasSpec, programs } from "./spec-examples.ts";
import { command } from "./synd.ts";
import { Tls13 } from "./tls13.ts";

const folder = mkdtempSync(join(tmpdir(), "syndrom-server-"));
const caseTimeoutMs = 60_000;
const certificates = readFileSync(join(import.meta.dir, "../conformance/std/https.synd"), "utf8").split("\n").filter((line) => /^(CHAIN|KEY):const /.test(line));

afterAll(() => removeFolder(folder));

async function build(name: string, source: string): Promise<string> {
  const file = join(folder, `${name}.synd`);
  const exe = join(folder, `${name}.exe`);
  writeFileSync(file, source);
  const run = Bun.spawn([...command, "build", file, "--out", exe], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect([await new Response(run.stdout).text(), await new Response(run.stderr).text(), await run.exited]).toEqual(["", "", 0]);
  return exe;
}

async function reach(url: string, init?: BunFetchRequestInit): Promise<Response> {
  for (let left = 100; ; left--) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (left === 0) throw error;
      await Bun.sleep(20);
    }
  }
}

test.skipIf(!hasSpec)(
  "example №8 from the specification answers as written",
  async () => {
    const source = programs().find((one) => one.source.includes('route post "/player"'))?.source ?? "";
    const exe = await build("players", source.replace("server 8080", "server 27820"));
    const run = Bun.spawn([exe], { stdout: "pipe", stderr: "pipe" });
    const base = "http://127.0.0.1:27820";
    try {
      const pong = await reach(`${base}/ping`);
      expect([pong.status, pong.headers.get("content-type"), await pong.text()]).toEqual([200, "application/json", '"pong"']);
      const made = await fetch(`${base}/player`, { method: "POST", body: '{"name": "Alex", "level": 3}' });
      expect([made.status, await made.json()]).toEqual([200, { msg: "Создан Alex (ур. 3)" }]);
      const bad = await fetch(`${base}/player`, { method: "POST", body: '{"name": "Alex", "level": 0}' });
      expect(bad.status).toBe(400);
      expect(await bad.text()).toStartWith("Неверный JSON: level");
    } finally {
      run.kill();
      await run.exited;
    }
  },
  caseTimeoutMs,
);

test.skipIf(!isWindows)(
  "Ctrl+C stops the server, and the program goes on",
  async () => {
    const exe = await build(
      "stop",
      'use std/net\n\nmain\n\ttask\n\t\tsleep 100\n\t\tprint "ready"\n\tserver 27821\n\t\troute get "/"\n\t\t\tret "ok"\n\tprint "after"\n',
    );
    const run = await runInHiddenConsole({ cmd: [exe], cwd: folder, ctrlCAt: { text: "ready" } });
    expect(run).toEqual({ exit: 0, stdout: "ready\nafter\n", stderr: "", codePage: 866 });
  },
  caseTimeoutMs,
);

// Connects and breaks the connection off with a reset; no socket of Bun can do that.
function knock(port: number): void {
  const { symbols, close } = dlopen("ws2_32.dll", {
    socket: { args: ["i32", "i32", "i32"], returns: "u64" },
    connect: { args: ["u64", "ptr", "i32"], returns: "i32" },
    setsockopt: { args: ["u64", "i32", "i32", "ptr", "i32"], returns: "i32" },
    closesocket: { args: ["u64"], returns: "i32" },
  });
  const address = new Uint8Array(16);
  address.set([2, 0, port >> 8, port & 255, 127, 0, 0, 1]);
  const one = symbols.socket(2, 1, 6);
  expect(symbols.connect(one, address, 16)).toBe(0);
  symbols.setsockopt(one, 0xffff, 0x80, new Uint8Array([1, 0, 0, 0]), 4);
  symbols.closesocket(one);
  close();
}

test.skipIf(!isWindows)(
  "one who changed their mind while waiting to be accepted does not get in the way of the next",
  async () => {
    const exe = await build(
      "knock",
      'use std/net\n\nfn:safe go\n\tinbox net.listen:pass 0\n\tgate net.listen:pass 0\n\tprint "{inbox.port} {gate.port}"\n\tdrop (gate.accept:pass)\n\tconn inbox.accept:pass\n\tprint (conn.read_line:pass or "-")\n\nmain\n\tmatch go:safe\n\t\tok _ -> pass\n\t\terr e -> print "{e}"\n',
    );
    const run = Bun.spawn([exe], { stdout: "pipe", stderr: "pipe" });
    const said = run.stdout.getReader();
    const next = async (): Promise<string> => new TextDecoder().decode((await said.read()).value);
    const [port = 0, gate = 0] = (await next()).split(" ").map(Number);
    const call = (to: number, text: string) =>
      Bun.connect({ hostname: "127.0.0.1", port: to, socket: { open: (socket) => void socket.write(text), data() {} } });
    for (let i = 0; i < 20; i++) knock(port);
    await call(port, "I am here\n");
    await call(gate, "");
    expect([await next(), await new Response(run.stderr).text(), await run.exited]).toEqual(["I am here\n", "", 0]);
  },
  caseTimeoutMs,
);

test(
  "messages of TLS with nothing in them neither hold the server up nor go on for ever",
  async () => {
    const lines = ["use std/net", "", ...certificates, "", "main", "\twho net.Identity.new:safe CHAIN KEY or (exit 1)", "\tserver port: 27826 identity: who timeout: 3_s", '\t\troute get "/"', '\t\t\tret "here"', ""];
    const exe = await build("empty", lines.join("\n"));
    const run = Bun.spawn([exe], { stdout: "pipe", stderr: "pipe" });
    const ask = async (): Promise<string> => (await reach("https://localhost:27826/", { tls: { rejectUnauthorized: false }, keepalive: false })).text();
    try {
      expect(await ask()).toBe("here");
      for (const make of [(peer: Tls13) => peer.update(), (peer: Tls13) => peer.nothing()]) {
        const peer = await new Tls13(connect(27826, "127.0.0.1")).agree("localhost");
        const from = performance.now();
        const flood = async (): Promise<void> => {
          while (!peer.isOver && performance.now() - from < 10_000) {
            peer.socket.write(Buffer.concat(Array.from({ length: 2000 }, () => make(peer))));
            await Bun.sleep(20);
          }
        };
        const over = flood();
        expect(await ask()).toBe("here");
        await over;
        expect(peer.isOver).toBe(true);
      }
      expect(await ask()).toBe("here");
    } finally {
      run.kill();
      await run.exited;
    }
  },
  caseTimeoutMs,
);

test(
  "a form of a browser with files, and a file that goes back in parts",
  async () => {
    const source = [
      "use std/net",
      "",
      "main",
      "\tserver 27834",
      '\t\troute post "/photo" req',
      "\t\t\tform req.form:pass",
      '\t\t\tphoto form.file "photo" or ret 400 "choose a photo"',
      "\t\t\tret (file_response photo.data photo.name download: true)",
      '\t\troute post "/said" req',
      "\t\t\tform req.form:pass",
      '\t\t\tret "{form.text "who" or "?"}|{form.texts "tag"}|{(form.files "docs").len}"',
      "",
    ];
    const run = Bun.spawn([await build("forms", source.join("\n"))], { stdout: "pipe", stderr: "pipe" });
    const base = "http://127.0.0.1:27834";
    const bytes = crypto.getRandomValues(new Uint8Array(60_000));
    const photo = Buffer.concat(Array.from({ length: 50 }, () => bytes));
    const send = (at: string, fields: [string, string | File][], headers = {}): Promise<Response> => {
      const body = new FormData();
      for (const [name, value] of fields) body.append(name, value);
      return reach(`${base}${at}`, { method: "POST", body, headers });
    };
    try {
      const file = new File([photo], "мой кот.png", { type: "image/png" });
      const back = await send("/photo", [["who", "Анна"], ["photo", file]]);
      expect([back.status, back.headers.get("content-type"), back.headers.get("content-disposition")]).toEqual([
        200,
        "image/png",
        `attachment; filename="___ ___.png"; filename*=UTF-8''${encodeURIComponent("мой кот.png")}`,
      ]);
      expect(Buffer.from(await back.arrayBuffer()).equals(photo)).toBe(true);
      expect((await send("/photo", [["who", "Анна"]])).status).toBe(400);
      expect((await send("/photo", [["photo", new File([new Uint8Array(9_000_000)], "a.bin")]])).status).toBe(413);
      const docs = ["1.txt", "2.txt"].map((name): [string, File] => ["docs", new File([name], name)]);
      expect(await (await send("/said", [["who", "a & c=d"], ["tag", "x"], ["tag", ""], ...docs])).text()).toBe("a & c=d|[x, ]|2");
      const plain = await fetch(`${base}/said`, { method: "POST", body: new URLSearchParams([["who", "a&b +%"], ["tag", "ё"]]) });
      expect(await plain.text()).toBe("a&b +%|[ё]|0");
      // What looks like the dividing line at every step takes no longer than anything else.
      const from = performance.now();
      const almost = `--XyZ\r\nContent-Disposition: form-data; name="who"\r\n\r\n${"\r\n--Xy\r\n--XyZ .".repeat(500_000)}\r\n--XyZ--`;
      const long = await fetch(`${base}/said`, { method: "POST", body: almost, headers: { "content-type": "multipart/form-data; boundary=XyZ" } });
      expect([long.status, (await long.text()).length]).toEqual([200, 500_000 * 15 + 5]);
      expect(performance.now() - from).toBeLessThan(3000);
    } finally {
      run.kill();
      await run.exited;
    }
  },
  caseTimeoutMs,
);

test(
  "keys of TLS that change while a task is writing neither break what it writes nor stop the one that reads",
  async () => {
    const halves = [
      "fn:safe talk inbox(net.Listener):ref who(net.Identity):ref",
      "\tconn inbox.accept:pass",
      "\tconn.secure_as:pass who",
      "\treader, writer conn:own split",
      "\tcount task count_lines reader:own",
      "\tfor i in 1..40",
      '\t\twriter.write:pass "{i};{"." repeat 200000}"',
      '\twriter.write:pass "{await count or -1}"',
      "",
      "fn:safe count_lines reader(net.Reader):own -> int",
      "\tcount 0",
      "\tloop",
      "\t\tline reader.read_line:pass or break",
      '\t\tif line == "end"',
      '\t\t\tprint "all heard"',
      "\t\t\tbreak",
      "\t\tcount += 1",
      "\tret count",
      "",
      "main",
      "\twho net.Identity.new:safe CHAIN KEY or (exit 1)",
      "\tinbox net.listen:safe 27835 or (exit 2)",
      "\tmatch talk:safe inbox who",
      '\t\tok _ -> print "over"',
      '\t\terr e -> print "{e}"',
      "",
    ];
    const exe = await build("keys", ["use std/net", "", ...certificates, "", ...halves].join("\n"));
    const run = Bun.spawn([exe], { stdout: "pipe", stderr: "pipe" });
    try {
      await Bun.sleep(300);
      const peer = await new Tls13(connect(27835, "127.0.0.1")).agree("localhost");
      // The other side is in the middle of a message that nobody takes.
      peer.socket.pause();
      for (let i = 0; i < 20; i++) {
        peer.socket.write(Buffer.concat([peer.update(true), peer.say("line\n")]));
        await Bun.sleep(10);
      }
      peer.socket.write(peer.say("end\n"));
      const said = run.stdout.getReader();
      expect(new TextDecoder().decode((await said.read()).value)).toBe("all heard\n");
      peer.socket.resume();
      const heard = await peer.hearAll();
      const wanted = Array.from({ length: 40 }, (_, at) => `${at + 1};${".".repeat(200_000)}`).join("");
      expect(heard.data.toString() === `${wanted}20`).toBe(true);
      expect(heard.updates).toBeGreaterThan(0);
      expect([new TextDecoder().decode((await said.read()).value), await run.exited]).toEqual(["over\n", 0]);
    } finally {
      run.kill();
      await run.exited;
    }
  },
  caseTimeoutMs,
);
