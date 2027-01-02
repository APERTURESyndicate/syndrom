// F5: builds a program with what a debugger wants to know, and hands it to a debugger for native programs that another
// extension brings.
"use strict";
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { basename, dirname, join } = require("node:path");
const vscode = require("vscode");

const TYPE = "synd";
const LANGUAGE = "syndrom";
const PROJECT = "project.synx";
const isWindows = process.platform === "win32";
const ending = isWindows ? ".exe" : "";
// Shows a text as a text and a list with its items in LLDB. Visual Studio's debugger has that in the .pdb.
const formatters = join(__dirname, "debugger", "synd_lldb.py");

const pairsOf = (env) => Object.entries(env).map(([name, value]) => ({ name, value: String(value) }));
const importLine = `command script import "${formatters.replaceAll("\\", "/")}"`;

// Each has an extension, and words of its own for the same things.
const debuggers = {
  cppvsdbg: {
    extension: "ms-vscode.cpptools",
    title: "C/C++",
    settings: ({ env, stopOnEntry }) => ({ environment: pairsOf(env), stopAtEntry: stopOnEntry, console: "integratedTerminal" }),
  },
  lldb: {
    extension: "vadimcn.vscode-lldb",
    title: "CodeLLDB",
    settings: ({ env, stopOnEntry }) => ({ env, stopOnEntry, terminal: "integrated", initCommands: [importLine] }),
  },
  "lldb-dap": {
    extension: "llvm-vs-code-extensions.lldb-dap",
    title: "LLDB DAP",
    settings: ({ env, stopOnEntry }) => ({ env: Object.entries(env).map(([name, value]) => `${name}=${value}`), stopOnEntry, runInTerminal: !isWindows, initCommands: [importLine] }),
  },
  cppdbg: {
    extension: "ms-vscode.cpptools",
    title: "C/C++",
    settings: ({ env, stopOnEntry }) => ({ environment: pairsOf(env), stopAtEntry: stopOnEntry, externalConsole: false, MIMode: process.platform === "darwin" ? "lldb" : "gdb" }),
  },
};
const usual = isWindows ? ["cppvsdbg", "lldb", "lldb-dap"] : ["lldb", "lldb-dap", "cppdbg"];

const isInstalled = (name) => vscode.extensions.getExtension(debuggers[name].extension) !== undefined;

// The debugger from the settings, or the first one that is there. Nothing is installed here: a button opens the page.
async function chooseDebugger() {
  const asked = vscode.workspace.getConfiguration(LANGUAGE).get("debugger");
  const wanted = debuggers[asked] ? [asked] : usual;
  const found = wanted.find(isInstalled);
  if (found) return found;
  const names = wanted.length > 1 ? [usual[0], usual.find((name) => debuggers[name].extension !== debuggers[usual[0]].extension)] : wanted;
  const buttons = new Map(names.map((name) => [`Open ${debuggers[name].title}`, debuggers[name].extension]));
  const text = `Syndrom: there is no debugger for native programs. Install the extension ${names.map((name) => debuggers[name].title).join(" or ")} and start again.`;
  const chosen = await vscode.window.showErrorMessage(text, ...buttons.keys());
  if (chosen) await vscode.commands.executeCommand("extension.open", buttons.get(chosen));
  return undefined;
}

// ---- What is debugged ----

function projectAbove(folder) {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, PROJECT))) return at;
    if (dirname(at) === at) return undefined;
  }
}

const hasMain = (text) => /^main[ \t]*(\/\/.*)?\r?$/m.test(text);

// Without a program in the settings: the file in front if it can run, or the project around it.
function usualProgram(folder) {
  const document = vscode.window.activeTextEditor?.document;
  const file = document?.languageId === LANGUAGE && document.uri.scheme === "file" ? document.uri.fsPath : undefined;
  if (file && hasMain(document.getText())) return file;
  const from = file ? dirname(file) : folder?.uri.fsPath;
  return from && projectAbove(from);
}

// The program is built before the editor puts values in the place of `${…}`, so those of a path are put in here.
function pathOf(text, folder) {
  const file = vscode.window.activeTextEditor?.document.uri.fsPath;
  const known = { file, fileDirname: file && dirname(file), workspaceFolder: folder?.uri.fsPath };
  return text.replace(/\$\{([^}]*)\}/g, (whole, name) => known[name] ?? whole);
}

// ---- The build ----

