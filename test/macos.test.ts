import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findToolchain } from "../compiler/src/driver/toolchain.ts";
import { systems } from "../compiler/src/system.ts";
import { readMachO } from "./mach-o.ts";
import { buildMacPrograms, root, type MacPrograms } from "./macos-cases.ts";
import { compileProgram } from "./synd.ts";

// Programs for a Mac are built anywhere but run only there: tools/macos-pack.ts gathers them for that. Here is what can be
// seen from outside.
const system = systems["macos-arm64"];
const out = join(root, "out", "macos-test");
const libSystem = "/usr/lib/libSystem.B.dylib";
const sqlite = "/usr/lib/libsqlite3.dylib";

// The linker believes the compiler that these names exist, so each of them has been looked up in the list of names that
// Apple gives with its SDK (libSystem.tbd). A new one belongs here after the same.
const systemNames = new Set(
  (
    "_NSGetEnviron _NSGetExecutablePath __error _exit _tlv_bootstrap accept access bind bzero clock_gettime clock_gettime_nsec_np close closedir connect dirfd " +
    "dlopen dlsym dup fchmod fchmodat fchown fcntl fdopendir fflush flock fmod fmodf free freeaddrinfo fstat fstatat fsync ftruncate futimens " +
    "gai_strerror getaddrinfo getcwd getentropy getenv getrlimit getsockname getsockopt isatty kevent kill kqueue listen localtime_r lseek " +
    "malloc memcmp memcpy memmove memset memset_pattern16 memset_pattern4 memset_pattern8 memset_s mkdir mmap mprotect munmap nanosleep " +
    "open openat os_unfair_lock_lock os_unfair_lock_trylock os_unfair_lock_unlock pipe poll posix_spawn " +
    "posix_spawn_file_actions_addchdir_np posix_spawn_file_actions_adddup2 posix_spawn_file_actions_addinherit_np " +
    "posix_spawn_file_actions_destroy posix_spawn_file_actions_init posix_spawnattr_destroy posix_spawnattr_init " +
    "posix_spawnattr_setflags posix_spawnattr_setsigdefault posix_spawnattr_setsigmask proc_listallpids proc_pidinfo pthread_attr_init " +
    "pthread_attr_setdetachstate pthread_attr_setstacksize pthread_create pthread_kill pthread_mach_thread_np pthread_self raise read " +
    "readdir readlink realloc realpath recv recvfrom rename renamex_np rmdir send sendto setrlimit setsockopt shutdown sigaction " +
    "sigaddset sigaltstack sigemptyset signal socket strerror_r strlen symlink sysconf thread_info unlink unlinkat unsetenv waitid " +
    "waitpid write"
  ).split(" "),
);

const previousCwd = process.cwd();
beforeAll(() => {
  process.chdir(root);
  mkdirSync(out, { recursive: true });
});
afterAll(() => process.chdir(previousCwd));

function irOf(name: string, source: string): string {
  const file = join(out, "..", `${name}.synd`);
  writeFileSync(file, source);
  return compileProgram(file, { system });
}

const known = (name: string): boolean => systemNames.has(name.slice(1));

let built: MacPrograms | undefined;

test(
  "the conformance programs build for macOS and ask the system only for what it has",
  async () => {
    built = await buildMacPrograms(out, process.env.SYNDROM_TEST_ONLY);
    const wrong = [...built.wrong];
    for (const program of built.programs) {
      const { imports, sections, ...about } = readMachO(readFileSync(join(out, program)));
      const libraries = about.libraries.filter((library) => ![libSystem, sqlite].includes(library));
      const usual = { cpu: 0x100000c, kind: 2, leastSystem: "13.0", loader: "/usr/lib/dyld", startsAtMain: true, stack: 67108864, isSigned: true };
      if (!Bun.deepEquals({ ...about, libraries }, { ...usual, libraries: [] })) wrong.push(`${program}: ${JSON.stringify(about)}`);
      const lost = imports.filter(({ name, library }) => (library === sqlite ? !name.startsWith("_sqlite3_") : library !== libSystem || !known(name)));
      if (lost.length > 0) wrong.push(`${program}: ${lost.map(({ name }) => name).join(" ")}`);
      // A word of a thread is found by the loader, and nobody else may give it out.
      if (sections.includes("__thread_vars") !== imports.some(({ name }) => name === "__tlv_bootstrap")) wrong.push(`${program}: thread words`);
    }
    expect(wrong).toEqual([]);
  },
  600_000,
);

