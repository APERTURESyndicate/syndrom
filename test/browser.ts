// A browser without a window, driven by its own protocol: programs for a page are tried in a real one. Chrome and Edge
// speak DevTools, Firefox speaks WebDriver BiDi, and Safari the older WebDriver through a program of its own.
// `SYNDROM_BROWSER` is the path of the one to take; for Safari that is /usr/bin/safaridriver.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeFolder } from "./remove.ts";

const places = [
  process.env.SYNDROM_BROWSER ?? "",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/microsoft-edge",
];

export const browserPath = places.find((path) => path !== "" && existsSync(path));

const isFirefox = /firefox/i.test(browserPath ?? "");
const isSafari = /safaridriver$/.test(browserPath ?? "");

type Reply = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } | string; message?: string; sessionId?: string };

// One open page.
export interface Tab {
  // `code` is run before those of every page that is opened after that.
  before(code: string): Promise<void>;
  open(url: string): Promise<void>;
  close(): Promise<void>;
  run(expression: string): Promise<unknown>;
  // Until the expression gives something true.
  until(expression: string, ms?: number): Promise<unknown>;
  mouse(type: "down" | "up" | "move", x: number, y: number): Promise<void>;
  key(type: "down" | "up", key: string, code: number): Promise<void>;
  // What a person sees at these points.
  colors(...points: [number, number][]): Promise<unknown>;
  shot(): Promise<Uint8Array>;
}

export interface Browser {
  // What the pages have written to their consoles; those of Safari are heard when their page is closed.
  readonly said: string[];
  page(url: string, width?: number, height?: number): Promise<Tab>;
  close(): Promise<void>;
}

export async function openBrowser(): Promise<Browser> {
  return isSafari && browserPath !== undefined ? Safari.start(browserPath) : SocketBrowser.open();
}

class SocketBrowser implements Browser {
  private last = 0;
  private readonly waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  readonly said: string[] = [];

  private constructor(
    private readonly child: Bun.Subprocess,
    private readonly folder: string,
    private readonly socket: WebSocket,
  ) {
    socket.onmessage = ({ data }) => this.hear(JSON.parse(String(data)));
  }

  static async open(): Promise<SocketBrowser> {
    if (browserPath === undefined) throw new Error("there is no browser");
    const folder = mkdtempSync(join(tmpdir(), "synd-browser-"));
    if (isFirefox) return SocketBrowser.openFirefox(browserPath, folder);
    const options = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${folder}`, "--no-first-run", "--mute-audio", "--force-device-scale-factor=1", ...(process.env.SYNDROM_GPU === "card" ? [] : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"])];
    const child = Bun.spawn([browserPath, ...options, ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank"], { stdout: "ignore", stderr: "ignore" });
    const note = join(folder, "DevToolsActivePort");
    for (let tries = 0; !existsSync(note) || !readFileSync(note, "utf8").includes("\n"); tries++) {
      if (tries > 300) throw new Error("the browser did not start");
      await Bun.sleep(50);
    }
    const [port = "", path = ""] = readFileSync(note, "utf8").split("\n");
    return new SocketBrowser(child, folder, await connected(`ws://127.0.0.1:${port}${path.trim()}`));
  }

  private static async openFirefox(path: string, folder: string): Promise<SocketBrowser> {
    const wishes = { "media.volume_scale": '"0.0"', "webgl.force-enabled": "true", "datareporting.policy.dataSubmissionEnabled": "false", "app.update.enabled": "false" };
    writeFileSync(join(folder, "user.js"), Object.entries(wishes).map(([name, value]) => `user_pref("${name}", ${value});\n`).join(""));
    // Without a window Firefox on Linux has no WebGL on a machine that has no video card: there it gets a screen of `xvfb-run`.
    const look = process.env.SYNDROM_BROWSER_WINDOW === undefined ? ["--headless"] : [];
    const child = Bun.spawn([path, ...look, "--no-remote", "--profile", folder, "--remote-debugging-port=0", "about:blank"], { stdout: "ignore", stderr: "ignore" });
    const note = join(folder, "WebDriverBiDiServer.json");
    let port: string | undefined;
    for (let tries = 0; port === undefined; tries++) {
      if (tries > 600) throw new Error("the browser did not start");
      await Bun.sleep(50);
      // It may be read in the middle of being written.
      if (existsSync(note)) port = /"ws_port":\s*(\d+)/.exec(readFileSync(note, "utf8"))?.[1];
    }
    const browser = new SocketBrowser(child, folder, await connected(`ws://127.0.0.1:${port}/session`));
    await browser.send("session.new", { capabilities: {} });
    await browser.send("session.subscribe", { events: ["log.entryAdded"] });
    return browser;
  }