function build(compiler, args, cwd, tokens) {
  return new Promise((resolve) => {
    const child = spawn(compiler, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const said = [];
    child.stdout.on("data", (chunk) => said.push(chunk));
    child.stderr.on("data", (chunk) => said.push(chunk));
    for (const token of tokens) token?.onCancellationRequested(() => child.kill());
    child.on("error", (error) => resolve({ isOk: false, text: `${compiler}: ${error.message}` }));
    child.on("close", (code) => resolve({ isOk: code === 0, text: Buffer.concat(said).toString("utf8").trimEnd() }));
  });
}

class Debugging {
  // `compiler` gives the path of synd.
  constructor(output, compiler) {
    this.output = output;
    this.compiler = compiler;
    // Each start has a folder of its own: the program of another one may still be running.
    this.folders = new Set();
  }

  // What the editor asks before it starts: what comes back is for another debugger, and the editor goes on with that.
  async resolveDebugConfiguration(folder, config, token) {
    if (!vscode.workspace.isTrusted) return undefined;
    const program = config.program ? pathOf(config.program, folder) : usualProgram(folder);
    if (!program) return this.refuse("open a .synd file with a `main` block, or a folder with project.synx.");
    if (program.includes("${")) return this.refuse(`\`program\` can have \${file}, \${fileDirname} and \${workspaceFolder} in it, and here is ${program}`);
    if (!existsSync(program)) return this.refuse(`there is no ${program}`);
    const type = await chooseDebugger();
    if (!type) return undefined;
    const isFile = program.endsWith(".synd");
    const home = isFile ? dirname(program) : program;
    const made = await mkdtemp(join(tmpdir(), "syndrom-debug-"));
    this.folders.add(made);
    const exe = join(made, `${basename(program, ".synd")}${ending}`);
    const args = ["build", "--debug", ...(config.test ? ["--test", config.test] : []), "--out", exe, ...(isFile ? [program] : [])];
    const { isOk, isStopped, text } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Syndrom: building ${basename(program)}`, cancellable: true }, async (_, stop) => {
      const built = await build(this.compiler(), args, home, [token, stop]);
      return { ...built, isStopped: Boolean(token?.isCancellationRequested || stop.isCancellationRequested) };
    });
    if (text) this.output.appendLine(text);
    if (!isOk) {
      await this.remove(made);
      if (!isStopped) this.failed(text);
      return undefined;
    }
    const { program: _, args: given = [], cwd, env = {}, stopOnEntry = false, test, ...rest } = config;
    const start = test ? await this.testFolder(program, test, made) : home;
    return {
      ...rest,
      name: config.name || `Debug ${test ?? basename(program)}`,
      request: "launch",
      type,
      program: exe,
      args: given,
      cwd: cwd ?? start,
      ...debuggers[type].settings({ env: { ...env, ...(test && { SYNDROM_TEST: "0" }) }, stopOnEntry }),
    };
  }

  // Where `synd test` starts a test: in the project, or `test:isolated` in an empty folder.
  async testFolder(file, title, made) {
    const lines = (await readFile(file, "utf8")).split(/\r?\n/);
    const wanted = [":isolated", ":isolated:instant", ":instant:isolated"].map((markers) => `test${markers} ${JSON.stringify(title)}`);
    if (!lines.some((line) => wanted.some((start) => line.startsWith(start)))) return projectAbove(dirname(file)) ?? dirname(file);
    return mkdtemp(join(made, "test-"));
  }

  refuse(why) {
    void vscode.window.showErrorMessage(`Syndrom: ${why}`);
    return undefined;
  }

  failed(text) {
    const [first = ""] = text.split("\n");
    void vscode.window.showErrorMessage(`Syndrom: the program is not built. ${first.trim()}`, "Show").then((chosen) => chosen && this.output.show());
  }

  async remove(folder) {
    // The debugger lets go of the files a little later than it says that it is over.
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((error) => this.output.appendLine(error.message));
    this.folders.delete(folder);
  }

  async ended({ configuration }) {
    const folder = typeof configuration.program === "string" ? dirname(configuration.program) : "";
    if (this.folders.has(folder)) await this.remove(folder);
  }

  async dispose() {
    await Promise.all([...this.folders].map((folder) => this.remove(folder)));
  }

  start(document, more = {}) {
    const program = document.uri.fsPath;
    return vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(document.uri), { type: TYPE, request: "launch", name: `Debug ${more.test ?? basename(program)}`, program, ...more });
  }

  register() {
    return [vscode.debug.registerDebugConfigurationProvider(TYPE, this), vscode.debug.onDidTerminateDebugSession((session) => this.ended(session))];
  }
}

module.exports = { Debugging };
