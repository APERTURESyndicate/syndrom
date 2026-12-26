// Joins the editor to `synd lsp`: a small client of the protocol, without any packages.
"use strict";
const { spawn } = require("node:child_process");
const { dirname } = require("node:path");
const vscode = require("vscode");
const { Debugging } = require("./debugging.js");

const LANGUAGE = "syndrom";
const DOWNLOAD = "https://syndrom.aperturesyndicate.com/versions/";
// A server that keeps ending is not started again and again.
const RESTARTS = 4;
const RESTART_WINDOW_MS = 180_000;
const STOP_MS = 2_000;

class RequestError extends Error {
  constructor({ code, message }) {
    super(message);
    this.code = code;
  }
}

// Messages over the standard input and output of the server.
class Connection {
  constructor(path, { onNotification, onEnd, log }) {
    this.waiting = new Map();
    this.lastId = 0;
    this.isOver = false;
    this.rest = Buffer.alloc(0);
    this.onNotification = onNotification;
    this.onEnd = onEnd;
    this.log = log;
    this.child = spawn(path, ["lsp"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.on("data", (chunk) => this.take(chunk));
    this.child.stderr.on("data", (chunk) => log(String(chunk).trimEnd()));
    this.child.stdin.on("error", () => undefined);
    this.child.on("error", (error) => this.end(error));
    this.child.on("exit", (code) => this.end(undefined, code));
  }

  take(chunk) {
    this.rest = Buffer.concat([this.rest, chunk]);
    for (;;) {
      const headEnd = this.rest.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const size = Number(/content-length: *(\d+)/i.exec(this.rest.toString("latin1", 0, headEnd))?.[1]);
      const from = headEnd + 4;
      if (!Number.isInteger(size)) {
        this.log("a response without Content-Length");
        this.child.kill();
        return;
      }
      if (this.rest.length < from + size) return;
      const text = this.rest.toString("utf8", from, from + size);
      this.rest = this.rest.subarray(from + size);
      this.hear(JSON.parse(text));
    }
  }

  hear(message) {
    if (message.method !== undefined) {
      this.onNotification(message.method, message.params);
      return;
    }
    const asked = this.waiting.get(message.id);
    if (!asked) {
      if (message.error) this.log(message.error.message);
      return;
    }
    this.waiting.delete(message.id);
    if (message.error) asked.reject(new RequestError(message.error));
    else asked.resolve(message.result);
  }

  end(error, code) {
    if (this.isOver) return;
    this.isOver = true;
    for (const { reject } of this.waiting.values()) reject(new Error("the Syndrom server has exited"));
    this.waiting.clear();
    this.onEnd(error, code);
  }

  send(message) {
    if (this.isOver) return;
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
    this.child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }

  notify(method, params) {
    this.send({ method, params });
  }

  request(method, params, token) {
    if (this.isOver) return Promise.reject(new Error("the Syndrom server is not running"));
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      token?.onCancellationRequested(() => this.notify("$/cancelRequest", { id }));
      this.send({ id, method, params });
    });
  }

  async stop() {
    if (this.isOver) return;
    const timer = setTimeout(() => this.child.kill(), STOP_MS);
    const ended = new Promise((resolve) => this.child.once("exit", resolve));
    await this.request("shutdown", null).catch(() => undefined);
    this.notify("exit", null);
    await ended;
    clearTimeout(timer);
  }
}

// ---- Between the types of the protocol and those of the editor ----

const toRange = ({ start, end }) => new vscode.Range(start.line, start.character, end.line, end.character);
const fromPosition = ({ line, character }) => ({ line, character });
const fromRange = ({ start, end }) => ({ start: fromPosition(start), end: fromPosition(end) });
const toLocation = ({ uri, range }) => new vscode.Location(vscode.Uri.parse(uri), toRange(range));
const toEdit = ({ range, newText }) => new vscode.TextEdit(toRange(range), newText);
const nameOf = (document) => ({ uri: document.uri.toString() });
const at = (document, position) => ({ textDocument: nameOf(document), position: fromPosition(position) });

function toDiagnostic({ range, severity, code, source, message, tags }) {
  // The editor counts from 0 what the protocol counts from 1.
  const made = new vscode.Diagnostic(toRange(range), message, severity - 1);
  made.code = code;
  made.source = source;
  if (tags?.length) made.tags = tags;
  return made;
}

function toSymbol({ name, kind, range, selectionRange, children }) {
  const made = new vscode.DocumentSymbol(name, "", kind - 1, toRange(range), toRange(selectionRange));
  made.children = (children ?? []).map(toSymbol);
  return made;
}

