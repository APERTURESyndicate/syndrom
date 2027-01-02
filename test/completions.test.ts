// `synd completions`: the scripts, tried in a real PowerShell and in bash. With SYND_SELF the compiler in `self/` has to
// print the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMac, isWindows } from "./host.ts";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

const caseTimeoutMs = 60_000;
const self = process.env.SYND_SELF;
const compilers: [string, string[]][] = [["typescript", command], ...(self === undefined ? [] : [["syndrom", [self]] as [string, string[]]])];

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-completions-"));
  writeFileSync(join(dir, "main.synd"), "main\n\tpass\n");
  writeFileSync(join(dir, "notes.txt"), "");
  mkdirSync(join(dir, "src"));
});
afterAll(() => removeFolder(dir));

function synd(compiler: string[], args: string[]): { exit: number | null; stdout: string; stderr: string } {
  const run = Bun.spawnSync([...compiler, ...args], { cwd: dir });
  return { exit: run.exitCode, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") };
}

// What each line offers on Tab; the lines end where the cursor stands.
const cases: [string, string[]][] = [
  ["synd ", ["new", "build", "run", "test", "completions", "help"]],
  ["synd ch", ["check"]],
  ["synd build --r", ["--release"]],
  ["synd build --d", ["--deny-warnings", "--diagnostic-format"]],
  ["synd build --target w", ["windows-x64", "wasm", "wasm-plugin", "wasm-rules"]],
  ["synd new x --template s", ["server"]],
  ["synd completions ", ["powershell", "bash", "zsh"]],
  ["synd packages ", ["open", "clean"]],
  ["synd run ", ["main.synd", "src"]],
];

function expectOffers(offers: string[][]): void {
  cases.forEach(([line, wanted], at) => {
    const found = (offers[at] ?? []).map((one) => one.replace(/^\.[\\/]/, "").replace(/[\\/]$/, ""));
    for (const word of wanted) expect({ line, found }).toEqual({ line, found: expect.arrayContaining([word]) });
    expect({ line, found }).not.toEqual({ line, found: expect.arrayContaining(["notes.txt"]) });
  });
}

for (const [name, compiler] of compilers) {
  test(
    `${name}: the help says how to plug it in, and a shell is named`,
    () => {
      const help = synd(compiler, ["completions", "--help"]);
      expect(help.exit).toBe(0);
      expect(help.stdout).toContain("PowerShell profile");
      expect(help.stdout).toContain(".bashrc");
      expect(synd(compiler, ["completions", "fish"])).toMatchObject({ exit: 2, stdout: "", stderr: expect.stringContaining("powershell, bash or zsh") });
    },
    caseTimeoutMs,
  );
}

test.if(self !== undefined)(
  "both compilers print the same scripts",
  () => {
    for (const shell of ["powershell", "bash", "zsh"]) {
      const [first, second] = compilers.map(([, compiler]) => synd(compiler, ["completions", shell]));
      expect(second).toEqual(first);
      expect(first?.stdout).not.toMatch(/@[A-Z]+@/);
    }
  },
  caseTimeoutMs,
);

test.if(isWindows)(
  "PowerShell offers the words",
  () => {
    writeFileSync(join(dir, "complete.ps1"), synd(command, ["completions", "powershell"]).stdout);
    const lines = cases.map(([line]) => `'${line}'`).join(", ");
    writeFileSync(
      join(dir, "ask.ps1"),
      `Invoke-Expression (Get-Content -Raw complete.ps1)
foreach ($line in @(${lines})) {
    $found = (TabExpansion2 -inputScript $line -cursorColumn $line.Length).CompletionMatches
    ($found | ForEach-Object { $_.CompletionText }) -join ' '
}
`,
    );
    const run = Bun.spawnSync(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "ask.ps1"], { cwd: dir });
    expect(run.stderr.toString()).toBe("");
    expectOffers(run.stdout.toString().trimEnd().split(/\r?\n/).map((line) => line.split(" ")));
  },
  caseTimeoutMs,
);

// The bash of Git on Windows: the one that Windows itself has belongs to WSL. Git says where its own tools lie, three
// folders below the one that has `bin/bash.exe`.
function findBash(): string {
  if (!isWindows) return Bun.which("bash") ?? "";
  if (Bun.which("git") === null) return "";
  const tools = Bun.spawnSync(["git", "--exec-path"]).stdout.toString().trim();
  return join(tools, "..", "..", "..", "bin", "bash.exe");
}
const bash = findBash();

