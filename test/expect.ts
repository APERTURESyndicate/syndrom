export interface Expectation {
  exit: number;
  stderr?: string;
  stdout: string;
}

export function parseExpect(text: string): Expectation {
  const [first = "", ...rest] = text.replaceAll("\r\n", "\n").split("\n");
  const exit = /^exit (\d+)$/.exec(first)?.[1];
  if (exit === undefined) throw new Error(`.expect: the first line must be \`exit N\`, not \`${first}\``);
  const said: string[] = [];
  while (rest[0]?.startsWith("stderr: ")) said.push(rest.shift()?.slice("stderr: ".length) ?? "");
  return { exit: Number(exit), ...(said.length > 0 && { stderr: said.join("\n") }), stdout: rest.join("\n") };
}

// In WebAssembly the host ends the program at the end of the stack, and it does not tell in which function.
export const saidByHost = (stderr: string | undefined): string | undefined => stderr?.replace(/^(trap: stack overflow) in .*/, "$1");
