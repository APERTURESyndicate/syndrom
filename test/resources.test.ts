// The icon and the version of a program for Windows. With SYND_SELF the compiler in `self/` has to write the same file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const root = join(import.meta.dir, "..");
const dir = join(root, "out", "resources");
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", ["bun", join(root, "compiler/src/cli.ts")]]];
if (self) compilers.push(["syndrom", [self]]);
const caseTimeoutMs = 120_000;

const put = (name: string, content: string | Uint8Array): void => {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), content);
};

// A square of one colour.
function png(side: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(Bun.hash.crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(side * (side * 4 + 1), 200);
  for (let y = 0; y < side; y++) rows[y * (side * 4 + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// An `.ico` with these images, each a PNG.
function ico(sides: number[]): Buffer {
  const images = sides.map(png);
  const head = Buffer.alloc(6 + sides.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sides.length, 4);
  let from = head.length;
  images.forEach((image, at) => {
    const side = sides[at] ?? 0;
    head.set([side % 256, side % 256, 0, 0], 6 + at * 16);
    head.writeUInt16LE(1, 10 + at * 16);
    head.writeUInt16LE(32, 12 + at * 16);
    head.writeUInt32LE(image.length, 14 + at * 16);
    head.writeUInt32LE(from, 18 + at * 16);
    from += image.length;
  });
  return Buffer.concat([head, ...images]);
}

// The resources of an exe by type: the contents of each, in the order of their names.
function resourcesOf(exe: Buffer): Map<number, Buffer[]> {
  const pe = exe.readUInt32LE(0x3c);
  const sections = exe.readUInt16LE(pe + 6);
  const optional = exe.readUInt16LE(pe + 20);
  const at = exe.readUInt32LE(pe + 24 + 112 + 16);
  const found = new Map<number, Buffer[]>();
  if (at === 0) return found;
  let shift = 0;
  for (let index = 0; index < sections; index++) {
    const section = pe + 24 + optional + index * 40;
    const address = exe.readUInt32LE(section + 12);
    if (at >= address && at < address + exe.readUInt32LE(section + 8)) shift = exe.readUInt32LE(section + 20) - address;
  }
  const base = at + shift;
  // A table of the tree: pairs of a name and of where it leads.
  const table = (from: number): [number, number][] => {
    const count = exe.readUInt16LE(from + 12) + exe.readUInt16LE(from + 14);
    return Array.from({ length: count }, (_, index) => [exe.readUInt32LE(from + 16 + index * 8), exe.readUInt32LE(from + 20 + index * 8) & 0x7fffffff]);
  };
  for (const [type, names] of table(base)) {
    const items = table(base + names).map(([, languages]) => {
      const leaf = base + (table(base + languages)[0]?.[1] ?? 0);
      const from = exe.readUInt32LE(leaf) + shift;
      return exe.subarray(from, from + exe.readUInt32LE(leaf + 4));
    });
    found.set(type, items);
  }
  return found;
}

// Text of the version block has a zero after each name; the value follows, aligned to four bytes.
function versionValue(block: Buffer, key: string): string | undefined {
  const name = Buffer.from(`${key}\0`, "utf16le");
  const at = block.indexOf(name);
  if (at < 0) return undefined;
  const start = at - 6;
  const length = block.readUInt16LE(start + 2);
  const from = start + Math.ceil((6 + name.length) / 4) * 4;
  return block.subarray(from, from + (length - 1) * 2).toString("utf16le");
}

const manifest = (build: string, version = "2.3.4-beta.1"): string => `project\n  name demo\n  version ${version}\n${build}`;

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  put("src/main.synd", 'main\n\tprint "hi"\n');
  put("src/other.synd", 'main\n\tprint "other"\n');
  put("assets/game.ico", ico([16, 48, 256]));
  put("assets/game.png", png(256));
  put("assets/large.png", png(512));
  put("assets/broken.ico", "not an icon");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.each(compilers)("resources: %s", (kind, command) => {
  const synd = (args: string[]) => Bun.spawnSync([...command, ...args], { cwd: dir, env: { ...process.env, SYND_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  const build = (project: string, args: string[] = [], target = "windows-x64"): Buffer => {
    put("project.synx", project);
    const out = join(dir, "built", "demo.exe");
    const run = synd(["build", ...args, "--target", target, "--out", out]);
    expect(run.stderr.toString()).toBe("");
    return readFileSync(out);
  };

  test(
    "an icon and a version",
    () => {
      const exe = build(manifest('build\n  icon "assets/game.ico"\n  title "Demo Game"\n  company "Me & Co"\n  copyright "(c) 2026 Я 🎮"\n'));
      const found = resourcesOf(exe);
      expect(found.get(3)?.map((image) => image.readUInt32BE(16))).toEqual([16, 48, 256]);
      const group = found.get(14)?.[0];
      expect([group?.readUInt16LE(4), group?.length]).toEqual([3, 6 + 3 * 14]);

      const version = found.get(16)?.[0] ?? Buffer.alloc(0);
      const fixed = version.indexOf(Buffer.from([0xbd, 0x04, 0xef, 0xfe]));
      expect([version.readUInt32LE(fixed + 8), version.readUInt32LE(fixed + 12)]).toEqual([0x00020003, 0x00040000]);
      const said = ["FileDescription", "ProductName", "FileVersion", "ProductVersion", "CompanyName", "LegalCopyright", "OriginalFilename", "InternalName"].map((key) => versionValue(version, key));
      expect(said).toEqual(["Demo Game", "Demo Game", "2.3.4-beta.1", "2.3.4-beta.1", "Me & Co", "(c) 2026 Я 🎮", "demo.exe", "demo"]);

      // Both compilers write the same program.
      if (kind === "typescript") put("first.bin", exe);
      else expect(exe.equals(readFileSync(join(dir, "first.bin")))).toBe(true);
    },
    caseTimeoutMs,
  );

  test(
    "a PNG is the icon, and without keys there is the version alone",
    () => {
      const found = resourcesOf(build(manifest('build\n  icon "assets/game.png"\n')));
      expect(found.get(3)?.[0]?.equals(png(256))).toBe(true);
      expect(found.get(14)?.[0]?.readUInt8(6)).toBe(0);

      const plain = resourcesOf(build(manifest("")));
      expect([...plain.keys()]).toEqual([16]);
      expect(versionValue(plain.get(16)?.[0] ?? Buffer.alloc(0), "FileDescription")).toBe("demo");
      expect(versionValue(plain.get(16)?.[0] ?? Buffer.alloc(0), "CompanyName")).toBeUndefined();
      // Another file of the project is not its program.
      expect(resourcesOf(build(manifest(""), ["src/other.synd"])).size).toBe(0);
      // The entry by its name is.
      expect([...resourcesOf(build(manifest(""), ["src/main.synd"])).keys()]).toEqual([16]);
    },
    caseTimeoutMs,
  );

  test(
    "another system takes no notice",
    () => {
      build(manifest('build\n  icon "assets/none.ico"\n  title "x"\n'), [], "linux-x64");
    },
    caseTimeoutMs,
  );

  test.each([
    [manifest('build\n  icon "assets/none.ico"\n'), "project.synx: build.icon: there is no file assets/none.ico"],
    [manifest('build\n  icon "assets"\n'), "project.synx: build.icon: there is no file assets"],
    [manifest('build\n  icon "assets/large.png"\n'), "project.synx: build.icon: a PNG of at most 256 by 256 pixels, this one is 512 by 512"],
    [manifest('build\n  icon "assets/broken.ico"\n'), "project.synx: build.icon: assets/broken.ico is not a .ico or a .png file"],
    [manifest("", "1.70000.0"), "project.synx: project.version: Windows holds numbers up to 65535 in a version, not `1.70000.0`"],
    [manifest('build\n  logo "x"\n'), "unknown key build.logo; there are: optimize, icon, title, company, copyright"],
  ])(
    "refused: %#",
    (project, message) => {
      put("project.synx", project);
      const run = synd(["build", "--target", "windows-x64", "--out", join(dir, "built", "demo.exe")]);
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr.toString()).toContain(message);
    },
    caseTimeoutMs,
  );
});
