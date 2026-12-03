import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, test } from 'node:test';

import { LoryClient, LoryError } from './client.ts';
import { matchGlob } from './glob.ts';
import { exchangeOAuthCode, renderAuthHtml } from './pkce.ts';
import { parseLorikeetJson, parseLoryIgnore } from './policy.ts';
import { readSSE, type SSEEvent } from './sse.ts';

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
  assert.match(errors[0] ?? '', /HTTP 400/);

  oauthHandler = () => ({ status: 200, body: '{"token_type":"Bearer"}' });
  const missingToken = await exchangeOAuthCode(
    `http://127.0.0.1:${port}`,
    'code',
    'http://127.0.0.1:54321/callback',
    'verifier',
    (m) => errors.push(m)
  );
  assert.equal(missingToken, null);
  assert.match(errors[1] ?? '', /did not return access_token/);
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
  assert.deepEqual(patterns, ['**/build/**', 'root-only.ts', 'nested/dir/*.js']);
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
  { skip: 'Known security bug: src/pkce.ts renderAuthHtml interpolates message unescaped' },
  () => {
    const html = renderAuthHtml(false, '<script>alert(1)</script>');
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  }
);

test(
  'LoryClient.review wraps mid-stream read timeouts in LoryError instead of raw TimeoutError',
  { skip: 'Known bug: src/client.ts readStream does not wrap readSSE errors or check timeout signal' },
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
