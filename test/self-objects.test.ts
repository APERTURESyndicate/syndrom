// What clang has made stays for the next build, which compiles only what has changed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { hostSystem } from "../compiler/src/system.ts";
import { buildSelf, exe } from "../tools/self-check.ts";
import { isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";

const dir = mkdtempSync(join(tmpdir(), "synd-objects-"));
const real = findToolchain(hostSystem.family);
const suffix = isWindows ? ".exe" : "";
const caseTimeoutMs = 240_000;
const daySec = 86_400;
// The function in the middle, which the tests change.
const middle = 350;

// A folder with programs that stand in for those of LLVM, see self/llvm-tool.synd.
function standIns(): { SYNDROM_LLVM: string; TOOL_CLANG: string; TOOL_LINKER: string } {
  const folder = mkdtempSync(join(dir, "llvm-"));
  for (const name of [`clang${suffix}`, basename(real.linker)]) copyFileSync(join(dir, `tool${suffix}`), join(folder, name));
  return { SYNDROM_LLVM: folder, TOOL_CLANG: real.clang, TOOL_LINKER: real.linker };
}

beforeAll(() => {
  buildSelf();
  const made = Bun.spawnSync([exe, "build", join(import.meta.dir, "self", "llvm-tool.synd"), "--release", "--out", join(dir, `tool${suffix}`)], { env: process.env });
  if (made.exitCode !== 0) throw new Error(`${made.stdout}${made.stderr}`);
}, 300_000);
afterAll(() => removeFolder(dir));

type Options = { env?: Record<string, string | undefined>; folder?: string; name?: string; more?: string[] };
// `fresh` are the new names among the objects that are kept, `clangs` and `linkers` say how often the stand-ins have worked.
type Built = { code: number; said: string; program: Buffer; fresh: string[]; clangs: number; linkers: number };

let rooms = 0;

// A program in several parts, and a home that no other test has.
class Room {
  readonly path = join(dir, `room${++rooms}`);
  readonly home = join(this.path, "home");
  readonly kept = join(this.home, "objects");

  constructor() {
    mkdirSync(this.path);
    this.write();
  }

  write(factor = middle, folder = this.path): void {
    const functions = Array.from({ length: 2 * middle }, (_, at) => `fn step${at} names(list<str>) -> int\n\tsum names.len\n\tfor name:ref in names\n\t\tsum += name.bytes * ${at === middle ? factor : at}\n\tret sum\n`);
    const calls = functions.map((_, at) => `\tsum += step${at} names`);
    writeFileSync(join(folder, "main.synd"), [...functions, "main", '\tnames ["one", "two"]', "\tsum 0", ...calls, "\tprint sum", ""].join("\n"));
  }

  async build({ env = {}, folder = this.path, name = "main", more = [] }: Options = {}): Promise<Built> {
    const before = new Set(this.names());
    const notes = mkdtempSync(join(this.path, "notes-"));
    const out = `${name}${suffix || ".out"}`;
    const child = Bun.spawn([exe, "build", `${name}.synd`, "--out", out, ...more], { cwd: folder, env: { ...process.env, SYND_HOME: this.home, TOOL_NOTES: notes, ...env }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const clangs = readdirSync(notes).filter((name) => name.startsWith("clang-")).length;
    const fresh = this.names().filter((name) => !before.has(name));
    return { code, said: `${stdout}${stderr}`, program: code === 0 ? readFileSync(join(folder, out)) : Buffer.alloc(0), fresh, clangs, linkers: readdirSync(notes).length - clangs };
  }

  names(): string[] {
    try {
      return readdirSync(this.kept).sort();
    } catch (error) {
      // Anything else, such as too little memory, is not an empty folder.
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
      throw error;
    }
  }

  // What the program says.
  ask(): string {
    return Bun.spawnSync([join(this.path, `main${suffix || ".out"}`)]).stdout.toString().trim();
  }
}

const sumOf = (factor: number): string => {
  const all = Array.from({ length: 2 * middle }, (_, at) => 2 + 6 * (at === middle ? factor : at));
  return String(all.reduce((sum, one) => sum + one));
};

test("the same program again compiles nothing, an edit one part", async () => {
  const room = new Room();
  const first = await room.build();
  expect([first.code, first.said, room.ask()]).toEqual([0, "", sumOf(middle)]);
  expect(first.fresh.length).toBeGreaterThan(1);

  const again = await room.build();
  expect([again.fresh, again.program.equals(first.program)]).toEqual([[], true]);

  room.write(777);
  const edited = await room.build();
  expect([edited.fresh.length, room.ask()]).toEqual([1, sumOf(777)]);
  const elsewhere = await room.build({ env: { SYND_HOME: join(room.path, "another home") } });
  expect(edited.program.equals(elsewhere.program)).toBe(true);

  room.write();
  const back = await room.build();
  expect([back.fresh, back.program.equals(first.program)]).toEqual([[], true]);
}, caseTimeoutMs);

test("an object that has changed on the disk is not taken", async () => {
  const room = new Room();
  const first = await room.build();
  const spoil: ((bytes: Buffer) => Buffer)[] = [
    (bytes) => Buffer.from(bytes.map((byte, at) => (at === bytes.length >> 1 ? byte ^ 1 : byte))),
    (bytes) => bytes.subarray(0, bytes.length - 1),
    (bytes) => Buffer.concat([bytes, Buffer.from([0])]),
    () => Buffer.alloc(0),
  ];
  for (const [at, change] of spoil.entries()) {
    const name = room.names()[at % first.fresh.length] ?? "";
    writeFileSync(join(room.kept, name), change(readFileSync(join(room.kept, name))));
    // The new one gets another second into its name.
    await Bun.sleep(1000);
    const built = await room.build();
    expect([built.code, built.said, built.fresh.length]).toEqual([0, "", 1]);
    expect(built.fresh[0]?.split("-")[0]).toBe(name.split("-")[0] ?? "");
    expect(built.program.equals(first.program)).toBe(true);
    expect(room.names()).not.toContain(name);
  }
}, caseTimeoutMs);

test("other options and another clang have objects of their own", async () => {
  const room = new Room();
  const first = await room.build();
  expect((await room.build({ more: ["--release"] })).fresh.length).toBeGreaterThan(1);
  expect((await room.build({ more: ["--target", hostSystem.name === "linux-x64" ? "windows-x64" : "linux-x64"] })).fresh.length).toBeGreaterThan(1);
  const env = standIns();
  const other = await room.build({ env });
  expect([other.clangs, other.linkers, other.fresh.length]).toEqual([first.fresh.length, 1, first.fresh.length]);
  const again = await room.build({ env });
  expect([again.clangs, again.linkers, again.fresh]).toEqual([0, 1, []]);
  // The same file, but of another time.
  utimesSync(join(env.SYNDROM_LLVM, `clang${suffix}`), 1_700_000_000, 1_700_000_000);
  expect((await room.build({ env })).clangs).toBe(first.fresh.length);
  expect((await room.build()).fresh).toEqual([]);
}, caseTimeoutMs);

test("a home that nobody can write to, or none at all, is no reason not to build", async () => {
  const room = new Room();
  const first = await room.build({ env: { SYND_HOME: join(room.path, "first") } });
  const same = async (env: Options["env"] = {}): Promise<void> => {
    const built = await room.build({ env });
    expect([built.code, built.said]).toEqual([0, ""]);
    expect(built.program.equals(first.program)).toBe(true);
  };
  mkdirSync(room.home);
  writeFileSync(room.kept, "a file of somebody");
  await same();
  expect(readFileSync(room.kept, "utf8")).toBe("a file of somebody");
  // Empty and not missing: on Windows a program gets USERPROFILE back when it is missing, and that is the home of the
  // one who runs the tests.
  const env = { ...standIns(), SYND_HOME: "", USERPROFILE: "", HOME: "" };
  for (const _ of [1, 2]) {
    const { code, said, clangs } = await room.build({ env });
    expect([code, said, clangs]).toEqual([0, "", readdirSync(join(room.path, "first", "objects")).length]);
  }
  if (isWindows) return;
  const closed = join(room.path, "closed", "objects");
  mkdirSync(closed, { recursive: true });
  chmodSync(closed, 0o555);
  await same({ SYND_HOME: join(room.path, "closed") });
  expect(process.getuid?.() === 0 || readdirSync(closed).length === 0).toBe(true);
  chmodSync(closed, 0o755);
}, caseTimeoutMs);

test("builds at once share one folder", async () => {
  const room = new Room();
  // Two programs, and each of them twice.
  const folders = Array.from({ length: 4 }, (_, at) => {
    const folder = join(room.path, `at-once-${at}`);
    mkdirSync(folder);
    room.write(1000 + (at >> 1), folder);
    return folder;
  });
  const built = await Promise.all(folders.map((folder) => room.build({ folder })));
  expect(built.map(({ code, said }) => [code, said])).toEqual(folders.map(() => [0, ""]));
  expect([0, 2].map((at) => built[at]?.program.equals(built[at + 1]?.program ?? Buffer.alloc(0)))).toEqual([true, true]);
  expect(built[0]?.program.equals(built[2]?.program ?? Buffer.alloc(0))).toBe(false);
  expect(room.names().filter((name) => !name.endsWith(".obj"))).toEqual([]);
  for (const [at, folder] of folders.entries()) {
    const again = await room.build({ folder });
    expect([again.fresh, again.program.equals(built[at]?.program ?? Buffer.alloc(0))]).toEqual([[], true]);
  }
}, caseTimeoutMs);

test("what is old goes, and the oldest of what is too much", async () => {
  const room = new Room();
  const own = (await room.build()).fresh;
  const now = Math.floor(Date.now() / 1000);
  let made = 0;
  const put = (sec: number, { bytes = 5, ending = ".obj" } = {}): string => {
    const name = `${String(++made).padStart(40, "a")}-${"b".repeat(40)}-${bytes}-${sec}${ending}`;
    writeFileSync(join(room.kept, name), "12345");
    return name;
  };
  const isThere = (name: string): boolean => existsSync(join(room.kept, name));
  const stays = [put(now - 6 * daySec), put(now + 60), put(now - 3600, { ending: ".obj.0123abcd" })];
  const goes = [put(now - 8 * daySec), put(now + 8 * daySec), put(now - 2 * daySec, { ending: ".obj.0123abcd" })];
  // Nobody knows whose these are.
  const strange = ["readme.txt", `${"a".repeat(40)}-b-5-1.obj`, "1-2-3-4.obj"];
  for (const name of strange) writeFileSync(join(room.kept, name), "");
  // Nobody tidies up while there is nothing new.
  await room.build();
  expect(goes.filter(isThere)).toEqual(goes);
  room.write(778);
  const { fresh } = await room.build();
  expect(fresh.length).toBe(1);
  expect(room.names()).toEqual([...own, ...stays, ...strange, ...fresh].sort());

  // The sizes in the names are believed, and these are too much together.
  const large = [5, 4, 3, 2].map((days) => put(now - days * daySec, { bytes: 150_000_000 }));
  room.write(779);
  await room.build();
  expect(large.map(isThere)).toEqual([false, true, true, true]);
  // This one is older than all of them.
  expect(isThere(stays[0] ?? "")).toBe(false);
  expect([...own, ...fresh].filter(isThere)).toEqual([...own, ...fresh]);

  for (let left = 4100; left > 0; left--) put(now - daySec);
  room.write(780);
  await room.build();
  expect(room.names().length - strange.length).toBe(4096);
  expect(own.filter(isThere)).toEqual(own);
}, caseTimeoutMs);

test("what cannot be linked with the objects of earlier builds is built without them", async () => {
  const room = new Room();
  const env = standIns();
  const first = await room.build({ env });
  const old = first.fresh;
  const anew = await room.build({ env: { ...env, TOOL_REFUSED: room.kept } });
  expect([anew.code, anew.said, anew.clangs, anew.linkers]).toEqual([0, "", old.length, 2]);
  expect(anew.program.equals(first.program)).toBe(true);
  expect(room.names()).toEqual([]);
  await room.build({ env });
  const kept = room.names();
  expect(kept.length).toBe(old.length);

  // When that does not help either, the objects were not to blame.
  const failed = await room.build({ env: { ...env, TOOL_REFUSED: "main" } });
  expect([failed.code, failed.clangs, failed.linkers]).toEqual([1, old.length, 2]);
  expect(failed.said).toContain("error: unknown file type");
  expect(room.names()).toEqual(kept);
}, caseTimeoutMs);

test.skipIf(!isWindows)("a program that is running cannot be replaced, and the answer comes without another build", async () => {
  const room = new Room();
  const env = standIns();
  await room.build({ env });
  writeFileSync(join(room.path, "waits.synd"), "main\n\tsleep 60_s\n");
  await room.build({ name: "waits" });
  const out = join(room.path, "main.exe");
  copyFileSync(join(room.path, "waits.exe"), out);
  const running = Bun.spawn([out], { stdout: "ignore", stderr: "ignore" });
  try {
    const refused = await room.build({ env });
    expect([refused.code, refused.clangs, refused.linkers]).toEqual([1, 0, 1]);
    expect(refused.said).toContain("lld-link.exe exited with code 1");
  } finally {
    running.kill();
    await running.exited;
  }
}, caseTimeoutMs);

test("an older clang gets the older text once it has refused the new one", async () => {
  const room = new Room();
  const env = { ...standIns(), TOOL_OLD: "1" };
  const first = await room.build({ env });
  expect([first.code, first.said, room.ask()]).toEqual([0, "", sumOf(middle)]);
  // Every part twice at most, and one question about the version.
  const parts = first.fresh.length;
  expect(first.clangs).toBeGreaterThan(parts + 1);
  expect(first.clangs).toBeLessThanOrEqual(2 * parts + 1);
  expect((await room.build({ env })).clangs).toBe(0);
  room.write(777);
  const edited = await room.build({ env });
  expect([edited.clangs, room.ask()]).toEqual([3, sumOf(777)]);
}, caseTimeoutMs);
