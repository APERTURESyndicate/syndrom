import { isLaidOut, type DocItem, type DocMember, type ModuleDoc } from "./collect.ts";

// The answer of `synd doc std/fs` in a terminal.
const width = 100;

function wrapped(text: string, indent: string): string[] {
  return text.split("\n").flatMap((line) => {
    if (isLaidOut(line)) return [indent + line];
    const out: string[] = [];
    let row = "";
    for (const word of line.split(" ")) {
      if (row !== "" && indent.length + row.length + 1 + word.length > width) {
        out.push(indent + row);
        row = word;
      } else row = row === "" ? word : `${row} ${word}`;
    }
    return [...out, (indent + row).trimEnd()];
  });
}

const shown = ({ head, note }: DocMember, indent: string): string[] => [indent + head, ...(note ? wrapped(note, `${indent}    `) : [])];

function showItem({ name, heads, members, does }: DocItem): string {
  const top = heads.length > 0 ? heads.flatMap((head) => shown(head, "")) : [name];
  const traits = does.length > 0 ? [`    can: ${[...new Set(does)].join(", ")}`] : [];
  return [...top, ...traits, ...members.flatMap((member) => shown(member, "  "))].join("\n");
}

// One line for a module: its name and the first sentence about it.
export function showModules(modules: ModuleDoc[]): string {
  const longest = Math.max(...modules.map(({ path }) => path.length));
  return modules.map(({ path, about }) => `${path.padEnd(longest)}  ${/^.*?[.;:](?=\s|$)/s.exec(about)?.[0].slice(0, -1) ?? about}\n`).join("");
}

export function showDoc({ path, about, items }: ModuleDoc): string {
  const title = [path, ...(about ? wrapped(about, "") : [])].join("\n");
  return `${[title, ...items.map(showItem)].join("\n\n")}\n`;
}
