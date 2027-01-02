import { describeRules } from "../driver/game-glue.ts";
import type { Fn } from "../sema/defs.ts";
import { Border } from "./border.ts";
import { Code, type FnRef } from "./code.ts";
import type { WasmModule } from "./module.ts";

// The rules of a game as a module made without LLVM: the same border as in runtime/wasm/rt.ll with the lines `;rules`. They
// ask for nothing but the functions of the game. A trap leaves its text for `$said`, and printed lines go to `log`.

// At the beginning of the memory: how much of the text of a trap is there, how much is printed and waits, and both texts.
const saidSize = 1024;
const outSize = saidSize + 8;
const said = outSize + 8;
const mostSaid = 4096;
const out = said + mostSaid;
const mostOut = 1 << 16;
const newline = 10;

export class RulesBorder extends Border {
  override readonly stackStart = out + mostOut;
  private readonly leave: FnRef;
  private readonly write: FnRef;
  // Gives away what is printed, after every call of the game.
  private readonly flush: FnRef | undefined;

  constructor(module: WasmModule) {
    super(module);
    const { gameLog } = module.program;
    const log = gameLog && module.fnInstance(gameLog, []);
    this.leave = this.add(this.ref("leave", ["i32"], []), new Code(["i32"]).op("unreachable"));
    this.flush = log && this.makeFlush(log);
    this.write = this.makeWrite(log);
  }

  protected override leaving(): FnRef {
    return this.leave;
  }

  protected override writing(): FnRef {
    return this.write;
  }

  override open(): { name: string; ref: FnRef }[] {
    const { module, flush } = this;
    const given = (name: string, fn: Fn): { name: string; ref: FnRef } => ({ name, ref: this.door(name, module.sir(fn), flush) });
    const own = ["take", "free"].map((name) => given(`$${name}`, module.program.langFn(`_game_${name}`)));
    return [{ name: "$said", ref: this.makeSaid() }, ...own, ...module.program.gameExports.map(({ fn, around }) => given(fn.name, around))];
  }

  // What of the game the rules use is known when all else is written.
  override close(...known: Parameters<Border["close"]>): void {
    const { module } = this;
    if (module.isUsed(module.program.langFn("_fake_put"))) throw new Error("`fake` is for `test` alone: here it can be reached from a function `:export`, and the game gives its own functions");
    this.about.push(["syndrom.rules", describeRules(module.program, (fn) => module.isUsed(fn))]);
    super.close(...known);
  }

  // The address in the lower half, the number of bytes in the upper one.
  private makeSaid(): FnRef {
    const code = new Code([]).i32(0).memory("i64.load", saidSize).i64(32n).op("i64.shl").i64(BigInt(said)).op("i64.or");
    return this.add(this.ref("said", [], ["i64"]), code);
  }

  private makeFlush(log: FnRef): FnRef {
    const code = new Code([]);
    const size = code.local("i64");
    code.i32(0).memory("i64.load", outSize).tee(size).op("i64.eqz").open("if").op("return", "end");
    code.i32(0).i64(0n).memory("i64.store", outSize).i32(out).get(size).call(log);
    return this.add(this.ref("flush", [], []), code);
  }

  // Which of the two, the address and the size. Like a terminal, the game gets a line as soon as it is whole.
  private makeWrite(log: FnRef | undefined): FnRef {
    const code = new Code(["i32", "i32", "i32"]);
    const at = code.local("i32");
    const load = (size: number): Code => code.i32(0).memory("i64.load", size).op("i32.wrap_i64").set(at);
    const keep = (size: number, text: number): void => {
      code.get(at).i32(text).op("i32.add").get(1).get(2).copyMemory();
      code.i32(0).get(at).get(2).op("i32.add", "i64.extend_i32_u").memory("i64.store", size);
    };
    code.get(0).i32(2).op("i32.eq").open("if");
    load(saidSize);
    // What does not fit any more is left out.
    code.get(2).i32(mostSaid).get(at).op("i32.sub").tee(0).get(2).get(0).op("i32.lt_u", "select").set(2);
    keep(saidSize, said);
    code.get(2).op("return", "end");
    if (log && this.flush) {
      code.get(2).op("i32.eqz").open("if").get(2).op("return", "end");
      load(outSize);
      code.get(at).get(2).op("i32.add").i32(mostOut).op("i32.gt_u").open("if").call(this.flush).i32(0).set(at).op("end");
      code.get(2).i32(mostOut).op("i32.gt_u").open("if").get(1).get(2).op("i64.extend_i32_u").call(log).get(2).op("return", "end");
      keep(outSize, out);
      code.get(1).get(2).op("i32.add").i32(1).op("i32.sub").memory("i32.load8_u", 0).i32(newline).op("i32.eq").open("if").call(this.flush).op("end");
    }
    return this.add(this.ref("write", ["i32", "i32", "i32"], ["i32"]), code.get(2));
  }
}