function toCompletion({ label, kind, detail, sortText, textEdit }) {
  const made = new vscode.CompletionItem(label, kind - 1);
  made.detail = detail;
  made.sortText = sortText;
  if (textEdit) {
    made.insertText = textEdit.newText;
    made.range = toRange(textEdit.range);
  }
  return made;
}

function toHover({ contents, range }) {
  return new vscode.Hover(new vscode.MarkdownString(contents.value), range && toRange(range));
}

function toHelp({ signatures, activeSignature, activeParameter }) {
  const made = new vscode.SignatureHelp();
  made.signatures = signatures.map(({ label, documentation, parameters }) => {
    const one = new vscode.SignatureInformation(label, new vscode.MarkdownString(documentation));
    one.parameters = parameters.map((parameter) => new vscode.ParameterInformation(parameter.label));
    return one;
  });
  made.activeSignature = activeSignature;
  made.activeParameter = activeParameter;
  return made;
}

function toWorkspaceEdit({ changes }) {
  const made = new vscode.WorkspaceEdit();
  for (const [uri, edits] of Object.entries(changes)) made.set(vscode.Uri.parse(uri), edits.map(toEdit));
  return made;
}

function toAction({ title, kind, edit }) {
  const made = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix.append(kind.replace(/^quickfix\.?/, "")));
  made.edit = toWorkspaceEdit(edit);
  return made;
}

function toHint({ position, label, kind }) {
  return new vscode.InlayHint(new vscode.Position(position.line, position.character), label, kind);
}

const toLens = ({ range, command }) => new vscode.CodeLens(toRange(range), command);

// ---- Running ----

// A task in a terminal of the editor. The arguments go to the program as they are, so no shell reads them.
async function runInTerminal(name, args, document) {
  if (document.isDirty && !(await document.save())) return;
  const scope = vscode.workspace.getWorkspaceFolder(document.uri);
  const task = new vscode.Task(
    { type: LANGUAGE, args },
    scope ?? vscode.TaskScope.Workspace,
    name,
    "Syndrom",
    new vscode.ProcessExecution(client.path, args, { cwd: dirname(document.uri.fsPath) }),
    [],
  );
  task.presentationOptions = { clear: true, focus: true };
  await vscode.tasks.executeTask(task);
}

// A command from a lens names its file, one from a menu or a key means the file that is in front.
async function documentFor(address) {
  if (!vscode.workspace.isTrusted) return undefined;
  const document = typeof address === "string" ? await vscode.workspace.openTextDocument(vscode.Uri.parse(address)) : vscode.window.activeTextEditor?.document;
  if (document?.languageId === LANGUAGE && document.uri.scheme === "file") return document;
  void vscode.window.showInformationMessage("Syndrom: open a saved .synd file first.");
  return undefined;
}

async function run(address) {
  const document = await documentFor(address);
  if (document) await runInTerminal("run", ["run", document.uri.fsPath], document);
}

// Without a name every test of the file and of what it uses is run.
async function test(address, title) {
  const document = await documentFor(address);
  if (!document) return;
  const args = ["test", document.uri.fsPath];
  if (typeof title === "string") args.push("--filter", title);
  await runInTerminal("test", args, document);
}

async function debug(address) {
  const document = await documentFor(address);
  if (document && (!document.isDirty || (await document.save()))) await debugging.start(document);
}

async function debugTest(address, title) {
  const document = await documentFor(address);
  if (document && (!document.isDirty || (await document.save()))) await debugging.start(document, { test: title });
}

async function fix(address) {
  const document = await documentFor(address);
  if (document) await runInTerminal("fix", ["fix", document.uri.fsPath], document);
}

// ---- The server and what the editor asks it ----

class Client {
  constructor(output) {
    this.output = output;
    this.diagnostics = vscode.languages.createDiagnosticCollection(LANGUAGE);
    this.connection = undefined;
    this.features = [];
    // Tells the editor to ask for the types again.
    this.hintsChanged = new vscode.EventEmitter();
    this.starts = [];
    this.isStopped = false;
  }

  get path() {
    return vscode.workspace.getConfiguration(LANGUAGE).get("path") || "synd";
  }

  log(text) {
    this.output.appendLine(text);
  }

