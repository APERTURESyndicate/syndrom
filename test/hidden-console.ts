import { dlopen } from "bun:ffi";
import { existsSync, readdirSync } from "node:fs";

export interface ConsoleJob {
  cmd: string[];
  cwd: string;
  env?: Record<string, string>;
  // Ctrl+C is pressed once the output has this text or the folder has any entry.
  ctrlCAt?: { text: string } | { folder: string };
}

export interface ConsoleRun {
  exit: number;
  stdout: string;
  stderr: string;
  // The output code page of the console after the program has ended; 866 before its start.
  codePage: number;
}

const timeoutMs = 30_000;
const startCodePage = 866;

// The caller may have no console at all, so the job runs under a process that gets a new one without a window.
export async function runInHiddenConsole(job: ConsoleJob): Promise<ConsoleRun> {
  const host = Bun.spawn([process.execPath, import.meta.path, JSON.stringify(job)], {
    env: process.env,
    windowsHide: true,
    stdout: "pipe",
    stderr: "pipe",
  });
  // The host dies with its console, and so does everything attached to it.
  const timer = setTimeout(() => Bun.spawnSync(["taskkill", "/t", "/f", "/pid", String(host.pid)]), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(host.stdout).text(),
    new Response(host.stderr).text(),
    host.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`console: code ${code}\n${stdout}\n${stderr}`);
  return JSON.parse(stdout) as ConsoleRun;
}

async function host(job: ConsoleJob): Promise<ConsoleRun> {
  const { symbols: kernel32 } = dlopen("kernel32.dll", {
    GetConsoleOutputCP: { args: [], returns: "u32" },
    SetConsoleOutputCP: { args: ["u32"], returns: "i32" },
    SetConsoleCtrlHandler: { args: ["ptr", "i32"], returns: "i32" },
    GenerateConsoleCtrlEvent: { args: ["u32", "u32"], returns: "i32" },
  });
  kernel32.SetConsoleOutputCP(startCodePage);
  if (kernel32.GetConsoleOutputCP() !== startCodePage) throw new Error("there is no console");
  // Ctrl+C may be switched off for this whole process tree by whoever started the tests.
  kernel32.SetConsoleCtrlHandler(null, 0);
  process.on("SIGINT", () => {});

  const child = Bun.spawn(job.cmd, {
    cwd: job.cwd,
    env: { ...process.env, ...job.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let stdout = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) stdout += decoder.decode(chunk, { stream: true });
  })();
  const stderr = new Response(child.stderr).text();
  const { ctrlCAt } = job;
  if (ctrlCAt) {
    const isTime = () =>
      "text" in ctrlCAt ? stdout.includes(ctrlCAt.text) : existsSync(ctrlCAt.folder) && readdirSync(ctrlCAt.folder).length > 0;
    while (!isTime() && child.exitCode === null) await Bun.sleep(1);
    kernel32.GenerateConsoleCtrlEvent(0, 0);
  }
  const exit = await child.exited;
  await reading;
  return { exit, stdout, stderr: await stderr, codePage: kernel32.GetConsoleOutputCP() };
}

if (import.meta.main) {
  const result = await host(JSON.parse(process.argv[2] ?? "") as ConsoleJob);
  process.stdout.write(JSON.stringify(result));
}