test.if(bash !== "" && existsSync(bash))(
  "bash offers the words",
  () => {
    writeFileSync(join(dir, "complete.bash"), synd(command, ["completions", "bash"]).stdout);
    const asks = cases.map(([line]) => {
      const words = line.split(" ");
      return `COMP_WORDS=(${words.map((word) => `'${word}'`).join(" ")}); COMP_CWORD=${words.length - 1}; _synd; echo "\${COMPREPLY[*]}"`;
    });
    writeFileSync(join(dir, "ask.bash"), `source ./complete.bash\n${asks.join("\n")}\n`);
    const run = Bun.spawnSync([bash, "--noprofile", "--norc", "ask.bash"], { cwd: dir });
    expect(run.stderr.toString()).toBe("");
    expectOffers(run.stdout.toString().split("\n").map((line) => line.split(" ")));
  },
  caseTimeoutMs,
);

// Names that a shell would take apart or run, were they put into the line as they are.
const oddNames = ["two words.synd", "a;echo x.synd", "$(echo hi).synd", "it's.synd", "a&b.synd", "{a}.synd", "@(x).synd", "a`b.synd", "x(1).synd", "q$v.synd", "[1].synd", "a\u2019b.synd", "a\u2018b.synd", "a\u201cb.synd", "plain.synd"];

function oddFolder(): string {
  const folder = mkdtempSync(join(dir, "names-"));
  for (const name of oddNames) writeFileSync(join(folder, name), "");
  return folder;
}

// Each offer is read back by the shell itself: one word, and the name of the file.
const readBack = oddNames.toSorted().map((name) => `1 ${name}`);

test.if(isWindows)(
  "PowerShell puts odd names into the line as one argument each",
  () => {
    const folder = oddFolder();
    writeFileSync(join(folder, "complete.ps1"), synd(command, ["completions", "powershell"]).stdout);
    writeFileSync(
      join(folder, "ask.ps1"),
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Invoke-Expression (Get-Content -Raw complete.ps1)
function Read-Offers($line) {
    foreach ($one in (TabExpansion2 -inputScript $line -cursorColumn $line.Length).CompletionMatches) {
    $ast = [System.Management.Automation.Language.Parser]::ParseInput("synd run $($one.CompletionText)", [ref]$null, [ref]$null)
    $words = $ast.EndBlock.Statements[0].PipelineElements[0].CommandElements
    "$($ast.EndBlock.Statements.Count * ($words.Count - 2)) $($words[-1].Value)"
    }
}
Read-Offers 'synd run '
'--'
Read-Offers "synd run 'two"
Read-Offers 'synd run "pla'
`,
    );
    const run = Bun.spawnSync(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "ask.ps1"], { cwd: folder });
    expect(run.stderr.toString()).toBe("");
    const lines = run.stdout.toString("utf8").trimEnd().split(/\r?\n/).map((line) => line.replace(/ \.[\\/]/, " "));
    const at = lines.indexOf("--");
    expect(lines.slice(0, at).toSorted()).toEqual(readBack);
    expect(lines.slice(at + 1)).toEqual(["1 two words.synd", "1 plain.synd"]);
  },
  caseTimeoutMs,
);

// Bash 3.2 of macOS has no `compopt`; switching it off here takes the same way through the script. Behind an open quote
// only the names that need no escaping are offered, and curly quotes need it where the letters are not in UTF-8.
const curly = oddNames.filter((name) => /[\u2018-\u201c]/.test(name));
test.if(bash !== "" && existsSync(bash)).each([
  ["C", ["plain.synd"]],
  // The bash of macOS is too old to take these quotes for letters.
  ["C.UTF-8", [...(isMac ? [] : curly), "plain.synd"]],
])(
  "bash without compopt escapes the names, %s",
  (locale, plain) => {
    const folder = oddFolder();
    writeFileSync(join(folder, "complete.bash"), synd(command, ["completions", "bash"]).stdout);
    writeFileSync(
      join(folder, "ask.bash"),
      `source ./complete.bash
# The bash of macOS has none to begin with.
enable -n compopt 2> /dev/null
COMP_WORDS=(synd run ''); COMP_CWORD=2; _synd
for one in "\${COMPREPLY[@]}"; do
    eval "set -- $one"
    printf '%s %s\\n' "$#" "$1"
done
echo --
for start in "'" '"'; do
    COMP_WORDS=(synd run "$start"); COMP_CWORD=2; _synd
    echo "\${COMPREPLY[*]}"
done
`,
    );
    const run = Bun.spawnSync([bash, "--noprofile", "--norc", "ask.bash"], { cwd: folder, env: { ...process.env, LC_ALL: locale } });
    expect(run.stderr.toString()).toBe("");
    const lines = run.stdout.toString("utf8").trimEnd().split("\n");
    const at = lines.indexOf("--");
    expect(lines.slice(0, at).toSorted()).toEqual(readBack);
    const offers = lines.slice(at + 1).map((line) => line.split(" ").toSorted());
    expect(offers).toEqual([plain.toSorted(), plain.toSorted()]);
  },
  caseTimeoutMs,
);
