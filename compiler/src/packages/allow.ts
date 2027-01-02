// What a package may reach outside the program. `project.synx` says it in the section `allow`: `geo "files net"`.
export const packageRights = ["files", "net", "programs", "env", "native"] as const;

export type PackageRight = (typeof packageRights)[number];

// What a package with the right does, in words for everybody.
export const doing: Record<PackageRight, string> = {
  files: "reads and writes files",
  net: "uses the network",
  programs: "starts other programs",
  env: "reads environment variables",
  native: "calls C or works with raw memory",
};

const isRight = (word: string): word is PackageRight => packageRights.some((one) => one === word);

// The words in the order of the list above, each once. `none` alone allows nothing. Otherwise the first wrong word.
export function parseRights(text: string): { rights: PackageRight[] } | { odd: string } {
  const words = text.split(/[ ,]+/).filter((word) => word !== "");
  if (words.length === 0) return { odd: "" };
  if (words.length === 1 && words[0] === "none") return { rights: [] };
  const odd = words.find((word) => !isRight(word));
  return odd === undefined ? { rights: inOrderOfRights(words.filter(isRight)) } : { odd };
}

export const inOrderOfRights = (rights: PackageRight[]): PackageRight[] => packageRights.filter((one) => rights.includes(one));

export const showRights = (rights: PackageRight[]): string => rights.join(" ") || "none";
