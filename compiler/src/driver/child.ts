import type { Subprocess } from "bun";

// The programs that `synd` waits for now. Ctrl+C reaches them by itself, together with the whole console; a request to
// end that comes to `synd` alone has to go on to them, or they would live on without it.
const running = new Set<Subprocess>();

export function awaited<Child extends Subprocess>(child: Child): Child {
  running.add(child);
  void child.exited.finally(() => running.delete(child));
  return child;
}

export function passOn(signal: NodeJS.Signals): void {
  for (const child of running) child.kill(signal);
}
