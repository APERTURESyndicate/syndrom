import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Example = { title: string; line: number; source: string };

const specPath = join(import.meta.dir, "../docs/spec/syndrom-v0.3.txt");

// The specification is not part of every copy of the repository; without it the tests of its examples are skipped.
export const hasSpec = existsSync(specPath);
if (!hasSpec) console.log("docs/spec is not in this copy: the tests of the examples of the specification are skipped");

function specLines(): string[] {
  if (!hasSpec) return [];
  return readFileSync(specPath, "utf8").split(/\r?\n/);
}

// The complete programs of the specification: everything after «--- SYNDROM (.synd) ---» up to the next section.
export function programs(): Example[] {
  const lines = specLines();
  const found: Example[] = [];
  lines.forEach((line, at) => {
    if (!line.startsWith("--- SYNDROM")) return;
    let end = at + 1;
    while (end < lines.length && !/^(={5,}|\d+\. [А-ЯA-Z])/.test(lines[end] ?? "")) end++;
    found.push({ title: `line ${at + 2}`, line: at + 2, source: `${lines.slice(at + 1, end).join("\n").trim()}\n` });
  });
  return found;
}

// The short fragments: paragraphs indented by two spaces whose nested lines use Tab.
export function fragments(): Example[] {
  const lines = specLines();
  const found: Example[] = [];
  let start = -1;
  const close = (end: number): void => {
    const body = lines.slice(start, end).map((line) => line.replace(/^ {2}/, ""));
    if (start >= 0) found.push({ title: `line ${start + 1}`, line: start + 1, source: `${body.join("\n").trimEnd()}\n` });
    start = -1;
  };
  lines.forEach((line, at) => {
    const isCode = /^ {2}(\t|[^\s•*-])/.test(line) || (start >= 0 && /^\t/.test(line));
    if (isCode && start < 0) start = at;
    else if (!isCode && start >= 0) close(at);
  });
  close(lines.length);
  // Prose has Russian words outside strings and comments.
  return found.filter(({ source }) => {
    const code = source.replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"|\/\/.*|#.*/g, '""');
    return !/[а-яА-ЯёЁ]/.test(code) && /[a-z]/.test(code);
  });
}
