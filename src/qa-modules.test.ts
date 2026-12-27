import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { register } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type * as vscodeTypes from 'vscode';

// ── Mock VS Code Module Loader (Node 22 ESM + TypeScript transpiler) ────────

const vscodeMockModuleSource = `
export class Disposable {
  constructor(fn) { this._fn = fn; }
  dispose() { if (this._fn) { const f = this._fn; this._fn = null; f(); } }
}

export class EventEmitter {
  constructor() { this._listeners = new Set(); }
  get event() {
    return (fn, thisArgs) => {
      const wrapped = thisArgs ? fn.bind(thisArgs) : fn;
      this._listeners.add(wrapped);
      return new Disposable(() => this._listeners.delete(wrapped));
    };
  }
  fire(value) {
    for (const fn of [...this._listeners]) {
      fn(value);
    }
  }
  dispose() { this._listeners.clear(); }
}

export class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
  isEqual(other) { return this.line === other.line && this.character === other.character; }
}

export class Range {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
}

export class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
    this.isEmpty = anchor.line === active.line && anchor.character === active.character;
  }
}

export class Uri {
  constructor(scheme, path, query = '', authority = '') {
    this.scheme = scheme;
    this.path = path;
    this.fsPath = path;
    this.query = query;
    this.authority = authority;
  }
  toString() {
    const auth = this.authority ? '//' + this.authority : (this.scheme === 'file' ? '//' : '');
    const q = this.query ? '?' + this.query : '';
    return this.scheme + ':' + auth + this.path + q;
  }
  static parse(value) {
    const u = new URL(value);
    return new Uri(u.protocol.replace(/:$/, ''), u.pathname, u.search ? u.search.slice(1) : '', u.host || '');
  }
  static file(p) {
    const norm = p.replace(/\\\\/g, '/');
    return new Uri('file', norm.startsWith('/') ? norm : '/' + norm);
  }
  static from(opts) {
    return new Uri(opts.scheme, opts.path || '', opts.query || '', opts.authority || '');
  }
  static joinPath(base, ...segments) {
    const cleanBase = (base.path || '').replace(/\\/+$/, '');
    const joined = [cleanBase, ...segments.map((s) => s.replace(/^\\/+|\\/+$/g, ''))].join('/');
    return new Uri(base.scheme, joined, base.query, base.authority);
  }
}

export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };
export class Diagnostic {
  constructor(range, message, severity = 0) {
    this.range = range;
    this.message = message;
    this.severity = severity;
    this.source = undefined;
    this.code = undefined;
  }
}

export const CodeActionKind = { QuickFix: 'quickfix' };
export class CodeAction {
  constructor(title, kind) {
    this.title = title;
    this.kind = kind;
    this.diagnostics = undefined;
    this.edit = undefined;
    this.command = undefined;
  }
}

export class WorkspaceEdit {
  constructor() { this.ops = []; }
  replace(uri, range, newText) { this.ops.push({ type: 'replace', uri, range, newText }); }
  insert(uri, position, newText) { this.ops.push({ type: 'insert', uri, position, newText }); }
}

export class MarkdownString {
  constructor(value = '') {
    this.value = value;
    this.supportHtml = false;
  }
  appendMarkdown(v) { this.value += v; return this; }
  appendCodeblock(code, lang = '') {
    this.value += '\\n' + '\`\`\`' + lang + '\\n' + code + '\\n' + '\`\`\`' + '\\n';
    return this;
  }
}

export class ThemeColor { constructor(id) { this.id = id; } }
export class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
export class TreeItem {
  constructor(label, collapsibleState = 0) {
    this.label = label;
    this.collapsibleState = collapsibleState;
    this.description = undefined;
    this.tooltip = undefined;
    this.iconPath = undefined;
    this.contextValue = undefined;
    this.command = undefined;
  }
}

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
export const ProgressLocation = { Notification: 15 };
export const StatusBarAlignment = { Left: 1, Right: 2 };
export const ViewColumn = { Active: -1, Beside: -2, One: 1 };
export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
export class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } }

export class CancellationTokenSource {
  constructor() {
    this._emitter = new EventEmitter();
    this.token = {
      isCancellationRequested: false,
      onCancellationRequested: this._emitter.event,
    };
  }
  cancel() {
    this.token.isCancellationRequested = true;
    this._emitter.fire();
  }
  dispose() { this._emitter.dispose(); }
}

const delegate = (ns) => new Proxy({}, {
  get(_, prop) {
    return globalThis.__vscodeMock?.[ns]?.[prop];
  },
  set(_, prop, value) {
    globalThis.__vscodeMock[ns][prop] = value;
    return true;
  }
});

export const window = delegate('window');
export const workspace = delegate('workspace');
export const commands = delegate('commands');
export const languages = delegate('languages');
export const env = delegate('env');
export const extensions = delegate('extensions');
`;

const projectPkgUrl = pathToFileURL(process.cwd() + '/package.json').href;
const loaderCode = `
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(${JSON.stringify(projectPkgUrl)});
const ts = require('typescript');

const mockSrc = ${JSON.stringify(vscodeMockModuleSource)};

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { shortCircuit: true, url: 'vscode:mock' };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === 'vscode:mock') {
    return { shortCircuit: true, format: 'module', source: mockSrc };
  }
  if (url.endsWith('.ts') && url.startsWith('file://') && url.includes('/src/') && !url.endsWith('.test.ts')) {
    const src = fs.readFileSync(fileURLToPath(url), 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        useDefineForClassFields: true,
      },
      fileName: fileURLToPath(url),
    });
    return { shortCircuit: true, format: 'module', source: out.outputText };
  }
  return nextLoad(url, context);
}
`;

register('data:text/javascript,' + encodeURIComponent(loaderCode), pathToFileURL(process.cwd() + '/package.json').href);

// ── Mock State Harness ──────────────────────────────────────────────────────

interface MockLogChannel {
  entries: Array<{ level: string; msg: string }>;
  info(m: string): void;
  warn(m: string): void;
  error(m: string): void;
  debug(m: string): void;
  show(preserveFocus?: boolean): void;
  shownCount: number;
  dispose(): void;
}

interface MockDiagnosticsCollection {
  name: string;
  entries: Map<string, vscodeTypes.Diagnostic[]>;
  set(uri: vscodeTypes.Uri, diags: vscodeTypes.Diagnostic[]): void;
  delete(uri: vscodeTypes.Uri): void;
  clear(): void;
  get(uri: vscodeTypes.Uri): vscodeTypes.Diagnostic[] | undefined;
  dispose(): void;
}

interface MockWatcher {
  onDidChange: vscodeTypes.Event<vscodeTypes.Uri>;
  onDidCreate: vscodeTypes.Event<vscodeTypes.Uri>;
  onDidDelete: vscodeTypes.Event<vscodeTypes.Uri>;
  fireChange(uri: vscodeTypes.Uri): void;
  fireCreate(uri: vscodeTypes.Uri): void;
  fireDelete(uri: vscodeTypes.Uri): void;
  dispose(): void;
}

interface MockState {
  configValues: Record<string, unknown>;
  scopedConfigs: Map<string, Record<string, unknown>>;
  workspaceFolders: Array<{ uri: vscodeTypes.Uri; name: string; index: number }>;
  fsFiles: Map<string, Uint8Array>;
  documents: Map<string, vscodeTypes.TextDocument>;
  findFilesResult: vscodeTypes.Uri[];
  activeTextEditor: { document: vscodeTypes.TextDocument; selection: vscodeTypes.Selection } | undefined;
  infoQueue: Array<string | undefined>;
  warnQueue: Array<string | undefined>;
  errorQueue: Array<string | undefined>;
  inputQueue: Array<string | undefined>;
  messages: Array<{ level: string; msg: string; items: unknown[] }>;
  externalUrls: string[];
  commands: Map<string, (...args: unknown[]) => unknown>;
  executedCommands: Array<{ id: string; args: unknown[] }>;
  statusBarItems: Array<Record<string, unknown>>;
  diagnosticCollections: MockDiagnosticsCollection[];
  treeProviders: Map<string, vscodeTypes.TreeDataProvider<unknown>>;
  codeActionRegistrations: Array<{ selector: unknown; provider: vscodeTypes.CodeActionProvider }>;
  contentProviders: Map<string, vscodeTypes.TextDocumentContentProvider>;
  watchers: MockWatcher[];
  progressCancelNext: boolean;
  applyEditResult: boolean;
  appliedEdits: unknown[];
  shownDocs: unknown[];
  logChannels: MockLogChannel[];
  treeViews: Map<string, { badge?: { value: number; tooltip: string } | undefined }>;
  webviewPanels: Array<{
    title: string;
    webview: { html: string; fire(message: unknown): void };
    disposed: boolean;
  }>;
  isTrusted: boolean;
  clipboard: string[];
  dirs: Set<string>;
  gitChanges: vscodeTypes.Uri[] | undefined;
  events: {
    didChangeTextDocument: unknown;
    didSaveTextDocument: unknown;
    didCloseTextDocument: unknown;
    didChangeActiveTextEditor: unknown;
    didChangeConfiguration: unknown;
  };
}

let vscodeApi: typeof vscodeTypes;
let state: MockState;

function makeEmitter<T>() {
  const listeners = new Set<(v: T) => void>();
  return {
    event(fn: (v: T) => void): vscodeTypes.Disposable {
      listeners.add(fn);
      return new vscodeApi.Disposable(() => listeners.delete(fn));
    },
    fire(value: T) {
      for (const fn of [...listeners]) fn(value);
    },
    dispose() {
      listeners.clear();
    },
  };
}

/**
 * A FindingTracker that trusts the finding's own line numbers (no snapshot),
 * records dismissals, and can be told the code moved.
 */
function mockTracker(opts: { stale?: boolean } = {}) {
  const dismissed: Array<{ uri: string; title: string }> = [];
  return {
    dismissed,
    locate(document: vscodeTypes.TextDocument, finding: { line: number; end_line?: number }) {
      if (opts.stale) return null;
      const startLine = finding.line - 1;
      const endLine = (finding.end_line ?? finding.line) - 1;
      if (startLine < 0 || endLine >= document.lineCount) return null;
      return { startLine, endLine };
    },
    dismiss(uri: vscodeTypes.Uri, finding: { title: string }) {
      dismissed.push({ uri: uri.toString(), title: finding.title });
    },
  };
}

function createMockDoc(
  uri: vscodeTypes.Uri,
  content: string,
  languageId = 'typescript',
  version = 1
): vscodeTypes.TextDocument {
  const lines = content.split('\n');
  const lineAt = (lineNum: number): vscodeTypes.TextLine => {
    const text = lines[lineNum] ?? '';
    const firstNonWs = text.search(/\S/);
    return {
      lineNumber: lineNum,
      text,
      range: new vscodeApi.Range(
        new vscodeApi.Position(lineNum, 0),
        new vscodeApi.Position(lineNum, text.length)
      ),
      rangeIncludingLineBreak: new vscodeApi.Range(
        new vscodeApi.Position(lineNum, 0),
        new vscodeApi.Position(lineNum, text.length)
      ),
      firstNonWhitespaceCharacterIndex: firstNonWs === -1 ? text.length : firstNonWs,
      isEmptyOrWhitespace: text.trim() === '',
    };
  };
  const offsetAt = (pos: vscodeTypes.Position): number => {
    let offset = 0;
    for (let i = 0; i < pos.line && i < lines.length; i++) {
      offset += (lines[i]?.length ?? 0) + 1;
    }
    return offset + pos.character;
  };

  return {
    uri,
    fileName: uri.fsPath,
    isUntitled: uri.scheme === 'untitled',
    languageId,
    version,
    isDirty: false,
    isClosed: false,
    eol: 1,
    encoding: 'utf8',
    lineCount: lines.length,
    save: async () => true,
    lineAt: lineAt as vscodeTypes.TextDocument['lineAt'],
    offsetAt,
    positionAt: () => new vscodeApi.Position(0, 0),
    getText: (range?: vscodeTypes.Range) => {
      if (!range) return content;
      return content.slice(offsetAt(range.start), offsetAt(range.end));
    },
    getWordRangeAtPosition: () => undefined,
    validateRange: (r) => r,
    validatePosition: (p) => p,
  };
}

function createMemorySecrets() {
  const store = new Map<string, string>();
  const emitter = makeEmitter<vscodeTypes.SecretStorageChangeEvent>();
  return {
    storeMap: store,
    fireExternalChange(key: string) {
      emitter.fire({ key });
    },
    secrets: {
      get: async (key: string) => store.get(key),
      store: async (key: string, value: string) => {
        store.set(key, value);
        emitter.fire({ key });
      },
      delete: async (key: string) => {
        store.delete(key);
        emitter.fire({ key });
      },
      keys: async () => [...store.keys()],
      onDidChange: emitter.event,
    } satisfies vscodeTypes.SecretStorage,
  };
}

function createMemoryMemento() {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue?: T): T =>
      map.has(key) ? (map.get(key) as T) : (defaultValue as T),
    update: async (key: string, value: unknown) => {
      if (value === undefined) map.delete(key);
      else map.set(key, value);
    },
    keys: () => [...map.keys()],
  } satisfies vscodeTypes.Memento;
}

