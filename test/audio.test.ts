import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { link } from "../compiler/src/driver/build.ts";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { stdFiles } from "../std/index.ts";
import { guard } from "./audio-guard.ts";
import { samples } from "./audio-samples.ts";
import { runExe } from "./run-exe.ts";

// The mixer writes into a file here: no sound device is opened.
const caseTimeoutMs = 120_000;
const files = stdFiles.windows;
const dir = mkdtempSync(join(tmpdir(), "synd-audio-"));
const decoder = join(dir, "decode.synd");
const [scenes, decode] = [join(dir, "scenes.exe"), join(dir, "decode.exe")];

beforeAll(async () => {
  files["std/audio_probe"] = readFileSync(join(import.meta.dir, "audio-probe.synd"), "utf8");
  writeFileSync(
    decoder,
    `use std/audio_probe
main
	given args
	way (given.get 0) or ""
	path (given.get 1) or ""
	out (given.get 2) or ""
	if way == "decode"
		said audio_probe.ogg:safe path out
			on_fail err
				print "no: {err.code}: {err}"
				ret
		print said
		ret
	said audio_probe.fuzz:safe path 0 ((out.to_int:safe) or 0)
		on_fail err
			print "no: {err}"
			ret
	print said
`,
  );
  // Both with a page of its own for every block of memory: whoever leaves a block falls at once.
  await link(guard(compileProgram(join(import.meta.dir, "audio-cases.synd"), undefined, {} as never)), scenes, { release: false });
  await link(guard(compileProgram(decoder, undefined, {} as never)), decode, { release: true });
}, caseTimeoutMs);
afterAll(() => {
  delete files["std/audio_probe"];
  rmSync(dir, { recursive: true, force: true });
});

let count = 0;
const fresh = (ending: string): string => join(dir, `${count++}.${ending}`);

function put(ending: string, bytes: Uint8Array): string {
  const path = fresh(ending);
  writeFileSync(path, bytes);
  return path;
}

function floats(path: string): Float32Array {
  const bytes = readFileSync(path);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

type Wave = { rate?: number; channels?: number; kind?: "u8" | "s16" | "s24" | "s32" | "f32"; isExtended?: boolean };

// A WAV file of samples from -1 to 1.
function wav(values: ArrayLike<number>, { rate = 48000, channels = 1, kind = "f32", isExtended = false }: Wave = {}): string {
  const size = { u8: 1, s16: 2, s24: 3, s32: 4, f32: 4 }[kind];
  const code = kind === "f32" ? 3 : 1;
  const head = isExtended ? 40 : 16;
  const out = Buffer.alloc(28 + head + values.length * size);
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(head, 16);
  out.writeUInt16LE(isExtended ? 0xfffe : code, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * size, 28);
  out.writeUInt16LE(channels * size, 32);
  out.writeUInt16LE(size * 8, 34);
  if (isExtended) {
    out.writeUInt16LE(22, 36);
    out.writeUInt16LE(size * 8, 38);
    out.writeUInt32LE((1 << channels) - 1, 40);
    out.writeUInt16LE(code, 44);
    out.write("000000001000800000aa00389b71", 46, "hex");
  }
  let at = 20 + head;
  out.write("data", at);
  out.writeUInt32LE(values.length * size, at + 4);
  at += 8;
  for (let i = 0; i < values.length; i++, at += size) {
    const value = values[i] ?? 0;
    if (kind === "f32") out.writeFloatLE(value, at);
    else if (kind === "u8") out.writeUInt8(Math.round(value * 128) + 128, at);
    else out.writeIntLE(Math.round(value * 2 ** (size * 8 - 1)), at, size);
  }
  return put("wav", out);
}

async function run(exe: string, ...args: (string | number)[]): Promise<string> {
  const { exit, stdout, stderr } = await runExe(exe, { argsLine: args.map((arg) => `"${arg}"`).join(" "), timeoutMs: caseTimeoutMs });
  expect({ exit, stderr: stderr.toString() }).toEqual({ exit: 0, stderr: "" });
  return stdout.toString().replaceAll("\r\n", "\n").trim();
}

type Mixed = { said: string; left: Float32Array; right: Float32Array };

async function scene(name: string, path: string, { rate = 48000, frames = 48000, pitch = 1 } = {}): Promise<Mixed> {
  const out = fresh("f32");
  const said = await run(scenes, name, path, out, rate, frames, pitch);
  const mixed = floats(out);
  return { said, left: mixed.filter((_, at) => at % 2 === 0), right: mixed.filter((_, at) => at % 2 === 1) };
}

const biggest = (values: ArrayLike<number>, from = 0, to = values.length): number => {
  let most = 0;
  for (let at = from; at < to; at++) most = Math.max(most, Math.abs(values[at] ?? Number.NaN));
  return most;
};
const apart = (a: ArrayLike<number>, b: ArrayLike<number>, from = 0, to = a.length): number => {
  let most = 0;
  for (let at = from; at < to; at++) most = Math.max(most, Math.abs((a[at] ?? Number.NaN) - (b[at] ?? Number.NaN)));
  return most;
};
const steepest = (values: ArrayLike<number>): number => {
  let most = 0;
  for (let at = 1; at < values.length; at++) most = Math.max(most, Math.abs((values[at] ?? 0) - (values[at - 1] ?? 0)));
  return most;
};
const tone = (hz: number, rate: number, count: number, size = 0.5): Float32Array =>
  Float32Array.from({ length: count }, (_, at) => size * Math.sin((2 * Math.PI * hz * at) / rate));

// The sine of a frequency in a stretch of samples, and how loud everything else in it is.
function hear(values: Float32Array, hz: number, rate: number, from: number, to: number): { size: number; rest: number } {
  let [ss, cc, sc, vs, vc] = [0, 0, 0, 0, 0];
  const at = (i: number): [number, number] => [Math.sin((2 * Math.PI * hz * i) / rate), Math.cos((2 * Math.PI * hz * i) / rate)];
  for (let i = from; i < to; i++) {
    const [s, c] = at(i);
    const value = values[i] ?? 0;
    [ss, cc, sc, vs, vc] = [ss + s * s, cc + c * c, sc + s * c, vs + value * s, vc + value * c];
  }
  const [a, b] = [(vs * cc - vc * sc) / (ss * cc - sc * sc), (vc * ss - vs * sc) / (ss * cc - sc * sc)];
  let rest = 0;
  for (let i = from; i < to; i++) {
    const [s, c] = at(i);
    rest += ((values[i] ?? 0) - a * s - b * c) ** 2;
  }
  return { size: Math.hypot(a, b), rest: Math.sqrt((2 * rest) / (to - from)) };
}

// Repeatable chance.
function noise(count: number, size = 0.8): Float32Array {
  let state = 1;
  return Float32Array.from({ length: count }, () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return ((state >>> 8) / 2 ** 23 - 1) * size;
  });
}

