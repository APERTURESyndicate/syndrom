// @syndrom/mcp as a client meets it: a program is built and spoken to over its stdin and stdout.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const root = join(import.meta.dir, "..");
const caseTimeoutMs = 240_000;

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-mcp-"));
  cpSync(join(root, "packages", "mcp"), join(dir, "mcp"), { recursive: true });
});
afterAll(() => removeFolder(dir));

function built(project: string): string {
  const out = join(dir, `program-${project.replaceAll(/[\\/]/g, "-")}${isWindows ? ".exe" : ""}`);
  const run = Bun.spawnSync([...command, "build", "src/main.synd", "--out", out], { cwd: join(dir, project) });
  expect(run.stderr.toString("utf8")).toBe("");
  expect(run.exitCode).toBe(0);
  return out;
}

type Answer = { id: unknown; result?: Record<string, any>; error?: { code: number; message: string } };

function talk(program: string, lines: (string | object)[]): { answers: Answer[]; stderr: string; exit: number | null } {
  const input = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  const run = Bun.spawnSync([program], { cwd: dir, stdin: Buffer.from(input), timeout: 30_000, windowsHide: true });
  const answers = run.stdout.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Answer);
  return { answers, stderr: run.stderr.toString("utf8"), exit: run.exitCode };
}

const ask = (id: number, method: string, params: object = {}) => ({ jsonrpc: "2.0", id, method, params });
const call = (id: number, name: string, args: object = {}) => ask(id, "tools/call", { name, arguments: args });

test(
  "the notes server answers, and what it prints goes to stderr",
  () => {
    const { answers, stderr, exit } = talk(built("mcp/examples/notes"), [
      ask(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {} }),
      { jsonrpc: "2.0", method: "notifications/initialized" },
      ask(2, "tools/list"),
      call(3, "add_note", { title: "Café", body: "2 l" }),
      call(4, "search_notes", { text: "2 l" }),
      ask(5, "ping"),
    ]);
    expect(exit).toBe(0);
    expect(answers.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5]);
    expect(answers[0]?.result?.protocolVersion).toBe("2025-11-25");
    expect(answers[1]?.result?.tools.map((tool: { name: string }) => tool.name)).toEqual(["add_note", "search_notes"]);
    expect(answers[3]?.result?.content[0].text).toBe("Café: 2 l");
    expect(stderr).toContain("saved Café");
  },
  caseTimeoutMs,
);

const crashing = `use std/io
use pkg/mcp

struct:json Item
	at(int)

fn:safe item wanted(Item) -> mcp.Reply
	xs [1, 2]
	io.write "half a line "
	print "looking at {wanted.at}"
	io.write "no end of line"
	io.flush
	ret mcp.text "{xs.(wanted.at)}"

fn setup server(mcp.Server):mut
	server:mut.tool "item" "One item" (Item 1) item

main
	mcp.serve "crash" "1.0.0" setup
`;

test(
  "a trap ends one request and not the server",
  () => {
    const project = join(dir, "crash");
    cpSync(join(dir, "mcp", "examples", "notes"), project, { recursive: true });
    writeFileSync(join(project, "project.synx"), 'project\n  name "crash"\n  entry "src/main.synd"\ndeps\n  mcp "path:../mcp"\nallow\n  mcp "env programs"\n');
    writeFileSync(join(project, "src", "main.synd"), crashing);
    const { answers, stderr, exit } = talk(built("crash"), [call(1, "item", { at: 0 }), call(2, "item", { at: 9 }), call(3, "item", { at: 1 })]);
    expect(exit).toBe(0);
    expect(answers.map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(answers[0]?.result?.content[0].text).toBe("1");
    expect(answers[1]?.error?.code).toBe(-32603);
    expect(answers[2]?.result?.content[0].text).toBe("2");
    expect(stderr).toContain("trap:");
    expect(stderr).toContain("no end of line");
  },
  caseTimeoutMs,
);
