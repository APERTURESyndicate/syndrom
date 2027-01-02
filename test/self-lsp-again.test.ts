// After an edit inside a body `synd lsp` checks that body and carries over what the names mean in the others. Here two
// servers hear the same random edits, one of them leaves nothing out, and both have to answer the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, type Place, type Shown, uriOf } from "../tools/lsp-client.ts";
import { buildSelf, exe } from "../tools/self-check.ts";
import { notes, shop, values } from "./again-programs.ts";
import { editOnce, randomFrom, readFiles, writeFiles, type Files, type Random } from "./random-edits.ts";

const caseTimeoutMs = 600_000;
const times = Number(process.env.SYNDROM_EDITS ?? 1);
const firstSeed = Number(process.env.SYNDROM_SEED ?? 1);
let dir = "";
const alive: Client[] = [];

beforeAll(() => {
  buildSelf();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "synd-lsp-again-")));
}, 200_000);
afterAll(() => {
  for (const client of alive) client.child.kill();
  rmSync(dir, { recursive: true, force: true });
});

// A server with the files open, how often it has done the one thing and the other, and the last that it said of that.
type Server = { client: Client; uris: string[]; short: number; whole: number; last: string };

async function start(folder: string, files: Files, mode: string): Promise<Server> {
  // The end of one check and the start of the next may come together, and a line may come in two parts.
  let part = "";
  const note = (text: string): void => {
    const lines = (part + text).split("\n");
    part = lines.pop() ?? "";
    for (const line of lines) {
      if (/check: without [1-9]/.test(line)) server.short++;
      if (line.includes("from the beginning")) server.whole++;
      server.last = line;
    }
  };
  const server: Server = {
    client: new Client([exe, "lsp"], folder, { ...process.env, SYND_HOME: join(dir, "home"), SYNDROM_AGAIN: mode }, note),
    uris: [],
    short: 0,
    whole: 0,
    last: "",
  };
  alive.push(server.client);
  await server.client.start();
  for (const [name, text] of Object.entries(files)) {
    if (!name.endsWith(".synd")) continue;
    const uri = uriOf(join(folder, name));
    server.uris.push(uri);
    server.client.open(uri, text);
  }
  return server;
}

const sorted = (shown: Map<string, Shown[]>): string =>
  JSON.stringify(
    [...shown]
      .filter(([, all]) => all.length > 0)
      .map(([uri, all]) => [uri, all.map((one) => JSON.stringify(one)).sort()])
      .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
  );

// Until both have nothing more to say. While a big program is being checked, most questions are answered with what was known
// before, and a slow computer checks for longer than this waits. Only a rename is asked of the program as it is now: its
// answer, here a refusal, says that the last edit has been read.
async function rest(...servers: Server[]): Promise<void> {
  const question = { position: { line: 0, character: 0 }, newName: "other" };
  await Promise.all(servers.flatMap(({ client, uris }) => uris.map((uri) => settled(client.ask("textDocument/rename", { textDocument: { uri }, ...question })))));
  for (let quiet = 0, before = -1; quiet < 4; ) {
    await Bun.sleep(12);
    const now = servers.reduce((sum, { client, short, whole }) => sum + client.published + short + whole, 0);
    quiet = now === before && servers.every(({ last }) => last.includes("all of it")) ? quiet + 1 : 0;
    before = now;
  }
}

const settled = (work: Promise<unknown>): Promise<string> => work.then((value) => JSON.stringify(value), (error: Error) => error.message);

function placeIn(text: string, random: Random): Place {
  const lines = text.split("\n");
  for (;;) {
    const line = random.below(lines.length);
    const words = [...lines[line]!.matchAll(/[A-Za-z_]\w*/g)];
    if (words.length > 0) return { line, character: random.one(words).index };
    if (!/[A-Za-z_]/.test(text)) return { line: 0, character: 0 };
  }
}