describe.concurrent("decoders", () => {
  for (const { name, channels, rate, frames, step, data, values } of samples) {
    test(`Vorbis as in libvorbis: ${name}`, async () => {
      const out = fresh("f32");
      expect(await run(decode, "decode", put("ogg", Buffer.from(data, "base64")), out)).toBe(`${channels} ${rate} ${frames}`);
      const heard = floats(out);
      const wanted = values.map((_, at) => heard[Math.floor(at / channels) * step * channels + (at % channels)] ?? Number.NaN);
      expect(apart(wanted, values)).toBeLessThan(2e-5 * biggest(values));
    }, caseTimeoutMs);
  }

  for (const kind of ["u8", "s16", "s24", "s32", "f32"] as const) {
    for (const isExtended of [false, true]) {
      test(`WAV ${kind}${isExtended ? " (EXTENSIBLE)" : ""}`, async () => {
        const source = noise(1000);
        const out = fresh("f32");
        expect(await run(decode, "decode", wav(source, { kind, isExtended, channels: 2, rate: 44100 }), out)).toBe("2 44100 500");
        const deep = { u8: 8, s16: 16, s24: 24, s32: 24, f32: 60 }[kind];
        expect(apart(floats(out), source)).toBeLessThanOrEqual(2 ** -deep);
      }, caseTimeoutMs);
    }
  }

  test("six channels mix down to two", async () => {
    // One after another: left, right, center, low, back left, back right.
    const source = new Float32Array(36);
    for (let at = 0; at < 6; at++) source[at * 7] = 0.5;
    const out = fresh("f32");
    expect(await run(decode, "decode", wav(source, { channels: 6, isExtended: true }), out)).toBe("2 48000 6");
    const [l = [], r = [], c = [], low = [], bl = [], br = []] = Array.from({ length: 6 }, (_, at) => [...floats(out).slice(at * 2, at * 2 + 2)]);
    expect(l[0]).toBeGreaterThan(0.1);
    expect(l[1]).toBe(0);
    expect([r[1], r[0]]).toEqual([l[0], 0]);
    expect(c[0]).toBe(c[1] ?? -1);
    expect(low).toEqual([0, 0]);
    expect([br[1], br[0]]).toEqual([bl[0], 0]);
  }, caseTimeoutMs);

  const text = (what: string): Uint8Array => Buffer.from(what);
  const [first] = samples;
  const good = Buffer.from(first?.data ?? "", "base64");
  const spoiled = Buffer.from(good);
  spoiled[good.length - 5] = (spoiled[good.length - 5] ?? 0) ^ 1;
  for (const [name, bytes] of [
    ["empty", text("")],
    ["not sound", text("this is not sound at all, just text")],
    ["cut-off header", good.subarray(0, 40)],
    ["cut-off stream", good.subarray(0, good.length - 9)],
    ["wrong page checksum", spoiled],
    ["RIFF without data", text("RIFF\x04\0\0\0WAVE")],
  ] as const) {
    test(`Error.Decode: ${name}`, async () => {
      expect(await run(decode, "decode", put("bin", bytes), fresh("f32"))).toMatch(/^no: Decode: /);
    }, caseTimeoutMs);
  }

  const wrecks = [
    ...samples.map(({ name, data }) => ({ name, path: () => put("ogg", Buffer.from(data, "base64")) })),
    ...(["u8", "s16", "s24", "s32", "f32"] as const).map((kind) => ({
      name: `WAV ${kind}`,
      path: () => wav(noise(120), { kind, channels: 6, isExtended: true }),
    })),
  ];
  for (const { name, path } of wrecks) {
    test(`400 corruptions: ${name}`, async () => {
      const [fine = 0, wrong = 0] = (await run(decode, "fuzz", path(), 400)).split(" ").map(Number);
      expect(fine + wrong).toBe(400);
      expect(wrong).toBeGreaterThan(20);
    }, caseTimeoutMs);
  }
});

