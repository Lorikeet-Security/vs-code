import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { register } from 'node:module';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { LoryClient, LoryError } from './client.ts';
import { isPathExcluded, matchGlob } from './glob.ts';
import { exchangeOAuthCode, renderAuthHtml } from './pkce.ts';
import { parseLorikeetJson, parseLoryIgnore } from './policy.ts';
import { readSSE, type SSEEvent } from './sse.ts';

// ── Minimal VS Code mock for Analyzer / WorkspaceScanner regression tests ───

const mockVscodeSource = `
export class Disposable {
  constructor(fn) { this._fn = fn; }
  dispose() { if (this._fn) { const f = this._fn; this._fn = null; f(); } }
}
export class EventEmitter {
  constructor() { this._listeners = new Set(); }
  get event() {
    return (fn) => {
      this._listeners.add(fn);
      return new Disposable(() => this._listeners.delete(fn));
    };
  }
  fire(v) { for (const fn of [...this._listeners]) fn(v); }
  dispose() { this._listeners.clear(); }
}
export class Position {
  constructor(line, character) { this.line = line; this.character = character; }
}
export class Range {
  constructor(start, end) { this.start = start; this.end = end; }
}
export class Uri {
  constructor(scheme, path) { this.scheme = scheme; this.path = path; this.fsPath = path; }
  toString() { return this.scheme + '://' + this.path; }
  static file(p) { return new Uri('file', p.startsWith('/') ? p : '/' + p); }
  static parse(v) { const u = new URL(v); return new Uri(u.protocol.replace(/:$/, ''), u.pathname); }
}
export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };
export class Diagnostic {
  constructor(range, message, severity = 0) { this.range = range; this.message = message; this.severity = severity; }
}
export const ProgressLocation = { Notification: 15 };
export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
const state = (globalThis.__loryRegressionVscodeState = {
  exclude: ['**/node_modules/**', '**/vendor/**', '**/dist/**', '**/build/**', '**/out/**', '**/.git/**'],
  ignorePatterns: [],
  findFilesResult: [],
  lastFindFilesExclude: undefined,
  documents: new Map(),
  warnings: [],
});
export const languages = {
  createDiagnosticCollection: () => ({
    set: () => {},
    delete: () => {},
    clear: () => {},
    dispose: () => {},
  }),
};
export const window = {
  activeTextEditor: undefined,
  showInformationMessage: async () => undefined,
  showWarningMessage: async (msg) => { state.warnings.push(msg); return undefined; },
  showErrorMessage: async () => undefined,
  withProgress: async (_opts, task) => task(
    { report: () => {} },
    { isCancellationRequested: false, onCancellationRequested: () => new Disposable(() => {}) }
  ),
};
export const workspace = {
  isTrusted: true,
  textDocuments: [],
  asRelativePath: (uri) => uri.path.replace(/^\\/repo\\//, ''),
  getConfiguration: () => ({
    get: (key, def) => {
      if (key === 'enable') return true;
      if (key === 'languages') return ['typescript', 'javascript'];
      if (key === 'exclude') return state.exclude;
      if (key === 'minimumSeverity') return 'low';
      if (key === 'minimumConfidence') return 'low';
      if (key === 'stream') return false;
      if (key === 'maxFileLines') return 1500;
      if (key === 'timeoutMs') return 5000;
      if (key === 'baseUrl') return 'https://lorikeetsecurity.com';
      return def;
    },
  }),
  findFiles: async (_inc, exc) => {
    state.lastFindFilesExclude = exc;
    return state.findFilesResult;
  },
  fs: { stat: async () => ({ type: 1, size: 100 }) },
  openTextDocument: async (uri) => {
    const doc = state.documents.get(uri.toString());
    if (!doc) throw new Error('missing doc: ' + uri.toString());
    return doc;
  },
};
export const env = { openExternal: async () => true, clipboard: { writeText: async () => {} } };
export const commands = { executeCommand: async () => undefined };
`;

