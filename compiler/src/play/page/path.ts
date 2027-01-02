// Stands in for `node:path`: paths with `/` from a root that is also the folder one stands in.

// Without `.` and with every `..` carried out as far as there is something above.
function tidy(path: string): string {
  const isFull = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (!isFull) parts.push(part);
  }
  return `${isFull ? "/" : ""}${parts.join("/")}` || (isFull ? "/" : ".");
}

export const sep = "/";
export const isAbsolute = (path: string): boolean => path.startsWith("/");
export const join = (...parts: string[]): string => tidy(parts.filter((part) => part !== "").join("/"));
export const resolve = (...parts: string[]): string => tidy(`/${parts.reduce((all, part) => (isAbsolute(part) ? part : `${all}/${part}`), "")}`);

export function relative(from: string, to: string): string {
  const [a, b] = [resolve(from), resolve(to)].map((path) => path.split("/").filter((part) => part !== "")) as [string[], string[]];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return [...a.slice(same).map(() => ".."), ...b.slice(same)].join("/");
}

export function dirname(path: string): string {
  const at = path.replace(/\/+$/, "").lastIndexOf("/");
  return at < 0 ? "." : path.slice(0, at) || "/";
}

export function basename(path: string, ending = ""): string {
  const name = path.replace(/\/+$/, "").replace(/^.*\//, "");
  return ending !== "" && name !== ending && name.endsWith(ending) ? name.slice(0, -ending.length) : name;
}

export function extname(path: string): string {
  const name = basename(path);
  const at = name.lastIndexOf(".");
  return at <= 0 ? "" : name.slice(at);
}