  private hear(reply: Reply): void {
    if (reply.method === "Runtime.consoleAPICalled") {
      const args = (reply.params?.args ?? []) as { value?: unknown; description?: string }[];
      this.said.push(args.map(({ value, description }) => String(value ?? description)).join(" "));
    }
    if (reply.method === "log.entryAdded") this.said.push(String(reply.params?.text));
    const waiting = this.waiting.get(reply.id ?? -1);
    if (!waiting) return;
    this.waiting.delete(reply.id ?? -1);
    // DevTools put the words into the error, BiDi beside it.
    if (reply.error) waiting.reject(new Error(typeof reply.error === "string" ? `${reply.error}: ${reply.message}` : reply.error.message));
    else waiting.resolve(reply.result ?? {});
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.last;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  async page(url: string, width = 800, height = 600): Promise<Tab> {
    if (isFirefox) {
      const { context } = await this.send("browsingContext.create", { type: "tab" });
      const tab = new FirefoxTab(this, String(context));
      await this.send("browsingContext.setViewport", { context, viewport: { width, height } });
      await tab.open(url);
      return tab;
    }
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const tab = new ChromeTab(this, String(sessionId), String(targetId));
    await tab.send("Runtime.enable");
    await tab.send("Page.enable");
    await tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await tab.open(url);
    return tab;
  }

  async close(): Promise<void> {
    await this.send(isFirefox ? "browser.close" : "Browser.close").catch(() => {});
    await this.child.exited;
    removeFolder(this.folder);
  }
}

async function connected(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("the browser does not answer"));
  });
  return socket;
}

async function waitFor(tab: Tab, expression: string, ms: number): Promise<unknown> {
  const end = performance.now() + ms;
  for (;;) {
    const value = await tab.run(expression).catch(() => undefined);
    if (value) return value;
    if (performance.now() > end) throw new Error(`waited for \`${expression}\` in vain`);
    await Bun.sleep(30);
  }
}

const colorsAt = (shot: string, points: [number, number][]): string => `(async () => {
  const shot = await createImageBitmap(new Blob([Uint8Array.from(atob("${shot}"), (one) => one.charCodeAt(0))]));
  // A screen with small pixels gives a picture that is larger than the page.
  const pen = new OffscreenCanvas(innerWidth, innerHeight).getContext("2d");
  pen.imageSmoothingEnabled = false;
  pen.drawImage(shot, 0, 0, innerWidth, innerHeight);
  return JSON.stringify(${JSON.stringify(points)}.map(([x, y]) => [...pen.getImageData(x, y, 1, 1).data.slice(0, 3)].map((part) => part.toString(16).padStart(2, "0")).join("")));
})()`;

class ChromeTab implements Tab {
  constructor(
    private readonly browser: SocketBrowser,
    private readonly session: string,
    private readonly target: string,
  ) {}

  async before(code: string): Promise<void> {
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: code });
  }

  async open(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  async close(): Promise<void> {
    await this.browser.send("Target.closeTarget", { targetId: this.target });
  }

  send(method: string, params: object = {}): Promise<Record<string, unknown>> {
    return this.browser.send(method, params, this.session);
  }

  async run(expression: string): Promise<unknown> {
    const { result, exceptionDetails } = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true })) as {
      result: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  until(expression: string, ms = 20_000): Promise<unknown> {
    return waitFor(this, expression, ms);
  }

  async mouse(type: "down" | "up" | "move", x: number, y: number): Promise<void> {
    const name = { down: "mousePressed", up: "mouseReleased", move: "mouseMoved" }[type];
    await this.send("Input.dispatchMouseEvent", { type: name, x, y, button: type === "move" ? "none" : "left", buttons: type === "down" ? 1 : 0, clickCount: 1 });
  }

  async key(type: "down" | "up", key: string, code: number): Promise<void> {
    await this.send("Input.dispatchKeyEvent", { type: type === "down" ? "keyDown" : "keyUp", key, windowsVirtualKeyCode: code, ...(type === "down" && key.length === 1 && { text: key }) });
  }

  private async picture(): Promise<string> {
    return String((await this.send("Page.captureScreenshot", { format: "png" })).data);
  }

  async colors(...points: [number, number][]): Promise<unknown> {
    return JSON.parse(String(await this.run(colorsAt(await this.picture(), points))));
  }

  async shot(): Promise<Uint8Array> {
    return Buffer.from(await this.picture(), "base64");
  }
}