function resetVscodeMock(): void {
  const onDidChangeTextDocument = makeEmitter<vscodeTypes.TextDocumentChangeEvent>();
  const onDidSaveTextDocument = makeEmitter<vscodeTypes.TextDocument>();
  const onDidCloseTextDocument = makeEmitter<vscodeTypes.TextDocument>();
  const onDidChangeActiveTextEditor = makeEmitter<vscodeTypes.TextEditor | undefined>();
  const onDidChangeConfiguration = makeEmitter<vscodeTypes.ConfigurationChangeEvent>();

  state = {
    configValues: {
      enable: true,
      baseUrl: 'https://lorikeetsecurity.com',
      scanOn: 'type',
      debounceMs: 1500,
      minimumSeverity: 'low',
      minimumConfidence: 'low',
      languages: ['typescript', 'javascript', 'python', 'sql', 'html'],
      exclude: ['**/node_modules/**', '**/dist/**'],
      maxFileLines: 1500,
      stream: true,
      timeoutMs: 60000,
    },
    scopedConfigs: new Map(),
    workspaceFolders: [
      { uri: vscodeApi.Uri.file('/repo'), name: 'repo', index: 0 },
    ],
    fsFiles: new Map(),
    documents: new Map(),
    findFilesResult: [],
    activeTextEditor: undefined,
    infoQueue: [],
    warnQueue: [],
    errorQueue: [],
    inputQueue: [],
    messages: [],
    externalUrls: [],
    commands: new Map(),
    executedCommands: [],
    statusBarItems: [],
    diagnosticCollections: [],
    treeProviders: new Map(),
    codeActionRegistrations: [],
    contentProviders: new Map(),
    watchers: [],
    progressCancelNext: false,
    applyEditResult: true,
    appliedEdits: [],
    shownDocs: [],
    logChannels: [],
    treeViews: new Map(),
    webviewPanels: [],
    isTrusted: true,
    clipboard: [],
    dirs: new Set(),
    gitChanges: undefined,
    events: {
      didChangeTextDocument: onDidChangeTextDocument,
      didSaveTextDocument: onDidSaveTextDocument,
      didCloseTextDocument: onDidCloseTextDocument,
      didChangeActiveTextEditor: onDidChangeActiveTextEditor,
      didChangeConfiguration: onDidChangeConfiguration,
    },
  };

  const showMsg = (level: string, queue: Array<string | undefined>) =>
    async (msg: string, ...rest: unknown[]) => {
      state.messages.push({ level, msg, items: rest });
      return queue.shift();
    };

  (globalThis as Record<string, unknown>).__vscodeMock = {
    window: {
      get activeTextEditor() {
        return state.activeTextEditor;
      },
      onDidChangeActiveTextEditor: onDidChangeActiveTextEditor.event,
      showInformationMessage: showMsg('info', state.infoQueue),
      showWarningMessage: showMsg('warn', state.warnQueue),
      showErrorMessage: showMsg('error', state.errorQueue),
      showInputBox: async (opts: vscodeTypes.InputBoxOptions) => {
        const next = state.inputQueue.shift();
        if (next !== undefined && opts.validateInput) {
          const err = await opts.validateInput(next);
          if (err) {
            state.messages.push({ level: 'validate', msg: String(err), items: [] });
          }
        }
        return next;
      },
      createOutputChannel: () => {
        const ch: MockLogChannel = {
          entries: [],
          shownCount: 0,
          info: (m) => ch.entries.push({ level: 'info', msg: m }),
          warn: (m) => ch.entries.push({ level: 'warn', msg: m }),
          error: (m) => ch.entries.push({ level: 'error', msg: m }),
          debug: (m) => ch.entries.push({ level: 'debug', msg: m }),
          show: () => { ch.shownCount++; },
          dispose: () => {},
        };
        state.logChannels.push(ch);
        return ch;
      },
      createStatusBarItem: (alignment: number, priority: number) => {
        const item: Record<string, unknown> = {
          alignment,
          priority,
          name: '',
          text: '',
          tooltip: '',
          command: undefined,
          backgroundColor: undefined,
          visible: false,
          show: () => { item['visible'] = true; },
          hide: () => { item['visible'] = false; },
          dispose: () => { item['disposed'] = true; },
        };
        state.statusBarItems.push(item);
        return item;
      },
      createTreeView: (id: string, opts: { treeDataProvider: vscodeTypes.TreeDataProvider<unknown> }) => {
        state.treeProviders.set(id, opts.treeDataProvider);
        const view: { badge?: { value: number; tooltip: string } | undefined; dispose(): void } = {
          badge: undefined,
          dispose: () => { state.treeProviders.delete(id); },
        };
        state.treeViews.set(id, view);
        return view;
      },
      createWebviewPanel: (_type: string, title: string) => {
        const messages = makeEmitter<unknown>();
        const disposed = makeEmitter<void>();
        const panel = {
          title,
          disposed: false,
          webview: {
            html: '',
            cspSource: 'vscode-webview://test',
            onDidReceiveMessage: messages.event,
            fire: (m: unknown) => messages.fire(m),
          },
          onDidDispose: disposed.event,
          reveal: () => {},
          dispose: () => {
            panel.disposed = true;
            disposed.fire(undefined);
          },
        };
        state.webviewPanels.push(panel);
        return panel;
      },
      registerTreeDataProvider: (id: string, provider: vscodeTypes.TreeDataProvider<unknown>) => {
        state.treeProviders.set(id, provider);
        return new vscodeApi.Disposable(() => state.treeProviders.delete(id));
      },
      withProgress: async <T>(
        _opts: vscodeTypes.ProgressOptions,
        task: (p: vscodeTypes.Progress<{ message?: string; increment?: number }>, t: vscodeTypes.CancellationToken) => Promise<T>
      ) => {
        const cts = new vscodeApi.CancellationTokenSource();
        if (state.progressCancelNext) {
          state.progressCancelNext = false;
          setTimeout(() => cts.cancel(), 10);
        }
        try {
          return await task({ report: () => {} }, cts.token);
        } finally {
          cts.dispose();
        }
      },
      showTextDocument: async (doc: unknown, opts: unknown) => {
        state.shownDocs.push({ doc, opts });
        return {};
      },
    },
    workspace: {
      get workspaceFolders() {
        return state.workspaceFolders;
      },
      getWorkspaceFolder: (uri: vscodeTypes.Uri) => {
        return state.workspaceFolders.find((f) => uri.path.startsWith(f.uri.path + '/') || uri.path === f.uri.path);
      },
      asRelativePath: (uriOrStr: vscodeTypes.Uri | string) => {
        const p = typeof uriOrStr === 'string' ? uriOrStr : uriOrStr.path;
        for (const f of state.workspaceFolders) {
          if (p.startsWith(f.uri.path + '/')) {
            return p.slice(f.uri.path.length + 1);
          }
        }
        return p;
      },
      getConfiguration: (_section?: string, scope?: vscodeTypes.Uri | null) => {
        const scoped = scope ? state.scopedConfigs.get(scope.toString()) : undefined;
        const map = { ...state.configValues, ...scoped };
        return {
          get: <T>(key: string, defaultValue?: T): T =>
            key in map ? (map[key] as T) : (defaultValue as T),
          update: async (key: string, value: unknown) => {
            state.configValues[key] = value;
          },
        };
      },
      get isTrusted() {
        return state.isTrusted;
      },
      onDidGrantWorkspaceTrust: makeEmitter<void>().event,
      fs: {
        readFile: async (uri: vscodeTypes.Uri) => {
          const data = state.fsFiles.get(uri.toString());
          if (!data) throw new Error('ENOENT: ' + uri.toString());
          return data;
        },
        stat: async (uri: vscodeTypes.Uri) => {
          const key = uri.toString();
          if (state.dirs.has(key)) return { type: 2, size: 0, ctime: 0, mtime: 0 };
          const doc = state.documents.get(key);
          const data = state.fsFiles.get(key);
          if (doc) return { type: 1, size: Buffer.byteLength(doc.getText()), ctime: 0, mtime: 0 };
          if (data) return { type: 1, size: data.byteLength, ctime: 0, mtime: 0 };
          // Files only listed by findFiles (binaries in these tests) exist but are unreadable.
          if (state.findFilesResult.some((u) => u.toString() === key)) return { type: 1, size: 10, ctime: 0, mtime: 0 };
          throw new Error('ENOENT: ' + key);
        },
      },
      createFileSystemWatcher: () => {
        const c = makeEmitter<vscodeTypes.Uri>();
        const cr = makeEmitter<vscodeTypes.Uri>();
        const d = makeEmitter<vscodeTypes.Uri>();
        const watcher: MockWatcher = {
          onDidChange: c.event,
          onDidCreate: cr.event,
          onDidDelete: d.event,
          fireChange: (u) => c.fire(u),
          fireCreate: (u) => cr.fire(u),
          fireDelete: (u) => d.fire(u),
          dispose: () => { c.dispose(); cr.dispose(); d.dispose(); },
        };
        state.watchers.push(watcher);
        return watcher;
      },
      findFiles: async () => state.findFilesResult,
      openTextDocument: async (arg: vscodeTypes.Uri | { content?: string; language?: string }) => {
        if ('scheme' in arg) {
          const doc = state.documents.get(arg.toString());
          if (!doc) throw new Error('Cannot open ' + arg.toString());
          return doc;
        }
        return createMockDoc(
          vscodeApi.Uri.from({ scheme: 'untitled', path: '/Untitled-1' }),
          arg.content ?? '',
          arg.language ?? 'markdown'
        );
      },
      applyEdit: async (edit: unknown) => {
        state.appliedEdits.push(edit);
        return state.applyEditResult;
      },
      registerTextDocumentContentProvider: (scheme: string, provider: vscodeTypes.TextDocumentContentProvider) => {
        state.contentProviders.set(scheme, provider);
        return new vscodeApi.Disposable(() => state.contentProviders.delete(scheme));
      },
      onDidChangeTextDocument: onDidChangeTextDocument.event,
      onDidSaveTextDocument: onDidSaveTextDocument.event,
      onDidCloseTextDocument: onDidCloseTextDocument.event,
      onDidChangeConfiguration: onDidChangeConfiguration.event,
    },
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        state.commands.set(id, handler);
        return new vscodeApi.Disposable(() => state.commands.delete(id));
      },
      executeCommand: async (id: string, ...args: unknown[]) => {
        state.executedCommands.push({ id, args });
        const fn = state.commands.get(id);
        return fn ? await fn(...args) : undefined;
      },
    },
    languages: {
      createDiagnosticCollection: (name: string) => {
        const entries = new Map<string, vscodeTypes.Diagnostic[]>();
        const col: MockDiagnosticsCollection = {
          name,
          entries,
          set: (uri, diags) => entries.set(uri.toString(), diags),
          delete: (uri) => { entries.delete(uri.toString()); },
          clear: () => entries.clear(),
          get: (uri) => entries.get(uri.toString()),
          dispose: () => entries.clear(),
        };
        state.diagnosticCollections.push(col);
        return col;
      },
      registerCodeActionsProvider: (selector: unknown, provider: vscodeTypes.CodeActionProvider) => {
        state.codeActionRegistrations.push({ selector, provider });
        return new vscodeApi.Disposable(() => {});
      },
    },
    env: {
      openExternal: async (uri: vscodeTypes.Uri) => {
        state.externalUrls.push(uri.toString());
        return true;
      },
      clipboard: {
        writeText: async (text: string) => { state.clipboard.push(text); },
        readText: async () => state.clipboard.at(-1) ?? '',
      },
    },
    extensions: {
      getExtension: (id: string) => {
        if (id !== 'vscode.git' || !state.gitChanges) return undefined;
        const changes = state.gitChanges.map((uri) => ({ uri }));
        const api = { repositories: [{ state: { workingTreeChanges: changes, indexChanges: [], untrackedChanges: [] } }] };
        return { isActive: true, exports: { getAPI: () => api }, activate: async () => ({ getAPI: () => api }) };
      },
    },
  };
}