const structures = `!unsafe

struct:repr_c:copy Small
	a(u8)
	b(u16)

struct:repr_c:copy Twelve
	a(i32)
	b(i32)
	c(i32)

struct:repr_c:copy Big
	a(int)
	b(int)
	c(int)

struct:repr_c:copy Rect
	x(float)
	y(float)
	w(float)
	h(float)

struct:repr_c:copy Mixed
	x(float)
	n(int)

struct:repr_c:copy Five
	list(array<f32, 5>)

extern "c" "libc"
	fn small a(Small) -> Small
	fn twelve a(Twelve) -> Twelve
	fn big a(Big) n(int) -> Big
	fn rect a(Rect) -> Rect
	fn mixed a(Mixed) -> Mixed
	fn five a(Five) -> Five
	fn narrow a(i8) b(u16) c(bool) -> i8
	fn printf format(int) a(i32) b(f32) c(u8) -> i32
	fn open path(int) flags(i32) -> i32

main
	unsafe
		_a small (Small 1 2)
		_b twelve (Twelve 1 2 3)
		_c big (Big 1 2 3) 7
		_d rect (Rect 1.0 2.0 3.0 4.0)
		_e mixed (Mixed 1.0 2)
		list(array<f32, 5>)
		_f five (Five list)
		_g narrow (-1) 2 true
		_h printf 1 2 1.5 7
		_i open 1 2
`;

test("C calls follow the rules of Apple silicon", () => {
  const ll = irOf("macos-abi", structures);
  const heads = [...ll.matchAll(/^declare (.*@(?:small|twelve|big|rect|mixed|five|narrow|printf|open)\(.*)$/gm)].map((match) => match[1]);
  // The same types as clang takes for the same structures.
  expect(heads.toSorted()).toEqual(
    [
      "i32 @small(i64)",
      "{ i64, i32 } @twelve([2 x i64])",
      "void @big(ptr, ptr, i64)",
      "{ double, double, double, double } @rect([4 x double])",
      "{ i64, i64 } @mixed([2 x i64])",
      "void @five(ptr, ptr)",
      "i8 @narrow(i8, i16, i8)",
      "i32 @printf(i64, ...)",
      "i32 @open(ptr, i32, ...)",
    ].toSorted(),
  );
  expect(ll).toMatch(/call i8 @narrow\(i8 signext -1, i16 zeroext 2, i8 zeroext 1\)/);
  expect(ll).toMatch(/call i32 \(i64, \.\.\.\) @printf\(i64 1, i32 2, double %\w+, i8 zeroext 7\)/);
  // Nothing comes after the named ones, so there is nothing to tell apart.
  expect(ll).toMatch(/call i32 @open\(i64 1, i32 2\)/);
});

function disassembled(program: string): Map<string, string[]> {
  const objdump = join(dirname(findToolchain("macos").clang), process.platform === "win32" ? "llvm-objdump.exe" : "llvm-objdump");
  const run = Bun.spawnSync([objdump, "--macho", "--no-show-raw-insn", "-d", join(out, program)]);
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  const made = new Map<string, string[]>();
  let lines: string[] = [];
  for (const line of run.stdout.toString().replaceAll("\r\n", "\n").split("\n")) {
    if (/^\S+:$/.test(line)) made.set(line.slice(0, -1), (lines = []));
    else lines.push(line.replace(/^\w+:\s*/, "").replaceAll("\t", " "));
  }
  return made;
}

test("code for Apple silicon: files, switching fibres", async () => {
  const program = "std-net-debug";
  if (!built?.programs.includes(program)) await buildMacPrograms(out, "net");
  const code = disassembled(program);
  const lines = [...code.values()].flat();
  // The third argument of `fcntl` lies on the stack, where the function looks for it, and not in a register.
  const kept = code.get([...code.keys()].find((name) => name.startsWith("__sys_keep_here")) ?? "") ?? [];
  expect(kept.some((line) => line.endsWith("stub for: _fcntl"))).toBe(true);
  expect(kept.some((line) => /^str x\d+, \[(sp|x\d+)\]$/.test(line))).toBe(true);
  expect(kept.filter((line) => /^\w+ [xw]2,/.test(line))).toEqual([]);
  const change = code.get("_syn_switch") ?? [];
  const pairs = (what: string): string[] => change.filter((line) => line.startsWith(what)).map((line) => line.slice(what.length + 1));
  expect(pairs("stp")).toEqual([
    "x19, x20, [sp]",
    "x21, x22, [sp, #0x10]",
    "x23, x24, [sp, #0x20]",
    "x25, x26, [sp, #0x30]",
    "x27, x28, [sp, #0x40]",
    "x29, x30, [sp, #0x50]",
    "d8, d9, [sp, #0x60]",
    "d10, d11, [sp, #0x70]",
    "d12, d13, [sp, #0x80]",
    "d14, d15, [sp, #0x90]",
  ]);
  expect(pairs("ldp")).toEqual(pairs("stp"));
  // x18 belongs to the system.
  expect(lines.filter((line) => /\b[xw]18\b/.test(line))).toEqual([]);
}, 120_000);
