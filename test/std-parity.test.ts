import { afterAll, beforeAll, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHash, createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, crc32, deflateRawSync, deflateSync, gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { buildExe } from "../compiler/src/driver/build.ts";
import { removeFolder } from "./remove.ts";
import { runExe } from "./run-exe.ts";

// The library against a second implementation of the same thing, on random input that is the same on every run.
const root = join(import.meta.dir, "..");
const buildTimeoutMs = 120_000;
const runTimeoutMs = 60_000;

let dir = "";
let exe = "";
let count = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "synd-parity-"));
  exe = join(dir, "parity.exe");
  await buildExe(join(root, "test/std-parity.synd"), exe, { release: true });
}, buildTimeoutMs);
afterAll(() => removeFolder(dir));

async function run(jobs: string[][]): Promise<string[]> {
  const list = join(dir, `list-${count++}`);
  writeFileSync(list, jobs.map((job) => job.join("\u0002")).join("\u0001"));
  const done = await runExe(exe, { argsLine: `"${list}"`, timeoutMs: runTimeoutMs });
  expect({ exit: done.exit, stderr: done.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
  const lines = done.stdout.toString().split(/\u0001\r?\n/).slice(0, -1);
  expect(lines.length).toBe(jobs.length);
  return lines;
}

let state = 1;
const next = (): number => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return ((state ^ (state >>> 15)) >>> 0) / 4294967296;
};
const below = (limit: number): number => Math.floor(next() * limit);
const oneOf = <T>(all: readonly T[]): T => all[below(all.length)] as T;
const bytes = (size: number): Buffer => Buffer.from(Array.from({ length: size }, () => below(256)));
const hex = (data: Uint8Array): string => Buffer.from(data).toString("hex");
const short = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}…` : text);

test("hashes, HMAC and AES-256-GCM as in node:crypto", async () => {
  state = 1;
  const jobs: string[][] = [];
  const isRight: ((got: string) => boolean)[] = [];
  const add = (job: string[], check: (got: string) => boolean): void => {
    jobs.push(job);
    isRight.push(check);
  };
  for (const size of [...Array(200).keys(), 255, 256, 257, 1023, 4096, 65537]) {
    const data = bytes(size);
    const of = (name: string): string => createHash(name).update(data).digest("hex");
    const want = `${of("sha256")} ${of("sha512")} ${of("sha1")} ${data.toString("base64")} ${of("blake2b512")}`;
    add(["hash", hex(data)], (got) => got === want);
    const key = bytes(oneOf([0, 1, 32, 63, 64, 65, 129]));
    const signed = createHmac("sha256", key).update(data).digest("hex");
    add(["hmac", hex(key), hex(data)], (got) => got === signed);
  }
  for (let i = 0; i < 400; i++) {
    const [data, key, beside, nonce] = [bytes(oneOf([0, 1, 15, 16, 17, 64, below(600)])), bytes(32), bytes(oneOf([0, 1, 16, 40])), bytes(12)];
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(beside);
    const sealed = Buffer.concat([Buffer.from([1]), nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    add(["open", hex(sealed), hex(key), hex(beside)], (got) => got === hex(data));
    sealed.writeUInt8(sealed.readUInt8(i % sealed.length) ^ (1 << below(8)), i % sealed.length);
    add(["open", hex(sealed), hex(key), hex(beside)], (got) => got.startsWith("ERR "));
    add(["seal", hex(data), hex(key), hex(beside)], (got) => {
      const made = Buffer.from(got, "hex");
      const plain = createDecipheriv("aes-256-gcm", key, made.subarray(1, 13)).setAAD(beside).setAuthTag(made.subarray(-16));
      return Buffer.concat([plain.update(made.subarray(13, -16)), plain.final()]).equals(data);
    });
  }
  const got = await run(jobs);
  expect(jobs.flatMap((job, at) => (isRight[at]?.(got[at] ?? "") ? [] : [short(`${job.join(" ")} => ${got[at]}`)]))).toEqual([]);
}, runTimeoutMs);

test("zstd, gzip and zlib both ways with node:zlib", async () => {
  state = 2;
  const words = ["one ", "two ", "three ", "\n", "0000000000", "{\"key\": "];
  const samples = Array.from({ length: 150 }, (_, at) => {
    const size = oneOf([0, 1, 2, 100, 1000, 20000]);
    if (at % 3 === 0) return bytes(size);
    if (at % 3 === 1) return Buffer.from(Array.from({ length: size / 5 }, () => oneOf(words)).join(""));
    return Buffer.alloc(size, below(256));
  });
  const packed = await run(samples.map((data, at) => ["pack", hex(data), String(1 + (at % 9))]));
  packed.forEach((line, at) => {
    const [zstd = "", gzip = ""] = line.split(" ");
    expect(hex(zstdDecompressSync(Buffer.from(zstd, "hex")))).toBe(hex(samples[at] as Buffer));
    expect(hex(gunzipSync(Buffer.from(gzip, "hex")))).toBe(hex(samples[at] as Buffer));
  });
  // Sizes and distances at the ends of the window and of the longest match, and at the end of the data.
  const edges = [3, 7, 8, 9, 255, 258, 259, 32767, 32768, 32769, 65537].flatMap((size) => {
    const text = Buffer.from(Array.from({ length: size }, () => oneOf(words)).join("")).subarray(0, size);
    const part = bytes(oneOf([3, 4, 8, 20, 300]));
    const far = Buffer.concat([part, Buffer.alloc(Math.max(0, size - part.length)), part, bytes(below(5))]);
    return [text, far, Buffer.concat([bytes(size % 1000), text, text])];
  });
  const edged = await run(edges.map((data) => ["pack", hex(data), "1"]));
  edged.forEach((line, at) => {
    const gzip = Buffer.from(line.split(" ")[1] ?? "", "hex");
    const data = edges[at] as Buffer;
    expect(gunzipSync(gzip).equals(data)).toBe(true);
    expect(gzip.length).toBeLessThanOrEqual(gzipSync(data, { level: 9 }).length * 1.01 + 12);
  });
  const theirs = samples.flatMap((data) => [zstdCompressSync(data), gzipSync(data, { level: below(10) }), deflateSync(data, { level: below(10) })]);
  const back = await run(theirs.map((data) => ["unpack", hex(data)]));
  expect(back.filter((line, at) => line !== hex(samples[Math.floor(at / 3)] as Buffer)).map(short)).toEqual([]);
  const cut = await run(theirs.map((data) => ["unpack", hex(data.subarray(0, below(data.length)))]));
  expect(cut.filter((line) => !line.startsWith("ERR ")).map(short)).toEqual([]);
  // Blocks with common codes, with codes of their own and without any, in every order, empty ones among them.
  const mixed = Array.from({ length: 200 }, () => {
    const parts = Array.from({ length: 1 + below(8) }, () => {
      const plain = Buffer.from(Array.from({ length: oneOf([0, 1, 5, 300]) }, () => oneOf(words)).join(""));
      return { plain, kind: oneOf([{ strategy: constants.Z_FIXED }, { strategy: constants.Z_FIXED }, {}, { level: 0 }]) };
    });
    const stream = parts.map(({ plain, kind }, at) => deflateRawSync(plain, { ...kind, finishFlush: at === parts.length - 1 ? constants.Z_FINISH : constants.Z_SYNC_FLUSH }));
    const plain = Buffer.concat(parts.map((part) => part.plain));
    const tail = Buffer.alloc(8);
    tail.writeUInt32LE(crc32(plain), 0);
    tail.writeUInt32LE(plain.length, 4);
    return { plain, packed: Buffer.concat([Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]), ...stream, tail]) };
  });
  const whole = await run(mixed.map(({ packed: one }) => ["unpack", hex(one)]));
  expect(whole.filter((line, at) => line !== hex(mixed[at]?.plain as Buffer)).map(short)).toEqual([]);
}, runTimeoutMs);

test("JSON and numbers as in JavaScript", async () => {
  state = 3;
  const numbers = ["0", "-0", "1.5", "1e5", "1E-7", "123456789012", "0.1", "5e-324", "1.7976931348623157e308", "01", "1.", ".5", "+1", "1e", "-", "NaN"];
  const texts = ["", "a", "a key", "\\u0000", "\\n\\t\\\"\\\\\\/", "\\ud83d\\ude00", "😀", "\u2028", "\\x41", "\\u12", "\t"];
  const space = (): string => oneOf(["", "", "", " ", "\n", "\t", "          ", "\u00a0"].slice(0, below(20) ? 7 : 8));
  const text = (): string => `"${oneOf(texts.slice(0, below(20) ? 8 : 11))}${oneOf(texts.slice(0, 8))}"`;
  let keys = 0;
  const value = (depth: number): string => {
    const kind = below(depth > 0 ? 7 : 4);
    if (kind === 0) return oneOf(numbers.slice(0, below(20) ? 9 : 16));
    // With an exponent: a whole number that does not fit into int is an error here.
    if (kind === 1) return ((next() - 0.5) * 10 ** (below(600) - 300)).toExponential();
    if (kind === 2) return text();
    if (kind === 3) return oneOf(["true", "false", "null", "nul"].slice(0, below(20) ? 3 : 4));
    const isList = kind < 6;
    const items = Array.from({ length: below(5) }, () => `${space()}${isList ? "" : `"k${keys++}"${space()}:${space()}`}${value(depth - 1)}${space()}`);
    return `${isList ? "[" : "{"}${items.join(",")}${below(40) ? "" : ","}${isList ? "]" : "}"}`;
  };
  const texts1 = Array.from({ length: 6000 }, () => `${space()}${value(below(5))}${space()}`);
  const got = await run(texts1.map((one) => ["json", one]));
  const wrong: string[] = [];
  texts1.forEach((one, at) => {
    const mine = got[at] ?? "";
    let theirs: unknown;
    try {
      theirs = JSON.parse(one);
    } catch {
      if (!mine.startsWith("ERR ")) wrong.push(`accepted: ${short(one)}`);
      return;
    }
    // The text need not be the same, the value has to be.
    if (mine.startsWith("ERR ") || !Bun.deepEquals(JSON.parse(mine), theirs, true)) wrong.push(`${short(one)} => ${short(mine)}`);
  });
  expect(wrong).toEqual([]);

  const doubles = new Float64Array(new Uint8Array(bytes(8 * 5000)).buffer).filter(Number.isFinite);
  const shown = await run([...doubles].map((one) => ["float", String(one)]));
  const digits = (line: string): string => line.replace(/e.*$/, "").replace(/[-.]/g, "").replace(/^0+|0+$/g, "");
  expect(shown.filter((line, at) => Number(line) !== doubles[at] || digits(line) !== digits(String(doubles[at])))).toEqual([]);
}, runTimeoutMs);

test("regular expressions as in JavaScript", async () => {
  state = 4;
  const letters = ["a", "b", "c", "1", "_", " ", "-", "é", "я", "😀"];
  const classes = ["[a-c]", "[^a-c]", "[^\\s\\S]", "[\\w-]", "\\d", "\\w", "\\S", ".", "[^\\d\\D]", "[я😀]"];
  // Nothing that can be empty is repeated: there JavaScript goes its own way.
  const atom = (depth: number): { text: string; isHollow: boolean } => {
    const kind = below(depth > 0 ? 6 : 4);
    if (kind < 2) return { text: oneOf(letters), isHollow: false };
    if (kind === 2) return { text: oneOf(classes), isHollow: false };
    if (kind === 3) return { text: oneOf(["$", "\\b"]), isHollow: true };
    const inside = choice(depth - 1);
    return { text: `(?:${inside.text})`, isHollow: inside.isHollow };
  };
  const sequence = (depth: number): { text: string; isHollow: boolean } => {
    const items = Array.from({ length: 1 + below(4) }, () => {
      const item = atom(depth);
      const times = item.isHollow || below(3) ? "" : oneOf(["*", "+", "?", "{2}", "{1,3}", "*?", "+?", "??"]);
      return { text: item.text + times, isHollow: item.isHollow || /^[*?]/.test(times) };
    });
    return { text: items.map((item) => item.text).join(""), isHollow: items.every((item) => item.isHollow) };
  };
  const choice = (depth: number): { text: string; isHollow: boolean } => {
    const ways = Array.from({ length: below(3) ? 1 : 2 }, () => sequence(depth));
    return { text: ways.map((way) => way.text).join("|"), isHollow: ways.some((way) => way.isHollow) };
  };
  // The engine of Bun loses matches when ^ stands inside a group, so here it is only at the start.
  const jobs = Array.from({ length: 6000 }, () => [(below(6) ? "" : "^") + choice(below(3)).text, Array.from({ length: below(12) }, () => oneOf(letters)).join("")] as const);
  const got = await run(jobs.map(([pattern, text]) => ["regex", pattern, text]));
  const wrong: string[] = [];
  jobs.forEach(([pattern, text], at) => {
    const all = [...text.matchAll(new RegExp(pattern, "gu"))].map((found) => found[0]);
    const want = `${new RegExp(`^(?:${pattern})$`, "u").test(text)} ${all.length} ${all.join("|")}`;
    if (got[at] !== want) wrong.push(`/${pattern}/ on \`${text}\`: expected ${want}, got ${got[at]}`);
  });
  expect(wrong).toEqual([]);
}, runTimeoutMs);