// The keys of the tests, as WebDriver calls them.
const driverKeys: Record<string, string> = { ArrowRight: "\uE014", ArrowLeft: "\uE012", Escape: "\uE00C", Enter: "\uE007" };

function mouseAction(type: "down" | "up" | "move", x: number, y: number): object {
  const action = type === "move" ? { type: "pointerMove", duration: 0, x: Math.round(x), y: Math.round(y) } : { type: type === "down" ? "pointerDown" : "pointerUp", button: 0 };
  return { type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [action] };
}

const keyAction = (type: "down" | "up", key: string): object => ({ type: "key", id: "keys", actions: [{ type: type === "down" ? "keyDown" : "keyUp", value: driverKeys[key] ?? key }] });

class FirefoxTab implements Tab {
  constructor(
    private readonly browser: SocketBrowser,
    private readonly context: string,
  ) {}

  async before(code: string): Promise<void> {
    await this.browser.send("script.addPreloadScript", { functionDeclaration: `() => {${code}}`, contexts: [this.context] });
  }

  async open(url: string): Promise<void> {
    await this.browser.send("browsingContext.navigate", { context: this.context, url, wait: "none" });
  }

  async close(): Promise<void> {
    await this.browser.send("browsingContext.close", { context: this.context });
  }

  async run(expression: string): Promise<unknown> {
    // Its own form of values is a tree, and JSON is the same everywhere.
    const code = `(async () => JSON.stringify(await (${expression})))()`;
    const made = (await this.browser.send("script.evaluate", { expression: code, target: { context: this.context }, awaitPromise: true, userActivation: true })) as {
      type: string;
      result?: { value?: string };
      exceptionDetails?: { text: string };
    };
    if (made.exceptionDetails) throw new Error(made.exceptionDetails.text);
    return made.result?.value === undefined ? undefined : JSON.parse(made.result.value);
  }

  until(expression: string, ms = 20_000): Promise<unknown> {
    return waitFor(this, expression, ms);
  }

  private async act(source: object): Promise<void> {
    await this.browser.send("input.performActions", { context: this.context, actions: [source] });
  }

  async mouse(type: "down" | "up" | "move", x: number, y: number): Promise<void> {
    await this.act(mouseAction(type, x, y));
  }

  async key(type: "down" | "up", key: string): Promise<void> {
    await this.act(keyAction(type, key));
  }

  private async picture(): Promise<string> {
    return String((await this.browser.send("browsingContext.captureScreenshot", { context: this.context })).data);
  }

  async colors(...points: [number, number][]): Promise<unknown> {
    return JSON.parse(String(await this.run(colorsAt(await this.picture(), points))));
  }

  async shot(): Promise<Uint8Array> {
    return Buffer.from(await this.picture(), "base64");
  }
}

