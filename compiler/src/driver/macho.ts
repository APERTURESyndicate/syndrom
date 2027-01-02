import { createHash } from "node:crypto";

// A program for macOS after the linker.

// The signature has a hash of every so many bytes.
const pageSize = 4096;
const hashSize = 32;

const mainCommand = 0x80000028;
const signatureCommand = 0x1d;

// The linker of LLVM cannot write down how big the stack has to be, and the system gives 8 MB then. The number goes into
// the command that names the start of the program, and the signature, which is there already, gets the new hash of that page.
export function widenStack(program: Buffer, stackSize: number): Buffer {
  let at = 32;
  let mainAt = 0;
  let signature = 0;
  for (let left = program.readUInt32LE(16); left > 0; left--) {
    const kind = program.readUInt32LE(at);
    if (kind === mainCommand) mainAt = at + 16;
    else if (kind === signatureCommand) signature = program.readUInt32LE(at + 8);
    at += program.readUInt32LE(at + 4);
  }
  if (mainAt === 0 || signature === 0) throw new Error("the linker has written no start or no signature");
  // The first part of a signature is the list of hashes, and its own numbers begin with the highest byte.
  const hashes = signature + program.readUInt32BE(signature + 16);
  const first = hashes + program.readUInt32BE(hashes + 16);
  program.writeBigUInt64LE(BigInt(stackSize), mainAt);
  const page = Math.floor(mainAt / pageSize);
  const hash = createHash("sha256").update(program.subarray(page * pageSize, Math.min((page + 1) * pageSize, signature)));
  hash.digest().copy(program, first + page * hashSize);
  return program;
}
