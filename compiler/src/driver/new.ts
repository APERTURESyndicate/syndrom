import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import card from "../../../docs/ai-card.md" with { type: "text" };
import consoleMain from "../../../runtime/templates/console/main.synd" with { type: "text" };
import consoleProject from "../../../runtime/templates/console/project.synx" with { type: "text" };
import consoleReadme from "../../../runtime/templates/console/README.md" with { type: "text" };
import gameMain from "../../../runtime/templates/game/main.synd" with { type: "text" };
import gameProject from "../../../runtime/templates/game/project.synx" with { type: "text" };
import gameReadme from "../../../runtime/templates/game/README.md" with { type: "text" };
import ignored from "../../../runtime/templates/gitignore" with { type: "text" };
import libraryLib from "../../../runtime/templates/library/lib.synd" with { type: "text" };
import libraryProject from "../../../runtime/templates/library/project.synx" with { type: "text" };
import libraryReadme from "../../../runtime/templates/library/README.md" with { type: "text" };
import serverMain from "../../../runtime/templates/server/main.synd" with { type: "text" };
import serverProject from "../../../runtime/templates/server/project.synx" with { type: "text" };
import serverReadme from "../../../runtime/templates/server/README.md" with { type: "text" };
import windowMain from "../../../runtime/templates/window/main.synd" with { type: "text" };
import windowProject from "../../../runtime/templates/window/project.synx" with { type: "text" };
import windowReadme from "../../../runtime/templates/window/README.md" with { type: "text" };
import { aliasOf, whyNoAlias } from "../packages/spec.ts";
import { say } from "../voice.ts";

export const templates = ["console", "game", "server", "window", "library"] as const;
export type Template = (typeof templates)[number];

type Texts = { project: string; readme: string; code: string };

const texts: Record<Template, Texts> = {
  console: { project: consoleProject, readme: consoleReadme, code: consoleMain },
  game: { project: gameProject, readme: gameReadme, code: gameMain },
  server: { project: serverProject, readme: serverReadme, code: serverMain },
  window: { project: windowProject, readme: windowReadme, code: windowMain },
  library: { project: libraryProject, readme: libraryReadme, code: libraryLib },
};

export class NewError extends Error {}

// Windows takes these for devices, whatever stands after the point.
const devices = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

// What is wrong with a name of a project, which is also the name of its folder and of its program.
function whyNoName(name: string, template: Template): string | undefined {
  if (devices.test(name)) return `"${name}" is a device of Windows: take another name`;
  if (template !== "library") {
    return /^[A-Za-z0-9][-A-Za-z0-9_]{0,63}$/.test(name) ? undefined : `"${name}" cannot be the name of a project: Latin letters, digits, - and _, up to 64, the first one a letter or a digit`;
  }
  // The registry and `use pkg/…` are stricter.
  if (!/^[a-z0-9][-a-z0-9]{0,63}$/.test(name)) return `"${name}" cannot be the name of a library: small Latin letters, digits and -, up to 64, the first one a letter or a digit`;
  return whyNoAlias(aliasOf(name));
}

// A new project takes a new folder or an empty one; a repository made beforehand does not count.
function expectFree(folder: string, shown: string): boolean {
  const found = statSync(folder, { throwIfNoEntry: false });
  if (!found) return false;
  if (!found.isDirectory()) throw new NewError(`there is a file ${folder} already`);
  if (readdirSync(folder).some((entry) => entry !== ".git")) throw new NewError(`${shown} is not empty: a new project takes a new or an empty folder`);
  return true;
}

export function newProject(target: string, template: Template): void {
  const isHere = target === ".";
  const name = isHere ? basename(resolve(target)) : target;
  const why = whyNoName(name, template);
  if (why !== undefined) throw new NewError(isHere ? `the name of this folder will not do: ${why}` : why);
  const isThere = expectFree(target, isHere ? "this folder" : `the folder ${target}`);
  const { project, readme, code } = texts[template];
  const fill = (text: string): string => text.replaceAll("__NAME__", name).replaceAll("__ALIAS__", aliasOf(name));
  const source = template === "library" ? "src/lib.synd" : "src/main.synd";
  const files: [string, string][] = [
    [".gitignore", ignored],
    ["AGENTS.md", card],
    ["README.md", fill(readme)],
    ["project.synx", fill(project)],
    [source, fill(code)],
  ];
  try {
    mkdirSync(join(target, "src"), { recursive: true });
    for (const [file, text] of files) writeFileSync(join(target, file), text, { flag: "wx" });
  } catch (error) {
    // Half a project is worse than none.
    if (isThere) for (const entry of [...files.map(([file]) => file), "src"]) rmSync(join(target, entry), { recursive: true, force: true });
    else rmSync(target, { recursive: true, force: true });
    throw error;
  }
  say(`new ${template} project ${isHere ? "in this folder" : `in ${target}`}:`);
  for (const [file] of files) say(`  ${file}`);
  say("");
  say("next:");
  if (!isHere) say(`  cd ${target}`);
  say(`  synd ${template === "library" ? "test" : "run"}`);
  if (template === "library") say("  and write your nickname instead of @you in project.synx before publishing");
  say(`other templates: synd new <name> --template ${templates.filter((one) => one !== template).join("|")}`);
}
