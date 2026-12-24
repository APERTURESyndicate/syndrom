import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { link } from "../compiler/src/driver/build.ts";
import { compileProgram } from "../compiler/src/driver/compile.ts";
import { moreParts } from "../compiler/src/driver/load.ts";
import { stdFiles } from "../std/index.ts";
import { guard } from "./audio-guard.ts";
import { runExe } from "./run-exe.ts";
import { assemble, bitsOf, numericOps, valueOf, type Fn, type ModuleParts, type ValueType } from "./wasm-asm.ts";
import { Dice, interesting, randomModule } from "./wasm-random.ts";

// The interpreter of plugins next to the engine of Bun: the same modules, the same answers.
const dir = mkdtempSync(join(tmpdir(), "synd-wasm-"));
const exe = { debug: join(dir, "debug.exe"), release: join(dir, "release.exe"), guarded: join(dir, "guarded.exe") };
const files = stdFiles.windows;

beforeAll(async () => {
  files["std/wasm_probe"] = readFileSync(join(import.meta.dir, "wasm-probe.synd"), "utf8");
  moreParts["std/wasm_probe"] = ["_os_fs", "_os_plugin", "_wasm", "_wasm_run"];
  const main = join(dir, "main.synd");
  writeFileSync(
    main,
    `use std/wasm_probe
main
	given args
	way (given.get 0) or ""
	path (given.get 1) or ""
	if way == "checks"
		said wasm_probe.checks:safe path
			on_fail err
				print "no: {err}"
				ret
		print said
		ret
	said wasm_probe.calls:safe path ((given.get 2) or "")
		on_fail err
			print "no: {err}"
			ret
	print said
`,
  );
  const output = compileProgram(main);
  await Promise.all([link(output, exe.debug, { release: false }), link(output, exe.release, { release: true }), link(guard(output), exe.guarded, { release: true })]);
}, 120_000);
afterAll(() => {
  delete files["std/wasm_probe"];
  rmSync(dir, { recursive: true, force: true });
});

type Call = { name: string; args: bigint[] };

// What the engine of Bun says when it stops, in the words of the interpreter.
const reasons: [RegExp, string][] = [
  [/out of bounds memory|memory access|out of bounds.*(memory|segment)/i, "out of bounds memory access"],
  [/division by zero/i, "integer divide by zero"],
  [/integer overflow|out of bounds trunc|out of range/i, "integer overflow"],
  [/unreachable/i, "unreachable"],
  [/signature/i, "indirect call type mismatch"],
  // An empty place of the table has no type, so that comes first there.
  [/null table/i, "indirect call type mismatch"],
  [/out of bounds call_indirect/i, "undefined element"],
  [/call stack|recursion/i, "stack overflow"],
];

function sayReason(error: unknown): string {
  const text = String((error as Error).message);
  return reasons.find(([pattern]) => pattern.test(text))?.[1] ?? text;
}

type Exports = Record<string, (...args: (number | bigint)[]) => number | bigint | undefined>;

function runInBun(bytes: Uint8Array<ArrayBuffer>, parts: ModuleParts, calls: Call[]): string[] {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { host: { next: (value: number) => value + 1 } });
  const fns = new Map(parts.fns.map((one) => [one.name, one] as const));
  return calls.map(({ name, args }) => {
    const { params, result } = fns.get(name) as Fn;
    try {
      const made = (instance.exports as Exports)[name]?.(...args.map((bits, at) => valueOf(params[at] as ValueType, bits)));
      return result === undefined ? "-" : `${bitsOf(result, made ?? 0)}`;
    } catch (error) {
      return sayReason(error);
    }
  });
}

let fileCount = 0;
async function runInOurs(build: keyof typeof exe, bytes: Uint8Array, parts: ModuleParts, calls: Call[]): Promise<string[]> {
  const base = join(dir, `${fileCount++}`);
  writeFileSync(`${base}.wasm`, bytes);
  writeFileSync(`${base}.txt`, calls.map(({ name, args }) => [name, ...args.map((bits) => bits.toString(16))].join(" ")).join("\n"));
  const run = await runExe(exe[build], { argsLine: `calls "${base}.wasm" "${base}.txt"`, timeoutMs: 60_000 });
  if (run.exit !== 0) throw new Error(`exit ${run.exit}: ${run.stdout}${run.stderr}`);
  const lines = run.stdout.toString().trimEnd().split(/\r?\n/);
  const fns = new Map(parts.fns.map((one) => [one.name, one] as const));
  return lines.map((line, at) => {
    const result = fns.get(calls[at]?.name ?? "")?.result;
    if (result === undefined || !/^\d+$/.test(line)) return line.replace("invalid conversion to integer", "integer overflow").replace("uninitialized element", "indirect call type mismatch");
    return `${bitsOf(result, valueOf(result, BigInt(line)))}`;
  });
}

const builds = ["debug", "release"] as const;

