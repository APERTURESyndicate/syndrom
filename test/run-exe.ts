import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ExeRun {
  exit: number;
  stdout: Buffer;
  stderr: Buffer;
}

// Bun reports only the low 8 bits of a Windows exit status, so cmd writes the full 32-bit value to a file.
// Paths travel in variables: delayed expansion does not rescan them for %, !, & and the like.
// An empty variable is not defined for cmd and its name would stay in the line as literal text.
function cmdLine(hasArgs: boolean): string {
  const program = hasArgs ? '"!SYND_EXE!" !SYND_ARGS!' : '"!SYND_EXE!"';
  return `/d /v:on /s /c "${program} & >"!SYND_STATUS!" echo !errorlevel!"`;
}

export async function runExe(exe: string, opts: { argsLine?: string; timeoutMs: number }): Promise<ExeRun> {
  if (!existsSync(exe)) throw new Error(`there is no file ${exe}`);
  if (process.platform !== "win32") return runInShell(exe, opts);
  const dir = mkdtempSync(join(tmpdir(), "synd-status-"));
  const statusFile = join(dir, "status");
  try {
    const child = Bun.spawn([process.env.ComSpec ?? "cmd.exe", cmdLine(Boolean(opts.argsLine))], {
      env: { ...process.env, SYND_EXE: exe, SYND_ARGS: opts.argsLine ?? "", SYND_STATUS: statusFile },
      stdout: "pipe",
      stderr: "pipe",
      windowsVerbatimArguments: true,
    });
    let timedOut = false;
    // Killing cmd alone would leave the program running and holding the pipes, so the whole tree goes.
    const timer = setTimeout(() => {
      timedOut = true;
      Bun.spawnSync(["taskkill", "/t", "/f", "/pid", String(child.pid)]);
    }, opts.timeoutMs);
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
      child.exited,
    ]);
    clearTimeout(timer);
    const output = { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
    if (timedOut) {
      throw new Error(
        `${exe}: the program did not finish within ${opts.timeoutMs} ms\nstdout: ${output.stdout}\nstderr: ${output.stderr}`,
      );
    }
    return { exit: Number(readFileSync(statusFile, "utf8").trim()) >>> 0, ...output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runInShell(exe: string, opts: { argsLine?: string; timeoutMs: number }): Promise<ExeRun> {
  const child = Bun.spawn(["sh", "-c", `exec "$SYND_EXE" ${opts.argsLine ?? ""}`], {
    env: { ...process.env, SYND_EXE: exe },
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(), child.exited]);
  const output = { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
  if (child.signalCode === "SIGKILL") {
    throw new Error(`${exe}: the program did not finish within ${opts.timeoutMs} ms\nstdout: ${output.stdout}\nstderr: ${output.stderr}`);
  }
  return { exit, ...output };
}