describe.concurrent("mixer", () => {
  test("without resampling the sound passes bit for bit, with rounded edges", async () => {
    const source = noise(6000);
    const { said, left, right } = await scene("play", wav(source, { channels: 2 }), { frames: 4000 });
    expect(said).toBe("false");
    expect(apart(left, source.filter((_, at) => at % 2 === 0), 48, 2952)).toBe(0);
    expect(apart(right, source.filter((_, at) => at % 2 === 1), 48, 2952)).toBe(0);
    expect(Math.abs(left[0] ?? 1)).toBeLessThan(0.02);
    expect(Math.abs(left[2999] ?? 1)).toBeLessThan(0.02);
    expect(biggest(left, 3000)).toBe(0);
  }, caseTimeoutMs);

  for (const [from, to, pitch, hz, floor] of [
    [44100, 48000, 1, 1000, -80],
    [44100, 48000, 1, 15000, -80],
    [48000, 44100, 1, 10000, -80],
    [22050, 48000, 1, 5000, -80],
    [48000, 48000, 1.3, 9000, -80],
    [48000, 48000, 0.5, 9000, -70],
    [192000, 48000, 1, 9000, -80],
  ] as const) {
    test(`resampling ${from} → ${to}, pitch ${pitch}, ${hz} Hz`, async () => {
      const { left } = await scene("play", wav(tone(hz, from, from), { rate: from }), { rate: to, frames: to / 2, pitch });
      const { size, rest } = hear(left, hz * pitch, to, 5000, 15000);
      expect(Math.abs(20 * Math.log10(size / 0.5))).toBeLessThan(0.1);
      expect(20 * Math.log10(rest / size)).toBeLessThan(floor);
    }, caseTimeoutMs);
  }

  test("what is above half the device rate disappears instead of folding back", async () => {
    const { left } = await scene("play", wav(tone(30000, 96000, 96000), { rate: 96000 }), { frames: 24000 });
    expect(biggest(left, 1000, 23000)).toBeLessThan(0.001);
  }, caseTimeoutMs);

  test("a loop without a seam", async () => {
    const source = noise(1000);
    const { said, left } = await scene("loop", wav(source), { frames: 10000 });
    expect(said).toBe("true");
    expect(apart(left, Float32Array.from({ length: 10000 }, (_, at) => source[at % 1000] ?? 0), 48)).toBe(0);
    const bent = await scene("loop", wav(tone(1000, 44100, 4410), { rate: 44100 }), { frames: 48000 });
    expect(20 * Math.log10(hear(bent.left, 1000, 48000, 1000, 48000).rest / 0.5)).toBeLessThan(-75);
  }, caseTimeoutMs);

  for (const [name, path] of [
    ["WAV", () => wav(noise(60000), { channels: 2, rate: 44100, kind: "s16" })],
    ["Ogg", () => put("ogg", Buffer.from(samples.find((one) => one.frames > 5000)?.data ?? "", "base64"))],
  ] as const) {
    for (const [whole, streamed] of [["play", "stream"], ["loop", "round"]] as const) {
      test(`a stream sounds like sound from memory: ${name}, ${streamed}`, async () => {
        const opts = { frames: 90000, pitch: 1.37 };
        const file = path();
        const [a, b] = [await scene(whole, file, opts), await scene(streamed, file, opts)];
        expect(b.said).toBe(a.said);
        expect(biggest(a.left)).toBeGreaterThan(0.001);
        expect(apart(a.left, b.left)).toBe(0);
        expect(apart(a.right, b.right)).toBe(0);
      }, caseTimeoutMs);
    }
  }

  test("samples of the program: floats, 16 and 8 bits, two channels", async () => {
    const { left, right } = await scene("samples", "");
    const part = (from: number): number[] => [...left.slice(from, from + 8), ...right.slice(from, from + 8)];
    const near = (from: number, values: number[]): void => part(from).forEach((value, at) => expect(value).toBeCloseTo(values[at] ?? 0, 2));
    const [lefts, rights] = [[0.25, 0.5, 0, 0, 0, 0, 0, 0], [-0.125, -0.5, 0.125, 0, 0, 0, 0, 0]];
    for (const from of [0, 8, 16]) near(from, [...lefts, ...rights]);
    // One channel sounds on both sides; infinity and what is no number are silence.
    near(24, [0.25, -0.125, 0.5, -0.5, 0, 0.0625, 0, 0, 0.25, -0.125, 0.5, -0.5, 0, 0.0625, 0, 0]);
    near(32, [0, 0, 0.25, 0.25, 0.25, 0.125, 0, 0, 0, 0, 0.25, 0.25, 0.25, 0.125, 0, 0]);
  }, caseTimeoutMs);

  const ones = (count: number, value = 1): Float32Array => new Float32Array(count).fill(value);

  test("volume and fade change without clicks", async () => {
    const { said, left } = await scene("volume", wav(ones(48000, 0.5)));
    expect(said).toBe("0.25\n0.7");
    for (const [at, value] of [[999, 0.25], [1999, 0.5], [4400, 0.3125], [6799, 0.125], [7999, 0.125], [8999, 0], [9999, 0.35]] as const) {
      expect(left[at]).toBeCloseTo(value, 3);
    }
    expect(steepest(left)).toBeLessThan(0.012);
  }, caseTimeoutMs);

  for (const [name, options, pitch] of [["as it is", {}, 1], ["bent", {}, 1.3], ["two channels", { channels: 2 }, 1], ["two channels bent", { channels: 2 }, 1.3]] as const) {
    test(`from the left to the right: ${name}`, async () => {
      const { said, left, right } = await scene("pan", wav(ones(48000, 0.5), options), { pitch });
      expect(said).toBe("-0.25");
      for (const [at, a, b] of [[999, 0.5, 0.5], [1999, 0, 0.5], [2999, 0.5, 0.375], [3999, 0, 0], [4999, 0.5, 0]] as const) {
        expect(left[at]).toBeCloseTo(a, 4);
        expect(right[at]).toBeCloseTo(b, 4);
      }
      expect(Math.max(steepest(left), steepest(right))).toBeLessThan(0.015);
    }, caseTimeoutMs);
  }

  test("a long fade runs right to the very end", async () => {
    const { left } = await scene("slow", wav(ones(48000, 0.5)));
    for (const part of [0.25, 0.5, 0.75, 0.999]) expect(left[1000 + 960000 * part]).toBeCloseTo(0.5 * (1 - part), 5);
    expect(steepest(left.subarray(1000))).toBeLessThan(1e-6);
    expect(left[961500]).toBe(0);
  }, caseTimeoutMs);

  test("pause, resume, stop", async () => {
    const { said, left } = await scene("pause", wav(ones(48000, 0.5)));
    expect(said).toBe("true true\nfalse true\nfalse");
    for (const [at, value] of [[999, 0.5], [1999, 0], [2999, 0.5], [5400, 0.25], [7801, 0], [9999, 0]] as const) {
      expect(left[at]).toBeCloseTo(value, 3);
    }
    expect(steepest(left)).toBeLessThan(0.012);
    const held = await scene("held", wav(ones(48000, 0.5)));
    expect(held.said).toBe("false false");
    expect(biggest(held.left, 2000)).toBe(0);
  }, caseTimeoutMs);

  test("pitch changes on the fly", async () => {
    const { said, left } = await scene("pitch", wav(tone(1000, 48000, 48000)));
    expect(said).toBe("2.0");
    expect(hear(left, 1000, 48000, 100, 4700).rest).toBeLessThan(1e-5);
    const { size, rest } = hear(left, 2000, 48000, 5000, 9500);
    expect(size).toBeCloseTo(0.5, 3);
    expect(rest).toBeLessThan(1e-4);
    expect(steepest(left)).toBeLessThan(0.14);
  }, caseTimeoutMs);

  test("buses: volume, mute, master", async () => {
    const { said, left } = await scene("bus", wav(ones(48000)));
    expect(said).toBe("true 0.5 1.0");
    for (const [at, value] of [[999, 0.35], [1999, 0.1], [2999, 0.25], [3999, 0.125], [4999, 0]] as const) expect(left[at]).toBeCloseTo(value, 5);
  }, caseTimeoutMs);

  test("a bus muted before the first sound does not flare up", async () => {
    expect(biggest((await scene("mute", wav(ones(48000)))).left)).toBe(0);
  }, caseTimeoutMs);

  test("a loud sum does not go above one", async () => {
    const { left } = await scene("loud", wav(tone(200, 48000, 48000, 1)));
    expect(biggest(left)).toBeLessThan(1);
    expect(biggest(left, 24000)).toBeGreaterThan(0.9);
    expect(left.some(Number.isNaN)).toBe(false);
  }, caseTimeoutMs);

  test("no room for a voice or a bus", async () => {
    expect((await scene("full", wav(ones(1000)))).said).toBe(
      "no: 256 voices are already playing, no room for a new one\ntrouble: 256 voices are already playing, no room for a new one",
    );
    const { said } = await scene("names", wav(ones(1000)));
    expect(said.split("\n")).toHaveLength(7);
    expect(said).toContain("trouble: there are already 64 sound buses, no room for `bus 64`");
  }, caseTimeoutMs);

  test("a stream that is read too slowly falls silent and resumes from the same place", async () => {
    const { said, left } = await scene("gap", wav(ones(200000, 0.5)));
    expect(said).toMatch(/^true\ntrouble: .*: the sound broke off, the file is read too slowly$/);
    expect(biggest(left, 33000, 39999)).toBe(0);
    expect(left[41000]).toBe(0.5);
    expect(steepest(left)).toBeLessThan(0.012);
  }, caseTimeoutMs);

  test("no device: `:safe` answers with an error, without it the error is in `audio.error`, and time goes on", async () => {
    const path = wav(ones(4800));
    expect(await run(scenes, "deaf", path)).toBe("true\ntrue\ntrouble: there is no sound output device");
    expect(await run(scenes, "deaf-safe", path)).toBe("no: there is no sound output device\ntrue\ntrue");
  }, caseTimeoutMs);

  test("a stream with a corrupt middle: an error, the voice ends", async () => {
    const { data = "" } = samples.find((one) => one.frames > 5000) ?? {};
    const bytes = Buffer.from(data, "base64");
    bytes[bytes.length - 20] = (bytes[bytes.length - 20] ?? 0) ^ 1;
    const { said } = await scene("stream", put("ogg", bytes));
    expect(said).toMatch(/^false\ntrouble: .*corrupt file: /);
  }, caseTimeoutMs);

  test("thousands of short voices in a row leave nothing behind", async () => {
    const { said, left } = await scene("again", wav(noise(300)));
    expect(said).toBe("");
    expect(biggest(left, 600)).toBe(0);
  }, caseTimeoutMs);

  for (const frames of [1, 2, 3]) {
    test(`a sound of ${frames} frames`, async () => {
      const { said, left } = await scene("play", wav(ones(frames, 0.5)), { frames: 100 });
      expect(said).toBe("false");
      expect([...left.slice(0, frames + 1)]).toEqual([...ones(frames, 0.5), 0]);
      expect((await scene("loop", wav(ones(frames, 0.5)), { frames: 500, pitch: 900 })).left[499]).toBeCloseTo(0.5, 5);
    }, caseTimeoutMs);
  }
});