test("every operation on numbers gives the same as in Bun", async () => {
  const fns: Fn[] = numericOps.map(({ code, takes, gives }, at) => ({ name: `op${at}`, params: takes, result: gives, body: [...takes.flatMap((_, one) => [0x20, one]), ...code] }));
  const parts: ModuleParts = { fns };
  const calls = numericOps.flatMap(({ takes }, at): Call[] => {
    const [first, second] = takes.map((type) => interesting[type]);
    const pairs = (first ?? []).flatMap((a) => (second ? second.map((b) => [a, b]) : [[a]]));
    return pairs.map((args) => ({ name: `op${at}`, args }));
  });
  const bytes = assemble(parts);
  const wanted = runInBun(bytes, parts, calls);
  for (const build of builds) {
    const found = await runInOurs(build, bytes, parts, calls);
    const wrong = calls.flatMap(({ name, args }, at) => (found[at] === wanted[at] ? [] : [`${numericOps[Number(name.slice(2))]?.code.map((byte) => byte.toString(16))} ${args.map((bits) => bits.toString(16))}: ${found[at]}, but ${wanted[at]} is needed`]));
    expect(wrong.slice(0, 40)).toEqual([]);
    expect(found.length).toBe(wanted.length);
  }
}, 120_000);

const seeds = Number(process.env.SYNDROM_SEEDS ?? 60);
const size = Number(process.env.SYNDROM_SIZE ?? 60);
const firstSeed = Number(process.env.SYNDROM_SEED ?? 1);

test("random modules compute the same as in Bun", async () => {
  const wrong: string[] = [];
  const work = Array.from({ length: seeds }, (_, at) => firstSeed + at);
  const worker = async (): Promise<void> => {
    for (let seed = work.shift(); seed !== undefined; seed = work.shift()) {
      const { parts, bytes } = randomModule(seed, size);
      const dice = new Dice(seed + 77);
      const own = parts.fns.filter(({ name }) => name?.startsWith("f"));
      const others = parts.fns.filter(({ name }) => !name?.startsWith("f")).map(({ name }) => ({ name: name ?? "", args: [] }));
      const calls = own.flatMap(({ name, params }): Call[] => [
        ...Array.from({ length: 4 }, () => ({ name: name ?? "", args: params.map((type) => dice.of(interesting[type])) })),
        ...others,
      ]);
      const wanted = runInBun(bytes, parts, calls);
      for (const build of builds) {
        const found = await runInOurs(build, bytes, parts, calls).catch((error: Error) => [error.message]);
        const at = calls.findIndex((_, at) => found[at] !== wanted[at]);
        if (at >= 0) wrong.push(`${seed} ${build}: ${calls[at]?.name}(${calls[at]?.args.map((bits) => bits.toString(16))}) [${at}] = ${found[at]}, but ${wanted[at]} is needed`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  expect(wrong).toEqual([]);
}, 600_000);

// Spoiled modules: whatever Bun does not take must be refused here too, and what is taken runs without leaving its
// memory: every block has pages of its own that nothing lies behind.
test("a corrupt module is either rejected or harmless", async () => {
  const count = Number(process.env.SYNDROM_SPOILED ?? 4000);
  const batches = Array.from({ length: 4 }, (_, batch) => {
    const dice = new Dice(firstSeed * 1000 + batch);
    return Array.from({ length: count / 4 }, (_, at) => spoil(randomModule(firstSeed + batch * 1000 + (at >> 4), 6 + dice.below(20)).bytes, dice));
  });
  const wrong: string[] = [];
  let [sound, stricter] = [0, 0];
  await Promise.all(
    batches.map(async (modules, batch) => {
      const path = join(dir, `spoiled${batch}`);
      const sizes = modules.map((bytes) => Buffer.from(new Uint32Array([bytes.length]).buffer));
      writeFileSync(path, Buffer.concat(modules.flatMap((bytes, at) => [sizes[at] ?? Buffer.alloc(0), Buffer.from(bytes)])));
      const run = await runExe(exe.guarded, { argsLine: `checks "${path}"`, timeoutMs: 300_000 });
      const lines = run.stdout.toString().trimEnd().split(/\r?\n/);
      if (run.exit !== 0 || lines.length !== modules.length) wrong.push(`exit ${run.exit} after ${lines.length}: ${run.stderr}`);
      modules.forEach((bytes, at) => {
        const [isSound, isTaken] = [WebAssembly.validate(bytes), lines[at] === "+"];
        if (isTaken) sound++;
        const isKnown = /is not supported|more than|larger than|there is one|memory|not that much room|too |asks the host|initial value|exported|unknown section/.test(lines[at] ?? "");
        // Bun does not look at code that is never reached; the standard does.
        if (isTaken && !isSound) wrong.push(`${batch}/${at}: accepted, but Bun is against`);
        if (isSound && !isTaken && !isKnown) stricter++;
      });
    }),
  );
  expect(wrong.slice(0, 20)).toEqual([]);
  expect(sound).toBeGreaterThan(count / 20);
  expect(stricter).toBeLessThan(count / 200);
}, 600_000);

function spoil(bytes: Uint8Array<ArrayBuffer>, dice: Dice): Uint8Array<ArrayBuffer> {
  const out = bytes.slice();
  const times = 1 + dice.below(3);
  for (let turn = 0; turn < times; turn++) {
    const at = 8 + dice.below(out.length - 8);
    const roll = dice.below(10);
    if (roll < 5) out[at] = dice.below(256);
    else if (roll < 8) out[at] = (out[at] ?? 0) ^ (1 << dice.below(8));
    else if (roll < 9) out[at] = out[8 + dice.below(out.length - 8)] ?? 0;
    else return out.slice(0, at);
  }
  return out;
}