// Modules loaded inside `before()` after `register()` hook is installed.
let LoryClient: typeof import('./client.ts').LoryClient;
let readConfig: typeof import('./config.ts').readConfig;
let passesFilter: typeof import('./config.ts').passesFilter;
let scanBlocker: typeof import('./config.ts').scanBlocker;
let isExcluded: typeof import('./config.ts').isExcluded;
let setActivePolicyStore: typeof import('./config.ts').setActivePolicyStore;
let ConsentGate: typeof import('./consent.ts').ConsentGate;
let TokenStore: typeof import('./token.ts').TokenStore;
let DIAGNOSTIC_SOURCE: typeof import('./diagnostics.ts').DIAGNOSTIC_SOURCE;
let toDiagnosticSeverity: typeof import('./diagnostics.ts').toDiagnosticSeverity;
let anchor: typeof import('./diagnostics.ts').anchor;
let isSuppressed: typeof import('./diagnostics.ts').isSuppressed;
let toDiagnostic: typeof import('./diagnostics.ts').toDiagnostic;
let findingOf: typeof import('./diagnostics.ts').findingOf;
let PolicyStore: typeof import('./policyStore.ts').PolicyStore;
let StatusBar: typeof import('./status.ts').StatusBar;
let FIX_SCHEME: typeof import('./diff.ts').FIX_SCHEME;
let LoryDiffProvider: typeof import('./diff.ts').LoryDiffProvider;
let generateFixedContent: typeof import('./diff.ts').generateFixedContent;
let previewFindingFix: typeof import('./diff.ts').previewFindingFix;
let applyFixToDocument: typeof import('./diff.ts').applyFixToDocument;
let reportFalsePositive: typeof import('./diff.ts').reportFalsePositive;
let LoryCodeActionProvider: typeof import('./actions.ts').LoryCodeActionProvider;
let explanationMarkdown: typeof import('./actions.ts').explanationMarkdown;
let LoryFindingsTreeProvider: typeof import('./treeview.ts').LoryFindingsTreeProvider;
let LoryAssetsTreeProvider: typeof import('./treeview.ts').LoryAssetsTreeProvider;
let LoryAccountTreeProvider: typeof import('./treeview.ts').LoryAccountTreeProvider;
let SeverityGroupItem: typeof import('./treeview.ts').SeverityGroupItem;
let FindingTreeItem: typeof import('./treeview.ts').FindingTreeItem;
let AssetTreeItem: typeof import('./treeview.ts').AssetTreeItem;
let Analyzer: typeof import('./analyzer.ts').Analyzer;
let WorkspaceScanner: typeof import('./workspace.ts').WorkspaceScanner;
let loginSSO: typeof import('./auth.ts').loginSSO;
let activate: typeof import('./extension.ts').activate;
let deactivate: typeof import('./extension.ts').deactivate;
let SEVERITIES: typeof import('./types.ts').SEVERITIES;
let CONFIDENCES: typeof import('./types.ts').CONFIDENCES;
let SEVERITY_RANK: typeof import('./types.ts').SEVERITY_RANK;
let CONFIDENCE_RANK: typeof import('./types.ts').CONFIDENCE_RANK;
let isSeverity: typeof import('./types.ts').isSeverity;
let isConfidence: typeof import('./types.ts').isConfidence;

// Shared mock API server for Analyzer, WorkspaceScanner, Auth, Extension tests
let mockApiHandler: (reqUrl: string, body: string, auth: string) => {
  status?: number;
  headers?: Record<string, string>;
  body: string;
} = () => ({ body: JSON.stringify({ success: true, findings: [], summary: 'clean' }) });

const apiServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const out = mockApiHandler(
      req.url ?? '/',
      Buffer.concat(chunks).toString(),
      req.headers.authorization ?? ''
    );
    res.writeHead(out.status ?? 200, {
      'Content-Type': 'application/json',
      ...out.headers,
    });
    res.end(out.body);
  });
});

let apiPort = 0;

before(async () => {
  vscodeApi = (await import('vscode' as string)) as typeof vscodeTypes;
  resetVscodeMock();

  ({ LoryClient } = await import('./client.ts'));
  ({ readConfig, passesFilter, scanBlocker, isExcluded, setActivePolicyStore } = await import('./config.ts'));
  ({ ConsentGate } = await import('./consent.ts'));
  ({ TokenStore } = await import('./token.ts'));
  ({
    DIAGNOSTIC_SOURCE,
    toDiagnosticSeverity,
    anchor,
    isSuppressed,
    toDiagnostic,
    findingOf,
  } = await import('./diagnostics.ts'));
  ({ PolicyStore } = await import('./policyStore.ts'));
  ({ StatusBar } = await import('./status.ts'));
  ({
    FIX_SCHEME,
    LoryDiffProvider,
    generateFixedContent,
    previewFindingFix,
    applyFixToDocument,
    reportFalsePositive,
  } = await import('./diff.ts'));
  ({ LoryCodeActionProvider, explanationMarkdown } = await import('./actions.ts'));
  ({
    LoryFindingsTreeProvider,
    LoryAssetsTreeProvider,
    LoryAccountTreeProvider,
    SeverityGroupItem,
    FindingTreeItem,
    AssetTreeItem,
  } = await import('./treeview.ts'));
  ({ Analyzer } = await import('./analyzer.ts'));
  ({ WorkspaceScanner } = await import('./workspace.ts'));
  ({ loginSSO } = await import('./auth.ts'));
  ({ activate, deactivate } = await import('./extension.ts'));
  ({ SEVERITIES, CONFIDENCES, SEVERITY_RANK, CONFIDENCE_RANK, isSeverity, isConfidence } = await import('./types.ts'));

  apiPort = await new Promise<number>((resolve) => {
    apiServer.listen(0, '127.0.0.1', () => {
      resolve((apiServer.address() as { port: number }).port);
    });
  });
});

after(() => apiServer.close());

beforeEach(() => {
  resetVscodeMock();
  setActivePolicyStore(undefined);
});

// ── types.ts extra coverage ─────────────────────────────────────────────────

test('types: severity and confidence guards and rank orderings', () => {
  assert.equal(isSeverity('critical'), true);
  assert.equal(isSeverity('urgent'), false);
  assert.equal(isConfidence('high'), true);
  assert.equal(isConfidence(123), false);
  assert.ok(SEVERITY_RANK.critical < SEVERITY_RANK.info);
  assert.ok(CONFIDENCE_RANK.high < CONFIDENCE_RANK.low);
  assert.equal(SEVERITIES.length, 5);
  assert.equal(CONFIDENCES.length, 3);
});

// ── config.ts ───────────────────────────────────────────────────────────────

test('config: readConfig clamps numeric settings and merges PolicyStore', async () => {
  state.configValues = {
    enable: true,
    baseUrl: 'https://example.com///',
    scanOn: 'bogus',
    debounceMs: 50,
    minimumSeverity: 'invalid',
    minimumConfidence: 'high',
    languages: ['typescript'],
    exclude: ['**/dist/**'],
    maxFileLines: 99999,
    stream: false,
    timeoutMs: 100,
  };

  const docUri = vscodeApi.Uri.file('/repo/app.ts');
  state.fsFiles.set(vscodeApi.Uri.file('/repo/.loryignore').toString(), new TextEncoder().encode('*.gen.ts\n'));
  state.fsFiles.set(
    vscodeApi.Uri.file('/repo/.lorikeet.json').toString(),
    new TextEncoder().encode(JSON.stringify({
      exclude: ['fixtures/**'],
      languages: ['python'],
      minimumSeverity: 'high',
    }))
  );

  const policyStore = new PolicyStore();
  await policyStore.reloadAll();
  const cfg = readConfig(docUri, policyStore);

  assert.equal(cfg.baseUrl, 'https://example.com');
  assert.equal(cfg.scanOn, 'type');
  assert.equal(cfg.debounceMs, 400);
  assert.equal(cfg.maxFileLines, 1600);
  assert.equal(cfg.timeoutMs, 5000);
  assert.equal(cfg.minimumSeverity, 'high');
  assert.equal(cfg.minimumConfidence, 'high');
  assert.deepEqual(cfg.languages, ['python']);
  assert.deepEqual(cfg.exclude, ['**/dist/**', '**/*.gen.ts', 'fixtures/**']);
  policyStore.dispose();
});

test('config: readConfig rejects insecure remote http:// baseUrl and allows localhost/127.0.0.1 (#21)', () => {
  state.configValues = { baseUrl: 'http://remote.example.com/api' };
  const cfgRemote = readConfig();
  assert.equal(cfgRemote.baseUrl, 'https://lorikeetsecurity.com');
  assert.ok(state.messages.some((m) => m.level === 'warn' && m.msg.includes('https://')));

  state.configValues = { baseUrl: 'http://localhost:8080/' };
  assert.equal(readConfig().baseUrl, 'http://localhost:8080');

  state.configValues = { baseUrl: 'http://127.0.0.1:5000/' };
  assert.equal(readConfig().baseUrl, 'http://127.0.0.1:5000');

  state.configValues = { baseUrl: 'https://selfhosted.example.com/' };
  assert.equal(readConfig().baseUrl, 'https://selfhosted.example.com');
});

test('config: readConfig handles NaN numeric values cleanly via clamp', () => {
  state.configValues['debounceMs'] = Number.NaN;
  const cfg = readConfig();
  assert.equal(cfg.debounceMs, 400);
});

test('config: passesFilter checks both severity and confidence thresholds', () => {
  const cfg = readConfig();
  cfg.minimumSeverity = 'medium';
  cfg.minimumConfidence = 'medium';

  assert.equal(passesFilter({ line: 1, title: 'A', detail: '', severity: 'high', confidence: 'high' }, cfg), true);
  assert.equal(passesFilter({ line: 1, title: 'B', detail: '', severity: 'low', confidence: 'high' }, cfg), false);
  assert.equal(passesFilter({ line: 1, title: 'C', detail: '', severity: 'critical', confidence: 'low' }, cfg), false);
});

test('config: scanBlocker and isExcluded enforce enable, scheme, language, exclude, line limit, and emptiness', () => {
  const cfg = readConfig();
  const tsUri = vscodeApi.Uri.file('/repo/src/index.ts');

  cfg.enable = false;
  assert.match(scanBlocker(createMockDoc(tsUri, 'const x = 1;'), cfg) ?? '', /disabled/);

  cfg.enable = true;
  const gitDoc = createMockDoc(vscodeApi.Uri.from({ scheme: 'git', path: '/repo/src/index.ts' }), 'const x = 1;');
  assert.match(scanBlocker(gitDoc, cfg) ?? '', /git:/);

  const untitledDoc = createMockDoc(vscodeApi.Uri.from({ scheme: 'untitled', path: '/Untitled-1' }), 'const x = 1;', 'typescript');
  assert.equal(scanBlocker(untitledDoc, cfg), null);

  assert.match(scanBlocker(createMockDoc(tsUri, 'x', 'markdown'), cfg) ?? '', /markdown/);
  assert.equal(isExcluded(vscodeApi.Uri.file('/repo/dist/app.js'), cfg.exclude), true);
  assert.match(scanBlocker(createMockDoc(vscodeApi.Uri.file('/repo/dist/app.js'), 'x', 'javascript'), cfg) ?? '', /exclude/);

  cfg.maxFileLines = 2;
  assert.match(scanBlocker(createMockDoc(tsUri, 'a\nb\nc'), cfg) ?? '', /over the 2 line limit/);
  cfg.maxFileLines = 1500;
  assert.equal(scanBlocker(createMockDoc(tsUri, '   \n  '), cfg), 'File is empty.');
  assert.equal(scanBlocker(createMockDoc(tsUri, 'const a = 1;'), cfg), null);
});

// ── consent.ts ──────────────────────────────────────────────────────────────

test('consent: ConsentGate handles silent, prompt allow, cancel, deduplication, and reset', async () => {
  const memento = createMemoryMemento();
  const gate = new ConsentGate(memento);

  assert.equal(gate.granted(), false);
  assert.equal(await gate.ensure(true), false);

  state.infoQueue.push('Not now');
  assert.equal(await gate.ensure(false), false);
  assert.equal(gate.granted(), false);

  state.infoQueue.push('Review my code');
  const [p1, p2] = await Promise.all([gate.ensure(false), gate.ensure(false)]);
  assert.equal(p1, true);
  assert.equal(p2, true);
  assert.equal(gate.granted(), true);
  assert.equal(await gate.ensure(true), true);

  await gate.reset();
  assert.equal(gate.granted(), false);
});

// ── token.ts ────────────────────────────────────────────────────────────────

test('token: TokenStore reads, prompts, validates, sets, clears, and reacts to external SecretStorage updates', async () => {
  const mem = createMemorySecrets();
  const store = new TokenStore(mem.secrets);
  const sub = await store.initialise();

  assert.equal(store.current(), undefined);

  const events: Array<string | undefined> = [];
  store.onDidChange((t) => events.push(t));

  // Cancel prompt
  state.inputQueue.push(undefined);
  assert.equal(await store.prompt(), false);

  // Invalid token still triggers validateInput message, valid token succeeds
  state.inputQueue.push('bad_token');
  await store.prompt();
  assert.ok(state.messages.some((m) => m.level === 'validate' && m.msg.includes('lkmcp_')));

  // No server wired in, so the token cannot be verified: the user is asked
  // whether to save it anyway, and no placeholder account details are invented.
  state.inputQueue.push('lkmcp_valid_12345678');
  state.warnQueue.push('Save Anyway');
  assert.equal(await store.prompt(), true);
  assert.equal(store.current(), 'lkmcp_valid_12345678');
  assert.equal(store.getAccountInfo()?.authMethod, 'token');
  assert.equal(store.getAccountInfo()?.tier, undefined);

  // External secret update (initialise's onDidChange callback awaits this.read())
  await mem.secrets.store('lory.accessToken', '  lkmcp_external_9999  ');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.current(), 'lkmcp_external_9999');

  await store.clear();
  assert.equal(store.current(), undefined);
  assert.equal(store.getAccountInfo(), undefined);
  assert.ok(events.includes('lkmcp_valid_12345678'));

  sub.dispose();
  store.dispose();
});

// ── diagnostics.ts ──────────────────────────────────────────────────────────

