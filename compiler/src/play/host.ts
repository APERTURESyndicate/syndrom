import type { Files } from "./files.ts";

// What is around a program that runs inside of a page or of a test.
export type Host = {
  out: (bytes: Uint8Array) => void;
  err: (bytes: Uint8Array) => void;
  // Up to so many bytes of the input; none at its end.
  read: (size: number) => Uint8Array;
  // Milliseconds: since some moment, and since the first of January 1970.
  now: () => number;
  clock: () => number;
  // How far the local time is from that of Greenwich, in seconds.
  offset: (seconds: number) => number;
  sleep: (ms: number) => void;
  entropy: (to: Uint8Array) => void;
  // 0 - the arguments, each with a zero at the end; 1 - a variable of the environment; 2 - the language of the user.
  ask: (what: number, name: string) => string | undefined;
  files: Files;
};
