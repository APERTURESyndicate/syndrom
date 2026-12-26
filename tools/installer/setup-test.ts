// Tries the setup program out: installs, runs a program, updates, removes. The build under test writes to a key of its own,
// so the PATH and the list of programs of this computer stay as they are.
//   bun tools/installer.ts --test && bun tools/installer/setup-test.ts
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = join(import.meta.dir, "..", "..", "out", "installer", "test-setup.exe");
const key = "HKCU\\Software\\SyndromInstallerTest";
const place = mkdtempSync(join(tmpdir(), "syndrom setup Имя "));
const folder = join(place, "Syndrom");
const failures: string[] = [];

function expect(what: string, isTrue: boolean, more = ""): void {
  console.log(`${isTrue ? "ok  " : "FAIL"} ${what}${isTrue ? "" : ` ${more}`}`);
  if (!isTrue) failures.push(what);
}

// NSIS reads its command line itself: /D= takes the rest of the line with no quotes around it.
async function start(program: string, line: string): Promise<number> {
  const child = Bun.spawn([program, ...line.split(" ")], { windowsVerbatimArguments: true });
  return child.exited;
}

function valueOf(name: string, where = key): string | null {
  const script = `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${where.slice(5)}'); if ($k) { $v = $k.GetValue('${name}', $null, 'DoNotExpandEnvironmentNames'); if ($null -ne $v) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$v")) } }`;
  const said = Bun.spawnSync(["powershell", "-NoProfile", "-Command", script]).stdout.toString().trim();
  return said ? Buffer.from(said, "base64").toString("utf8") : null;
}

async function waitGone(path: string): Promise<void> {
  // The uninstaller works from a copy of itself, so its first process ends at once.
  for (let tries = 0; tries < 100 && existsSync(path); tries++) await Bun.sleep(100);
}

const install = (line = "/S"): Promise<number> => start(setup, `${line} /D=${folder}`);

try {
  Bun.spawnSync(["reg", "delete", key, "/f"]);
  Bun.spawnSync(["reg", "add", `${key}\\Classes\\.synxl`, "/ve", "/d", "Other.Lines", "/f"]);
  Bun.spawnSync(["reg", "add", key, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", "%USERPROFILE%\\bin", "/f"]);

  expect("installs", (await install()) === 0);
  expect("PATH has the folder", valueOf("Path") === `%USERPROFILE%\\bin;${folder}`, String(valueOf("Path")));
  expect("the version is written down", Boolean(valueOf("DisplayVersion", `${key}\\Product`)));
  const classes = `${key}\\Classes`;
  const icon = valueOf("", `${classes}\\Syndrom.Source\\DefaultIcon`);
  expect("files .synd have their type", valueOf("", `${classes}\\.synd`) === "Syndrom.Source" && valueOf("", `${classes}\\.synx`) === "Syndrom.Synx");
  expect("the icon is there", icon === `"${join(folder, "icons", "synd-file.ico")}"` && existsSync(icon.slice(1, -1)), String(icon));
  expect("they open in an editor", /\.exe" "%1"$/.test(valueOf("", `${classes}\\Syndrom.Source\\shell\\open\\command`) ?? ""), String(valueOf("", `${classes}\\Syndrom.Source\\shell\\open\\command`)));
  expect("an extension of another program stays with it", valueOf("", `${classes}\\.synxl`) === "Other.Lines");
  const work = join(place, "work");
  mkdirSync(work);
  writeFileSync(join(work, "hello.synd"), 'main\n\tprint "hello"\n');
  const { SYNDROM_LLVM: _, ...usual } = process.env;
  const env = { ...usual, SYND_HOME: join(place, "home") };
  const ran = Bun.spawnSync([join(folder, "synd.exe"), "run", "hello.synd"], { cwd: work, env });
  expect("synd run works", ran.stdout.toString().trim() === "hello", `${ran.stdout}${ran.stderr}`);
  for (const target of ["linux-x64", "wasm"]) {
    const built = Bun.spawnSync([join(folder, "synd.exe"), "build", "hello.synd", "--target", target], { cwd: work, env });
    expect(`synd build --target ${target} works`, built.exitCode === 0, `${built.stdout}${built.stderr}`);
  }

  writeFileSync(join(folder, "lib", "mine.txt"), "mine");
  writeFileSync(join(folder, "docs", "old.md"), "a file of the user");
  expect("installs over itself", (await install()) === 0);
  expect("PATH has the folder once", valueOf("Path") === `%USERPROFILE%\\bin;${folder}`, String(valueOf("Path")));
  expect("a file of the user stays", existsSync(join(folder, "lib", "mine.txt")));

  writeFileSync(join(work, "wait.synd"), "main\n\tsleep 20_s\n");
  const busy = Bun.spawn([join(folder, "synd.exe"), "run", "wait.synd"], { cwd: work, env, stdout: "ignore", stderr: "ignore" });
  await Bun.sleep(1500);
  const refused = await install();
  expect("does not touch a synd that is at work", refused === 2 && existsSync(join(folder, "llvm", "clang.exe")) && existsSync(join(folder, "synd.exe")), `exit ${refused}`);
  Bun.spawnSync(["taskkill", "/pid", String(busy.pid), "/t", "/f"]);
  await busy.exited;

  expect("installs without PATH", (await install("/S /NOPATH")) === 0);
  expect("PATH is as before", valueOf("Path") === "%USERPROFILE%\\bin", String(valueOf("Path")));
  expect("an update does not bring PATH back", (await install()) === 0 && valueOf("Path") === "%USERPROFILE%\\bin", String(valueOf("Path")));

  rmSync(join(folder, "lib", "mine.txt"));
  await start(join(folder, "uninstall.exe"), "/S");
  await waitGone(join(folder, "uninstall.exe"));
  await Bun.sleep(300);
  const left = existsSync(folder) ? readdirSync(folder, { recursive: true }).map(String) : [];
  expect("leaves only what the user put there", left.sort().join() === ["docs", join("docs", "old.md")].join(), left.slice(0, 5).join());
  expect("the types of files are gone, those of others are not", valueOf("", `${classes}\\.synd`) === null && valueOf("", `${classes}\\Syndrom.Source`) === null && valueOf("", `${classes}\\.synxl`) === "Other.Lines");
  expect("is not in the list of programs", valueOf("DisplayVersion", `${key}\\Product`) === null);
} finally {
  Bun.spawnSync(["reg", "delete", key, "/f"]);
  rmSync(place, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures.length === 0 ? "the setup program works" : `${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
