import { Files } from "../compiler/src/play/files.ts";
import type { Host } from "../compiler/src/play/host.ts";
import { prepare, type Ended, type PlayMode, type Ready } from "../compiler/src/play/play.ts";

export type Said = { stdout: string; stderr: string };

// The world of a program that runs inside of the compiler: what it says is kept.
export function makeHost(said: Said, args: string[] = []): Host {
  const [out, err] = [new TextDecoder(), new TextDecoder()];
  return {
    files: new Files({}),
    out: (bytes) => void (said.stdout += out.decode(bytes, { stream: true })),
    err: (bytes) => void (said.stderr += err.decode(bytes, { stream: true })),
    read: () => new Uint8Array(),
    now: () => performance.now(),
    clock: () => Date.now(),
    offset: (seconds) => -new Date(seconds * 1000).getTimezoneOffset() * 60,
    sleep: (ms) => Bun.sleepSync(ms),
    entropy: (to) => void crypto.getRandomValues(to),
    ask: (what) => (what === 0 ? args.map((arg) => `${arg}\0`).join("") : undefined),
  };
}

export function play(path: string, mode: PlayMode, args: string[] = []): Ready & Ended & Said {
  const said = { stdout: "", stderr: "" };
  const ready = prepare(path, mode);
  return { ...ready, ...ready.start?.(makeHost(said, args)), ...said };
}