test('diagnostics: severity mapping, anchoring, suppression, and diagnostic metadata round-trip', () => {
  assert.equal(toDiagnosticSeverity('critical'), vscodeApi.DiagnosticSeverity.Error);
  assert.equal(toDiagnosticSeverity('high'), vscodeApi.DiagnosticSeverity.Error);
  assert.equal(toDiagnosticSeverity('medium'), vscodeApi.DiagnosticSeverity.Warning);
  assert.equal(toDiagnosticSeverity('low'), vscodeApi.DiagnosticSeverity.Information);
  assert.equal(toDiagnosticSeverity('info'), vscodeApi.DiagnosticSeverity.Hint);

  const doc = createMockDoc(
    vscodeApi.Uri.file('/repo/app.ts'),
    [
      'const a = 1;',
      '  // lory-ignore known safe',
      '  db.query(x);',
      '',
      'eval(z); // lory-ignore-next-line',
      'exec(cmd);',
    ].join('\n')
  );

  // Out of bounds / blank line returns null
  assert.equal(anchor(doc, { line: 99, title: 'x', detail: '', severity: 'high', confidence: 'high' }), null);
  assert.equal(anchor(doc, { line: 4, title: 'x', detail: '', severity: 'high', confidence: 'high' }), null);

  // Valid range skips leading whitespace
  const f = {
    line: 3,
    end_line: 99,
    title: 'SQL Injection',
    detail: 'User input concatenated',
    severity: 'high' as const,
    confidence: 'medium' as const,
    cwe: 'CWE-89',
    fix_note: 'Use parameterized queries',
  };
  const range = anchor(doc, f);
  assert.ok(range);
  assert.equal(range.start.line, 2);
  assert.equal(range.start.character, 2);
  assert.equal(range.end.line, 5);

  // Suppressions
  assert.equal(isSuppressed(doc, { line: 3, title: 'x', detail: '', severity: 'high', confidence: 'high' }), true);
  assert.equal(isSuppressed(doc, { line: 5, title: 'x', detail: '', severity: 'high', confidence: 'high' }), true);
  assert.equal(isSuppressed(doc, { line: 1, title: 'x', detail: '', severity: 'high', confidence: 'high' }), false);

  const fileIgnoredDoc = createMockDoc(vscodeApi.Uri.file('/repo/b.ts'), '// lory-ignore-file\neval(a);');
  assert.equal(isSuppressed(fileIgnoredDoc, { line: 2, title: 'x', detail: '', severity: 'high', confidence: 'high' }), true);

  // Diagnostic conversion
  const diag = toDiagnostic(f, range);
  assert.equal(diag.source, DIAGNOSTIC_SOURCE);
  assert.match(diag.message, /SQL Injection \[high, medium confidence\]/);
  assert.match(diag.message, /Fix: Use parameterized queries/);
  assert.deepEqual(findingOf(diag), f);

  const foreignDiag = new vscodeApi.Diagnostic(range, 'other', 0);
  foreignDiag.source = 'eslint';
  assert.equal(findingOf(foreignDiag), undefined);
});

// ── policyStore.ts ──────────────────────────────────────────────────────────

test('policyStore: loads per-folder policies and reloads on file watcher events', async () => {
  const ignoreUri = vscodeApi.Uri.file('/repo/.loryignore');
  const jsonUri = vscodeApi.Uri.file('/repo/.lorikeet.json');
  state.fsFiles.set(ignoreUri.toString(), new TextEncoder().encode('generated/\n'));
  state.fsFiles.set(jsonUri.toString(), new TextEncoder().encode('{"minimumSeverity":"medium"}'));

  const store = new PolicyStore();
  const watcherSub = await store.initialise();

  const fileUri = vscodeApi.Uri.file('/repo/src/a.ts');
  assert.deepEqual(store.getIgnorePatterns(fileUri), ['**/generated/**']);
  assert.equal(store.getJsonConfig(fileUri).minimumSeverity, 'medium');
  // Unscoped lookups resolve to the only folder in a single-root workspace.
  assert.equal(store.getJsonConfig(undefined).minimumSeverity, 'medium');
  assert.deepEqual(store.getJsonConfig(vscodeApi.Uri.file('/outside/a.ts')), {});

  // Mutate and trigger watcher
  state.fsFiles.set(jsonUri.toString(), new TextEncoder().encode('{"minimumSeverity":"critical"}'));
  state.watchers[0]?.fireChange(jsonUri);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.getJsonConfig(fileUri).minimumSeverity, 'critical');

  watcherSub.dispose();
  store.dispose();
});

// ── status.ts ───────────────────────────────────────────────────────────────

test('status: StatusBar renders all five states accurately', () => {
  const bar = new StatusBar();
  const item = state.statusBarItems[0]!;

  bar.render({ status: 'needs-token', counts: {} });
  assert.match(String(item['text']), /Activate/);
  assert.equal(item['command'], 'lory.setToken');

  bar.render({ status: 'scanning', counts: {} });
  assert.match(String(item['text']), /sync~spin/);

  bar.render({ status: 'needs-consent', counts: {} });
  assert.match(String(item['text']), /allow/);

  bar.render({ status: 'error', message: 'Boom', counts: {} });
  assert.match(String(item['text']), /error/);
  assert.equal(item['tooltip'], 'Boom');

  bar.render({ status: 'idle', counts: {} });
  assert.equal(item['text'], '$(shield) Lory');
  assert.equal(item['backgroundColor'], undefined);

  bar.render({ status: 'idle', counts: { critical: 1, low: 2 } });
  assert.equal(item['text'], '$(shield) Lory: 3');
  assert.equal(item['tooltip'], '1 critical, 2 low');
  assert.ok(item['backgroundColor']);

  bar.dispose();
  assert.equal(item['disposed'], true);
});

// ── diff.ts ─────────────────────────────────────────────────────────────────

test('diff: LoryDiffProvider, generateFixedContent, previewFindingFix, applyFixToDocument, reportFalsePositive', async () => {
  const provider = new LoryDiffProvider();
  const uri = vscodeApi.Uri.file('/repo/app.ts');
  const doc = createMockDoc(uri, 'line1\nconst bad = eval(x);\nline3');
  const finding = {
    line: 2,
    title: 'Code Injection',
    detail: 'Avoid eval',
    severity: 'critical' as const,
    confidence: 'high' as const,
    fix: 'const safe = JSON.parse(x);\n',
  };

  const at = { startLine: 1, endLine: 1 };
  assert.equal(
    generateFixedContent(doc, finding, at),
    'line1\nconst safe = JSON.parse(x);\nline3'
  );
  const noFixFinding = {
    line: 2,
    title: 'Code Injection',
    detail: 'Avoid eval',
    severity: 'critical' as const,
    confidence: 'high' as const,
  };
  assert.equal(generateFixedContent(doc, noFixFinding, at), null);
  assert.equal(generateFixedContent(doc, finding, { startLine: 98, endLine: 98 }), null);

  // Preview and Apply Fix: applied at the located lines, finding dismissed,
  // and the preview released.
  const tracker = mockTracker();
  state.infoQueue.push('Apply Fix');
  await previewFindingFix(doc, finding, provider, tracker);
  assert.ok(state.executedCommands.some((c) => c.id === 'vscode.diff'));
  assert.equal(state.appliedEdits.length, 1);
  assert.equal(tracker.dismissed.length, 1);
  assert.equal(provider.size, 0);

  // Keep Original also releases the preview (#6: it used to leak).
  state.infoQueue.push('Keep Original');
  await previewFindingFix(doc, finding, provider, tracker);
  assert.equal(state.appliedEdits.length, 1);
  assert.equal(provider.size, 0);

  // Stale code: nothing is applied and the user is told to rescan.
  const stale = mockTracker({ stale: true });
  assert.equal(await applyFixToDocument(doc, finding, stale), false);
  assert.equal(state.appliedEdits.length, 1);
  assert.ok(state.messages.some((m) => /changed since Lory reviewed it/.test(m.msg)));

  // Mark as false positive (#3): a local lory-ignore comment with the reason,
  // no external URL, and no claim that anything was reported.
  state.inputQueue.push('Validated by schema');
  assert.equal(await reportFalsePositive(doc, finding, tracker), true);
  assert.equal(state.externalUrls.length, 0);
  const fpEdit = state.appliedEdits.at(-1) as { ops: Array<{ type: string; newText: string }> };
  assert.equal(fpEdit.ops[0]?.type, 'insert');
  assert.match(fpEdit.ops[0]?.newText ?? '', /^\/\/ lory-ignore false positive: Code Injection \(Validated by schema\)\n$/);
  assert.ok(state.messages.some((m) => /does not send false-positive reports/.test(m.msg)));
  assert.ok(!state.messages.some((m) => /Thank you|Reported false positive/.test(m.msg)));

  // Cancelled false positive changes nothing.
  const editsBefore = state.appliedEdits.length;
  state.inputQueue.push(undefined);
  assert.equal(await reportFalsePositive(doc, finding, tracker), false);
  assert.equal(state.appliedEdits.length, editsBefore);

  // Explicit applyFixToDocument invalid line
  assert.equal(await applyFixToDocument(doc, { ...finding, line: 99 }, tracker), false);

  provider.setPreview(vscodeApi.Uri.from({ scheme: FIX_SCHEME, path: '/x' }), 'hello');
  assert.equal(provider.provideTextDocumentContent(vscodeApi.Uri.from({ scheme: FIX_SCHEME, path: '/x' })), 'hello');
  provider.clearPreview(vscodeApi.Uri.from({ scheme: FIX_SCHEME, path: '/x' }));
  assert.equal(provider.provideTextDocumentContent(vscodeApi.Uri.from({ scheme: FIX_SCHEME, path: '/x' })), '');
  provider.dispose();
});

// ── actions.ts ──────────────────────────────────────────────────────────────

test('actions: LoryCodeActionProvider builds fixes, previews, explains, FP reports, and language-specific ignores', () => {
  const provider = new LoryCodeActionProvider();
  const range = new vscodeApi.Range(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 10));

  const finding = {
    line: 1,
    title: 'XSS',
    detail: 'Unsafe HTML',
    severity: 'high' as const,
    confidence: 'high' as const,
    cwe: 'CWE-79',
    fix: 'escape(x)',
    fix_note: 'Escaped.',
  };
  const diag = toDiagnostic(finding, range);
  const foreignDiag = new vscodeApi.Diagnostic(range, 'Other', 0);
  foreignDiag.source = 'tsc';

  const pyDoc = createMockDoc(vscodeApi.Uri.file('/repo/a.py'), '  render(x)', 'python');
  const actions = provider.provideCodeActions(pyDoc, range, {
    diagnostics: [foreignDiag, diag],
    only: undefined,
    triggerKind: 1,
  });
  assert.equal(actions.length, 5);
  assert.match(actions[0]!.title, /apply fix/);
  assert.match(actions[4]!.title, /ignore this finding/);
  const insertOp = (actions[4]!.edit as unknown as { ops: Array<{ newText: string }> }).ops[0]!;
  assert.equal(insertOp.newText, '  # lory-ignore XSS\n');

  const sqlDoc = createMockDoc(vscodeApi.Uri.file('/repo/a.sql'), 'SELECT *', 'sql');
  const sqlActions = provider.provideCodeActions(sqlDoc, range, { diagnostics: [diag], only: undefined, triggerKind: 1 });
  assert.match((sqlActions[4]!.edit as unknown as { ops: Array<{ newText: string }> }).ops[0]!.newText, /^-- lory-ignore/);

  const htmlDoc = createMockDoc(vscodeApi.Uri.file('/repo/a.html'), '<div/>', 'html');
  const htmlActions = provider.provideCodeActions(htmlDoc, range, { diagnostics: [diag], only: undefined, triggerKind: 1 });
  assert.match((htmlActions[4]!.edit as unknown as { ops: Array<{ newText: string }> }).ops[0]!.newText, /^<!-- lory-ignore/);

  const md = explanationMarkdown(finding);
  assert.match(md.value, /### XSS/);
  assert.match(md.value, /CWE-79/);
  assert.match(md.value, /escape\(x\)/);
});

// ── analyzer.ts + treeview.ts ───────────────────────────────────────────────

