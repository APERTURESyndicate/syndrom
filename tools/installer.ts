// Packs the folder that `bun run build --llvm` made on Windows into one setup program with NSIS.
//   bun run installer [--test]
// SYNDROM_NSIS names makensis.exe if it is not in a usual place. SYNDROM_SIGN is a command that signs the file named after
// it; without it the programs stay unsigned. --test makes the setup that tools/installer/setup-test.ts tries out.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const { version } = (await Bun.file(join(root, "package.json")).json()) as { version: string };
const releases = join(root, "out", "release");
const source = join(releases, `syndrom-${version}-windows-x64`);
const isTest = process.argv.includes("--test");
const lists = join(root, "out", "installer");
const setup = isTest ? join(lists, "test-setup.exe") : join(releases, `syndrom-${version}-windows-x64-setup.exe`);
const sign = isTest ? undefined : process.env.SYNDROM_SIGN;
// The same program under other names: the installer makes these itself.
const linkers = ["lld-link.exe", "ld.lld.exe", "ld64.lld.exe", "wasm-ld.exe"].map((name) => join("llvm", name));

function fail(why: string): never {
  console.error(why);
  process.exit(1);
}

function findNsis(): string {
  const usual = ["ProgramFiles(x86)", "ProgramFiles"].map((name) => join(process.env[name] ?? "", "NSIS", "makensis.exe"));
  const cached = join(process.env.LOCALAPPDATA ?? "", "tauri", "NSIS", "makensis.exe");
  const found = [process.env.SYNDROM_NSIS ?? "", ...usual, cached].find((path) => path && existsSync(path));
  return found ?? fail("makensis.exe not found: NSIS is needed, the SYNDROM_NSIS variable names the program");
}

function run(what: string, command: string[]): void {
  const child = Bun.spawnSync(command, { cwd: join(root, "tools", "installer"), stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) fail(`${what}: exit ${child.exitCode}\n${child.stdout}${child.stderr}`);
}

// `$` starts a variable in NSIS.
const quote = (text: string): string => `"${text.replaceAll("$", "$$")}"`;

if (!existsSync(join(source, "synd.exe"))) fail(`${source} is not there: bun run build --llvm`);
if (!existsSync(join(source, "llvm", "lld.exe"))) fail(`${source} has no LLVM: bun run build --llvm`);

const files = readdirSync(source, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(source, join(entry.parentPath, entry.name)))
  .filter((path) => !linkers.includes(path))
  .sort();
const folders = [...new Set(files.flatMap((path) => {
  const above: string[] = [];
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) above.push(folder);
  return above;
}))].sort();

rmSync(lists, { recursive: true, force: true });
mkdirSync(lists, { recursive: true });
const installed = ["", ...folders].flatMap((folder) => {
  const inside = files.filter((path) => (dirname(path) === "." ? "" : dirname(path)) === folder);
  if (inside.length === 0) return [];
  return [`SetOutPath ${folder ? `"$INSTDIR\\${folder.replaceAll("$", "$$")}"` : '"$INSTDIR"'}`, ...inside.map((path) => `File ${quote(join(source, path))}`)];
});
const inPlace = (path: string): string => `"$INSTDIR\\${path.replaceAll("$", "$$")}"`;
// Deeper folders go first: a folder leaves only when it is empty.
const removed = [...linkers, ...files].map((path) => `Delete ${inPlace(path)}`).concat(folders.toReversed().map((folder) => `RMDir ${inPlace(folder)}`));
writeFileSync(join(lists, "install.nsh"), `\ufeff${installed.join("\r\n")}\r\n`);
writeFileSync(join(lists, "uninstall.nsh"), `\ufeff${removed.join("\r\n")}\r\n`);

if (sign) run("sign synd.exe", [...sign.split(" "), join(source, "synd.exe")]);
const bytes = files.reduce((sum, path) => sum + statSync(join(source, path)).size, 0);
rmSync(setup, { force: true });
const defines = { VERSION: version, SIZE_KB: Math.ceil(bytes / 1024), FILES: lists, OUT: setup, ...(sign ? { SIGN: sign } : {}), ...(isTest ? { TEST_KEY: "Software\\SyndromInstallerTest" } : {}) };
run("NSIS", [findNsis(), "/V2", "/WX", "/INPUTCHARSET", "UTF8", ...Object.entries(defines).map(([name, value]) => `/D${name}=${value}`), "syndrom.nsi"]);
console.log(`${setup}\n${(statSync(setup).size / 1024 / 1024).toFixed(1)} MB, ${files.length} files, ${sign ? "signed" : "not signed"}`);
