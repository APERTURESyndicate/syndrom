import type { Checked } from "../check/program.ts";
import { describeExport, exportedFns } from "../sir/export.ts";
import type { Host, Output } from "../llvm/module.ts";
import type { SirFn } from "../sir/sir.ts";
import { Border } from "./border.ts";
import { WasmModule } from "./module.ts";
import { RulesBorder } from "./rules.ts";

// `page`: what the files beside the module are made from; the rules of a game need none.
export type QuickFile = { bytes: Uint8Array; page?: { host: Host; imports: Output["imports"] } };

// A program for a page that is there at once: nothing of LLVM is needed, and nobody has made it fast.
export function makeFile({ program, store }: Checked, mainSir: SirFn | undefined): QuickFile {
  const module = new WasmModule(program, store);
  const border = new Border(module);
  const entries = border.open(mainSir);
  module.drain();
  entries.push(...border.sound());
  const { bytes } = module.build(entries);
  return { bytes, page: { host: { functions: exportedFns(program).map((fn) => describeExport(program, fn)), hasMain: mainSir !== undefined }, imports: module.taken() } };
}

// The same for the rules of a game, which has the other side in itself.
export function makeRules({ program, store }: Checked): Uint8Array {
  const module = new WasmModule(program, store);
  return module.build(new RulesBorder(module).open()).bytes;
}