test('analyzer & treeview: full scan lifecycle, caching, streaming, error latch, and TreeProviders', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  const consent = new ConsentGate(createMemoryMemento());
  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });
  const client = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
    token: undefined,
  });
  const analyzer = new Analyzer(client, consent, tokens, log);
  const findingsTree = new LoryFindingsTreeProvider(analyzer);
  const assetsTree = new LoryAssetsTreeProvider(analyzer);
  const accountTree = new LoryAccountTreeProvider(tokens);

  const states: string[] = [];
  analyzer.onStateChange((s) => states.push(s.status));

  const uri = vscodeApi.Uri.file('/repo/src/vuln.ts');
  const doc = createMockDoc(uri, 'const q = req.query.id;\ndb.query(q);', 'typescript', 1);

  // 1. Missing token
  state.infoQueue.push(undefined);
  await analyzer.scan({ document: doc, explicit: true });
  assert.equal(states.at(-1), 'needs-token');

  // Account tree when unauthenticated
  const unauthItems = await accountTree.getChildren();
  assert.match(String(unauthItems[0]?.description), /Missing/);

  // 2. Set token + grant consent
  await tokens.setToken('lkmcp_test_token_1234', {
    userEmail: 'qa@example.com',
    companyName: 'QA Org',
    tier: 'pro',
  });
  client.update({ token: tokens.current() });
  const authItems = await accountTree.getChildren();
  assert.match(String(authItems[0]?.description), /Active/);
  assert.equal(authItems[1]?.description, 'qa@example.com');

  state.infoQueue.push('Review my code');
  mockApiHandler = () => ({
    headers: { 'Content-Type': 'text/event-stream' },
    body:
      'event: finding\ndata: {"line":2,"severity":"critical","title":"SQLi","detail":"bad","confidence":"high","cwe":"CWE-89","fix":"db.query(sql, [q])"}\n\n' +
      'event: done\ndata: {"summary":"1 issue","meta":{"start_line":1,"end_line":2,"model":"test","tier":"token"}}\n\n',
  });

  await analyzer.scan({ document: doc, explicit: true });
  assert.equal(analyzer.findingsFor(doc).length, 1);
  assert.deepEqual(analyzer.getAggregateFindingCounts(), { critical: 1 });
  assert.equal(analyzer.getScannedFiles().length, 1);

  // TreeView assertions
  const groups = await findingsTree.getChildren();
  assert.equal(groups.length, 1);
  assert.ok(groups[0] instanceof SeverityGroupItem);
  const children = await findingsTree.getChildren(groups[0] as InstanceType<typeof SeverityGroupItem>);
  assert.equal(children.length, 1);
  assert.ok(children[0] instanceof FindingTreeItem);
  assert.equal(children[0]?.contextValue, 'loryFindingWithFix');

  const assets = await assetsTree.getChildren();
  assert.equal(assets.length, 1);
  assert.ok(assets[0] instanceof AssetTreeItem);
  assert.equal(assets[0]?.description, '1 finding(s)');

  // 3. Cache hit skips duplicate non-explicit scan
  let calls = 0;
  mockApiHandler = () => {
    calls++;
    return { body: JSON.stringify({ success: true, findings: [], summary: 'clean' }) };
  };
  await analyzer.scan({ document: doc, explicit: false });
  assert.equal(calls, 0);

  // 4. Auth error warning latch (shown once for background, always for explicit)
  mockApiHandler = () => ({ status: 401, body: '{"error":"bad token"}' });
  analyzer.invalidateCache();
  await analyzer.scan({ document: doc, explicit: false });
  await analyzer.scan({ document: doc, explicit: false });
  const warnCount = state.messages.filter((m) => m.level === 'warn').length;
  assert.equal(warnCount, 1);

  // 5. Schedule debounce + clear + dispose
  state.configValues['debounceMs'] = 400;
  analyzer.schedule(doc);
  analyzer.rerender(doc);
  analyzer.clear(doc);
  assert.equal(analyzer.findingsFor(doc).length, 0);
  // Empty views return no items so the package.json welcome content shows.
  assert.deepEqual(await findingsTree.getChildren(), []);
  assert.deepEqual(await assetsTree.getChildren(), []);

  analyzer.dispose();
  tokens.dispose();
});

// ── workspace.ts ────────────────────────────────────────────────────────────

test('workspace: WorkspaceScanner handles disabled, missing token, no files, and multi-file scan', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  const consent = new ConsentGate(createMemoryMemento());
  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });
  const client = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
  });
  const analyzer = new Analyzer(client, consent, tokens, log);
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);

  // Disabled
  state.configValues['enable'] = false;
  assert.equal(await scanner.scanWorkspace(), null);
  state.configValues['enable'] = true;

  // Missing token
  state.infoQueue.push(undefined);
  assert.equal(await scanner.scanWorkspace(), null);

  // Token + consent + empty workspace
  await tokens.setToken('lkmcp_ws_token_123456');
  client.update({ token: tokens.current() });
  state.infoQueue.push('Review my code');
  state.findFilesResult = [];
  assert.equal(await scanner.scanWorkspace(), null);

  // Multi-file scan (one valid finding, one excluded, one non-matching language)
  const f1 = vscodeApi.Uri.file('/repo/src/a.ts');
  const f2 = vscodeApi.Uri.file('/repo/dist/b.js');
  const f3 = vscodeApi.Uri.file('/repo/README.md');
  state.documents.set(f1.toString(), createMockDoc(f1, 'eval(x);', 'typescript'));
  state.documents.set(f2.toString(), createMockDoc(f2, 'eval(y);', 'javascript'));
  state.documents.set(f3.toString(), createMockDoc(f3, '# doc', 'markdown'));
  state.findFilesResult = [f1, f2, f3];

  mockApiHandler = () => ({
    body: JSON.stringify({
      success: true,
      findings: [{ line: 1, severity: 'high', title: 'Eval', detail: 'd', confidence: 'high' }],
      summary: '1 issue',
    }),
  });

  state.infoQueue.push('View Findings');
  const summary = await scanner.scanWorkspace({ concurrency: 2 });
  assert.ok(summary);
  assert.equal(summary.filesScanned, 1);
  assert.equal(summary.totalFindings, 1);
  assert.equal(summary.findingsBySeverity.high, 1);
  assert.ok(state.executedCommands.some((c) => c.id === 'lory.findingsView.focus'));

  analyzer.dispose();
  tokens.dispose();
});

// ── auth.ts ─────────────────────────────────────────────────────────────────

test('auth: loginSSO completes PKCE loopback flow, handles CSRF state mismatch, and handles cancellation', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });

  // Mock OAuth token endpoint on apiServer
  mockApiHandler = (reqUrl) => {
    if (reqUrl.includes('/talon/mcp/oauth/token')) {
      return {
        body: JSON.stringify({
          access_token: 'lkmcp_sso_issued_token',
          user_email: 'sso@example.com',
          company_name: 'SSO Org',
          company_id: 'org_1',
        }),
      };
    }
    return { status: 404, body: '{}' };
  };

  // Override openExternal to simulate browser redirect to loopback callback
  const mockObj = (globalThis as unknown as { __vscodeMock: Record<string, Record<string, unknown>> }).__vscodeMock;
  const origOpenExternal = mockObj['env']! as {
    openExternal: (uri: vscodeTypes.Uri) => Promise<boolean>;
  };

  let simulateMode: 'success' | 'csrf' = 'success';
  const csrfStatuses: number[] = [];
  const csrfPages: string[] = [];
  const csrfHeaders: string[] = [];
  origOpenExternal.openExternal = async (uri: vscodeTypes.Uri) => {
    const parsed = new URL(uri.toString());
    const redirectUri = parsed.searchParams.get('redirect_uri')!;
    const oauthState = parsed.searchParams.get('state')!;
    const good = `${redirectUri}?code=lkac_test_code&state=${encodeURIComponent(oauthState)}`;
    if (simulateMode === 'success') {
      void fetch(good).catch(() => undefined);
    } else {
      // A forged callback (wrong or missing state) is rejected with 400 and does
      // not end the login; the genuine callback that follows still succeeds.
      void (async () => {
        const forged = await fetch(`${redirectUri}?code=lkac_forged&state=wrong_state`);
        csrfStatuses.push(forged.status);
        csrfPages.push(await forged.text());
        const missing = await fetch(`${redirectUri}?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E`);
        csrfStatuses.push(missing.status);
        csrfHeaders.push(missing.headers.get('content-security-policy') ?? '');
        csrfPages.push(await missing.text());
        await fetch(good);
      })().catch(() => undefined);
    }
    return true;
  };

  const okRes = await loginSSO({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    tokenStore: tokens,
    log,
    preferredPort: 0,
  });
  assert.equal(okRes.success, true);
  assert.equal(tokens.current(), 'lkmcp_sso_issued_token');
  assert.equal(okRes.account?.userEmail, 'sso@example.com');

  // CSRF state mismatch
  simulateMode = 'csrf';
  const csrfRes = await loginSSO({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    tokenStore: tokens,
    log,
    preferredPort: 0,
  });
  assert.equal(csrfRes.success, true);
  assert.deepEqual(csrfStatuses, [400, 400]);
  assert.match(csrfHeaders[0] ?? '', /default-src 'none'/);
  for (const page of csrfPages) {
    assert.ok(!page.includes('<script>'), 'callback page must not reflect markup');
  }

  // Cancellation
  state.progressCancelNext = true;
  origOpenExternal.openExternal = async () => true;
  const cancelRes = await loginSSO({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    tokenStore: tokens,
    log,
    preferredPort: 0,
  });
  assert.equal(cancelRes.success, false);
  assert.match(cancelRes.error ?? '', /cancelled/);

  tokens.dispose();
});

// ── extension.ts ────────────────────────────────────────────────────────────

test('extension: activate registers all 19 commands, 3 tree views, providers, and executes core commands', async () => {
  const mem = createMemorySecrets();
  const globalState = createMemoryMemento();
  const subscriptions: vscodeTypes.Disposable[] = [];
  const context = {
    subscriptions,
    secrets: mem.secrets,
    globalState,
    extension: { packageJSON: { version: '1.1.0' } },
  } as unknown as vscodeTypes.ExtensionContext;

  // Never let the suite reach the real platform.
  state.configValues['baseUrl'] = `http://127.0.0.1:${apiPort}`;
  await activate(context);

  const expectedCommands = [
    'lory.scanFile',
    'lory.scanWorkspace',
    'lory.scanSelection',
    'lory.clearFile',
    'lory.clearAll',
    'lory.toggleAutoScan',
    'lory.showOutput',
    'lory.refreshFindings',
    'lory.resetConsent',
    'lory.explainFinding',
    'lory.previewFix',
    'lory.applyFindingFix',
    'lory.reportFalsePositive',
    'lory.scanAsset',
    'lory.login',
    'lory.setToken',
    'lory.clearToken',
    'lory.openDashboard',
  ];

  for (const cmd of expectedCommands) {
    assert.ok(state.commands.has(cmd), `Expected command ${cmd} to be registered`);
  }
  assert.ok(!state.commands.has('lory.subscribe'), 'lory.subscribe should be removed');
  assert.ok(state.treeProviders.has('lory.findingsView'));
  assert.ok(state.treeProviders.has('lory.assetsView'));
  assert.ok(state.treeProviders.has('lory.accountView'));
  assert.ok(state.contentProviders.has(FIX_SCHEME));
  assert.equal(state.codeActionRegistrations.length, 1);

  // Execute commands
  await vscodeApi.commands.executeCommand('lory.scanFile');
  await vscodeApi.commands.executeCommand('lory.scanSelection');
  await vscodeApi.commands.executeCommand('lory.showOutput');
  await vscodeApi.commands.executeCommand('lory.refreshFindings');
  await vscodeApi.commands.executeCommand('lory.toggleAutoScan');
  assert.equal(state.configValues['scanOn'], 'save');
  await vscodeApi.commands.executeCommand('lory.resetConsent');
  await vscodeApi.commands.executeCommand('lory.openDashboard');
  assert.ok(state.externalUrls.some((u) => u.includes('/talon/dashboard/mcp')));

  state.inputQueue.push('lkmcp_cmd_token_123456');
  await vscodeApi.commands.executeCommand('lory.setToken');
  await vscodeApi.commands.executeCommand('lory.clearToken');

  await vscodeApi.commands.executeCommand('lory.explainFinding', {
    line: 1,
    title: 'Test',
    detail: 'Detail',
    severity: 'low',
    confidence: 'high',
  });
  // One webview panel, not an untitled Markdown document plus a preview tab.
  assert.ok(!state.executedCommands.some((c) => c.id === 'markdown.showPreview'));
  assert.equal(state.webviewPanels.length, 1);
  assert.match(state.webviewPanels[0]!.webview.html, /<h1>Test<\/h1>/);

  await vscodeApi.commands.executeCommand('lory.clearAll');

  // Cleanup subscriptions
  for (const d of subscriptions) {
    d.dispose();
  }
  deactivate();
});

// ── Additional high-coverage edge cases across all modules ──────────────────

test('auth: handles EADDRINUSE fallback, OAuth error param, missing code, and 404 paths', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });

  // Bind an ephemeral port to force EADDRINUSE on preferredPort
  const blocker = createServer((_req, res) => res.end('busy'));
  const busyPort = await new Promise<number>((resolve) => {
    blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as { port: number }).port));
  });

  mockApiHandler = (reqUrl) => {
    if (reqUrl.includes('/talon/mcp/oauth/token')) {
      return { body: JSON.stringify({ access_token: 'lkmcp_fallback_port_token' }) };
    }
    return { status: 404, body: '{}' };
  };

  const mockObj = (globalThis as unknown as { __vscodeMock: Record<string, Record<string, unknown>> }).__vscodeMock;
  const envMock = mockObj['env']! as { openExternal: (uri: vscodeTypes.Uri) => Promise<boolean> };

  try {
    // 1. EADDRINUSE fallback + 404 probe before valid callback
    envMock.openExternal = async (uri: vscodeTypes.Uri) => {
      const parsed = new URL(uri.toString());
      const redirectUri = parsed.searchParams.get('redirect_uri')!;
      const oauthState = parsed.searchParams.get('state')!;
      const base = new URL(redirectUri).origin;
      void fetch(`${base}/other`).then(() =>
        fetch(`${redirectUri}?code=lkac_ok&state=${encodeURIComponent(oauthState)}`)
      ).catch(() => undefined);
      return true;
    };

    const fallbackRes = await loginSSO({
      baseUrl: `http://127.0.0.1:${apiPort}`,
      tokenStore: tokens,
      log,
      preferredPort: busyPort,
    });
    assert.equal(fallbackRes.success, true);
    assert.equal(tokens.current(), 'lkmcp_fallback_port_token');

    // 2. OAuth error query param
    envMock.openExternal = async (uri: vscodeTypes.Uri) => {
      const parsed = new URL(uri.toString());
      const redirectUri = parsed.searchParams.get('redirect_uri')!;
      const oauthState = parsed.searchParams.get('state')!;
      void fetch(`${redirectUri}?error=access_denied&error_description=User%20denied&state=${encodeURIComponent(oauthState)}`).catch(() => undefined);
      return true;
    };
    const errRes = await loginSSO({
      baseUrl: `http://127.0.0.1:${apiPort}`,
      tokenStore: tokens,
      log,
      preferredPort: 0,
    });
    assert.equal(errRes.success, false);
    assert.equal(errRes.error, 'Authorization server returned access_denied.');

    // 3. Missing code/token parameter
    envMock.openExternal = async (uri: vscodeTypes.Uri) => {
      const parsed = new URL(uri.toString());
      const redirectUri = parsed.searchParams.get('redirect_uri')!;
      const oauthState = parsed.searchParams.get('state')!;
      void fetch(`${redirectUri}?state=${encodeURIComponent(oauthState)}`).catch(() => undefined);
      return true;
    };
    const missingRes = await loginSSO({
      baseUrl: `http://127.0.0.1:${apiPort}`,
      tokenStore: tokens,
      log,
      preferredPort: 0,
    });
    assert.equal(missingRes.success, false);
    assert.match(missingRes.error ?? '', /No authorization credentials/);
  } finally {
    blocker.close();
    tokens.dispose();
  }
});