// Safari always has a window, and its driver knows one page at a time.
class Safari implements Browser {
  readonly said: string[] = [];
  // What the next page is: Safari may not read a file that nobody has chosen in it, so a page comes from a server.
  shown = "";
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(this.shown, { headers: { "content-type": "text/html; charset=utf-8" } }) });

  private constructor(
    private readonly child: Bun.Subprocess,
    private readonly session: string,
  ) {}

  get address(): string {
    return `http://127.0.0.1:${this.server.port}/`;
  }

  static async start(path: string): Promise<Safari> {
    const port = 20_000 + (process.pid % 20_000);
    const child = Bun.spawn([path, "--port", String(port)], { stdout: "ignore", stderr: "ignore" });
    const address = `http://127.0.0.1:${port}/session`;
    for (let tries = 0; ; tries++) {
      const reply = await fetch(address, { method: "POST", body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: "safari" } } }) }).catch(() => undefined);
      const { value } = ((await reply?.json()) ?? {}) as { value?: { sessionId?: string; message?: string } };
      if (value?.sessionId) {
        const safari = new Safari(child, `${address}/${value.sessionId}`);
        await safari.ask("POST", "/timeouts", { script: 120_000 });
        return safari;
      }
      if (value?.message || tries > 300) throw new Error(`the browser did not start: ${value?.message ?? "no answer"}`);
      await Bun.sleep(100);
    }
  }

  async ask(method: string, path: string, body?: object): Promise<unknown> {
    const reply = await fetch(`${this.session}${path}`, { method, ...(body && { body: JSON.stringify(body) }) });
    const { value } = (await reply.json()) as { value: unknown };
    if (!reply.ok) throw new Error(`${path}: ${JSON.stringify(value)}`);
    return value;
  }

  async page(url: string, width = 800, height = 600): Promise<Tab> {
    const tab = new SafariTab(this);
    await this.ask("POST", "/url", { url: "about:blank" });
    // The size that can be asked for is that of the window with its bars.
    await this.ask("POST", "/window/rect", { x: 0, y: 0, width, height: height + 100 });
    const inside = (await tab.run("({ width: innerWidth, height: innerHeight })")) as { width: number; height: number };
    await this.ask("POST", "/window/rect", { x: 0, y: 0, width: 2 * width - inside.width, height: 2 * height + 100 - inside.height });
    await tab.open(url);
    return tab;
  }

  async close(): Promise<void> {
    await this.ask("DELETE", "").catch(() => {});
    this.child.kill();
    await this.child.exited;
    await this.server.stop(true);
  }
}

const hearing = `
window.consoleSaid = [];
const { log } = console;
console.log = (...words) => {
  consoleSaid.push(words.join(" "));
  log(...words);
};`;

class SafariTab implements Tab {
  private readonly codes = [hearing];

  constructor(private readonly safari: Safari) {}

  async before(code: string): Promise<void> {
    this.codes.push(code);
  }

  async open(url: string): Promise<void> {
    let place = url;
    if (url.startsWith("file:")) {
      // The driver runs nothing before a page does, so the code goes into the page.
      const head = '<meta charset="utf-8">';
      this.safari.shown = readFileSync(fileURLToPath(url), "utf8").replace(head, () => `${head}\n<script>${this.codes.join("\n")}</script>`);
      place = this.safari.address;
    }
    await this.safari.ask("POST", "/url", { url: place });
  }

  async close(): Promise<void> {
    this.safari.said.push(...((await this.run("window.consoleSaid ?? []")) as string[]));
    await this.safari.ask("POST", "/url", { url: "about:blank" });
  }

  async run(expression: string): Promise<unknown> {
    const script = `const tell = arguments[arguments.length - 1];
      (async () => JSON.stringify(await (${expression})))().then((made) => tell({ made }), (error) => tell({ wrong: String(error?.stack ?? error) }));`;
    const { made, wrong } = (await this.safari.ask("POST", "/execute/async", { script, args: [] })) as { made?: string; wrong?: string };
    if (wrong) throw new Error(wrong);
    return made === undefined || made === null ? undefined : JSON.parse(made);
  }

  until(expression: string, ms = 20_000): Promise<unknown> {
    return waitFor(this, expression, ms);
  }

  async mouse(type: "down" | "up" | "move", x: number, y: number): Promise<void> {
    await this.safari.ask("POST", "/actions", { actions: [mouseAction(type, x, y)] });
  }

  async key(type: "down" | "up", key: string): Promise<void> {
    await this.safari.ask("POST", "/actions", { actions: [keyAction(type, key)] });
    // The driver holds back that a letter was let go, and the next key is lost in its place.
    if (type === "up") await this.safari.ask("DELETE", "/actions");
  }

  private async picture(): Promise<string> {
    return String(await this.safari.ask("GET", "/screenshot"));
  }

  async colors(...points: [number, number][]): Promise<unknown> {
    return JSON.parse(String(await this.run(colorsAt(await this.picture(), points))));
  }

  async shot(): Promise<Uint8Array> {
    return Buffer.from(await this.picture(), "base64");
  }
}
