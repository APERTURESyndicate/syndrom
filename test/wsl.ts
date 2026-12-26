import { readFileSync } from "node:fs";

// Programs for Linux run right here when this is Linux, and in WSL on Windows. `SYNDROM_LINUX=off` leaves them out, as
// when WSL does not answer.
export const isLinux = process.platform === "linux";
export const linuxShell = isLinux ? ["bash"] : ["wsl.exe", "--", "bash"];
const hasWsl = (): boolean => process.platform === "win32" && process.env.SYNDROM_LINUX !== "off" && Bun.spawnSync([...linuxShell, "-c", "true"]).exitCode === 0;
export const hasLinux = isLinux || hasWsl();
// Whether windows can be made there: hidden ones need a screen too.
export const hasLinuxScreen = hasLinux && Bun.spawnSync([...linuxShell, "-c", '[ -n "$DISPLAY" ]']).exitCode === 0;

export const linuxPath = (path: string): string => path.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/mnt/${drive.toLowerCase()}`);

export const readLines = (path: string): string => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

// Runs a script that is a file on a disk of this computer.
export async function runScript(path: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn([...linuxShell, linuxPath(path), ...args], { stdout: "pipe", stderr: "pipe" });
  const said = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (said[2] !== 0) throw new Error(said.join("\n"));
}
