import { link, type LinkOptions } from "../compiler/src/driver/build.ts";
import { hostSystem } from "../compiler/src/system.ts";

// Builds a program whose main part is written by hand. A function it defines takes the place of the imported one.
export async function linkLl(ll: string, exe: string, options: LinkOptions): Promise<void> {
  const defined = [...ll.matchAll(/^define [^@]*@(\w+)\(/gm)].map(([, name]) => name);
  const own = hostSystem.runtime.base
    .split("\n")
    .filter((line) => !defined.some((name) => line.startsWith("declare") && line.includes(`@${name}(`)))
    .join("\n");
  await link({ ll: `target triple = "${hostSystem.triple}"\n${own}\n${ll}\n`, imports: new Map(), blobs: new Map() }, exe, options);
}
