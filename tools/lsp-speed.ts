// How fast `synd lsp` answers on the whole compiler, and whether its memory grows with the edits.
//   bun tools/lsp-speed.ts [synd] [edits]
import { resolve } from "node:path";
import { Client, placeOf, uriOf } from "./lsp-client.ts";

const synd = resolve(process.argv[2] ?? "self/out/synd.exe");
const edits = Number(process.argv[3] ?? 200);
const file = resolve(import.meta.dir, "../self/check/calls.synd");
const uri = uriOf(file);
const text = await Bun.file(file).text();

function memoryMb(pid: number): number {
  if (process.platform === "win32") {
    const row = Bun.spawnSync(["powershell", "-NoProfile", "-Command", `(Get-Process -Id ${pid}).PrivateMemorySize64`]);
    return Math.round(Number(row.stdout.toString().trim()) / 1048576);
  }
  return Math.round(Number(Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]).stdout.toString().trim()) / 1024);
}

function report(name: string, times: number[]): void {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (part: number): string => (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] ?? 0).toFixed(0);
  console.log(`${name.padEnd(34)} median ${at(0.5)} ms, 90 % ${at(0.9)} ms, worst ${at(1)} ms (${times.length})`);
}

const client = new Client([synd, "lsp"]);
await client.start();
let started = performance.now();
client.open(uri, text);
const first = await client.diagnostics(uri, 1);
console.log(`first check: ${(performance.now() - started).toFixed(0)} ms, messages ${first.length}`);

const mark = text.indexOf("fn no_method");
const place = placeOf(text, mark);
const times = { diagnostics: [] as number[], hover: [] as number[], completion: [] as number[], signature: [] as number[], definition: [] as number[] };
const sizes: number[] = [];
let version = 1;

async function timed(kind: keyof typeof times, work: () => Promise<unknown>): Promise<void> {
  const from = performance.now();
  await work();
  times[kind].push(performance.now() - from);
}

for (let at = 1; at <= edits; at++) {
  // Every second edit leaves a mistake behind, the next one mends it.
  const line = at % 2 ? `\tnames add (receiver.no_such_field_${at})\n` : `\tedit${at} ${at}\n`;
  const body = text.indexOf("\tnames solve.method_names", mark);
  const changed = `${text.slice(0, body)}${line}${text.slice(body)}`;
  version += 1;
  started = performance.now();
  client.change(uri, changed, version);
  if (at % 10 === 0) {
    // Right after a letter, before the check has begun.
    const typed = placeOf(changed, body + 1);
    await timed("hover", () => client.at("hover", uri, { line: place.line, character: 4 }));
    await timed("completion", () => client.at("completion", uri, typed));
    await timed("signature", () => client.at("signatureHelp", uri, typed));
    await timed("definition", () => client.at("definition", uri, { line: place.line, character: 4 }));
    await client.diagnostics(uri, version);
  } else {
    await client.diagnostics(uri, version);
    times.diagnostics.push(performance.now() - started);
  }
  if (at % 20 === 0) sizes.push(memoryMb(client.child.pid));
}

report("edit → errors (with a 200 ms pause)", times.diagnostics);
report("hover", times.hover);
report("completion", times.completion);
report("signatureHelp", times.signature);
report("definition", times.definition);
console.log(`memory, MB: ${sizes.join(" ")}`);
console.log(`exit code: ${await client.stop()}`);
