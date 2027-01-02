import { dlopen, ptr } from "bun:ffi";
import { existsSync, readdirSync } from "node:fs";

export interface ConsoleJob {
  cmd: string[];
  cwd: string;
  env?: Record<string, string>;
  // Ctrl+C is pressed once the output has this text or the folder has any entry.
  ctrlCAt?: { text: string } | { folder: string };
  // The program is started with no streams of its own: by a shell, so that what it writes is on the screen of the console,
  // or by somebody without a console, such as Explorer.
  bareFrom?: "shell" | "explorer";
}

export interface ConsoleRun {
  exit: number;
  stdout: string;
  stderr: string;
  // The output code page of the console after the program has ended; 866 before its start.
  codePage: number;
  // What the console shows after a program without streams of its own.
  screen?: string;
}

const timeoutMs = 30_000;
const startCodePage = 866;

// The caller may have no console at all, so the job runs under a process that gets a new one without a window.
export async function runInHiddenConsole(job: ConsoleJob): Promise<ConsoleRun> {
  const host = Bun.spawn([process.execPath, import.meta.path, JSON.stringify(job)], {
    env: { ...process.env, ...job.env },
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
  if (job.bareFrom) return { ...startBare(job), stdout: "", stderr: "", codePage: kernel32.GetConsoleOutputCP() };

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

function startBare({ cmd, cwd, bareFrom }: ConsoleJob): { exit: number; screen: string } {
  const { symbols: kernel32 } = dlopen("kernel32.dll", {
    CreateProcessW: { args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
    GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    ReadConsoleOutputCharacterW: { args: ["u64", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    GetConsoleScreenBufferInfo: { args: ["u64", "ptr"], returns: "i32" },
    FreeConsole: { args: [], returns: "i32" },
  });
  if (bareFrom === "explorer") kernel32.FreeConsole();
  const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");
  const startup = Buffer.alloc(104);
  startup.writeUInt32LE(startup.length, 0);
  const made = Buffer.alloc(24);
  const line = wide(cmd.map((word) => `"${word}"`).join(" "));
  if (kernel32.CreateProcessW(null, ptr(line), null, null, 0, 0, null, ptr(wide(cwd)), ptr(startup), ptr(made)) === 0) throw new Error("the program did not start");
  const child = made.readBigUInt64LE(0);
  kernel32.WaitForSingleObject(child, timeoutMs);
  const code = Buffer.alloc(4);
  kernel32.GetExitCodeProcess(child, ptr(code));
  if (bareFrom === "explorer") return { exit: code.readInt32LE(0), screen: "" };

  const console = kernel32.CreateFileW(ptr(wide("CONOUT$")), 0xc0000000, 3, null, 3, 0, null);
  const about = Buffer.alloc(22);
  if (kernel32.GetConsoleScreenBufferInfo(console, ptr(about)) === 0) throw new Error("there is no screen");
  const [width, last] = [about.readInt16LE(0), about.readInt16LE(6)];
  const rows = Array.from({ length: last + 1 }, (_, y) => {
    const [row, count] = [Buffer.alloc(width * 2), Buffer.alloc(4)];
    kernel32.ReadConsoleOutputCharacterW(console, ptr(row), width, y << 16, ptr(count));
    return row.toString("utf16le").trimEnd();
  });
  return { exit: code.readInt32LE(0), screen: rows.join("\n").trim() };
}

if (import.meta.main) {
  const result = await host(JSON.parse(process.argv[2] ?? "") as ConsoleJob);
  process.stdout.write(JSON.stringify(result));
}
