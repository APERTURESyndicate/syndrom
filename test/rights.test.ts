// std/rights.synx against the library itself: whatever reaches the system has to have its line.
import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdFiles } from "../std/index.ts";
import { checkAllStd } from "../compiler/src/check/analyze.ts";
import { libraryRights, rightsOfLibrary } from "../compiler/src/check/needs.ts";
import type { PackageRight } from "../compiler/src/packages/allow.ts";
import { findSystem } from "../compiler/src/system.ts";
import type { Fn } from "../compiler/src/sema/defs.ts";
import { childrenOf, type Hir } from "../compiler/src/sema/hir.ts";

const folder = "out/rights";

const systemModules: Record<string, PackageRight> = { _os_fs: "files", _os_watch: "files", _os_io: "files", _os_db: "files", _os_net: "net", _os_tls: "net", _os_proc: "programs" };

// What a call to the system itself is for.
function rightOfSystem({ module, name }: Fn): PackageRight | undefined {
  if (name === "_os_env") return "env";
  if (/^_os_(read|write|append)_file$/.test(name)) return "files";
  return systemModules[module.path.replace("std/core/", "")];
}

// These reach the system for the program and not for whoever calls them.
const harmless = [
  // The text of a path, this program itself, and a certificate that the program has in its hands.
  ...["_os_fs._os_fs_root_len", "_os_fs._os_fs_is_sep", "_os_fs._os_fs_full", "_os_proc._os_proc_outlive_break", "_os_proc._os_proc_system", "_os_proc._os_proc_own_path", "_os_tls._os_tls_identity"].map((name) => `std/core/${name}`),
  // The language of the person, dark or light, and the screen: named variables that nobody else can choose.
  "std/core/_os_i18n._os_i18n_locale", "std/core/_os_ui._os_is_dark", "std/core/_os_window._os_window_new",
  // The log writes where `log.to_file` has sent it, which has a line of its own.
  "std/log._log_text", "std/log._log_close", "std/log.flush",
  // Settings of Syndrom itself: SYNDROM_TEST, SYNDROM_SEED, SYNDROM_GPU, SYNDROM_HOT, PGPASSWORD.
  "std/audio._audio", "std/core/sys._test_number", "std/core/sys._rand_first", "std/gpu._gpu_open", "std/_pg._pg_address", "std/core/_hot._hot_start",
  // The console.
  "std/io.has_input",
  // They go on with what has been opened by a function that has a line.
  "std/core/_synxl.SynxReader.drop", "std/core/_synxl.SynxReader.read", "std/core/_synxl.SynxReader._next", "std/core/_net._os_net_Guard.drop", "std/core/_mix._audio_Source.drop",
  "std/_pg._PgTurn.drop", "std/_pg._Pg._next", "std/_pg._Pg._drain", "std/net._server_send_file", "std/net._server_static_find", "std/net._server_static_in",
  // SYNX of the project itself, which was read when the program was built, and values that a store wrote itself.
  "std/core/_synx_static._static_tree", "std/db._db_unpack",
];

const nameOf = ({ module, name, owner }: Fn): string => {
  const self = owner?.kind === "impl" ? owner.impl.self : undefined;
  return `${module.path}.${self?.kind === "adt" ? `${self.def.name}.` : ""}${name}`;
};

function callsOf(fn: Fn): Fn[] {
  const found = new Set<Fn>();
  const visit = (hir: Hir): void => {
    if (hir.kind === "call" || hir.kind === "fnValue") found.add(hir.fn);
    childrenOf(hir).forEach(visit);
  };
  if (fn.body) visit(fn.body.value);
  return [...found];
}

// What the compiler puts into a program by itself: `"_server_static"` and `_save_${format}` in its own source.
function namedByCompiler(): (name: string) => boolean {
  const text = ["check", "sema", "sir"].flatMap((part) => readdirSync(`compiler/src/${part}`).map((name) => readFileSync(join("compiler/src", part, name), "utf8"))).join("\n");
  const names = new Set([...text.matchAll(/["'](\w+)["']/g)].map(([, name]) => name));
  const patterns = [...text.matchAll(/`(_\w+\$\{[^`]*)`/g)].map(([, pattern]) => new RegExp(`^${(pattern ?? "").replace(/\$\{[^}]*\}/g, "\\w+")}$`));
  return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

// The rights that a function needs, each with the way to the system.
function reached(from: Fn): Map<PackageRight, string> {
  const found = new Map<PackageRight, string>();
  const seen = new Set([from]);
  const waiting = [{ fn: from, way: nameOf(from) }];
  for (let one = waiting.shift(); one; one = waiting.shift()) {
    if (harmless.includes(nameOf(one.fn))) continue;
    const right = rightOfSystem(one.fn);
    if (right && !found.has(right)) found.set(right, one.way);
    if (right) continue;
    for (const next of callsOf(one.fn)) {
      if (seen.has(next)) continue;
      seen.add(next);
      waiting.push({ fn: next, way: `${one.way} > ${next.name}` });
    }
  }
  return found;
}

const notOnMac = ["std/audio", "std/gpu", "std/ui"];

// Each system has functions of its own below the library.
test.each(["windows-x64", "linux-x64", "macos-arm64"])("everything in the library that reaches %s has a line in std/rights.synx", (name) => {
  mkdirSync(folder, { recursive: true });
  const system = findSystem(name);
  const modules = Object.keys(stdFiles.windows).filter((path) => /^std\/[a-z0-9]+$/.test(path) && !(system.family === "macos" && notOnMac.includes(path)));
  const file = `${folder}/all-${name}.synd`;
  writeFileSync(file, `${modules.map((path) => `use ${path}\n`).join("")}main\n\tprint 1\n`);
  const { program } = checkAllStd(file, { system });
  const lacking: string[] = [];
  const isNamed = namedByCompiler();
  const isHidden = (fn: Fn): boolean => fn.name.startsWith("_") || /\._\w+\.\w+$/.test(nameOf(fn)) || fn.module.path === "std/_pg";
  const isOpen = (fn: Fn): boolean => isNamed(fn.name) || ((fn.markers.has("pub") || fn.owner?.kind === "impl") && !isHidden(fn));
  for (const fn of program.fns) {
    if (!fn.module.isStd || fn.module.path.startsWith("std/core/_os") || !isOpen(fn)) continue;
    const said = rightsOfLibrary(fn);
    for (const [right, way] of reached(fn)) if (!said.includes(right)) lacking.push(`${right}: ${way}`);
  }
  expect(lacking).toEqual([]);
  // And a line for what is not there helps nobody.
  if (system.family === "macos") return;
  const names = new Set(program.fns.flatMap((fn) => [nameOf(fn), nameOf(fn).replace(/\.[^.]+$/, ""), fn.module.path]));
  expect([...libraryRights().keys()].filter((name) => !names.has(name))).toEqual([]);
}, 120_000);