const projectPkgUrl = pathToFileURL(process.cwd() + '/package.json').href;
const regressionLoaderCode = `
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(${JSON.stringify(projectPkgUrl)});
const ts = require('typescript');
const mockSrc = ${JSON.stringify(mockVscodeSource)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { shortCircuit: true, url: 'vscode:regression-mock' };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === 'vscode:regression-mock') {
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

register(
  'data:text/javascript,' + encodeURIComponent(regressionLoaderCode),
  projectPkgUrl
);

// ── SSE stream reader (readSSE) ─────────────────────────────────────────────

function streamFromChunks(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(typeof c === 'string' ? encoder.encode(c) : c);
      }
      controller.close();
    },
  });
}

test('readSSE parses events split across arbitrary chunk boundaries', async () => {
  const stream = streamFromChunks([
    'event: fin',
    'ding\ndata: {"line":1',
    '0,"title":"XSS"}\n',
    '\n: keep-alive\n\nevent: done\r\ndata: {"summary":"ok"}\r\n\r\n',
  ]);

  const events: SSEEvent[] = [];
  for await (const ev of readSSE(stream, new AbortController().signal)) {
    events.push(ev);
  }

  assert.equal(events.length, 2);
  assert.equal(events[0]?.name, 'finding');
  assert.deepEqual(events[0]?.data, { line: 10, title: 'XSS' });
  assert.equal(events[1]?.name, 'done');
  assert.deepEqual(events[1]?.data, { summary: 'ok' });
});

test('readSSE yields a trailing event when stream closes without a blank line', async () => {
  const stream = streamFromChunks(['event: error\ndata: {"error":"truncated"}']);

  const events: SSEEvent[] = [];
  for await (const ev of readSSE(stream, new AbortController().signal)) {
    events.push(ev);
  }

  assert.equal(events.length, 1);
  assert.equal(events[0]?.name, 'error');
  assert.deepEqual(events[0]?.data, { error: 'truncated' });
});

test('readSSE stops cleanly when AbortSignal is aborted', async () => {
  const controller = new AbortController();
  let reads = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      reads++;
      if (reads === 1) {
        ctrl.enqueue(new TextEncoder().encode('event: finding\ndata: {"line":1}\n\n'));
      } else {
        controller.abort();
      }
    },
  });

  const events: SSEEvent[] = [];
  for await (const ev of readSSE(stream, controller.signal)) {
    events.push(ev);
  }

  assert.equal(events.length, 1);
  assert.equal(events[0]?.name, 'finding');
});

// ── PKCE / OAuth token exchange ─────────────────────────────────────────────

type OAuthHandler = (body: string) => { status?: number; body: string };
let oauthHandler: OAuthHandler = () => ({ body: '{}' });

const oauthServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const out = oauthHandler(Buffer.concat(chunks).toString());
    res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(out.body);
  });
});

const oauthListening = new Promise<number>((resolve) => {
  oauthServer.listen(0, '127.0.0.1', () => {
    resolve((oauthServer.address() as { port: number }).port);
  });
});

after(() => oauthServer.close());

test('exchangeOAuthCode exchanges authorization code and extracts profile metadata', async () => {
  const port = await oauthListening;
  let capturedBody = '';
  oauthHandler = (body) => {
    capturedBody = body;
    return {
      body: JSON.stringify({
        access_token: 'lkmcp_exchanged_token_123',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'lkrt_refresh_123',
        user_email: 'dev@example.com',
        company_name: 'Example Corp',
        company_id: 'comp_123',
      }),
    };
  };

  const errors: string[] = [];
  const res = await exchangeOAuthCode(
    `http://127.0.0.1:${port}/`,
    'lkac_test_code',
    'http://127.0.0.1:54321/callback',
    'verifier_abc',
    (msg) => errors.push(msg)
  );

  assert.equal(errors.length, 0);
  assert.equal(res?.accessToken, 'lkmcp_exchanged_token_123');
  assert.equal(res?.userEmail, 'dev@example.com');
  assert.equal(res?.companyName, 'Example Corp');
  assert.equal(res?.companyId, 'comp_123');

  const params = new URLSearchParams(capturedBody);
  assert.equal(params.get('grant_type'), 'authorization_code');
  assert.equal(params.get('code'), 'lkac_test_code');
  assert.equal(params.get('code_verifier'), 'verifier_abc');
  assert.equal(params.get('redirect_uri'), 'http://127.0.0.1:54321/callback');
});