  async start() {
    this.isStopped = false;
    const { path } = this;
    this.starts.push(Date.now());
    const connection = new Connection(path, {
      log: (text) => this.log(text),
      onNotification: (method, params) => this.hear(method, params),
      onEnd: (error, code) => this.ended(connection, path, error, code),
    });
    this.connection = connection;
    let answer;
    try {
      answer = await connection.request("initialize", {
        processId: process.pid,
        clientInfo: { name: "vscode-syndrom" },
        rootUri: vscode.workspace.workspaceFolders?.[0]?.uri.toString() ?? null,
        // The editor itself counts columns in UTF-16.
        capabilities: { general: { positionEncodings: ["utf-16"] } },
      });
    } catch {
      return;
    }
    if (this.connection !== connection) return;
    connection.notify("initialized", {});
    for (const document of vscode.workspace.textDocuments) this.opened(document);
    this.register(answer.capabilities);
  }

  async stop() {
    this.isStopped = true;
    const { connection } = this;
    this.connection = undefined;
    this.forget();
    await connection?.stop();
  }

  async restart() {
    this.starts = [];
    await this.stop();
    await this.start();
  }

  forget() {
    for (const one of this.features.splice(0)) one.dispose();
    this.diagnostics.clear();
  }

  ended(connection, path, error, code) {
    if (this.isStopped || this.connection !== connection) return;
    this.connection = undefined;
    this.forget();
    if (error) {
      this.log(`${path}: ${error.message}`);
      // An editor that was open during the installation still has the old PATH.
      this.complain(`Syndrom: \`${path}\` does not start. Install Syndrom and open the editor again, or set the path to the compiler in syndrom.path.`, {
        Download: () => vscode.env.openExternal(vscode.Uri.parse(DOWNLOAD)),
        Settings: () => vscode.commands.executeCommand("workbench.action.openSettings", "syndrom.path"),
      });
      return;
    }
    this.log(`the server has exited, code ${code}`);
    const recent = this.starts.filter((time) => Date.now() - time < RESTART_WINDOW_MS);
    this.starts = recent;
    if (recent.length < RESTARTS) void this.start();
    else this.complain("Syndrom: the server keeps exiting. Details are in Output → Syndrom.", { Restart: () => this.restart() });
  }

  complain(text, buttons) {
    void vscode.window.showErrorMessage(text, ...Object.keys(buttons)).then((chosen) => void buttons[chosen]?.());
  }

  hear(method, params) {
    if (method === "textDocument/publishDiagnostics") this.diagnostics.set(vscode.Uri.parse(params.uri), params.diagnostics.map(toDiagnostic));
    else if (method === "window/logMessage") this.log(params.message);
  }

  // ---- Texts ----

  isOurs(document) {
    return document.languageId === LANGUAGE && (document.uri.scheme === "file" || document.uri.scheme === "untitled");
  }

  opened(document) {
    if (!this.isOurs(document)) return;
    this.connection?.notify("textDocument/didOpen", {
      textDocument: { ...nameOf(document), languageId: LANGUAGE, version: document.version, text: document.getText() },
    });
  }

  changed({ document, contentChanges }) {
    if (!this.isOurs(document) || contentChanges.length === 0) return;
    this.connection?.notify("textDocument/didChange", {
      textDocument: { ...nameOf(document), version: document.version },
      contentChanges: contentChanges.map(({ range, text }) => ({ range: fromRange(range), text })),
    });
  }

  closed(document) {
    if (this.isOurs(document)) this.connection?.notify("textDocument/didClose", { textDocument: nameOf(document) });
  }

