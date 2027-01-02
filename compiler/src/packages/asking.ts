// What the packages of a project want to do, shown to whoever adds them, and the question whether they may.
import { isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { inspectModules } from "../check/analyze.ts";
import { needsOf, type Need } from "../check/needs.ts";
import { DiagError, renderDiag } from "../diag.ts";
import { loadModules } from "../driver/load.ts";
import { sourcesOf, type Project } from "../driver/project.ts";
import { complain, PlainError } from "../voice.ts";
import { doing, packageRights } from "./allow.ts";

// What could be found out about a package. With a mistake in its main module the needs are only those of the other ones,
// and nobody can say what else it does.
export type Insight = { needs: Need[]; mistake?: string };

type Looked = Pick<Project, "root" | "packages" | "system" | "guests">;

// A program may take any module of a package, not only the one that `use pkg/name` means, so all of them are looked at.
export function lookInto(project: Looked, aliases: string[]): Map<string, Insight> {
  if (aliases.length === 0) return new Map();
  const parts = new Map(aliases.map((alias) => [alias, partsOf(project, alias)]));
  const seen = look(project, new Map([...parts].map(([alias, ways]) => [alias, ["", ...ways]])));
  // One with a mistake must not hide the others.
  return seen instanceof Map ? seen : new Map([...parts].map(([alias, ways]) => [alias, lookAt(project, alias, ways)]));
}

// The modules of a package besides its main one.
function partsOf({ root, packages }: Looked, alias: string): string[] {
  const found = packages.get(alias);
  if (!found) return [];
  const entry = found.entry.replace(/\.synd$/, "");
  // The project itself may lie inside the package, as an example of it does.
  const own = relative(found.root, root).replaceAll("\\", "/");
  const isOwn = (way: string): boolean => own !== "" && way.startsWith(`${own}/`);
  const ways = sourcesOf(found.root).filter((way) => way.endsWith(".synd") && !isOwn(way));
  return ways.map((way) => way.slice(0, -".synd".length)).filter((way) => way !== entry);
}

function lookAt(project: Looked, alias: string, ways: string[]): Insight {
  const main = look(project, new Map([[alias, [""]]]));
  // No program can use another module with a mistake, or one with `main` such as an example: it adds nothing.
  const search = (some: string[]): Need[] => {
    if (some.length === 0) return [];
    const seen = look(project, new Map([[alias, some]]));
    if (seen instanceof Map) return seen.get(alias)?.needs ?? [];
    const middle = some.length >> 1;
    return middle === 0 ? [] : [...search(some.slice(0, middle)), ...search(some.slice(middle))];
  };
  const all = [...(main instanceof Map ? (main.get(alias)?.needs ?? []) : []), ...search(ways)];
  const needs = packageRights.flatMap((right) => all.find((need) => need.right === right) ?? []);
  return { needs, ...(!(main instanceof Map) && { mistake: main.mistake }) };
}

// The same check as that of a program that uses these modules and does nothing else; an empty way is the main one.
function look({ root, packages, system, guests }: Looked, parts: Map<string, string[]>): Map<string, { needs: Need[] }> | { mistake: string } {
  const entry = resolve(root, "synd allow.synd");
  const names = [...parts].flatMap(([alias, ways]) => ways.map((way) => (way === "" ? alias : `${alias}/${way}`)));
  const text = `${names.map((name, at) => `use pkg/${name} as part${at}\n`).join("")}main\n\tpass\n`;
  try {
    const { program, tests, diags } = inspectModules(loadModules(entry, { root, packages, system, opened: new Map([[entry, text]]) }), { system });
    if (diags.length > 0) throw new DiagError(diags);
    return new Map([...parts.keys()].map((alias) => [alias, { needs: guests.filter((one) => one.alias === alias).flatMap((one) => needsOf(program, one, tests)) }]));
  } catch (error) {
    if (!(error instanceof DiagError)) throw error;
    const [first] = error.diags;
    return { mistake: first ? renderDiag(first) : error.message };
  }
}

// A line for every right, indented, as the further lines of one message are: `  files   reads and writes files (lib.synd:3)`.
export function needLines(project: Looked, alias: string, needs: Need[]): string[] {
  const folders = project.guests.find((one) => one.alias === alias)?.folders ?? [];
  const width = Math.max(...packageRights.map((right) => right.length));
  return needs.map(({ right, span, through }) => {
    const ways = folders.map((folder) => relative(folder, resolve(span.file)).replaceAll("\\", "/")).filter((way) => !way.startsWith("../") && !isAbsolute(way));
    const place = `${through === undefined ? "" : `${through}: `}${ways[0] ?? span.file}:${span.line}`;
    return `  ${right.padEnd(width)}  ${doing[right]} (${place})`;
  });
}

// Whether somebody can answer. The variable lets the tests type through a pipe.
const canAnswer = (): boolean => process.env.SYNDROM_ASK === "1" || (process.stdin.isTTY === true && process.stdout.isTTY === true);

// Shows what is wanted and waits for a yes. `otherwise` is what to do where nobody can answer.
export async function expectYes(lines: string[], otherwise: string[]): Promise<void> {
  if (!canAnswer()) throw new PlainError(...lines, ...otherwise.map((line) => `  ${line}`));
  complain(lines.join("\n"));
  complain("allow it? y or n:");
  const answer = (await readAnswer()).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") throw new PlainError("nothing has been changed");
}

export async function readAnswer(): Promise<string> {
  const lines = createInterface({ input: process.stdin });
  try {
    for await (const line of lines) return line;
    return "";
  } finally {
    lines.close();
  }
}