test('exchangeOAuthCode returns null and logs on HTTP error or missing access_token', async () => {
  const port = await oauthListening;
  const errors: string[] = [];

  oauthHandler = () => ({ status: 400, body: '{"error":"invalid_grant"}' });
  const badStatus = await exchangeOAuthCode(
    `http://127.0.0.1:${port}`,
    'bad_code',
    'http://127.0.0.1:54321/callback',
    'verifier',
    (m) => errors.push(m)
  );
  assert.equal(badStatus, null);
  assert.match(errors[0] ?? '', /returned 400 \(invalid_grant\)/);

  oauthHandler = () => ({ status: 200, body: '{"token_type":"Bearer"}' });
  const missingToken = await exchangeOAuthCode(
    `http://127.0.0.1:${port}`,
    'code',
    'http://127.0.0.1:54321/callback',
    'verifier',
    (m) => errors.push(m)
  );
  assert.equal(missingToken, null);
  assert.match(errors[1] ?? '', /did not return a valid access_token/);
});

test('exchangeOAuthCode returns null on unreachable host', async () => {
  const errors: string[] = [];
  const res = await exchangeOAuthCode(
    'http://127.0.0.1:1',
    'code',
    'http://127.0.0.1:54321/callback',
    'verifier',
    (m) => errors.push(m)
  );
  assert.equal(res, null);
  assert.equal(errors.length, 1);
});

// ── Policy & Glob edge cases ────────────────────────────────────────────────

test('parseLoryIgnore handles CRLF, indented comments, and trailing slashes', () => {
  const patterns = parseLoryIgnore('  # indented comment\r\n  build/  \r\n/root-only.ts\r\nnested/dir/*.js\r\n');
  assert.deepEqual(patterns, ['**/build/**', 'root-only.ts', 'root-only.ts/**', 'nested/dir/*.js']);
});

test('parseLorikeetJson handles malformed JSON and keeps valid partial fields', () => {
  assert.deepEqual(parseLorikeetJson('not json {'), {});
  assert.deepEqual(parseLorikeetJson('null'), {});
  const partial = parseLorikeetJson(
    JSON.stringify({
      exclude: ['dist/**', 42],
      languages: ['typescript', null],
      minimumSeverity: 'critical',
      minimumConfidence: 'bogus',
    })
  );
  assert.deepEqual(partial, {
    exclude: ['dist/**'],
    languages: ['typescript'],
    minimumSeverity: 'critical',
  });
});

test('matchGlob escapes regex metacharacters and handles single-char wildcards', () => {
  assert.ok(matchGlob('src/(test)/[a].ts', 'src/(test)/[a].ts'));
  assert.ok(!matchGlob('src/(test)/[a].ts', 'src/test/a.ts'));
});

// ── Confirmed bug regression tests (skipped until fixed) ────────────────────

test(
  'renderAuthHtml HTML-escapes untrusted error messages to prevent reflected XSS',
  () => {
    const html = renderAuthHtml(false, '<script>alert(1)</script>');
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  }
);

test(
  'LoryClient.review wraps mid-stream read timeouts in LoryError instead of raw TimeoutError',
  async () => {
    const slowServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keep-alive\n\n');
      // Intentionally keep stream open past client timeoutMs
    });
    const port = await new Promise<number>((resolve) => {
      slowServer.listen(0, '127.0.0.1', () => {
        resolve((slowServer.address() as { port: number }).port);
      });
    });

    try {
      const client = new LoryClient({
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 100,
        userAgent: 'lory-vscode/test',
        token: 'lkmcp_test_token',
      });
      await assert.rejects(
        () => client.review({ code: 'x = 1', stream: true }, new AbortController().signal, () => undefined),
        (err: unknown) => err instanceof LoryError && err.kind === 'transport'
      );
    } finally {
      slowServer.closeAllConnections();
      slowServer.close();
    }
  }
);

// ── #20, #22, #24 Regression Tests ──────────────────────────────────────────

interface RegressionMockState {
  exclude: string[];
  ignorePatterns: string[];
  findFilesResult: unknown[];
  lastFindFilesExclude: unknown;
  documents: Map<string, unknown>;
  warnings: string[];
}