test('auth (regression #1): failed token exchange must not persist auth code as accessToken', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  mockApiHandler = () => ({ status: 500, body: 'server error' });
  const mockObj = (globalThis as unknown as { __vscodeMock: Record<string, Record<string, unknown>> }).__vscodeMock;
  const envMock = mockObj['env']! as { openExternal: (uri: vscodeTypes.Uri) => Promise<boolean> };
  envMock.openExternal = async (uri: vscodeTypes.Uri) => {
    const parsed = new URL(uri.toString());
    const redirectUri = parsed.searchParams.get('redirect_uri')!;
    const oauthState = parsed.searchParams.get('state')!;
    void fetch(`${redirectUri}?code=lkac_not_a_token&state=${encodeURIComponent(oauthState)}`).catch(() => undefined);
    return true;
  };
  const res = await loginSSO({ baseUrl: `http://127.0.0.1:${apiPort}`, tokenStore: tokens, preferredPort: 0 });
  assert.equal(res.success, false);
  assert.equal(tokens.current(), undefined);
  tokens.dispose();
});

test('analyzer: handles selection range, version mismatch drop, 429 warn latch, forget, and refreshState', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  await tokens.setToken('lkmcp_analyzer_edge_123');
  const consent = new ConsentGate(createMemoryMemento());
  state.infoQueue.push('Review my code');
  await consent.ensure(false);

  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });
  const client = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
    token: tokens.current(),
  });
  const analyzer = new Analyzer(client, consent, tokens, log);

  const uri = vscodeApi.Uri.file('/repo/src/edge.ts');
  const doc = createMockDoc(uri, 'line1\nline2\neval(x);\nline4', 'typescript', 1);

  // Selection range scan
  let sentStartLine = 0;
  mockApiHandler = (_u, body) => {
    sentStartLine = (JSON.parse(body) as { start_line: number }).start_line;
    return {
      body: JSON.stringify({
        success: true,
        findings: [{ line: 3, severity: 'medium', title: 'Eval', detail: 'd', confidence: 'high' }],
        summary: 'done',
      }),
    };
  };
  const range = new vscodeApi.Range(new vscodeApi.Position(2, 0), new vscodeApi.Position(2, 8));
  await analyzer.scan({ document: doc, range, explicit: true });
  assert.equal(sentStartLine, 3);
  assert.equal(analyzer.findingsFor(doc).length, 1);

  // Version mismatch mid-flight discards stale result
  mockApiHandler = () => {
    (doc as { version: number }).version = 2;
    return {
      body: JSON.stringify({
        success: true,
        findings: [{ line: 1, severity: 'critical', title: 'Stale', detail: 'd', confidence: 'high' }],
        summary: 'stale',
      }),
    };
  };
  await analyzer.scan({ document: doc, explicit: true });
  assert.equal(analyzer.findingsFor(doc)[0]?.finding.title, 'Eval');

  // 429 rate-limit latch
  mockApiHandler = () => ({
    status: 429,
    headers: { 'Retry-After': '10', 'X-RateLimit-Limit': '120' },
    body: '{}',
  });
  await analyzer.scan({ document: doc, explicit: false });
  await analyzer.scan({ document: doc, explicit: false });
  assert.equal(state.messages.filter((m) => m.level === 'warn').length, 1);

  // refreshState + forget + clearAll
  analyzer.refreshState(doc);
  analyzer.forget(doc);
  analyzer.clearAll();
  assert.equal(analyzer.getScannedFiles().length, 0);

  analyzer.dispose();
  tokens.dispose();
});

test('workspace: handles consent denial, server error counting, and cancellation mid-scan', async () => {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  await tokens.setToken('lkmcp_ws_edge_12345');
  const consent = new ConsentGate(createMemoryMemento());
  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });
  const client = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
    token: tokens.current(),
  });
  const analyzer = new Analyzer(client, consent, tokens, log);
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);

  // Consent denied
  state.infoQueue.push('Not now');
  assert.equal(await scanner.scanWorkspace(), null);

  // Grant consent
  state.infoQueue.push('Review my code');
  await consent.ensure(false);

  const f1 = vscodeApi.Uri.file('/repo/src/ok.ts');
  const f2 = vscodeApi.Uri.file('/repo/src/fail.ts');
  state.documents.set(f1.toString(), createMockDoc(f1, 'const a = 1;', 'typescript'));
  state.documents.set(f2.toString(), createMockDoc(f2, 'const b = 2;', 'typescript'));
  state.findFilesResult = [f1, f2];

  let idx = 0;
  mockApiHandler = () => {
    idx++;
    if (idx === 2) return { status: 500, body: 'err' };
    return { body: JSON.stringify({ success: true, findings: [], summary: 'clean' }) };
  };
  const errSummary = await scanner.scanWorkspace({ concurrency: 1 });
  assert.ok(errSummary);
  assert.equal(errSummary.filesScanned, 1);
  assert.equal(errSummary.errors, 1);

  // Cancellation mid-scan
  state.progressCancelNext = true;
  mockApiHandler = () => ({ body: JSON.stringify({ success: true, findings: [], summary: 'clean' }) });
  const cancelSummary = await scanner.scanWorkspace({ concurrency: 1 });
  assert.ok(cancelSummary);

  analyzer.dispose();
  tokens.dispose();
});

test('actions, diff, treeview: remaining branches (no-fix, vue/yaml comments, Keep Original, asset sort, account fallback)', async () => {
  const provider = new LoryCodeActionProvider();
  const range = new vscodeApi.Range(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 5));
  const noFixFinding = {
    line: 1,
    title: 'Hardcoded Secret',
    detail: 'Secret in source',
    severity: 'medium' as const,
    confidence: 'low' as const,
  };
  const diag = toDiagnostic(noFixFinding, range);

  const vueDoc = createMockDoc(vscodeApi.Uri.file('/repo/App.vue'), '<template/>', 'vue');
  const vueActions = provider.provideCodeActions(vueDoc, range, { diagnostics: [diag], only: undefined, triggerKind: 1 });
  assert.equal(vueActions.length, 3);
  assert.match((vueActions[2]!.edit as unknown as { ops: Array<{ newText: string }> }).ops[0]!.newText, /^<!-- lory-ignore/);

  const yamlDoc = createMockDoc(vscodeApi.Uri.file('/repo/cfg.yml'), 'key: val', 'yaml');
  const yamlActions = provider.provideCodeActions(yamlDoc, range, { diagnostics: [diag], only: undefined, triggerKind: 1 });
  assert.match((yamlActions[2]!.edit as unknown as { ops: Array<{ newText: string }> }).ops[0]!.newText, /^# lory-ignore/);

  // Diff Keep Original + no-fix toast
  const diffProv = new LoryDiffProvider();
  await previewFindingFix(vueDoc, noFixFinding, diffProv, mockTracker());
  state.infoQueue.push('Keep Original');
  await previewFindingFix(vueDoc, { ...noFixFinding, fix: 'safe' }, diffProv, mockTracker());
  assert.equal(state.appliedEdits.length, 0);
  diffProv.dispose();

  // TreeView asset sorting + account fallback labels
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  await tokens.setToken('lkmcp_no_account_info_token');
  const accountTree = new LoryAccountTreeProvider(tokens);
  const items = await accountTree.getChildren();
  // No invented account details (#15, #23): unknown is said plainly, plan falls back to Active.
  assert.equal(items[1]?.description, 'Unknown (run Lory: Refresh)');
  assert.equal(items[2]?.description, 'Unknown (run Lory: Refresh)');
  assert.equal(items[3]?.description, 'Active');
  accountTree.refresh();

  await tokens.setToken('lkmcp_with_plan_token_1234', { userEmail: 'a@b.com', tier: 'Enterprise' });
  const itemsWithPlan = await accountTree.getChildren();
  assert.equal(itemsWithPlan[3]?.description, 'Enterprise');

  const a1 = new AssetTreeItem(vscodeApi.Uri.file('/repo/clean.ts'), 0);
  const a2 = new AssetTreeItem(vscodeApi.Uri.file('/repo/vuln.ts'), 2);
  assert.equal(a1.description, 'Clean');
  assert.equal(a2.description, '2 finding(s)');
  const fItem = new FindingTreeItem(vscodeApi.Uri.file('/repo/vuln.ts'), { finding: noFixFinding, range });
  assert.equal(fItem.contextValue, 'loryFinding');

  tokens.dispose();
});

test('extension: handles editor events, config changes, tree-item commands, and SSO login command', async () => {
  const mem = createMemorySecrets();
  const globalState = createMemoryMemento();
  await globalState.update('lory.codeSharingConsent', true);
  await mem.secrets.store('lory.accessToken', 'lkmcp_ext_events_12345');

  const subscriptions: vscodeTypes.Disposable[] = [];
  const context = {
    subscriptions,
    secrets: mem.secrets,
    globalState,
    extension: { packageJSON: { version: '1.1.0' } },
  } as unknown as vscodeTypes.ExtensionContext;

  const uri = vscodeApi.Uri.file('/repo/src/main.ts');
  const doc = createMockDoc(uri, 'eval(userInput);\nconst x = 1;', 'typescript', 1);
  state.documents.set(uri.toString(), doc);
  state.activeTextEditor = {
    document: doc,
    selection: new vscodeApi.Selection(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 10)),
  };

  mockApiHandler = () => ({
    body: JSON.stringify({
      success: true,
      findings: [{ line: 1, severity: 'high', title: 'Eval', detail: 'd', confidence: 'high', fix: 'safe()' }],
      summary: '1 issue',
    }),
  });

  // Never let the suite reach the real platform.
  state.configValues['baseUrl'] = `http://127.0.0.1:${apiPort}`;
  await activate(context);

  // Run active-editor scanFile, scanSelection, clearFile
  await vscodeApi.commands.executeCommand('lory.scanFile');
  await vscodeApi.commands.executeCommand('lory.scanSelection');

  // Fire editor/workspace lifecycle events
  const evts = state.events as {
    didChangeTextDocument: { fire: (e: unknown) => void };
    didSaveTextDocument: { fire: (e: unknown) => void };
    didCloseTextDocument: { fire: (e: unknown) => void };
    didChangeActiveTextEditor: { fire: (e: unknown) => void };
    didChangeConfiguration: { fire: (e: unknown) => void };
  };
  evts.didChangeTextDocument.fire({ document: doc, contentChanges: [] });
  evts.didChangeTextDocument.fire({
    document: doc,
    contentChanges: [{ range: new vscodeApi.Range(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 0)), text: 'x' }],
  });
  evts.didSaveTextDocument.fire(doc);
  evts.didChangeActiveTextEditor.fire(state.activeTextEditor);
  evts.didChangeConfiguration.fire({ affectsConfiguration: (s: string) => s === 'editor' });
  evts.didChangeConfiguration.fire({ affectsConfiguration: (s: string) => s === 'lory' });

  // Tree-item context commands
  const range = new vscodeApi.Range(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 15));
  const finding = { line: 1, severity: 'high' as const, title: 'Eval', detail: 'd', confidence: 'high' as const, fix: 'safe()' };
  const treeItem = new FindingTreeItem(uri, { finding, range });
  const assetItem = new AssetTreeItem(uri, 1);

  state.infoQueue.push('Keep Original');
  await vscodeApi.commands.executeCommand('lory.previewFix', treeItem);
  await vscodeApi.commands.executeCommand('lory.applyFindingFix', treeItem);
  state.inputQueue.push('False alarm');
  await vscodeApi.commands.executeCommand('lory.reportFalsePositive', treeItem);
  await vscodeApi.commands.executeCommand('lory.explainFinding', treeItem);
  await vscodeApi.commands.executeCommand('lory.scanAsset', assetItem);
  await vscodeApi.commands.executeCommand('lory.clearFile');

  evts.didCloseTextDocument.fire(doc);

  for (const d of subscriptions) d.dispose();
  deactivate();
});

