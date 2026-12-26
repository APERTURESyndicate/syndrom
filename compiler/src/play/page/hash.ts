// Stands in for `node:crypto`. What the checker hashes are names of parts of windows and shaders, and neither runs in a
// page: any number that differs for different names will do.
export function createHash(): { update: (text: string) => { digest: () => { readBigInt64LE: () => bigint } } } {
  return {
    update: (text) => ({
      digest: () => ({
        readBigInt64LE: () => {
          let hash = 0xcbf29ce484222325n;
          for (const byte of new TextEncoder().encode(text)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
          return BigInt.asIntN(64, hash);
        },
      }),
    }),
  };
}