  touched(uri, type) {
    this.connection?.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uri.toString(), type }] });
  }

  // ---- Questions ----

  // An answer nobody waits for any more, or a server that has just ended, is no mistake of the user.
  async ask(method, params, token, convert) {
    const { connection } = this;
    if (!connection) return undefined;
    try {
      const answer = await connection.request(`textDocument/${method}`, params, token);
      return answer === null || token?.isCancellationRequested ? undefined : convert(answer);
    } catch (error) {
      if (error instanceof RequestError) throw error;
      return undefined;
    }
  }

  register(capabilities) {
    const { languages } = vscode;
    const list = (convert) => (answer) => answer.map(convert);
    const options = ({ insertSpaces, tabSize }) => ({ insertSpaces, tabSize });
    this.features.push(
      languages.registerHoverProvider(LANGUAGE, {
        provideHover: (document, position, token) => this.ask("hover", at(document, position), token, toHover),
      }),
      languages.registerDefinitionProvider(LANGUAGE, {
        provideDefinition: (document, position, token) => this.ask("definition", at(document, position), token, toLocation),
      }),
      languages.registerReferenceProvider(LANGUAGE, {
        provideReferences: (document, position, { includeDeclaration }, token) =>
          this.ask("references", { ...at(document, position), context: { includeDeclaration } }, token, list(toLocation)),
      }),
      languages.registerRenameProvider(LANGUAGE, {
        prepareRename: async (document, position, token) => {
          const found = await this.ask("prepareRename", at(document, position), token, ({ range, placeholder }) => ({ range: toRange(range), placeholder }));
          if (!found) throw new Error("there is no name here that can be changed");
          return found;
        },
        provideRenameEdits: (document, position, newName, token) => this.ask("rename", { ...at(document, position), newName }, token, toWorkspaceEdit),
      }),
      languages.registerCompletionItemProvider(
        LANGUAGE,
        {
          provideCompletionItems: (document, position, token, { triggerKind, triggerCharacter }) =>
            this.ask("completion", { ...at(document, position), context: { triggerKind: triggerKind + 1, triggerCharacter } }, token, list(toCompletion)),
        },
        ...capabilities.completionProvider.triggerCharacters,
      ),
      languages.registerSignatureHelpProvider(
        LANGUAGE,
        { provideSignatureHelp: (document, position, token) => this.ask("signatureHelp", at(document, position), token, toHelp) },
        ...capabilities.signatureHelpProvider.triggerCharacters,
      ),
      languages.registerDocumentSymbolProvider(LANGUAGE, {
        provideDocumentSymbols: (document, token) => this.ask("documentSymbol", { textDocument: nameOf(document) }, token, list(toSymbol)),
      }),
      languages.registerDocumentFormattingEditProvider(LANGUAGE, {
        provideDocumentFormattingEdits: (document, format, token) =>
          this.ask("formatting", { textDocument: nameOf(document), options: options(format) }, token, list(toEdit)),
      }),
      languages.registerCodeActionsProvider(
        LANGUAGE,
        { provideCodeActions: (document, range, context, token) => this.ask("codeAction", { textDocument: nameOf(document), range: fromRange(range), context: { diagnostics: [] } }, token, list(toAction)) },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
      ),
      languages.registerInlayHintsProvider(LANGUAGE, {
        onDidChangeInlayHints: this.hintsChanged.event,
        provideInlayHints: (document, range, token) =>
          vscode.workspace.getConfiguration(LANGUAGE).get("inlayHints") === false
            ? []
            : this.ask("inlayHint", { textDocument: nameOf(document), range: fromRange(range) }, token, list(toHint)),
      }),
      languages.registerCodeLensProvider(LANGUAGE, {
        provideCodeLenses: (document, token) => this.ask("codeLens", { textDocument: nameOf(document) }, token, list(toLens)),
      }),
    );
    const { legend } = capabilities.semanticTokensProvider ?? {};
    if (!legend) return;
    this.features.push(
      languages.registerDocumentSemanticTokensProvider(
        LANGUAGE,
        {
          provideDocumentSemanticTokens: (document, token) =>
            this.ask("semanticTokens/full", { textDocument: nameOf(document) }, token, ({ data }) => new vscode.SemanticTokens(new Uint32Array(data))),
        },
        new vscode.SemanticTokensLegend(legend.tokenTypes, legend.tokenModifiers),
      ),
    );
  }
}

let client;
let debugging;

async function activate(context) {
  const output = vscode.window.createOutputChannel("Syndrom");
  client = new Client(output);
  debugging = new Debugging(output, () => client.path);
  const { workspace } = vscode;
  const watcher = workspace.createFileSystemWatcher("**/*.{synd,synx}");
  context.subscriptions.push(
    output,
    client.diagnostics,
    watcher,
    watcher.onDidCreate((uri) => client.touched(uri, 1)),
    watcher.onDidChange((uri) => client.touched(uri, 2)),
    watcher.onDidDelete((uri) => client.touched(uri, 3)),
    workspace.onDidOpenTextDocument((document) => client.opened(document)),
    workspace.onDidChangeTextDocument((event) => client.changed(event)),
    workspace.onDidCloseTextDocument((document) => client.closed(document)),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("syndrom.path")) void client.restart();
      if (event.affectsConfiguration("syndrom.inlayHints")) client.hintsChanged.fire();
    }),
    client.hintsChanged,
    vscode.commands.registerCommand("syndrom.run", run),
    vscode.commands.registerCommand("syndrom.test", test),
    vscode.commands.registerCommand("syndrom.debug", debug),
    vscode.commands.registerCommand("syndrom.debugTest", debugTest),
    ...debugging.register(),
    vscode.commands.registerCommand("syndrom.fix", fix),
    vscode.commands.registerCommand("syndrom.restart", () => client.restart()),
  );
  await client.start();
}

const deactivate = () => Promise.all([client?.stop(), debugging?.dispose()]);

module.exports = { activate, deactivate };
