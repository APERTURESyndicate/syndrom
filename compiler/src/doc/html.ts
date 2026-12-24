import style from "../../../runtime/doc/page.css" with { type: "text" };
import { isLaidOut, type DocItem, type DocMember, type ModuleDoc } from "./collect.ts";

// One page for a whole project: it needs no server and nothing from the network.
const escape = (text: string): string => text.replace(/[&<>"]/g, (sign) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[sign] ?? sign);

const rich = (text: string): string => escape(text).replace(/`([^`]+)`/g, "<code>$1</code>");

function note(text: string): string {
  if (!text) return "";
  return text
    .split(/\n{2,}/)
    .flatMap((part) => apart(part.split("\n")))
    .map((lines) => (isLaidOut(lines[0] ?? "") ? `<pre>${lines.map((line) => escape(line.slice(4))).join("\n")}</pre>` : `<p>${lines.map(rich).join("<br>")}</p>`))
    .join("");
}

// Lines that are laid out by hand stand together and apart from the text around them.
function apart(lines: string[]): string[][] {
  const parts: string[][] = [];
  for (const line of lines) {
    const last = parts.at(-1);
    if (last && isLaidOut(last[0] ?? "") === isLaidOut(line)) last.push(line);
    else parts.push([line]);
  }
  return parts;
}

const idOf = (path: string, name = ""): string => encodeURIComponent(name ? `${path}.${name}` : path);
const row = ({ head, note: text }: DocMember): string => `<dt><code>${escape(head)}</code></dt><dd>${note(text)}</dd>`;

function section(path: string, { name, heads, members, does }: DocItem): string {
  const top = heads.length > 0 ? heads.map((one) => `<pre>${escape(one.head)}</pre>${note(one.note)}`).join("") : "";
  const traits = does.length > 0 ? `<p class="does">Can: ${[...new Set(does)].map(escape).join(", ")}</p>` : "";
  const list = members.length > 0 ? `<dl>${members.map(row).join("")}</dl>` : "";
  return `<section id="${idOf(path, name)}"><h3>${escape(name)}</h3>${top}${traits}${list}</section>`;
}

export function docPage(title: string, modules: ModuleDoc[]): string {
  const links = modules.map(({ path, items }) => {
    const names = [...new Set(items.map(({ name }) => name))].map((name) => `<a href="#${idOf(path, name)}">${escape(name)}</a>`);
    return `<a class="module" href="#${idOf(path)}">${escape(path)}</a>${names.join("")}`;
  });
  const parts = modules.map(({ path, about, items }) => `<h2 id="${idOf(path)}">${escape(path)}</h2>${note(about)}${items.map((item) => section(path, item)).join("")}`);
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>
${style}</style>
<nav aria-label="Modules">${links.join("\n")}</nav>
<main>
<h1>${escape(title)}</h1>
${parts.join("\n")}
</main>
</html>
`;
}