// Of a big program only some files are open, and only these are edited.
async function compare(name: string, files: Files, seed: number, edits: number, open = /./): Promise<void> {
  const folder = join(dir, `${name}-${seed}`);
  writeFiles(folder, files);
  writeFiles(join(dir, "notes"), notes);
  const random = randomFrom(seed);
  let now: Files = Object.fromEntries(Object.entries(files).filter(([file]) => open.test(file)));
  let good = now;
  const [fast, full] = await Promise.all([start(folder, now, "show"), start(folder, now, "off show")]);
  let version = 1;
  let wrong = 0;
  const tell = async (next: Files): Promise<void> => {
    version++;
    for (const [file, text] of Object.entries(next)) {
      if (now[file] === text) continue;
      if (!file.endsWith(".synd")) writeFiles(folder, next, now);
      for (const { client } of [fast, full]) {
        // A text that is opened is checked at once, and after an edit the server waits for the next letter.
        if (!file.endsWith(".synd")) client.notify("workspace/didChangeWatchedFiles", { changes: [] });
        else if (version % 9 === 0) client.change(uriOf(join(folder, file)), text, version);
        else client.open(uriOf(join(folder, file)), text, version);
      }
    }
    if (version % 9 === 0) await Bun.sleep(230);
    now = next;
    // An edit now and then comes before the last check has found all the owners.
    if (random.below(4) > 0) await rest(fast, full);
  };
  const same = async (what: string): Promise<void> => {
    await rest(fast, full);
    const about = `${name}, seed ${seed}, edit ${version - 1}: ${what}; the files are in ${folder}`;
    const asked = async (question: string, ask: (client: Client) => Promise<unknown>): Promise<void> => {
      const [got, want] = await Promise.all([settled(ask(fast.client)), settled(ask(full.client))]);
      if (got !== want) throw new Error(`${about}\n${question}\n---- from the beginning:\n${want}\n---- again:\n${got}\n${JSON.stringify(now)}`);
    };
    const file = random.one(Object.keys(now).filter((one) => one.endsWith(".synd")));
    const textDocument = { uri: uriOf(join(folder, file)) };
    const text = now[file]!;
    await asked(`the names of ${file}`, (client) => client.ask("textDocument/semanticTokens/full", { textDocument }));
    await asked(`the hints of ${file}`, (client) => client.ask("textDocument/inlayHint", { textDocument, range: { start: { line: 0, character: 0 }, end: { line: 9999, character: 0 } } }));
    for (let count = 0; count < 4; count++) {
      const place = placeIn(text, random);
      for (const method of ["hover", "definition", "references", "completion", "signatureHelp"]) await asked(`${method} in ${file} at ${place.line + 1}:${place.character + 1}`, (client) => client.at(method, textDocument.uri, place, { context: { includeDeclaration: true } }));
    }
    await rest(fast, full);
    const [got, want] = [sorted(fast.client.shown), sorted(full.client.shown)];
    if (got !== want) throw new Error(`${about}\n---- from the beginning:\n${want}\n---- again:\n${got}\n${JSON.stringify(now)}`);
  };
  await same("nothing yet");
  for (let count = 0; count < edits; ) {
    const edit = editOnce(now, random);
    if (!edit) continue;
    count++;
    await tell(edit.files);
    await same(edit.what);
    const isFine = [...full.client.shown.values()].every((all) => all.every(({ severity }) => severity !== 1));
    if (isFine) good = now;
    else {
      wrong++;
      if (random.below(3) > 0) await tell(good);
    }
  }
  console.log(`${name}, seed ${seed}: ${edits} edits, ${wrong} with mistakes; ${fast.short} checks without some bodies, ${fast.whole} from the beginning`);
  expect(full.short).toBe(0);
  expect(fast.short).toBeGreaterThan(edits / 4);
  await Promise.all([fast.client.stop(), full.client.stop()]);
}

test("what is wrong in the other functions is still told, in the line where it stands now", async () => {
  const folder = join(dir, "told");
  const text = (spare: string): string => `fn first a(int) -> int${spare}
\tret a

fn second -> int
\tgone "{6}"
\t_given gone:own
\tret gone.len

fn third
\tspare 1

main
\tprint (first 1)
\tthird
`;
  const files = { "main.synd": text("") };
  writeFiles(folder, files);
  const server = await start(folder, files, "show");
  const uri = uriOf(join(folder, "main.synd"));
  const told = (): string[] => (server.client.shown.get(uri) ?? []).filter(({ severity }) => severity === 1).map(({ code, range }) => `${code} ${range.start.line}`);
  await rest(server);
  expect(told()).toEqual(["E3001 6"]);
  server.client.open(uri, text("\n\tprint a\n\tprint a"), 2);
  await rest(server);
  expect(told()).toEqual(["E3001 8"]);
  expect(server.short).toBe(1);
  // With a mistake in the types nobody looks for owners, and then everything is there again.
  server.client.open(uri, text("\n\tprint (a + \"a\")"), 3);
  await rest(server);
  expect(told()).toEqual(["E2101 1"]);
  server.client.open(uri, text("\n\tprint a"), 4);
  await rest(server);
  expect(told()).toEqual(["E3001 7"]);
  expect(server.short).toBe(3);
  await server.client.stop();
});

test(
  "the compiler itself",
  () => compare("self", readFiles("self", /^(?!out).*\.(synd|synx)$/), firstSeed, 12 * times, /^(lsp\/desk|check\/calls|sema\/solve|driver\/load|parse\/parser)\.synd$/),
  caseTimeoutMs * times,
);

const programs: [string, Files][] = [["shop", shop], ["values", values]];
test.each(programs)("%s", (name, files) => compare(name, files, firstSeed, 60 * times), caseTimeoutMs * times);