test('client & sse & policy: additional protocol and parser edge cases', async () => {
  // SSE indexOfSeparator picks earlier separator when both LF and CRLF exist
  const { indexOfSeparator } = await import('./sse.ts');
  assert.equal(indexOfSeparator('a\n\nb\r\n\r\nc'), 1);
  assert.equal(indexOfSeparator('a\r\n\r\nb\n\nc'), 1);
  assert.equal(indexOfSeparator('no separator'), -1);

  // Policy leading+trailing slash and bare file
  const { parseLoryIgnore } = await import('./policy.ts');
  assert.deepEqual(parseLoryIgnore('/dist/\nsecret.txt\n'), ['dist/**', '**/secret.txt', '**/secret.txt/**']);

  // Client HTTP 404 protocol error & JSON success:false without error field
  mockApiHandler = () => ({ status: 404, body: 'Not found' });
  const c = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
    token: 'lkmcp_12345678',
  });
  await assert.rejects(
    () => c.review({ code: 'x = 1' }, new AbortController().signal),
    (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'protocol'
  );

  mockApiHandler = () => ({ status: 200, body: JSON.stringify({ success: false }) });
  await assert.rejects(
    () => c.review({ code: 'x = 1' }, new AbortController().signal),
    (err: unknown) => err instanceof Error && err.message.includes('rejected the request')
  );

  // JSON null body -> protocol error
  mockApiHandler = () => ({ status: 200, body: 'null' });
  await assert.rejects(
    () => c.review({ code: 'x = 1' }, new AbortController().signal),
    (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'protocol'
  );

  // SSE stream with done meta and mid-stream caller abort
  mockApiHandler = () => ({
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
    body: 'event: done\ndata: {"summary":"ok","meta":{"start_line":1,"end_line":1,"model":"m","tier":"token"}}\n\n',
  });
  const sseRes = await c.review({ code: 'x = 1', stream: true }, new AbortController().signal, () => undefined);
  assert.equal(sseRes.meta?.tier, 'token');
});

test('remaining branch coverage: severities, actions languages, analyzer/workspace edge paths, extension commands', async () => {
  // 1. All 5 severities in TreeView + multi-file asset sorting + refresh
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  await tokens.setToken('lkmcp_cov_token_12345');
  const consent = new ConsentGate(createMemoryMemento());
  state.infoQueue.push('Review my code');
  await consent.ensure(false);

  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });
  const client = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
    token: tokens.current(),
  });
  const analyzer = new Analyzer(client, consent, tokens, log);
  const findingsTree = new LoryFindingsTreeProvider(analyzer);
  const assetsTree = new LoryAssetsTreeProvider(analyzer);

  const u1 = vscodeApi.Uri.file('/repo/src/z_clean.ts');
  const u2 = vscodeApi.Uri.file('/repo/src/a_multi.ts');
  const d1 = createMockDoc(u1, 'const ok = 1;', 'typescript');
  const d2 = createMockDoc(u2, 'a()\nb()\nc()\nd()\ne()', 'typescript');
  const cfg = readConfig(u2);

  analyzer.applyWorkspaceScanResult(d1, [], cfg);
  analyzer.applyWorkspaceScanResult(
    d2,
    [
      { line: 1, severity: 'critical', title: 'C', detail: 'd', confidence: 'high' },
      { line: 2, severity: 'high', title: 'H', detail: 'd', confidence: 'high' },
      { line: 3, severity: 'medium', title: 'M', detail: 'd', confidence: 'high' },
      { line: 4, severity: 'low', title: 'L', detail: 'd', confidence: 'high' },
      { line: 5, severity: 'info', title: 'I', detail: 'd', confidence: 'high' },
      { line: 99, severity: 'high', title: 'Unanchorable', detail: 'd', confidence: 'high' },
    ],
    cfg
  );
  // Set minimumSeverity to info so info finding renders too
  const infoCfg = { ...cfg, minimumSeverity: 'info' as const };
  analyzer.applyWorkspaceScanResult(d2, [
    { line: 1, severity: 'critical', title: 'C', detail: 'd', confidence: 'high' },
    { line: 2, severity: 'high', title: 'H', detail: 'd', confidence: 'high' },
    { line: 3, severity: 'medium', title: 'M', detail: 'd', confidence: 'high' },
    { line: 4, severity: 'low', title: 'L', detail: 'd', confidence: 'high' },
    { line: 5, severity: 'info', title: 'I', detail: 'd', confidence: 'high' },
    { line: 99, severity: 'high', title: 'Unanchorable', detail: 'd', confidence: 'high' },
  ], infoCfg);

  const groups = await findingsTree.getChildren();
  assert.equal(groups.length, 5);
  for (const g of groups) {
    assert.ok(findingsTree.getTreeItem(g));
    const kids = await findingsTree.getChildren(g as InstanceType<typeof SeverityGroupItem>);
    assert.equal(kids.length, 1);
  }
  const assets = await assetsTree.getChildren();
  assert.equal(assets.length, 2);
  assert.equal((assets[0] as InstanceType<typeof AssetTreeItem>).filename, 'a_multi.ts');
  assert.ok(assetsTree.getTreeItem(assets[0]!));

  // 2. Analyzer explicit blocker + empty selection + refreshState without doc
  const mdDoc = createMockDoc(vscodeApi.Uri.file('/repo/README.md'), '# hi', 'markdown');
  await analyzer.scan({ document: mdDoc, explicit: true });
  await analyzer.scan({
    document: d1,
    range: new vscodeApi.Range(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 0)),
    explicit: true,
  });
  analyzer.refreshState(undefined);

  // 3. Actions: diagnostic without lory payload + ruby/powershell/go comments
  const cap = new LoryCodeActionProvider();
  const r0 = new vscodeApi.Range(new vscodeApi.Position(0, 0), new vscodeApi.Position(0, 1));
  const plainLoryDiag = new vscodeApi.Diagnostic(r0, 'missing payload', 0);
  plainLoryDiag.source = DIAGNOSTIC_SOURCE;
  assert.equal(cap.provideCodeActions(d1, r0, { diagnostics: [plainLoryDiag], only: undefined, triggerKind: 1 }).length, 0);

  const diag = toDiagnostic({ line: 1, severity: 'low', title: 'T', detail: '', confidence: 'high' }, r0);
  for (const [lang, expectedPrefix] of [
    ['ruby', '# '],
    ['shellscript', '# '],
    ['dockerfile', '# '],
    ['terraform', '# '],
    ['powershell', '# '],
    ['go', '// '],
  ] as const) {
    const lDoc = createMockDoc(vscodeApi.Uri.file(`/repo/f.${lang}`), 'x', lang);
    const acts = cap.provideCodeActions(lDoc, r0, { diagnostics: [diag], only: undefined, triggerKind: 1 });
    assert.match((acts[2]!.edit as unknown as { ops: Array<{ newText: string }> }).ops[0]!.newText, new RegExp(`^${expectedPrefix}lory-ignore`));
  }

  // 4. Diff unanchorable line + reportFalsePositive without cwe
  const diffProv = new LoryDiffProvider();
  await previewFindingFix(d1, { line: 99, severity: 'high', title: 'Bad', detail: '', confidence: 'high', fix: 'x' }, diffProv, mockTracker());
  state.inputQueue.push('');
  await reportFalsePositive(d1, { line: 1, severity: 'low', title: 'NoCWE', detail: '', confidence: 'high' }, mockTracker());
  diffProv.dispose();

  // 5. WorkspaceScanner clean scan, binary openTextDocument throw, and Set Access Token prompt
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);
  const binUri = vscodeApi.Uri.file('/repo/image.png');
  state.findFilesResult = [u1, binUri];
  state.documents.set(u1.toString(), d1);
  // binUri has a binary extension: skipped before opening, not a review failure (#5).
  mockApiHandler = () => ({ body: JSON.stringify({ success: true, findings: [], summary: 'clean' }) });
  const cleanSummary = await scanner.scanWorkspace();
  assert.equal(cleanSummary?.filesScanned, 1);
  assert.equal(cleanSummary?.errors, 0);
  assert.equal(cleanSummary?.totalFiles, 1);

  await tokens.clear();
  state.infoQueue.push('Set Access Token');
  state.inputQueue.push(undefined);
  assert.equal(await scanner.scanWorkspace(), null);

  // 6. Extension commands with (doc, finding) args + no-editor guards + login command
  const subs: vscodeTypes.Disposable[] = [];
  await activate({
    subscriptions: subs,
    secrets: mem.secrets,
    globalState: createMemoryMemento(),
    extension: { packageJSON: {} },
  } as unknown as vscodeTypes.ExtensionContext);

  state.activeTextEditor = undefined;
  await vscodeApi.commands.executeCommand('lory.scanFile');
  await vscodeApi.commands.executeCommand('lory.scanSelection');
  await vscodeApi.commands.executeCommand('lory.clearFile');

  const fWithFix = { line: 1, severity: 'high' as const, title: 'F', detail: 'd', confidence: 'high' as const, fix: 'ok' };
  state.infoQueue.push('Keep Original');
  await vscodeApi.commands.executeCommand('lory.previewFix', d1, fWithFix);
  await vscodeApi.commands.executeCommand('lory.applyFindingFix', d1, fWithFix);
  state.inputQueue.push('note');
  await vscodeApi.commands.executeCommand('lory.reportFalsePositive', d1, fWithFix);

  // Trigger lory.login failure via cancellation
  state.progressCancelNext = true;
  await vscodeApi.commands.executeCommand('lory.login');

  for (const s of subs) s.dispose();
  deactivate();
  analyzer.dispose();
  tokens.dispose();
});

// ── 2026-12-03 QA issues: regression tests (#13) ────────────────────────────
// Issue numbers refer to Lorikeet-Security/vs-code. Pure-module coverage for
// the same issues lives in qa-fixes.test.ts.

async function readyAnalyzer() {
  const mem = createMemorySecrets();
  const tokens = new TokenStore(mem.secrets);
  await tokens.initialise();
  await tokens.setToken('lkmcp_regression_token_1');
  const consent = new ConsentGate(createMemoryMemento());
  state.infoQueue.push('Review my code');
  await consent.ensure(false);
  const log = vscodeApi.window.createOutputChannel('Lory', { log: true });
  const client = new LoryClient({
    baseUrl: `http://127.0.0.1:${apiPort}`,
    timeoutMs: 5000,
    userAgent: 'lory-test',
    token: tokens.current(),
  });
  const analyzer = new Analyzer(client, consent, tokens, log);
  return { tokens, consent, client, analyzer, log: log as unknown as vscodeTypes.LogOutputChannel };
}

const evalFinding = {
  line: 2,
  title: 'Eval of user input',
  detail: 'd',
  severity: 'high',
  confidence: 'high',
  fix: 'safe(x);',
};

function changeEvent(document: vscodeTypes.TextDocument, line: number, text: string, endLine = line) {
  return {
    document,
    reason: undefined,
    contentChanges: [
      {
        range: new vscodeApi.Range(new vscodeApi.Position(line, 0), new vscodeApi.Position(endLine, 0)),
        rangeOffset: 0,
        rangeLength: 0,
        text,
      },
    ],
  } as unknown as vscodeTypes.TextDocumentChangeEvent;
}

test('#4 closing a file keeps its findings; closing an untitled buffer drops them', async () => {
  const { analyzer, tokens } = await readyAnalyzer();
  mockApiHandler = () => ({ body: JSON.stringify({ success: true, findings: [evalFinding], summary: '' }) });
  const uri = vscodeApi.Uri.file('/repo/src/closed.ts');
  const doc = createMockDoc(uri, 'const a = 1;\neval(x);\n');
  await analyzer.scan({ document: doc, explicit: true });
  assert.equal(analyzer.findingsFor(doc).length, 1);

  analyzer.forget(doc);
  assert.equal(analyzer.getAllFindings().get(uri.toString())?.length, 1);
  assert.ok(analyzer.getScannedFiles().includes(uri.toString()));

  const untitled = createMockDoc(vscodeApi.Uri.from({ scheme: 'untitled', path: '/Untitled-1' }), 'x;\neval(x);\n');
  await analyzer.scan({ document: untitled, explicit: true });
  assert.equal(analyzer.findingsFor(untitled).length, 1);
  analyzer.forget(untitled);
  assert.equal(analyzer.findingsFor(untitled).length, 0);

  analyzer.dispose();
  tokens.dispose();
});

test('#6 findings follow edits, and a fix refuses to land on changed code', async () => {
  const { analyzer, tokens } = await readyAnalyzer();
  mockApiHandler = () => ({ body: JSON.stringify({ success: true, findings: [{ ...evalFinding }], summary: '' }) });
  const uri = vscodeApi.Uri.file('/repo/src/moved.ts');
  const doc = createMockDoc(uri, 'const a = 1;\neval(x);\n');
  await analyzer.scan({ document: doc, explicit: true });
  const finding = analyzer.findingsFor(doc)[0]!.finding;

  // Two lines inserted above: the finding moves from line 2 to line 4.
  const moved = createMockDoc(uri, '// one\n// two\nconst a = 1;\neval(x);\n', 'typescript', 2);
  analyzer.onDocumentChanged(changeEvent(moved, 0, '// one\n// two\n'));
  assert.equal(finding.line, 4);
  assert.deepEqual(analyzer.locate(moved, finding), { startLine: 3, endLine: 3 });
  assert.equal(analyzer.findingsFor(moved)[0]?.range.start.line, 3);

  // The reviewed line itself was edited: no location, so no fix.
  const edited = createMockDoc(uri, '// one\n// two\nconst a = 1;\neval(y);\n', 'typescript', 3);
  assert.equal(analyzer.locate(edited, finding), null);

  analyzer.dispose();
  tokens.dispose();
});

