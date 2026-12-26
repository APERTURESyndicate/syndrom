// The extension for VS Code with a stand-in for the editor and the real server.
import { beforeAll, expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildSelf, exe } from "../tools/self-check.ts";

const file = join(import.meta.dir, "..", "editors", "vscode", "extension.js");
const caseTimeoutMs = 240_000;

type Provider = Record<string, (...args: unknown[]) => Promise<any>>;
type Listener = (event: unknown) => void;

class Position {
  constructor(readonly line: number, readonly character: number) {}
}
class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(a: number, b: number, c: number, d: number) {
    this.start = new Position(a, b);
    this.end = new Position(c, d);
  }
}
const uri = (text: string) => ({ scheme: text.split(":")[0], fsPath: decodeURIComponent(text.replace(/^file:\/\/\//, "")), toString: () => text });
const holder = (...names: string[]) =>
  class {
    [name: string]: unknown;
    constructor(...values: unknown[]) {
      names.forEach((name, at) => (this[name] = values[at]));
    }
  };

const providers: Record<string, Provider> = {};
const triggers: Record<string, string[]> = {};
const listeners: Record<string, Listener> = {};
const commands: Record<string, () => Promise<void>> = {};
const said: string[] = [];
const opened: string[] = [];
const shown = new Map<string, any[]>();
const settings = { path: exe };
const documents: unknown[] = [];
const debugged: { program: string; test?: string }[] = [];
const tasks: { name: string; process: string; args: string[] }[] = [];
let saved = 0;

const register = (name: string) => (_: string, provider: Provider, ...rest: unknown[]) => {
  providers[name] = provider;
  triggers[name] = rest as string[];
  return { dispose: () => delete providers[name] };
};
const listen = (name: string) => (listener: Listener) => {
  listeners[name] = listener;
  return { dispose: () => undefined };
};

const vscode = {
  Range,
  Position,
  Uri: { parse: uri },
  Location: holder("uri", "range"),
  CodeAction: holder("title", "kind"),
  CodeActionKind: { QuickFix: { append: (part: string) => `quickfix${part && `.${part}`}` } },
  InlayHint: holder("position", "label", "kind"),
  CodeLens: holder("range", "command"),
  EventEmitter: class {
    readonly event = () => ({ dispose: () => undefined });
    fire(): void {}
    dispose(): void {}
  },
  Task: holder("definition", "scope", "name", "source", "execution"),
  ProcessExecution: holder("process", "args", "options"),
  TaskScope: { Workspace: 2 },
  tasks: { executeTask: async ({ name, execution }: { name: string; execution: { process: string; args: string[] } }) => void tasks.push({ name, process: execution.process, args: execution.args }) },
  TextEdit: holder("range", "newText"),
  Diagnostic: holder("range", "message", "severity"),
  DocumentSymbol: holder("name", "detail", "kind", "range", "selectionRange"),
  CompletionItem: holder("label", "kind"),
  Hover: holder("contents", "range"),
  MarkdownString: holder("value"),
  SignatureHelp: holder(),
  SignatureInformation: holder("label", "documentation"),
  ParameterInformation: holder("label"),
  SemanticTokens: holder("data"),
  SemanticTokensLegend: holder("tokenTypes", "tokenModifiers"),
  WorkspaceEdit: class {
    readonly files = new Map<string, any[]>();
    set(one: { toString(): string }, edits: unknown[]): void {
      this.files.set(String(one), edits);
    }
  },
  languages: {
    createDiagnosticCollection: () => ({ set: (one: object, all: unknown[]) => shown.set(String(one), all), clear: () => shown.clear(), dispose: () => undefined }),
    ...Object.fromEntries(
      ["Hover", "Definition", "Reference", "Rename", "CompletionItem", "SignatureHelp", "DocumentSymbol", "DocumentFormattingEdit", "DocumentSemanticTokens", "CodeActions", "InlayHints", "CodeLens"].map((name) => [
        `register${name}Provider`,
        register(name),
      ]),
    ),
  },
  workspace: {
    textDocuments: documents,
    workspaceFolders: undefined,
    isTrusted: true,
    getWorkspaceFolder: () => undefined,
    openTextDocument: async (address: { toString(): string }) => documents.find((one) => String((one as { uri: unknown }).uri) === String(address)),
    getConfiguration: () => ({ get: (name: "path") => settings[name as "path"] }),
    createFileSystemWatcher: () => ({ onDidCreate: listen("create"), onDidChange: listen("touch"), onDidDelete: listen("delete"), dispose: () => undefined }),
    onDidOpenTextDocument: listen("open"),
    onDidChangeTextDocument: listen("change"),
    onDidCloseTextDocument: listen("close"),
    onDidChangeConfiguration: listen("configuration"),
  },
  debug: {
    registerDebugConfigurationProvider: () => ({ dispose: () => undefined }),
    onDidTerminateDebugSession: () => ({ dispose: () => undefined }),
    startDebugging: async (_: unknown, { program, test }: { program: string; test?: string }) => void debugged.push({ program, ...(test !== undefined && { test }) }),
  },
  env: { openExternal: async (address: { toString(): string }) => void opened.push(String(address)) },
  window: {
    createOutputChannel: () => ({ appendLine: (line: string) => said.push(line), dispose: () => undefined }),
    showErrorMessage: async (text: string, ...buttons: string[]) => {
      said.push(text);
      return buttons.find((name) => name === "Download");
    },
  },
  commands: { registerCommand: (name: string, act: () => Promise<void>) => ((commands[name] = act), { dispose: () => undefined }), executeCommand: async () => undefined },
};

mock.module("vscode", () => vscode);
beforeAll(buildSelf, 200_000);

async function until(check: () => boolean, what: string): Promise<void> {
  for (const end = performance.now() + 20_000; !check(); await Bun.sleep(5)) if (performance.now() > end) throw new Error(`timed out waiting for: ${what}\n${said.join("\n")}`);
}

function documentOf(address: string, start: string) {
  return { uri: uri(address), languageId: "syndrom", version: 1, text: start, getText(): string { return this.text; } };
}

const whyOf = (work: Promise<unknown>): Promise<string> => work.then(() => "", (error: Error) => error.message);
const token = { isCancellationRequested: false, onCancellationRequested: () => undefined };

test("the extension: the server, errors, hints, renaming, restart", async () => {
  const { activate, deactivate } = createRequire(import.meta.url)(file) as { activate: (context: object) => Promise<void>; deactivate: () => Promise<void> };
  const address = "file:///c%3A/synd-vscode/%D0%B0.synd";
  const document = documentOf(address, '// Name.\nname "world"\n\nmain\n\tcount 5\n\tprint "{nme}"\n'.replace('name "world"\n\n', ""));
  documents.push(document, { ...documentOf("file:///c%3A/x.txt", "x"), languageId: "plaintext" });
  await activate({ subscriptions: [] });
  await until(() => shown.has(address), "errors");
  const [mistake] = shown.get(address) ?? [];
  expect(mistake).toMatchObject({ severity: 0, code: "E2001", source: "synd", message: "unknown name `nme`" });

  // The editor says what has changed: `nme` → `count`.
  document.text = document.text.replace("nme", "count");
  document.version = 2;
  listeners.change?.({ document, contentChanges: [{ range: new Range(3, 9, 3, 12), text: "count" }] });
  await until(() => shown.get(address)?.length === 0, "fixes");

  const place = new Position(3, 10);
  const ask = (name: string, method: string, ...rest: unknown[]) => providers[name]?.[method]?.(document, ...rest) as Promise<any>;
  expect((await ask("Hover", "provideHover", place, token)).contents.value).toContain("count(int)");
  const target = await ask("Definition", "provideDefinition", place, token);
  expect([String(target.uri), target.range.start]).toEqual([address, new Position(2, 1)]);
  expect(await ask("Reference", "provideReferences", place, { includeDeclaration: true }, token)).toHaveLength(2);
  expect(await ask("Rename", "prepareRename", place, token)).toMatchObject({ placeholder: "count" });
  const edit = await ask("Rename", "provideRenameEdits", place, "total", token);
  expect(edit.files.get(address).map((one: { newText: string }) => one.newText)).toEqual(["total", "total"]);
  expect(await whyOf(ask("Rename", "provideRenameEdits", place, "for", token))).toContain("cannot be a name");
  expect(await whyOf(ask("Rename", "prepareRename", new Position(1, 1), token))).toContain("there is no name");
  expect(triggers.CompletionItem).toEqual([".", " ", ":"]);
  const offers = await ask("CompletionItem", "provideCompletionItems", place, token, { triggerKind: 0 });
  expect(offers.find((one: { label: string }) => one.label === "count")).toMatchObject({ kind: 5, detail: "int" });
  const symbols = await ask("DocumentSymbol", "provideDocumentSymbols", token);
  expect(symbols.map((one: { name: string; kind: number }) => `${one.name} ${one.kind}`)).toEqual(["main 11"]);
  expect(await ask("DocumentFormattingEdit", "provideDocumentFormattingEdits", { insertSpaces: false, tabSize: 4 }, token)).toEqual([]);
  expect((await ask("DocumentSemanticTokens", "provideDocumentSemanticTokens", token)).data.length % 5).toBe(0);
  expect((await ask("SignatureHelp", "provideSignatureHelp", new Position(3, 7), token)).signatures[0].label).toContain("fn print");
  const all = new Range(0, 0, 9, 0);
  expect(await ask("CodeActions", "provideCodeActions", all, {}, token)).toEqual([]);
  expect(await ask("InlayHints", "provideInlayHints", all, token)).toEqual([]);
  const lenses = await ask("CodeLens", "provideCodeLenses", token);
  expect(lenses.map((one: { command: { title: string; command: string } }) => [one.command.title, one.command.command])).toEqual([["Run", "syndrom.run"], ["Debug", "syndrom.debug"]]);

  // Running saves the file first, and the arguments go to the program as they are.
  Object.assign(document, { isDirty: true, save: async () => ++saved > 0 });
  const run = commands as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  await run["syndrom.run"]?.(address);
  await run["syndrom.test"]?.(address, 'adds "two"');
  await run["syndrom.fix"]?.(address);
  expect(saved).toBe(3);
  expect(tasks.map(({ name, args }) => [name, args[0], ...args.slice(2)])).toEqual([["run", "run"], ["test", "test", "--filter", 'adds "two"'], ["fix", "fix"]]);
  expect(tasks[0]?.process).toBe(exe);
  await run["syndrom.debug"]?.(address);
  await run["syndrom.debugTest"]?.(address, "adds");
  expect(saved).toBe(5);
  const { fsPath } = document.uri;
  expect(debugged).toEqual([{ program: fsPath }, { program: fsPath, test: "adds" }]);

  await commands["syndrom.restart"]?.();
  await until(() => shown.has(address), "errors after the restart");
  expect((await ask("Hover", "provideHover", place, token)).contents.value).toContain("count(int)");

  // A wrong path is told in words, and the features go away until it is right again.
  settings.path = join(import.meta.dir, "there is no such file");
  listeners.configuration?.({ affectsConfiguration: () => true });
  await until(() => said.some((line) => line.includes("syndrom.path")), "messages about the path");
  await until(() => opened.length > 0, "the page to download from");
  expect(opened).toEqual(["https://syndrom.aperturesyndicate.com/versions/"]);
  expect(Object.keys(providers)).toEqual([]);
  settings.path = exe;
  listeners.configuration?.({ affectsConfiguration: () => true });
  await until(() => shown.has(address), "errors after the path is fixed");
  await deactivate();
  expect(Object.keys(providers)).toEqual([]);
}, caseTimeoutMs);
