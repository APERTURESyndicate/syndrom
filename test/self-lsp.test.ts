// `synd lsp` in the compiler of self/: a conversation with the server about everything that an editor asks.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Glob } from "bun";
import { lexFile } from "../compiler/src/lex/lexer.ts";
import type { Token } from "../compiler/src/lex/token.ts";
import { Client, type Location, LspError, type Place, placeOf, type Range, type Shown, uriOf } from "../tools/lsp-client.ts";
import { buildSelf, exe } from "../tools/self-check.ts";

const root = resolve(import.meta.dir, "..");
const caseTimeoutMs = 240_000;
const alive: Client[] = [];
let folder = "";
let count = 0;

beforeAll(() => {
  buildSelf();
  folder = realpathSync(mkdtempSync(join(tmpdir(), "synd-lsp-")));
}, 200_000);
afterAll(() => {
  for (const client of alive) client.child.kill();
  rmSync(folder, { recursive: true, force: true });
});

function connect(): Client {
  const client = new Client([exe, "lsp"], root);
  alive.push(client);
  return client;
}

async function started(capabilities: object = {}): Promise<Client> {
  const client = connect();
  await client.start(capabilities);
  return client;
}

// Files on the disk in a folder of their own.
function project(files: Record<string, string>): (name: string) => string {
  const home = join(folder, `п р${++count}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  return (name) => uriOf(join(home, name));
}

// `‸` in a text marks a place; the places come in their order.
function marked(source: string): { text: string; places: Place[] } {
  const parts = source.split("‸");
  const text = parts.join("");
  let at = 0;
  const places = parts.slice(0, -1).map((part) => placeOf(text, (at += part.length)));
  return { text, places };
}

function cut(text: string, { start, end }: Range): string {
  const line = text.split("\n")[start.line] ?? "";
  return start.line === end.line ? line.slice(start.character, end.character) : "…";
}

const told = (shown: Shown[]): string[] => shown.map(({ code, message, range }) => `${code} ${range.start.line}:${range.start.character}-${range.end.character} ${message}`);

async function opened(source: string, name = "main.synd"): Promise<{ client: Client; uri: string; text: string; places: Place[]; shown: Shown[] }> {
  const { text, places } = marked(source);
  const uri = project({ [name]: text })(name);
  const client = await started();
  client.open(uri, text);
  return { client, uri, text, places, shown: await client.diagnostics(uri, 1) };
}

const codeOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    (value) => value,
    (error: unknown) => (error instanceof LspError ? error.code : error),
  );
const whyOf = (work: Promise<unknown>): Promise<string> => work.then(JSON.stringify, (error: Error) => error.message);

describe("a conversation", () => {
  test("initialize names the capabilities; before it the server does not answer, and after shutdown neither", async () => {
    const client = connect();
    expect(await codeOf(client.ask("textDocument/hover"))).toBe(-32002);
    client.notify("textDocument/didOpen", { textDocument: { uri: "file:///x.synd", text: "main\n\ty\n", version: 1 } });
    const { capabilities, serverInfo } = (await client.start()) as { capabilities: Record<string, unknown>; serverInfo: { name: string } };
    expect(serverInfo.name).toBe("synd");
    expect(capabilities.positionEncoding).toBe("utf-16");
    for (const name of ["hover", "definition", "references", "rename", "documentSymbol", "documentFormatting", "completion", "signatureHelp", "semanticTokens"])
      expect(`${name} ${Boolean(capabilities[`${name}Provider`])}`).toBe(`${name} true`);
    expect(await codeOf(client.ask("initialize"))).toBe(-32600);
    expect(await codeOf(client.ask("workspace/чего-то нет"))).toBe(-32601);
    expect(await codeOf(client.ask("textDocument/hover"))).toBe(-32602);
    client.notify("$/cancelRequest", { id: 1 });
    client.notify("workspace/unknown", { a: [1] });
    expect(await client.ask("shutdown", null)).toBeNull();
    expect(await codeOf(client.ask("textDocument/hover"))).toBe(-32600);
    client.notify("exit");
    expect(await client.child.exited).toBe(0);
    expect(client.strays).toEqual([]);
    expect(client.published).toBe(0);
  }, caseTimeoutMs);

  test("broken input gets an error response, and the server goes on working", async () => {
    const client = await started();
    const packed = (body: string | Uint8Array, head = `Content-Length: ${Buffer.byteLength(body)}`): Buffer => Buffer.concat([Buffer.from(`${head}\r\n\r\n`), Buffer.from(body)]);
    const codes = async (bytes: Uint8Array, wanted: number): Promise<void> => {
      const before = client.strays.length;
      client.raw(bytes);
      await client.until(() => client.strays.length > before, "the refusal");
      expect(client.strays.at(-1)).toMatchObject({ id: null, error: { code: wanted } });
    };
    await codes(packed("{не json"), -32700);
    await codes(packed(new Uint8Array([0x22, 0xff, 0xfe, 0x22])), -32700);
    await codes(Buffer.from("Content-Type: x\r\n\r\n"), -32700);
    await codes(Buffer.from("Content-Length: -5\r\n\r\n"), -32700);
    await codes(Buffer.from("Content-Length: 99999999999999999999\r\n\r\n"), -32700);
    await codes(packed("[1, 2]"), -32600);
    await codes(packed("{}"), -32600);
    await codes(packed('{"jsonrpc":"2.0","method":5,"params":[]}'), -32600);
    // Parameters of a wrong shape.
    client.notify("textDocument/didOpen", { textDocument: 5 });
    client.notify("textDocument/didChange", { textDocument: { uri: "file:///нет.synd" }, contentChanges: "x" });
    client.notify("textDocument/didClose");
    expect(await codeOf(client.ask("textDocument/completion", { textDocument: { uri: "file:///нет.synd" } }))).toBeNull();
    // The head may have more lines, in any letters; a message may come in pieces.
    const body = Buffer.from('{"jsonrpc":"2.0","id":"буква","method":"textDocument/hover","params":{"textDocument":{"uri":"file:///x"}}}');
    const whole = packed(body, `content-type: utf-8\r\ncontent-length:  ${body.length}`);
    const before = client.strays.length;
    for (const [from, to] of [[0, 7], [7, 60], [60, 75], [75, whole.length]] as const) {
      client.raw(whole.subarray(from, to));
      await Bun.sleep(20);
    }
    await client.until(() => client.strays.length > before, "the response to a message sent in parts");
    expect(client.strays.at(-1)).toMatchObject({ id: "буква", result: null });
    expect(await client.stop()).toBe(0);
  }, caseTimeoutMs);

  test("closed input is the end of work", async () => {
    for (const rest of ["", "Content-Length: 500\r\n\r\n{", "Content-Le"]) {
      const { client } = await opened("main\n\tprint 5\n");
      client.raw(rest);
      await client.child.stdin.end();
      expect(await client.child.exited).toBe(1);
    }
    const early = connect();
    await early.child.stdin.end();
    expect(await early.child.exited).toBe(1);
  }, caseTimeoutMs);
});

describe("errors", () => {
  test("appear, change and disappear; the version is the one that was checked", async () => {
    const { client, uri, shown } = await opened('main\n\tprint "мир 😀{y}"\n');
    expect(told(shown)).toEqual(["E2001 1:15-16 unknown name `y`"]);
    expect(shown[0]).toMatchObject({ severity: 1, source: "synd" });
    client.change(uri, "main\n\ty 5\n", 2);
    const [unused] = await client.diagnostics(uri, 2);
    expect(unused).toMatchObject({ code: "W2001", severity: 2, tags: [1] });
    client.change(uri, "main\n\ty 5\n\tprint (y\n", 3);
    expect((await client.diagnostics(uri, 3)).map(({ code }) => code)).toEqual(["E1101"]);
    client.change(uri, "main\n\ty 5\n\tprint y\n", 4);
    expect(await client.diagnostics(uri, 4)).toEqual([]);
    expect(await client.stop()).toBe(0);
  }, caseTimeoutMs);

  test("in UTF-8 places are counted in bytes", async () => {
    const client = await started({ general: { positionEncodings: ["utf-8", "utf-16"] } });
    const uri = project({})("a.synd");
    client.open(uri, 'main\n\tслово 5\n\tprint "😀{слово} {y}"\n');
    expect(told(await client.diagnostics(uri, 1))).toEqual(["E2001 2:26-27 unknown name `y`"]);
    expect(await client.at<{ range: Range }>("hover", uri, { line: 2, character: 14 })).toMatchObject({ range: { start: { line: 2, character: 13 }, end: { line: 2, character: 23 } } });
    await client.stop();
  }, caseTimeoutMs);

  test("an edit of a piece instead of the whole text", async () => {
    const { client, uri } = await opened('main\n\tprint "мир 😀"\n');
    client.notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [
        { range: { start: { line: 1, character: 12 }, end: { line: 1, character: 14 } }, text: "{y}" },
        { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, text: "\ty 7\n" },
      ],
    });
    expect(await client.diagnostics(uri, 2)).toEqual([]);
    expect(await client.at("definition", uri, { line: 2, character: 13 })).toMatchObject({ range: { start: { line: 1, character: 1 } } });
    await client.stop();
  }, caseTimeoutMs);

  test("half of an emoji does not lose the edit or shift places", async () => {
    const { client, uri } = await opened('main\n\tprint "мир 😀"\n');
    client.change(uri, 'main\n\ty 7\n\tprint "\ud83d {y}"\n', 2);
    expect(await client.diagnostics(uri, 2)).toEqual([]);
    expect(await client.at("definition", uri, { line: 2, character: 11 })).toMatchObject({ range: { start: { line: 1, character: 1 } } });
    // A whole one, though written as two, stays what it is; a backslash of the text itself begins nothing.
    const params = JSON.stringify({ textDocument: { uri, version: 3 }, contentChanges: [{ text: 'main\n\ty 7\n\tprint "😀 \\\\ud83d {y}"\n' }] }).replace("😀", "\\ud83d\\uDE00");
    const body = `{"jsonrpc":"2.0","method":"textDocument/didChange","params":${params}}`;
    client.raw(Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
    expect(await client.diagnostics(uri, 3)).toEqual([]);
    expect(await client.at("definition", uri, { line: 2, character: 20 })).toMatchObject({ range: { start: { line: 1, character: 1 } } });
    await client.stop();
  }, caseTimeoutMs);

  test("ownership and the remarks of lint", async () => {
    const { client, shown } = await opened('use std/fs\n\nfn eat items(list<int>):own\n\tprint items.len\n\nmain\n\titems [1]\n\teat items:own\n\tprint items.len\n');
    expect(shown.map(({ code, severity }) => `${code} ${severity}`).toSorted()).toEqual(["E3001 1", "W8001 3"]);
    await client.stop();
  }, caseTimeoutMs);

  test("the same as in synd check", async () => {
    const names = readdirSync(join(root, "conformance", "fail")).filter((name) => name.endsWith(".synd"));
    const client = await started();
    const queue = names.filter((_, at) => at % 4 === 0);
    const wrong: string[] = [];
    let checked = 0;
    const work = async (): Promise<void> => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const file = join(root, "conformance", "fail", name);
        const child = Bun.spawn([exe, "check", file, "--diagnostic-format", "json"], { stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        const wanted = `${out}\n${err}`
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line) as { code: string; message: string; file: string; line: number })
          .filter((one) => resolve(one.file) === file)
          .map(({ code, line, message }) => `${line} ${code} ${message}`);
        client.open(uriOf(file), await Bun.file(file).text());
        const shown = await client.diagnostics(uriOf(file), 1);
        const found = shown.filter(({ severity }) => severity < 3).map(({ code, range, message }) => `${range.start.line + 1} ${code} ${message}`);
        client.notify("textDocument/didClose", { textDocument: { uri: uriOf(file) } });
        if (JSON.stringify(wanted.toSorted()) !== JSON.stringify(found.toSorted())) wrong.push(`${name}: ${JSON.stringify(wanted)} ≠ ${JSON.stringify(found)}`);
        checked += 1;
      }
    };
    await Promise.all([work(), work(), work()]);
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(20);
    await client.stop();
  }, 120_000);
});

const TWO = {
  "project.synx": "project\n  name two\n  version \"1.0.0\"\n  entry \"main.synd\"\n",
  "main.synd": 'use hero\n\nmain\n\tone hero.new_hero "Лира"\n\tprint "{one.power} {hero.cheer one}"\n',
  "hero.synd": '// The one who goes first.\nstruct:pub Hero\n\tname(str)\n\t// How much strength they have.\n\tpower(int)\n\nfn:pub new_hero name(str) -> Hero\n\tret Hero (name clone) 7\n\nfn:pub cheer who(Hero) -> str\n\tret "{who.name}: {who.power}"\n',
};

describe("a program of several files", () => {
  test("an unsaved module is seen by those that refer to it", async () => {
    const at = project(TWO);
    const client = await started();
    client.open(at("main.synd"), TWO["main.synd"]);
    expect(await client.diagnostics(at("main.synd"), 1)).toEqual([]);
    client.open(at("hero.synd"), TWO["hero.synd"]);
    expect(await client.diagnostics(at("hero.synd"), 1)).toEqual([]);
    client.change(at("hero.synd"), TWO["hero.synd"].replace("fn:pub cheer", "fn:pub greet"), 2);
    await client.until(() => (client.shown.get(at("main.synd")) ?? []).length > 0, "errors in main.synd");
    expect(told(client.shown.get(at("main.synd")) ?? [])[0]).toContain("cheer");
    // The file on the disk is still right, and counts again when the editor has closed its own.
    client.notify("textDocument/didClose", { textDocument: { uri: at("hero.synd") } });
    await client.until(() => client.shown.get(at("main.synd"))?.length === 0, "fixes in main.synd");
    await client.stop();
  }, caseTimeoutMs);

  test("an error in a module that is not open is shown in that module", async () => {
    const at = project({ ...TWO, "hero.synd": TWO["hero.synd"].replace("who.power", "who.might") });
    const client = await started();
    client.open(at("main.synd"), TWO["main.synd"]);
    await client.until(() => (client.shown.get(at("hero.synd")) ?? []).length > 0, "errors in hero.synd");
    expect(told(client.shown.get(at("hero.synd")) ?? [])[0]).toContain("might");
    client.notify("textDocument/didClose", { textDocument: { uri: at("main.synd") } });
    await client.until(() => client.shown.get(at("hero.synd"))?.length === 0, "an empty list after closing");
    await client.stop();
  }, caseTimeoutMs);

  test("a function of a mod and `before` are renamed together", async () => {
    const source = "use before\n\n// Twice as fast.\nfn:export ‸growth country(int) -> int\n\tret (before.‸growth country) * 2\n\nfn:export third x(int) -> int\n\tret growth x\n";
    const { client, uri, text, places, shown } = await opened(source);
    expect(shown).toEqual([]);
    for (const place of places) {
      const found = await client.at<Location[]>("references", uri, place, { context: { includeDeclaration: true } });
      expect(found.map(({ range }) => range.start.line)).toEqual([3, 4, 7]);
      const { changes } = await client.at<{ changes: Record<string, { range: Range }[]> }>("rename", uri, place, { newName: "rise" });
      expect(Object.values(changes).flat().map(({ range }) => cut(text, range))).toEqual(["growth", "growth", "growth"]);
      expect((await client.at<Location>("definition", uri, place)).range.start.line).toBe(3);
    }
    expect(await client.at<object>("completion", uri, places[1] as Place)).toEqual(expect.arrayContaining([expect.objectContaining({ label: "growth" }), expect.objectContaining({ label: "third" })]));
  }, caseTimeoutMs);

  test("references and rename go through both files", async () => {
    const at = project(TWO);
    const client = await started();
    const main = at("main.synd");
    const hero = at("hero.synd");
    client.open(main, TWO["main.synd"]);
    await client.diagnostics(main, 1);
    const place = placeOf(TWO["main.synd"], TWO["main.synd"].indexOf("power"));
    const found = await client.at<Location[]>("references", main, place, { context: { includeDeclaration: true } });
    expect(found.map(({ uri, range }) => `${uri === main ? "main" : "hero"} ${range.start.line}`).toSorted()).toEqual(["hero 10", "hero 4", "main 4"]);
    const uses = await client.at<Location[]>("references", main, place, { context: { includeDeclaration: false } });
    expect(uses.length).toBe(2);
    const { changes } = await client.at<{ changes: Record<string, { range: Range; newText: string }[]> }>("rename", main, place, { newName: "might" });
    expect(Object.keys(changes).toSorted()).toEqual([hero, main].toSorted());
    expect(changes[hero]?.map(({ range, newText }) => `${cut(TWO["hero.synd"], range)}→${newText}`)).toEqual(["power→might", "power→might"]);
    expect(changes[main]?.length).toBe(1);
    // What the server has tried out does not stay with it.
    expect(client.shown.get(main)).toEqual([]);
    expect((await client.at<Location[]>("references", main, place, { context: { includeDeclaration: true } })).length).toBe(3);
    await client.stop();
  }, caseTimeoutMs);

  test("a file outside the program is checked on its own", async () => {
    const at = project({ ...TWO, "tools/other.synd": 'main\n\tprint "{z}"\n' });
    const client = await started();
    client.open(at("tools/other.synd"), 'main\n\tprint "{z}"\n');
    expect(told(await client.diagnostics(at("tools/other.synd"), 1))).toEqual(["E2001 1:9-10 unknown name `z`"]);
    await client.stop();
  }, caseTimeoutMs);
});

const SAMPLE = `use std/fs

// A point on a plane.
struct Point
	// To the right.
	x(int)
	y(int)

enum Shape
	Dot at(Point)
	Empty

// Adds
// two numbers.
fn sum a(int) b(int) -> int
	ret a + b

LIMIT:const 40

main
	point Point 3 4
	shape Shape.Dot (point clone)
	match shape
		Shape.Dot at -> print "😀 {at.x}"
		Shape.Empty -> pass
	total sum point.x LIMIT
	print "{total} {fs.exists:safe "x" or false}"
`;

describe("answers about names", () => {
  const ask = async (questions: [mark: string, shift: number][], method: string): Promise<{ client: Client; answers: unknown[]; uri: string }> => {
    const { client, uri, shown } = await opened(SAMPLE);
    expect(shown).toEqual([]);
    const answers = await Promise.all(questions.map(([mark, shift]) => client.at(method, uri, placeOf(SAMPLE, SAMPLE.indexOf(mark) + shift))));
    return { client, answers, uri };
  };

  test("definition: a name, a function, a field, a type, a variant, a constant", async () => {
    const wanted: [mark: string, shift: number, line: number, name: string][] = [
      ["total} ", 2, 25, "total"],
      ["sum point", 0, 14, "sum"],
      ["x LIMIT", 0, 5, "x"],
      ["Point 3", 3, 3, "Point"],
      ["Dot (point", 1, 9, "Dot"],
      ["LIMIT\n", 5, 17, "LIMIT"],
      ["at.x}", 0, 23, "at"],
      ["b\n\nLIMIT", 0, 14, "b"],
    ];
    const { client, answers, uri } = await ask(wanted.map(([mark, shift]) => [mark, shift]), "definition");
    for (const [index, [mark, , line, name]] of wanted.entries()) {
      const { uri: file, range } = answers[index] as Location;
      expect(`${mark.trim()}: ${file === uri} ${range.start.line} ${cut(SAMPLE, range)}`).toBe(`${mark.trim()}: true ${line} ${name}`);
    }
    await client.stop();
  }, caseTimeoutMs);

  test("definition: a module and a name from the library lead to its file, and it opens without errors", async () => {
    const { client, answers } = await ask([["fs.exists", 1], ["exists:safe", 0], ["std/fs", 5]], "definition");
    for (const answer of answers as Location[]) expect(answer.uri).toEndWith("/std/fs.synd");
    const { uri, range } = answers[1] as Location;
    const library = await Bun.file(new URL(uri)).text();
    expect(cut(library, range)).toBe("exists");
    client.open(uri, library);
    expect(await client.at("hover", uri, range.start)).toMatchObject({ contents: { value: expect.stringContaining("exists path(str)") } });
    expect(client.shown.get(uri) ?? []).toEqual([]);
    await client.stop();
  }, caseTimeoutMs);

  test("hover: the signature or the type and the words above the declaration", async () => {
    const { client, answers } = await ask([["sum point", 1], ["x LIMIT", 0], ["total sum", 0], ["Point 3", 0], ["Dot (point", 0], ["LIMIT\n", 0], ["exists", 1], ["3 4", 0]], "hover");
    const values = answers.map((answer) => (answer as { contents: { value: string } } | null)?.contents.value ?? "");
    expect(values[0]).toContain("fn sum a(int) b(int) -> int");
    expect(values[0]).toContain("Adds two numbers.");
    expect(values[1]).toContain("x(int)");
    expect(values[1]).toContain("To the right.");
    expect(values[2]).toContain("total(int)");
    expect(values[3]).toContain("struct Point\n\tx(int)\n\ty(int)");
    expect(values[3]).toContain("A point on a plane.");
    expect(values[4]).toContain("Dot at(Point)");
    expect(values[5]).toContain("40");
    expect(values[6]).toContain("exists path(str)");
    expect(values[7]).toBe("");
    await client.stop();
  }, caseTimeoutMs);

  test("while the text does not parse, answers follow the last good state", async () => {
    const { client, uri } = await opened(SAMPLE);
    const broken = SAMPLE.replace("LIMIT:const 40", "LIMIT:const 40\n\nfn half (((").replace("\ttotal sum", "\tpoint.(\n\ttotal sum");
    client.change(uri, broken, 2);
    expect((await client.diagnostics(uri, 2)).length).toBeGreaterThan(0);
    const hover = await client.at<{ contents: { value: string } }>("hover", uri, placeOf(broken, broken.indexOf("sum point")));
    expect(hover.contents.value).toContain("fn sum a(int)");
    const place = await client.at<Location>("definition", uri, placeOf(broken, broken.indexOf("total} ")));
    expect(cut(broken, place.range)).toBe("total");
    await client.stop();
  }, caseTimeoutMs);

  test("hover on a variant that a call makes with types of its own", async () => {
    const text = "enum Move<N>\n\tStay\n\tJump cells(array<int, N>)\n\nmain\n\tjump Move.Jump [1, 2]\n\tmatch jump\n\t\tMove.Jump at -> print at.len\n\t\tMove.Stay -> pass\n";
    const { client, uri } = await opened(text);
    const hover = await client.at<{ contents: { value: string } }>("hover", uri, placeOf(text, text.indexOf("Jump [1")));
    expect(hover.contents.value).toContain("a variant of Move");
    await client.stop();
  }, caseTimeoutMs);

  test("rename refuses in words", async () => {
    const { client, uri } = await opened(SAMPLE);
    const rename = (mark: string, newName: string): Promise<string> => whyOf(client.at("rename", uri, placeOf(SAMPLE, SAMPLE.indexOf(mark)), { newName }));
    expect(await rename("exists", "is_there")).toContain("from the library");
    expect(await rename("fs.exists", "files")).toContain("a module");
    expect(await rename("match shape", "x")).toContain("there is no name");
    for (const name of ["for", "two words", "", "5x", "a.b", "x "]) expect(await rename("total sum", name)).toContain("cannot be a name");
    expect(await rename("total sum", "point")).toContain("will not do");
    expect(await rename("a(int)", "b")).toContain("will not do");
    expect(await rename("total sum", "sum")).toContain("sum");
    expect(await client.at("prepareRename", uri, placeOf(SAMPLE, SAMPLE.indexOf("total sum") + 2))).toMatchObject({ placeholder: "total" });
    client.change(uri, SAMPLE.replace("LIMIT\n", "NOTHING\n"), 2);
    expect(await rename("total sum", "sums")).toContain("errors");
    await client.stop();
  }, caseTimeoutMs);

  test("rename does not let a name mean something else", async () => {
    const source = "LIMIT:const 5\n\nfn show size(int)\n\tif size > 1\n\t\t‸other 2\n\t\tprint (other + size)\n\nmain\n\tshow LIMIT\n";
    const { client, uri, places } = await opened(source);
    expect(await whyOf(client.at("rename", uri, places[0] as Place, { newName: "size" }))).toContain("will not do");
    expect(await whyOf(client.at("rename", uri, places[0] as Place, { newName: "more" }))).toContain("changes");
    await client.stop();
  }, caseTimeoutMs);
});

describe("typing", () => {
  type Offer = { label: string; kind: number; detail: string; sortText: string };
  // What is offered at the end of a line that is being typed at the end of `main`.
  async function offers(client: Client, uri: string, line: string, version: number, more: object = {}): Promise<Offer[]> {
    const { text, places } = marked(`${SAMPLE}\t${line.includes("‸") ? line : `${line}‸`}\n`);
    client.change(uri, text, version);
    return client.at<Offer[]>("completion", uri, places[0] as Place, more);
  }
  const labels = (all: Offer[]): string[] => all.toSorted((a, b) => (a.sortText < b.sortText ? -1 : 1)).map(({ label }) => label);

  test("completion: fields and methods, names of a module, variants, names around", async () => {
    const { client, uri } = await opened(SAMPLE);
    let version = 1;
    const ask = async (line: string, more?: object): Promise<string[]> => labels(await offers(client, uri, line, ++version, more));
    expect((await ask("point.")).slice(0, 2)).toEqual(["x", "y"]);
    expect((await ask("point ")).slice(0, 2)).toEqual(["x", "y"]);
    expect(await ask("point ")).toContain("clone");
    expect(await ask("point.x")).toContain("x");
    expect(await ask("fs.")).toContain("exists");
    expect(await ask("fs.")).not.toContain("point");
    expect(await ask("fs.ex")).toContain("exists");
    expect(await ask("Shape.")).toEqual(["Dot", "Empty"]);
    const names = await ask("print (");
    for (const name of ["point", "shape", "total", "sum", "Point", "LIMIT", "fs", "true"]) expect(names).toContain(name);
    expect(names).not.toContain("a");
    expect(names[0]).toBe("point");
    expect(await ask("")).toContain("match");
    expect(await ask('print "{point.‸}"')).toContain("x");
    expect(await ask('print "point.')).toEqual([]);
    expect(await ask("// point.")).toEqual([]);
    expect(await ask("sum point:")).toContain("mut");
    expect(await ask("name(")).toContain("Point");
    expect(await ask("name(")).not.toContain("total");
    // Several lines that are not a program at once.
    expect((await ask("if (((\n\tpoint.")).slice(0, 2)).toEqual(["x", "y"]);
    // A space alone opens only what a value can do.
    const bySpace = { context: { triggerKind: 2, triggerCharacter: " " } };
    expect(await ask("point ", bySpace)).toContain("x");
    expect(await ask("sum ", bySpace)).toEqual([]);
    await client.stop();
  }, caseTimeoutMs);

  test("completion: an element has its own parts", async () => {
    const source = "struct Hero\n\thp(int)\n\tname(str)\n\nimpl Hero\n\tfn:pub hurt self:mut by(int)\n\t\tself.hp -= by\n\nmain\n\theroes [Hero 5 \"Ann\"]\n\tspare 7\n\tprint \"{heroes} {spare}\"\n\tfor i in 0..<heroes.len\n\t\t";
    const { client, uri } = await opened(`${source}pass\n`);
    let version = 1;
    const ask = async (line: string): Promise<string[]> => {
      client.change(uri, `${source}${line}\n`, ++version);
      return labels(await client.at<Offer[]>("completion", uri, placeOf(source + line, source.length + line.length)));
    };
    const parts = await ask("heroes.(i).");
    expect(parts.slice(0, 3)).toEqual(["hp", "name", "clone"]);
    expect(parts).toContain("hurt");
    expect(parts).not.toContain("is_some");
    expect((await ask("heroes.(i) ")).slice(0, 2)).toEqual(["hp", "name"]);
    expect((await ask("heroes.(spare).")).slice(0, 2)).toEqual(["hp", "name"]);
    expect(await ask("(heroes get spare).")).toContain("is_some");
    await client.stop();
  }, caseTimeoutMs);

  test("completion, definition and renaming of functions of one's own type", async () => {
    const source =
      "struct Vec\n\tx(int)\n\nimpl Vec\n\tfn + self other(Vec) -> Vec\n\t\tret Vec (self.x + other.x)\n\n\tfn ‸long self -> int\n\t\tret self.x\n\n\tfn start -> Vec\n\t\tret Vec 0\n\n\tfn ‸get self:ref at(int) -> int\n\t\tret self.x + at\n\nmain\n\ta Vec.start + (Vec 5)\n\tprint a.‸long a.(1)\n";
    const { client, uri, places } = await opened(source);
    const plain = source.replaceAll("‸", "");
    expect(await client.at<{ range: unknown }>("definition", uri, places[2] as Place)).toMatchObject({ range: { start: places[0] } });
    expect(JSON.stringify(await client.at("rename", uri, places[0] as Place, { newName: "size" }))).toContain('"size"');
    // `a.(1)` would no longer mean anything.
    expect(await whyOf(client.at("rename", uri, places[1] as Place, { newName: "take" }))).not.toBe("");
    const ask = async (line: string, version: number): Promise<string[]> => {
      const { text, places: here } = marked(`${plain}\t${line}‸\n`);
      client.change(uri, text, version);
      return labels(await client.at<Offer[]>("completion", uri, here[0] as Place));
    };
    const parts = await ask("a.", 2);
    expect(parts).toContain("long");
    expect(parts).not.toContain("+");
    expect(parts).not.toContain("start");
    expect(await ask("Vec.", 3)).toContain("start");
    await client.stop();
  }, caseTimeoutMs);

  test("a second name of a type: hover, definition, renaming, completion", async () => {
    const source =
      "struct Vec\n\tx(int)\n\nenum Move\n\tGo\n\tWait\n\nimpl Vec\n\tfn start -> Vec\n\t\tret Vec 0\n\n// A place on the map.\ntype ‸Spot Vec\ntype Step Move\n\nfn far at(‸Spot) -> int\n\tret at.x\n\nmain\n\tprint (far Spot.start)\n\tprint Step.Go\n";
    const { client, uri, places } = await opened(source);
    const plain = source.replaceAll("‸", "");
    expect(await client.at<{ range: unknown }>("definition", uri, places[1] as Place)).toMatchObject({ range: { start: places[0] } });
    const hover = JSON.stringify(await client.at("hover", uri, places[1] as Place));
    for (const part of ["type Spot Vec", "A place on the map."]) expect(hover).toContain(part);
    expect(JSON.stringify(await client.at("rename", uri, places[0] as Place, { newName: "Place" })).match(/"Place"/g)).toHaveLength(3);
    const ask = async (line: string, version: number): Promise<string[]> => {
      const { text, places: here } = marked(`${plain}\t${line}‸\n`);
      client.change(uri, text, version);
      return labels(await client.at<Offer[]>("completion", uri, here[0] as Place));
    };
    expect(await ask("Spot.", 2)).toContain("start");
    expect((await ask("Step.", 3)).slice(0, 2)).toEqual(["Go", "Wait"]);
    expect(await ask("name(", 4)).toContain("Spot");
    await client.stop();
  }, caseTimeoutMs);

  test("completion: files after `use`, names of a new module", async () => {
    const at = project(TWO);
    const client = await started();
    client.open(at("main.synd"), TWO["main.synd"]);
    await client.diagnostics(at("main.synd"), 1);
    const text = `use std/f\n${TWO["main.synd"]}`;
    client.change(at("main.synd"), text, 2);
    const found = await client.at<(Offer & { textEdit: { range: Range } })[]>("completion", at("main.synd"), { line: 0, character: 9 });
    expect(labels(found)).toContain("std/fs");
    expect(found[0]?.textEdit.range).toEqual({ start: { line: 0, character: 4 }, end: { line: 0, character: 9 } });
    const more = TWO["main.synd"].replace("\tprint", "\thero.\n\tprint");
    client.change(at("main.synd"), more, 3);
    expect(labels(await client.at<Offer[]>("completion", at("main.synd"), placeOf(more, more.indexOf("hero.\n") + 5)))).toEqual(["Hero", "cheer", "new_hero"]);
    await client.stop();
  }, caseTimeoutMs);

  test("signatureHelp: which argument is being typed", async () => {
    const { client, uri } = await opened(SAMPLE);
    type Help = { signatures: { label: string; parameters: { label: string }[] }[]; activeSignature: number; activeParameter: number } | null;
    let version = 1;
    const ask = async (line: string): Promise<string> => {
      const { text, places } = marked(`${SAMPLE}\t${line}‸\n`);
      client.change(uri, text, ++version);
      const help = await client.at<Help>("signatureHelp", uri, places[0] as Place);
      const one = help?.signatures[help.activeSignature];
      return one ? `${one.label} | ${one.parameters[help?.activeParameter ?? 0]?.label}` : "";
    };
    expect(await ask("sum ")).toBe("fn sum a(int) b(int) -> int | a(int)");
    expect(await ask("sum 1 ")).toBe("fn sum a(int) b(int) -> int | b(int)");
    expect(await ask("sum (1 + 2) po")).toBe("fn sum a(int) b(int) -> int | b(int)");
    expect(await ask("more sum 1 ")).toBe("fn sum a(int) b(int) -> int | b(int)");
    expect(await ask("print (sum 1 ")).toBe("fn sum a(int) b(int) -> int | b(int)");
    expect(await ask("p Point 1 ")).toBe("Point x(int) y(int) | y(int)");
    expect(await ask("fs.exists:safe ")).toStartWith("fn:safe exists path(str)");
    expect(await ask("[1, 2] ")).toBe("");
    expect(await ask('print "sum ')).toBe("");
    await client.stop();
  }, caseTimeoutMs);
});

describe("the whole file", () => {
  test("documentSymbol", async () => {
    const { client, uri } = await opened(SAMPLE);
    type Node = { name: string; kind: number; range: Range; selectionRange: Range; children: Node[] };
    const all = await client.ask<Node[]>("textDocument/documentSymbol", { textDocument: { uri } });
    const byLine = all.toSorted((a, b) => a.range.start.line - b.range.start.line);
    expect(byLine.map(({ name, children }) => [name, ...children.map((one) => one.name)].join(" "))).toEqual(["Point x y", "Shape Dot Empty", "sum", "LIMIT", "main"]);
    for (const { name, range, selectionRange } of all) expect(`${name} ${range.start.line <= selectionRange.start.line && range.end.line >= selectionRange.end.line}`).toBe(`${name} true`);
    expect(byLine[0]?.range.end.line).toBe(6);
    // A line that is being typed does not hide the others.
    client.change(uri, SAMPLE.replace("\ttotal sum", "\t(((\n\ttotal sum"), 2);
    expect((await client.ask<Node[]>("textDocument/documentSymbol", { textDocument: { uri } })).length).toBe(5);
    await client.stop();
  }, caseTimeoutMs);

  test("formatting: the same as synd fmt; a faulty text does not change", async () => {
    const { client, uri } = await opened(SAMPLE);
    const format = (): Promise<{ range: Range; newText: string }[]> => client.ask("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 4, insertSpaces: false } });
    expect(await format()).toEqual([]);
    const ugly = SAMPLE.replace("ret a + b", "ret a   +  b").replace("Point 3 4", "Point  3   4");
    client.change(uri, ugly, 2);
    const [edit, ...others] = await format();
    expect(others).toEqual([]);
    const lines = ugly.split("\n");
    const { start, end } = edit?.range as Range;
    expect([start.character, end.character]).toEqual([0, 0]);
    expect(`${lines.slice(0, start.line).map((line) => `${line}\n`).join("")}${edit?.newText}${lines.slice(end.line).join("\n")}`).toBe(SAMPLE);
    client.change(uri, "main\n\tprint (((\n", 3);
    expect(await format()).toEqual([]);
    await client.stop();
  }, caseTimeoutMs);

  test("formatting: a settings file with Windows line ends and comments keeps them", async () => {
    const { client, uri } = await opened("project\r\n  # the name\r\n  name  two\r\n", "extra.synx");
    expect(await client.ask<unknown[]>("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } })).toEqual([]);
    await client.stop();
  }, caseTimeoutMs);

  test("semanticTokens: every name by its kind", async () => {
    const { client, uri } = await opened(SAMPLE);
    const { data } = await client.ask<{ data: number[] }>("textDocument/semanticTokens/full", { textDocument: { uri } });
    const names = "namespace type enum interface typeParameter parameter variable property enumMember function method".split(" ");
    const lines = SAMPLE.split("\n");
    const found = new Set<string>();
    let line = 0;
    let character = 0;
    for (let at = 0; at < data.length; at += 5) {
      const [down = 0, right = 0, length = 0, kind = 0] = data.slice(at, at + 5);
      character = down > 0 ? right : character + right;
      line += down;
      found.add(`${lines[line]?.slice(character, character + length)} ${names[kind]}`);
    }
    for (const one of ["fs namespace", "Point type", "Shape enum", "a parameter", "total variable", "x property", "Dot enumMember", "sum function"]) expect([...found]).toContain(one);
    await client.stop();
  }, caseTimeoutMs);
});

// ---- Every name there is ----

function namesIn(tokens: Token[]): Token[] {
  return tokens.flatMap((token) => [...(token.kind === "id" ? [token] : []), ...(token.parts ?? []).flatMap((part) => (part.kind === "expr" ? namesIn(part.tokens) : []))]);
}

// Built-in words have nothing to say about them; any other name has.
const SILENT = /^(int|[iu](8|16|32|64)|f32|float|bool|str|list|map|set|func|tuple|array|dyn|ptr|_|self|Self|from_json|capture)$/;

async function sweep(files: string[], leastPart: number): Promise<void> {
  const client = await started();
  const texts = new Map<string, string>();
  for (const file of files) {
    const text = await Bun.file(file).text();
    texts.set(file, text);
    client.open(uriOf(file), text);
  }
  await client.until(() => files.every((file) => client.versions.get(uriOf(file)) === 1), "checks of all files", 90_000);
  let names = 0;
  let known = 0;
  for (const [file, text] of texts) {
    const lines = text.split("\n");
    await Promise.all(
      namesIn(lexFile(file, text).tokens).map(async ({ text: name, span }) => {
        const place = { line: span.line - 1, character: [...(lines[span.line - 1] ?? "")].slice(0, span.col - 1).join("").length };
        const [hover, definition] = await Promise.all([client.at("hover", uriOf(file), place), client.at("definition", uriOf(file), place)]);
        if (SILENT.test(name) || lines[place.line]?.[place.character - 1] === ":") return;
        names += 1;
        if (hover !== null && definition !== null) known += 1;
      }),
    );
  }
  expect(names).toBeGreaterThan(1000);
  expect(known / names).toBeGreaterThan(leastPart);
  expect(await client.stop()).toBe(0);
}

const filesOf = (pattern: string): string[] =>
  [...new Glob(pattern).scanSync(root)]
    .map((file) => resolve(root, file))
    .filter((file) => !/[\\/]out[\\/]/.test(file))
    .toSorted();

describe("hover and definition in every name", () => {
  test("conformance/run", () => sweep(filesOf("conformance/run/**/*.synd"), 0.85), 150_000);
  test("self", () => sweep(filesOf("self/**/*.synd"), 0.85), 150_000);
});

// ---- Programs with mistakes ----

const DAMAGE = ["(", ")", "[", "{", '"', ":", ".", "\n", "\t", "\n\t", " ", "->", "match ", "for x in ", "struct A\n\t", "test \"", "😀", "ж", "1.", ":own", "<", '"""', ".("];

test("programs with errors: hints in every line, then the same in a spoiled text", async () => {
  const client = await started();
  // The same numbers every time: a failure can be repeated.
  let seed = 31337;
  const upTo = (count: number): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % count;
  for (const file of filesOf("conformance/fail/**/*.synd")) {
    const uri = uriOf(file);
    let text = await Bun.file(file).text();
    client.open(uri, text);
    for (let version = 2; version <= 4; version++) {
      const questions = text.split("\n").flatMap((line, at) => ["completion", "signatureHelp"].map((what) => client.at(what, uri, { line: at, character: line.length })));
      try {
        await Promise.all(questions);
      } catch (error) {
        throw new Error(`${file}: ${error}\n${text}`);
      }
      const place = upTo(text.length + 1);
      text = text.slice(0, place) + DAMAGE[upTo(DAMAGE.length)] + text.slice(place + upTo(4));
      client.change(uri, text, version);
    }
    client.notify("textDocument/didClose", { textDocument: { uri } });
  }
  expect(await client.stop()).toBe(0);
}, 150_000);

test("a big program: a question right after a line that needs a new part of the library", async () => {
  // Big enough to be answered from the state before the change.
  const functions = Array.from({ length: 5000 }, (_, at) => `fn some_${at} a(int) b(int) -> int\n\tc a * ${at} + b\n\tif c > b\n\t\tret c - a\n\tret c`).join("\n\n");
  const textWith = (head: string, line: string): string => `${head}${functions}\n\nmain\n\tone 5\n${line}\tprint "{one}"\n`;
  const client = await started();
  const uri = uriOf(join(folder, "big.synd"));
  client.open(uri, textWith("", ""));
  await client.diagnostics(uri, 1);
  let version = 1;
  for (const [head, line] of [
    ["", '\tpattern:regex "a+"\n'],
    ["", '\trows:sql "select 1"\n'],
    ["", '\ttext to_json:safe one or ""\n'],
    ["use std/ui\n\nui Label\n\tlabel \"x\"\n\n", "\tdraw_ui Label\n"],
    ["", '\tcli "x" version "1.0"\n\t\tcommand "y"\n\t\t\tpass\n'],
  ] as const) {
    const text = textWith(head, line);
    const at = text.split("\n").length - 2;
    client.change(uri, text, ++version);
    for (const what of ["completion", "signatureHelp"]) await client.at(what, uri, { line: at, character: 1 });
    await client.diagnostics(uri, version);
    client.change(uri, textWith("", ""), ++version);
    expect(await client.diagnostics(uri, version)).toBeDefined();
  }
  expect(await client.stop()).toBe(0);
}, 150_000);

// The server works on a big program all the time here, and nothing comes after the second file that would wake it.
test("a file that is opened in the middle of another check is checked without another message", async () => {
  const [big, small] = ["self/main.synd", "conformance/run/answer-in-parens.synd"].map((file) => join(root, file)) as [string, string];
  const [program, text] = await Promise.all([Bun.file(big).text(), Bun.file(small).text()]);
  await Promise.all(
    [0, 200, 600, 1200, "after the answer"].map(async (moment) => {
      const client = await started();
      client.open(uriOf(big), program);
      if (typeof moment === "number") await Bun.sleep(moment);
      else await client.diagnostics(uriOf(big), 1);
      client.open(uriOf(small), text);
      await client.until(() => client.versions.get(uriOf(small)) === 1, `the check of the second file, ${moment}`, 60_000);
      expect(client.shown.get(uriOf(small))).toEqual([]);
      expect(await client.stop()).toBe(0);
    }),
  );
}, 150_000);

// The open files are a smaller program too, and its answer would leave out what the rest of the project says.
test("files that are opened one after another belong to the whole project, and not to a smaller program", async () => {
  const files = ["check/calls", "driver/load", "lsp/desk", "parse/parser", "sema/solve"].map((name) => join(root, "self", `${name}.synd`));
  const parser = files[3]!;
  const whole = join(root, "self/main.synd");
  const texts = new Map(await Promise.all([whole, ...files].map(async (file) => [file, await Bun.file(file).text()] as const)));
  const source = texts.get(parser)!;
  const at = placeOf(source, source.indexOf("tok.Sign.Elif"));
  const namesAfter = async (order: string[], pause: number): Promise<string[]> => {
    const client = await started();
    for (const file of order) {
      client.open(uriOf(file), texts.get(file)!);
      if (pause > 0) await Bun.sleep(pause);
    }
    // An editor asks as soon as it has opened a file, before anything is checked.
    await Promise.all(order.map((file) => client.ask("textDocument/semanticTokens/full", { textDocument: { uri: uriOf(file) } })));
    await client.until(() => order.every((file) => client.versions.get(uriOf(file)) === 1), "the checks of all files", 60_000);
    const found = await client.at<Location[]>("references", uriOf(parser), at, { context: { includeDeclaration: true } });
    expect(await client.stop()).toBe(0);
    return found.map(({ uri, range }) => `${uri} ${range.start.line}:${range.start.character}`).sort();
  };
  const [want, ...got] = await Promise.all([namesAfter([whole, parser], 0), ...[0, 40, 300].map((pause) => namesAfter(files, pause))]);
  expect(want?.some((one) => one.includes("/debug/tokens.synd"))).toBe(true);
  for (const one of got) expect(one).toEqual(want!);
}, 150_000);

type Action = { title: string; kind: string; edit: { changes: Record<string, { range: Range; newText: string }[]> } };
type Hint = { position: Place; label: string; kind: number };
type Lens = { range: Range; command: { title: string; command: string; arguments: string[] } };

// The text after the edits of one action.
function edited(text: string, action: Action | undefined, uri: string): string {
  const offset = ({ line, character }: Place): number => text.split("\n").slice(0, line).reduce((sum, one) => sum + one.length + 1, 0) + character;
  const edits = [...(action?.edit.changes[uri] ?? [])].sort((a, b) => offset(b.range.start) - offset(a.range.start));
  return edits.reduce((made, { range, newText }) => made.slice(0, offset(range.start)) + newText + made.slice(offset(range.end)), text);
}

const whole = { start: { line: 0, character: 0 }, end: { line: 999, character: 0 } };

describe("help beside the text", () => {
  test("quick fixes: one for the line, one for all of the file", async () => {
    const { client, uri, text } = await opened("main\n\tready True\n\tcount 5\n\tprint cuont ready\n");
    const ask = (line: number): Promise<Action[]> =>
      client.ask<Action[]>("textDocument/codeAction", { textDocument: { uri }, range: { start: { line, character: 0 }, end: { line, character: 0 } }, context: { diagnostics: [] } });
    const [one, all, more] = await ask(1);
    expect([one?.title, all?.title, more]).toEqual(["Fix: `True` -> `true`", "Fix all in this file", undefined]);
    expect(one?.kind).toBe("quickfix");
    expect(edited(text, one, uri)).toBe(text.replace("True", "true"));
    expect(await ask(2)).toEqual([]);
    await client.stop();
  }, caseTimeoutMs);

  test("spaces are replaced in the whole file, also when the text cannot be read", async () => {
    const { client, uri, text } = await opened("main\n    x 1\n    if x > 0\n        print x\n");
    const found = await client.ask<Action[]>("textDocument/codeAction", { textDocument: { uri }, range: { start: { line: 3, character: 0 }, end: { line: 3, character: 4 } } });
    expect(found.map((one) => one.title)).toEqual(["Indent the file with tabs", "Fix all in this file"]);
    expect(edited(text, found[0], uri)).toBe("main\n\tx 1\n\tif x > 0\n\t\tprint x\n");
    await client.stop();
  }, caseTimeoutMs);

  test("types stand beside the variables that have none written", async () => {
    const source = [
      "struct Hero",
      "\tname(str)",
      "",
      "fn pair -> tuple<int, str>",
      '\tret 1, "a"',
      "",
      "main",
      "\tcount 5",
      '\ttitle "Ann"',
      '\thero Hero "Ann"',
      "\tsize title.len",
      "\tfew(int) 3",
      "\ta, b pair",
      "\tfor i in 0..count",
      "\t\tprint i hero.name size few a b",
      "",
    ].join("\n");
    const { client, uri, shown } = await opened(source);
    expect(shown).toEqual([]);
    const hints = await client.ask<Hint[]>("textDocument/inlayHint", { textDocument: { uri }, range: whole });
    expect(hints.map(({ position, label }) => `${position.line}:${position.character} ${label}`)).toEqual(["10:5 (int)", "12:2 (int)", "12:5 (str)", "13:6 (int)"]);
    await client.stop();
  }, caseTimeoutMs);

  test("`main` and every test can be run and debugged from above", async () => {
    const { client, uri } = await opened('main\n\tpass\n\ntest "adds"\n\tassert true\n\ntest:isolated "files"\n\tassert true\n');
    const lenses = await client.ask<Lens[]>("textDocument/codeLens", { textDocument: { uri } });
    expect(lenses.map(({ range, command }) => [range.start.line, command.title, command.command, ...command.arguments.slice(1)])).toEqual([
      [0, "Run", "syndrom.run"],
      [0, "Debug", "syndrom.debug"],
      [3, "Run test", "syndrom.test", "adds"],
      [3, "Debug test", "syndrom.debugTest", "adds"],
      [6, "Run test", "syndrom.test", "files"],
      [6, "Debug test", "syndrom.debugTest", "files"],
    ]);
    expect(lenses[0]?.command.arguments[0]).toBe(uri);
    await client.stop();
  }, caseTimeoutMs);
});
