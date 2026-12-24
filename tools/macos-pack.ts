import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildMacPrograms, root, type MacCase } from "../test/macos-cases.ts";

// bun tools/macos-pack.ts [name]: builds the programs of conformance for a Mac into out/macos. The folder is copied to a
// Mac as it is, and `bash run.sh` there runs them.
const out = join(root, "out", "macos");

// Both the fields and the lines of `cases` have to stay whole.
const plain = (text: string): string => text.replaceAll(/[|\r\n]/g, " ");

const lineOf = ({ program, title, index, isIsolated, wanted }: MacCase): string =>
  [program, index ?? "", isIsolated ? "own" : "common", wanted.exit, plain(title)].join("|");

function writeWanted(folder: string, { program, index, wanted }: MacCase): void {
  if (index !== undefined) return;
  writeFileSync(join(folder, `${program}.out`), wanted.stdout);
  if (wanted.stderr !== undefined) writeFileSync(join(folder, `${program}.err`), wanted.stderr);
}

process.chdir(root);
rmSync(out, { recursive: true, force: true });
const { programs, cases, wrong } = await buildMacPrograms(join(out, "bin"), process.argv[2]);
mkdirSync(join(out, "wanted"), { recursive: true });
for (const one of cases) writeWanted(join(out, "wanted"), one);
writeFileSync(join(out, "cases"), cases.map((one) => `${lineOf(one)}\n`).join(""));
// git on Windows may give the script line ends that bash does not take.
writeFileSync(join(out, "run.sh"), readFileSync(join(root, "tools", "macos-run.sh"), "utf8").replaceAll("\r\n", "\n"));
for (const text of wrong) console.error(text);
console.log(`${out}: programs ${programs.length}, checks ${cases.length}. On the Mac: bash run.sh`);
if (wrong.length > 0) process.exitCode = 1;
