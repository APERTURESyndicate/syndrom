// Speaks with `synd lsp` the way an editor does: for the tests and for tools/lsp-speed.ts.
import { pathToFileURL } from "node:url";

export type Place = { line: number; character: number };
export type Range = { start: Place; end: Place };
export type Location = { uri: string; range: Range };
export type Shown = { range: Range; severity: number; code: string; source: string; message: string; tags: number[] };
type Message = { id?: number | string | null; method?: string; result?: unknown; error?: { code: number; message: string }; params?: { uri: string; version?: number; diagnostics: Shown[] } };

export const uriOf = (path: string): string => pathToFileURL(path).href;

// Where the mark stands in the text, and the text without it.
export function placeOf(text: string, offset: number): Place {
  const lines = text.slice(0, offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 };
}

export class LspError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class Client {
  readonly child;
  // The last thing said about every file, and how many times anything was said.
  readonly shown = new Map<string, Shown[]>();
  readonly versions = new Map<string, number | undefined>();
  published = 0;
  readonly strays: Message[] = [];
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (why: Error) => void }>();
  private readonly watchers = new Set<() => void>();
  private rest = Buffer.alloc(0);
  private lastId = 0;
  // One message goes after the other, each when the one before it has been taken.
  private sending: Promise<unknown> = Promise.resolve();
  private unsent = 0;
  isOver = false;

  // What the server says to the terminal goes to `hear`, if there is one.
  constructor(command: string[], cwd = process.cwd(), env: Record<string, string | undefined> = process.env, hear?: (text: string) => void) {
    this.child = Bun.spawn(command, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: hear ? "pipe" : "inherit", windowsHide: true });
    if (hear && this.child.stderr) void this.overhear(this.child.stderr, hear);
    void this.listen();
  }

  private async overhear(stream: ReadableStream<Uint8Array>, hear: (text: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of stream) hear(decoder.decode(chunk, { stream: true }));
  }

  private async listen(): Promise<void> {
    for await (const chunk of this.child.stdout) {
      this.rest = Buffer.concat([this.rest, chunk]);
      for (;;) {
        const head = this.rest.indexOf("\r\n\r\n");
        if (head < 0) break;
        const size = Number(/^Content-Length: (\d+)$/.exec(this.rest.subarray(0, head).toString())?.[1]);
        if (!Number.isInteger(size)) throw new Error(`not a header: ${this.rest.subarray(0, head).toString()}`);
        if (this.rest.length < head + 4 + size) break;
        this.hear(JSON.parse(this.rest.subarray(head + 4, head + 4 + size).toString()) as Message);
        this.rest = this.rest.subarray(head + 4 + size);
      }
    }
    this.isOver = true;
    for (const { reject } of this.waiting.values()) reject(new Error(`the server has exited: ${await this.child.exited}`));
    this.waiting.clear();
    for (const wake of this.watchers) wake();
  }

  private hear(message: Message): void {
    if (message.method === "textDocument/publishDiagnostics" && message.params) {
      this.published += 1;
      this.shown.set(message.params.uri, message.params.diagnostics);
      this.versions.set(message.params.uri, message.params.version);
      for (const wake of this.watchers) wake();
      return;
    }
    const asked = typeof message.id === "number" ? this.waiting.get(message.id) : undefined;
    if (!asked) {
      this.strays.push(message);
      for (const wake of this.watchers) wake();
      return;
    }
    this.waiting.delete(message.id as number);
    if (message.error) asked.reject(new LspError(message.error.code, message.error.message));
    else asked.resolve(message.result);
  }

  raw(bytes: string | Uint8Array): void {
    this.unsent += 1;
    this.sending = this.sending
      .then(async () => {
        await this.child.stdin.write(bytes);
        await this.child.stdin.flush();
      })
      // A server that has exited takes nothing more; `listen` tells about it.
      .catch(() => undefined)
      .then(() => (this.unsent -= 1));
  }

  private send(message: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
    this.raw(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }

  notify(method: string, params: object = {}): void {
    this.send({ method, params });
  }

  ask<T = unknown>(method: string, params: object | null = {}): Promise<T> {
    const id = ++this.lastId;
    const answer = new Promise<unknown>((resolve, reject) => this.waiting.set(id, { resolve, reject }));
    this.send({ id, method, params });
    return answer as Promise<T>;
  }

  async start(capabilities: object = {}): Promise<unknown> {
    const answer = await this.ask("initialize", { processId: null, rootUri: null, capabilities });
    this.notify("initialized");
    return answer;
  }

  open(uri: string, text: string, version = 1): void {
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId: "syndrom", version, text } });
  }

  change(uri: string, text: string, version: number): void {
    this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
  }

  at<T = unknown>(method: string, uri: string, position: Place, more: object = {}): Promise<T> {
    return this.ask<T>(`textDocument/${method}`, { textDocument: { uri }, position, ...more });
  }

  // Waits until what has been said is as it should be.
  async until(check: () => boolean, what = "a response", ms = 20_000): Promise<void> {
    const end = performance.now() + ms;
    while (!check()) {
      const left = end - performance.now();
      if (left <= 0 || this.isOver) throw new Error(`timed out waiting for: ${what}; ${this.unsent} messages not taken, the server ${this.isOver ? "has exited" : "is running"}; said ${JSON.stringify([...this.shown])}`);
      let wake = (): void => undefined;
      await Promise.race([new Promise<void>((resolve) => this.watchers.add((wake = resolve))), Bun.sleep(left)]);
      this.watchers.delete(wake);
    }
  }

  // The diagnostics of this version of the text.
  async diagnostics(uri: string, version: number): Promise<Shown[]> {
    await this.until(() => this.versions.get(uri) === version, `errors of version ${version}`);
    return this.shown.get(uri) ?? [];
  }

  async stop(): Promise<number> {
    await this.ask("shutdown", null);
    this.notify("exit");
    return this.child.exited;
  }
}
