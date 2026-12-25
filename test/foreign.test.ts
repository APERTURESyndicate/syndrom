import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeFolder } from "./remove.ts";
import { command } from "./synd.ts";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "synd-foreign-"));
});
afterAll(() => removeFolder(dir));

const program = `!unsafe
use std/mem

enum:repr_c Level
	Low
	Mid
	High

extern "c" "msvcrt.dll"
	fn abs value(Level) -> i32
	fn strlen text(ptr<u8>) -> u64
	fn strcpy to(ptr<u8>) from(ptr<u8>) -> ptr<u8>

main
	unsafe
		print (abs Level.High)
		text mem.c_text:safe "привет" or (buf<u8>)
		print (strlen (mem.items text:mut))
		copy alloc<u8> 32
		drop (strcpy copy (mem.items text:mut))
		print (mem.from_c:safe copy or "?")
		free copy 32
	match mem.c_text:safe "a\\u{0}b"
		ok _ -> print "?"
		err _ -> print "zero inside"
`;

test.if(process.platform === "win32")(
  "C functions: an enum, text there and back, your own memory",
  () => {
    writeFileSync(join(dir, "main.synd"), program);
    const { stdout, stderr } = Bun.spawnSync([...command, "run", "main.synd"], { cwd: dir, env: process.env });
    expect(stderr.toString()).toBe("");
    expect(stdout.toString()).toBe("2\n12\nпривет\nzero inside\n");
  },
  60_000,
);