function getMockState(): RegressionMockState {
  return (globalThis as unknown as { __loryRegressionVscodeState: RegressionMockState })
    .__loryRegressionVscodeState;
}

function makeMockDoc(uri: { toString(): string; path: string }, text: string, languageId = 'typescript') {
  const lines = text.split('\n');
  return {
    uri,
    languageId,
    version: 1,
    lineCount: lines.length,
    getText(range?: { start: { line: number }; end: { line: number } }) {
      if (!range) return text;
      return lines.slice(range.start.line, range.end.line + 1).join('\n');
    },
    lineAt(line: number) {
      const t = lines[line] ?? '';
      return { text: t, range: { start: { line, character: 0 }, end: { line, character: t.length } } };
    },
  };
}

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as import('vscode').LogOutputChannel;

test('#20 scanSelection merges findings in range without overwriting outside findings or full-file hash', async () => {
  const vscodeMod = await import('vscode');
  const { Analyzer } = await import('./analyzer.ts');

  let reviewCalls = 0;
  const fakeClient = {
    async review(req: { start_line?: number }) {
      reviewCalls += 1;
      if (req.start_line === 1 && reviewCalls === 1) {
        return {
          findings: [
            { line: 2, title: 'Top issue', detail: 'd', severity: 'high', confidence: 'high' },
            { line: 5, title: 'Old mid issue', detail: 'd', severity: 'medium', confidence: 'high' },
            { line: 10, title: 'Bottom issue', detail: 'd', severity: 'low', confidence: 'high' },
          ],
          summary: 'full',
        };
      }
      return {
        findings: [
          { line: 1, title: 'Out of range noise', detail: 'd', severity: 'high', confidence: 'high' },
          { line: 5, title: 'New mid issue', detail: 'd', severity: 'critical', confidence: 'high' },
        ],
        summary: 'selection',
      };
    },
  } as unknown as LoryClient;

  const consent = { ensure: async () => true, granted: () => true } as unknown as import('./consent.ts').ConsentGate;
  const tokens = { current: () => 'lkmcp_test' } as unknown as import('./token.ts').TokenStore;
  const analyzer = new Analyzer(fakeClient, consent, tokens, noopLog);

  const uri = vscodeMod.Uri.file('/repo/src/merge.ts');
  const code = Array.from({ length: 12 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
  const doc = makeMockDoc(uri, code) as unknown as import('vscode').TextDocument;

  // 1. Full-file scan populates lines 2, 5, 10 and caches full-file hash.
  await analyzer.scan({ document: doc, explicit: true });
  assert.deepEqual(
    analyzer.findingsFor(doc).map((f) => [f.finding.line, f.finding.title]),
    [
      [2, 'Top issue'],
      [5, 'Old mid issue'],
      [10, 'Bottom issue'],
    ]
  );

  // 2. Selection scan on 0-based lines 3..6 (1-based 4..7) replaces line 5, keeps 2 & 10, drops out-of-range line 1.
  const range = new vscodeMod.Range(new vscodeMod.Position(3, 0), new vscodeMod.Position(6, 15));
  await analyzer.scan({ document: doc, range, explicit: true });
  assert.deepEqual(
    analyzer.findingsFor(doc).map((f) => [f.finding.line, f.finding.title]),
    [
      [5, 'New mid issue'],
      [2, 'Top issue'],
      [10, 'Bottom issue'],
    ]
  );

  // 3. Full-file hash was NOT overwritten by selection scan, so non-explicit full-file scan still hits cache.
  await analyzer.scan({ document: doc, explicit: false });
  assert.equal(reviewCalls, 2);

  analyzer.dispose();
});

test('#24 WorkspaceScanner retries 429 with Retry-After before incrementing rateLimitHits', async () => {
  const vscodeMod = await import('vscode');
  const { Analyzer } = await import('./analyzer.ts');
  const { WorkspaceScanner } = await import('./workspace.ts');

  const state = getMockState();
  state.documents.clear();
  const uris = [1, 2, 3, 4].map((n) => {
    const u = vscodeMod.Uri.file(`/repo/src/f${n}.ts`);
    state.documents.set(u.toString(), makeMockDoc(u, `const x${n} = ${n};`));
    return u;
  });
  state.findFilesResult = uris;

  const attempts = new Map<string, number>();
  const fakeClient = {
    async review(req: { filename?: string }) {
      const name = req.filename ?? '';
      const count = (attempts.get(name) ?? 0) + 1;
      attempts.set(name, count);
      // Fail first 2 attempts with 429 (retryAfterSec = 0 for fast test), succeed on 3rd attempt (2nd retry).
      if (count <= 2) {
        throw new LoryError('Rate limited', 'rate-limit', 0);
      }
      return { findings: [], summary: 'ok' };
    },
  } as unknown as LoryClient;

  const consent = { ensure: async () => true, granted: () => true } as unknown as import('./consent.ts').ConsentGate;
  const tokens = { current: () => 'lkmcp_test' } as unknown as import('./token.ts').TokenStore;
  const analyzer = new Analyzer(fakeClient, consent, tokens, noopLog);
  const scanner = new WorkspaceScanner(fakeClient, consent, tokens, analyzer, noopLog);

  const summary = await scanner.scanWorkspace({ concurrency: 4 });
  assert.ok(summary);
  assert.equal(summary.filesScanned, 4);
  assert.equal(summary.errors, 0);
  for (const n of [1, 2, 3, 4]) {
    assert.equal(attempts.get(`f${n}.ts`), 3);
  }

  analyzer.dispose();
});

test('#22 loryignore ! negation re-includes vendor/dist/build/out and findFiles only excludes node_modules/.git', async () => {
  const vscodeMod = await import('vscode');
  const { setActivePolicyStore } = await import('./config.ts');
  const { Analyzer } = await import('./analyzer.ts');
  const { WorkspaceScanner } = await import('./workspace.ts');

  const defaultExcludes = ['**/node_modules/**', '**/vendor/**', '**/dist/**', '**/build/**', '**/out/**', '**/.git/**'];
  const ignorePatterns = parseLoryIgnore('!dist/keep.ts\n!vendor/needed.ts\n');
  const combined = [...defaultExcludes, ...ignorePatterns];

  assert.equal(isPathExcluded(combined, 'dist/drop.ts'), true);
  assert.equal(isPathExcluded(combined, 'dist/keep.ts'), false);
  assert.equal(isPathExcluded(combined, 'vendor/drop.ts'), true);
  assert.equal(isPathExcluded(combined, 'vendor/needed.ts'), false);

  const state = getMockState();
  state.documents.clear();
  state.exclude = defaultExcludes;

  const keepUri = vscodeMod.Uri.file('/repo/dist/keep.ts');
  const dropUri = vscodeMod.Uri.file('/repo/dist/drop.ts');
  state.documents.set(keepUri.toString(), makeMockDoc(keepUri, 'const ok = 1;'));
  state.documents.set(dropUri.toString(), makeMockDoc(dropUri, 'const skip = 1;'));
  state.findFilesResult = [keepUri, dropUri];

  setActivePolicyStore({
    getJsonConfig: () => ({}),
    getIgnorePatterns: () => ignorePatterns,
  } as unknown as import('./policyStore.ts').PolicyStore);

  const scannedFiles: string[] = [];
  const fakeClient = {
    async review(req: { filename?: string }) {
      scannedFiles.push(req.filename ?? '');
      return { findings: [], summary: 'ok' };
    },
  } as unknown as LoryClient;

  const consent = { ensure: async () => true, granted: () => true } as unknown as import('./consent.ts').ConsentGate;
  const tokens = { current: () => 'lkmcp_test' } as unknown as import('./token.ts').TokenStore;
  const analyzer = new Analyzer(fakeClient, consent, tokens, noopLog);
  const scanner = new WorkspaceScanner(fakeClient, consent, tokens, analyzer, noopLog);

  try {
    const summary = await scanner.scanWorkspace({ concurrency: 1 });
    assert.equal(state.lastFindFilesExclude, '**/{node_modules,.git}/**');
    assert.ok(summary);
    assert.equal(summary.filesScanned, 1);
    assert.deepEqual(scannedFiles, ['keep.ts']);
  } finally {
    setActivePolicyStore(undefined);
    analyzer.dispose();
  }
});