test('#11 an inserted lory-ignore takes effect immediately, even in manual mode', async () => {
  const { analyzer, tokens } = await readyAnalyzer();
  state.configValues['scanOn'] = 'manual';
  mockApiHandler = () => ({ body: JSON.stringify({ success: true, findings: [{ ...evalFinding }], summary: '' }) });
  const uri = vscodeApi.Uri.file('/repo/src/ignored.ts');
  const doc = createMockDoc(uri, 'const a = 1;\neval(x);\n');
  await analyzer.scan({ document: doc, explicit: true });
  assert.equal(analyzer.findingsFor(doc).length, 1);

  const suppressed = createMockDoc(uri, 'const a = 1;\n// lory-ignore Eval of user input\neval(x);\n', 'typescript', 2);
  analyzer.onDocumentChanged(changeEvent(suppressed, 1, '// lory-ignore Eval of user input\n'));
  assert.equal(analyzer.findingsFor(suppressed).length, 0);
  assert.equal(state.diagnosticCollections[0]?.get(uri)?.length, 0);

  // The quick fix applies through the verifying command, never via the Output panel.
  const provider = new LoryCodeActionProvider();
  const diag = toDiagnostic(evalFinding as never, new vscodeApi.Range(1, 0, 1, 8));
  const actions = provider.provideCodeActions(doc, diag.range, { diagnostics: [diag], only: undefined, triggerKind: 1 });
  assert.equal(actions[0]?.command?.command, 'lory.applyFindingFix');
  assert.ok(!actions.some((a) => a.command?.command === 'lory.showOutput'));

  analyzer.dispose();
  tokens.dispose();
});

test('#10 the status bar reports consent and trust, not a stale idle', async () => {
  const { analyzer, tokens, consent } = await readyAnalyzer();
  const states: string[] = [];
  analyzer.onStateChange((s) => states.push(s.status));
  const doc = createMockDoc(vscodeApi.Uri.file('/repo/src/s.ts'), 'x;');

  await consent.reset();
  analyzer.refreshState(doc);
  assert.equal(states.at(-1), 'needs-consent');

  state.infoQueue.push('Review my code');
  await consent.ensure(false);
  state.isTrusted = false;
  analyzer.refreshState(doc);
  assert.equal(states.at(-1), 'untrusted');

  state.isTrusted = true;
  analyzer.refreshState(doc);
  assert.equal(states.at(-1), 'idle');

  analyzer.dispose();
  tokens.dispose();
});

test('#8 files over 64 KB are blocked locally, and a small selection of them is not', () => {
  const longLine = 'x'.repeat(70 * 1024);
  const doc = createMockDoc(vscodeApi.Uri.file('/repo/src/big.ts'), `${longLine}\nconst ok = 1;`);
  assert.match(scanBlocker(doc, readConfig(doc.uri)) ?? '', /64 KB/);
  const selection = new vscodeApi.Range(new vscodeApi.Position(1, 0), new vscodeApi.Position(1, 13));
  assert.equal(scanBlocker(doc, readConfig(doc.uri), selection), null);
});

test('#9 policy file edits are announced and scoped to their own folder', async () => {
  state.workspaceFolders = [
    { uri: vscodeApi.Uri.file('/a'), name: 'a', index: 0 },
    { uri: vscodeApi.Uri.file('/b'), name: 'b', index: 1 },
  ];
  state.fsFiles.set(vscodeApi.Uri.file('/a/.loryignore').toString(), new TextEncoder().encode('gen/\n'));
  const store = new PolicyStore();
  const sub = await store.initialise();
  let fired = 0;
  store.onDidChangePolicy(() => fired++);

  assert.deepEqual(store.getIgnorePatterns(vscodeApi.Uri.file('/a/x.ts')), ['**/gen/**']);
  assert.deepEqual(store.getIgnorePatterns(vscodeApi.Uri.file('/b/x.ts')), []);
  // Unscoped in a multi-root workspace: no folder's patterns leak in.
  assert.deepEqual(store.getIgnorePatterns(undefined), []);

  state.fsFiles.set(vscodeApi.Uri.file('/b/.loryignore').toString(), new TextEncoder().encode('tmp/\n'));
  state.watchers[0]?.fireCreate(vscodeApi.Uri.file('/b/.loryignore'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fired, 1);
  assert.deepEqual(store.getIgnorePatterns(vscodeApi.Uri.file('/b/x.ts')), ['**/tmp/**']);

  sub.dispose();
  store.dispose();
});

test('#18 a lory-ignore-file marker past line 20 does not silence the next line', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line${i + 1};`);
  lines[24] = '// lory-ignore-file';
  const doc = createMockDoc(vscodeApi.Uri.file('/repo/m.ts'), lines.join('\n'));
  const f = { line: 26, title: 't', detail: '', severity: 'low' as const, confidence: 'high' as const };
  assert.equal(isSuppressed(doc, f), false);
  lines[24] = '// lory-ignore-next-line';
  assert.equal(isSuppressed(createMockDoc(vscodeApi.Uri.file('/repo/m.ts'), lines.join('\n')), f), true);
});

function scanFixture(names: string[]) {
  const uris = names.map((n) => vscodeApi.Uri.file(`/repo/src/${n}`));
  for (const u of uris) {
    state.documents.set(u.toString(), createMockDoc(u, 'const a = 1;\neval(x);\n'));
  }
  state.findFilesResult = uris;
  return uris;
}

test('#5 a rejected token stops the batch instead of hammering the server', async () => {
  const { analyzer, tokens, consent, client, log } = await readyAnalyzer();
  scanFixture(['a.ts', 'b.ts', 'c.ts']);
  let requests = 0;
  mockApiHandler = () => {
    requests++;
    return { status: 401, body: '{"success":false}' };
  };
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);
  const summary = await scanner.scanWorkspace({ concurrency: 1 });
  assert.equal(requests, 1);
  assert.equal(summary?.filesScanned, 0);
  assert.ok(state.messages.some((m) => /access token was rejected/.test(m.msg)));
  assert.ok(!state.messages.some((m) => /clean/i.test(m.msg)));

  analyzer.dispose();
  tokens.dispose();
});

test('#5 a failed file is reported and shown as failed, never Clean; findings are counted after filters', async () => {
  const { analyzer, tokens, consent, client, log } = await readyAnalyzer();
  const [ok, bad] = scanFixture(['ok.ts', 'bad.ts']);
  state.configValues['minimumSeverity'] = 'high';
  mockApiHandler = (_url, body) =>
    body.includes('"filename":"bad.ts"')
      ? { status: 500, body: 'boom' }
      : {
          body: JSON.stringify({
            success: true,
            findings: [evalFinding, { ...evalFinding, line: 1, title: 'Low one', severity: 'low' }],
            summary: '',
          }),
        };
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);
  const summary = await scanner.scanWorkspace({ concurrency: 1 });
  assert.equal(summary?.filesScanned, 1);
  assert.equal(summary?.errors, 1);
  // The low finding is below minimumSeverity, so it is not counted.
  assert.equal(summary?.totalFindings, 1);
  assert.ok(analyzer.getFailedFiles().has(bad!.toString()));

  const assets = new LoryAssetsTreeProvider(analyzer);
  const items = (await assets.getChildren()) as InstanceType<typeof AssetTreeItem>[];
  const badItem = items.find((i) => i.uri.toString() === bad!.toString());
  const okItem = items.find((i) => i.uri.toString() === ok!.toString());
  assert.equal(badItem?.description, 'Scan failed');
  assert.equal(okItem?.description, '1 finding(s)');
  assert.ok(state.messages.some((m) => m.level === 'warn' && /1 file could not be reviewed/.test(m.msg)));
  assets.dispose();

  analyzer.dispose();
  tokens.dispose();
});

test('#17 batch scans: untrusted workspaces ask first; changed files come from Git; folders recurse', async () => {
  const { analyzer, tokens, consent, client, log } = await readyAnalyzer();
  const [a, b] = scanFixture(['a.ts', 'b.ts']);
  let requests = 0;
  mockApiHandler = () => {
    requests++;
    return { body: JSON.stringify({ success: true, findings: [], summary: '' }) };
  };
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);

  state.isTrusted = false;
  state.warnQueue.push(undefined);
  assert.equal(await scanner.scanWorkspace(), null);
  assert.equal(requests, 0);
  state.isTrusted = true;

  state.gitChanges = [b!];
  const changed = await scanner.scanChanged({ concurrency: 1 });
  assert.equal(changed?.filesScanned, 1);
  assert.equal(requests, 1);

  state.dirs.add(vscodeApi.Uri.file('/repo/src').toString());
  const folder = await scanner.scanResources([vscodeApi.Uri.file('/repo/src')], { concurrency: 1 });
  assert.equal(folder?.filesScanned, 2);
  assert.ok(analyzer.getScannedFiles().includes(a!.toString()));

  analyzer.dispose();
  tokens.dispose();
});

test('#9 #14 #16 extension wiring: manifest commands, code actions for every file, badge, explain actions', async () => {
  const pkg = JSON.parse(readFileSync(`${process.cwd()}/package.json`, 'utf8')) as {
    contributes: { commands: Array<{ command: string }> };
  };
  const mem = createMemorySecrets();
  const subscriptions: vscodeTypes.Disposable[] = [];
  const context = {
    subscriptions,
    secrets: mem.secrets,
    globalState: createMemoryMemento(),
    extension: { packageJSON: { version: '1.2.0' } },
  } as unknown as vscodeTypes.ExtensionContext;
  await mem.secrets.store('lory.accessToken', 'lkmcp_wiring_token_123');
  // Never let the suite reach the real platform.
  state.configValues['baseUrl'] = `http://127.0.0.1:${apiPort}`;
  await activate(context);

  // Every contributed command has a handler.
  for (const { command } of pkg.contributes.commands) {
    assert.ok(state.commands.has(command), `${command} is contributed but not registered`);
  }

  // #9: quick fixes are offered for any file, not just the startup languages.
  const selector = state.codeActionRegistrations[0]?.selector;
  assert.deepEqual(selector, [{ scheme: 'file' }, { scheme: 'untitled' }]);

  // #14: the findings view carries a live badge.
  mockApiHandler = () => ({ body: JSON.stringify({ success: true, findings: [{ ...evalFinding }], summary: '' }) });
  const uri = vscodeApi.Uri.file('/repo/src/badge.ts');
  const doc = createMockDoc(uri, 'const a = 1;\neval(x);\n');
  state.documents.set(uri.toString(), doc);
  state.activeTextEditor = { document: doc, selection: new vscodeApi.Selection(0, 0, 0, 0) };
  state.infoQueue.push('Review my code');
  await vscodeApi.commands.executeCommand('lory.scanFile');
  assert.equal(state.treeViews.get('lory.findingsView')?.badge?.value, 1);

  // #16: Explain opens one panel; its buttons act on the stored finding only.
  const findingsTree = state.treeProviders.get('lory.findingsView')!;
  const groups = (await findingsTree.getChildren()) as unknown[];
  const items = (await findingsTree.getChildren(groups[0])) as unknown[];
  await vscodeApi.commands.executeCommand('lory.explainFinding', items[0]);
  const panel = state.webviewPanels[0]!;
  assert.match(panel.webview.html, /Eval of user input/);
  const before = state.appliedEdits.length;
  panel.webview.fire({ action: 'runCommand', command: 'workbench.action.terminal.new' });
  panel.webview.fire('apply');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.appliedEdits.length, before);
  panel.webview.fire({ action: 'ignore' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.appliedEdits.length, before + 1);
  assert.equal(state.treeViews.get('lory.findingsView')?.badge, undefined);

  // #18: palette-only commands answer politely when invoked with no target.
  await vscodeApi.commands.executeCommand('lory.applyFindingFix');
  await vscodeApi.commands.executeCommand('lory.scanAsset');
  assert.ok(state.messages.some((m) => /Pick a finding/.test(m.msg)));

  for (const d of subscriptions) {
    d.dispose();
  }
});

test('#15 a manually entered token is checked with the server before it is saved', async () => {
  const mem = createMemorySecrets();
  const store = new TokenStore(mem.secrets);
  await store.initialise();
  let verdict: 'ok' | 'rejected' = 'rejected';
  store.setServices({
    refresh: async () => ({ ok: false, permanent: true, message: 'n/a' }),
    userInfo: async () =>
      verdict === 'ok'
        ? { ok: true, info: { userEmail: 'dev@example.test', companyName: 'Example Co' } }
        : { ok: false, status: 401, message: 'invalid_token' },
  });

  state.inputQueue.push('lkmcp_rejected_token_1');
  state.errorQueue.push(undefined);
  assert.equal(await store.prompt(), false);
  assert.equal(store.current(), undefined);

  verdict = 'ok';
  state.inputQueue.push('lkmcp_accepted_token_1');
  assert.equal(await store.prompt(), true);
  assert.equal(store.getAccountInfo()?.userEmail, 'dev@example.test');
  assert.equal(store.getAccountInfo()?.companyName, 'Example Co');
  store.dispose();
});
