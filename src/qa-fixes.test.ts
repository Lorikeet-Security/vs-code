/**
 * Regression tests for the 2026-12-03 QA issues that live in pure modules
 * (no `vscode` import). Issue numbers refer to Lorikeet-Security/vs-code.
 * The VS Code-dependent behaviour is covered in qa-modules.test.ts.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseRetryAfter } from './client.ts';
import { renderExplanationHtml, isExplainAction } from './explainHtml.ts';
import { codeFence, escapeHtml } from './html.ts';
import { locateSnapshot, shiftSpanAll, sliceLines } from './lines.ts';
import { isPathExcluded } from './glob.ts';
import { parseLoryIgnore } from './policy.ts';
import { describeOutcome, isBinaryPath, type ScanOutcome } from './scanReport.ts';
import { commentFor, falsePositiveComment, sanitizeCommentText } from './suppress.ts';
import { isFinding, type Finding } from './types.ts';

const finding = (over: Partial<Finding> = {}): Finding => ({
  line: 3,
  title: 'SQL injection',
  detail: 'User input reaches the query.',
  severity: 'high',
  confidence: 'high',
  ...over,
});

// ── #3 False positives are suppressed locally, honestly ─────────────────────

test('#3 false-positive comment records the reason and cannot break out of the comment', () => {
  assert.equal(
    falsePositiveComment('typescript', 'XSS', 'escaped by template'),
    '// lory-ignore false positive: XSS (escaped by template)'
  );
  assert.equal(falsePositiveComment('python', 'XSS', '  '), '# lory-ignore false positive: XSS');
  // A reason containing a comment terminator or a newline stays one inert line.
  const css = commentFor('css', 'a */ body{} /* b');
  assert.equal(css.indexOf('*/'), css.length - 2);
  const html = commentFor('html', 'x --> <script>');
  assert.equal(html.indexOf('-->'), html.length - 3);
  assert.ok(!sanitizeCommentText('a\nb\r\nc d').includes('\n'));
  assert.ok(sanitizeCommentText('x'.repeat(500)).length <= 200);
});

// ── #5 Batch scan outcome is never a false all-clear ────────────────────────

const outcome = (over: Partial<ScanOutcome> = {}): ScanOutcome => ({
  candidates: 3,
  scanned: 3,
  skipped: 0,
  failed: 0,
  findings: 0,
  bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
  stopped: undefined,
  ...over,
});

test('#5 describeOutcome reports failures, stops, and skips instead of "all clean"', () => {
  assert.deepEqual(describeOutcome(outcome()), {
    level: 'info',
    message: 'Lory scan complete: No findings in 3 files reviewed.',
  });

  const failed = describeOutcome(outcome({ scanned: 0, failed: 3 }));
  assert.equal(failed.level, 'warn');
  assert.match(failed.message, /No files were reviewed\. 3 files could not be reviewed/);
  assert.doesNotMatch(failed.message, /clean/i);

  const auth = describeOutcome(outcome({ scanned: 1, stopped: 'auth' }));
  assert.equal(auth.level, 'warn');
  assert.match(auth.message, /access token was rejected/);

  assert.match(describeOutcome(outcome({ stopped: 'rate-limit' })).message, /rate limit/);
  assert.match(describeOutcome(outcome({ skipped: 1 })).message, /1 file skipped/);
  assert.match(
    describeOutcome(
      outcome({ findings: 2, bySeverity: { critical: 1, high: 1, medium: 0, low: 0, info: 0 } })
    ).message,
    /2 findings in 3 files reviewed \(1 critical, 1 high, 0 medium, 0 low\)/
  );
});

test('#5 binary files are recognised by extension before they are opened', () => {
  for (const p of ['/r/logo.PNG', '/r/a/b.woff2', '/r/x.min.js.map', '/r/app.vsix']) {
    assert.ok(isBinaryPath(p), p);
  }
  for (const p of ['/r/app.ts', '/r/Dockerfile', '/r/.env', '/r/main.go']) {
    assert.ok(!isBinaryPath(p), p);
  }
});

test('#5 Retry-After is parsed as seconds for backoff', () => {
  assert.equal(parseRetryAfter('30'), 30);
  assert.equal(parseRetryAfter(' 5 '), 5);
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT'), undefined);
});

// ── #6 Fixes land on the reviewed code, not on stale line numbers ───────────

test('#6 findings move with lines inserted or deleted above them', () => {
  const span = { line: 10, endLine: 12 };
  // Two lines inserted at the top.
  assert.deepEqual(
    shiftSpanAll(span, [{ startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0, text: 'a\nb\n' }]),
    { line: 12, endLine: 14 }
  );
  // Lines 2-3 (0-based 1..3) deleted.
  assert.deepEqual(
    shiftSpanAll(span, [{ startLine: 1, startCharacter: 0, endLine: 3, endCharacter: 0, text: '' }]),
    { line: 8, endLine: 10 }
  );
  // Edits below the finding leave it alone.
  assert.deepEqual(
    shiftSpanAll(span, [{ startLine: 20, startCharacter: 0, endLine: 20, endCharacter: 0, text: 'x\n' }]),
    span
  );
});

test('#6 locateSnapshot finds moved code and refuses edited or ambiguous code', () => {
  const doc = ['a', 'b', 'eval(x)', 'c'];
  assert.equal(locateSnapshot(doc, 'eval(x)', 3), 3);
  assert.equal(locateSnapshot(['new', ...doc], 'eval(x)', 3), 4);
  assert.equal(locateSnapshot(['a', 'b', 'eval(y)', 'c'], 'eval(x)', 3), null);
  assert.equal(locateSnapshot(['eval(x)', 'eval(x)'], 'eval(x)', 5), null);
  assert.equal(sliceLines('l1\nl2\nl3', 2, 3), 'l2\nl3');
  assert.equal(sliceLines('l1', 2, 2), null);
});

// ── #9/#18 .loryignore follows .gitignore semantics ─────────────────────────

test('#9 .loryignore supports negation and bare directory names', () => {
  const patterns = parseLoryIgnore('generated\n*.gen.ts\n!keep.gen.ts\n');
  assert.ok(isPathExcluded(patterns, 'generated/client/api.ts'));
  assert.ok(isPathExcluded(patterns, 'src/generated'));
  assert.ok(isPathExcluded(patterns, 'src/a.gen.ts'));
  assert.ok(!isPathExcluded(patterns, 'src/keep.gen.ts'));
  assert.ok(!isPathExcluded(patterns, 'src/app.ts'));
});

// ── #16 Explanation view escapes everything and runs under a strict CSP ─────

test('#16 explanation HTML escapes model output and locks the page down', () => {
  const hostile = finding({
    title: '<img src=x onerror=alert(1)>',
    detail: '</div><script>alert(2)</script>',
    fix: '```\n<script>alert(3)</script>',
    fix_note: '"><svg onload=alert(4)>',
    cwe: 'CWE-89"><script>',
  });
  const html = renderExplanationHtml({
    finding: hostile,
    file: 'src/<a>.ts',
    actionable: true,
    nonce: 'abc123',
    cspSource: 'vscode-webview://x',
  });
  assert.ok(!/<script>alert/.test(html));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<svg'));
  assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  // Only the page's own nonce-tagged script runs.
  assert.match(html, /default-src 'none'; style-src 'nonce-abc123'; script-src 'nonce-abc123'/);
  assert.equal((html.match(/<script/g) ?? []).length, 1);
  assert.match(html, /<script nonce="abc123">/);
  // A malformed CWE is not turned into a link.
  assert.ok(!html.includes('cwe.mitre.org'));
  assert.ok(html.includes('data-action="apply"'));
  assert.ok(html.includes('data-action="falsePositive"'));

  const plain = renderExplanationHtml({
    finding: finding({ cwe: 'CWE-89' }),
    file: 'a.ts',
    actionable: false,
    nonce: 'n',
    cspSource: 's',
  });
  assert.ok(plain.includes('https://cwe.mitre.org/data/definitions/89.html'));
  assert.ok(!plain.includes('<button'));
});

test('#16 only known actions are accepted from the explanation page', () => {
  assert.ok(isExplainAction('apply'));
  assert.ok(isExplainAction('falsePositive'));
  assert.ok(!isExplainAction('runCommand'));
  assert.ok(!isExplainAction({ action: 'apply' }));
  assert.ok(!isExplainAction(undefined));
});

// ── #18 Odds and ends ───────────────────────────────────────────────────────

test('#18 code fences grow past backtick runs in the fix', () => {
  assert.equal(codeFence('plain'), '```');
  assert.equal(codeFence('a ``` b'), '````');
  assert.equal(codeFence('````'), '`````');
  assert.equal(escapeHtml(`<a href="x">'&\``), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#96;');
});

test('isFinding accepts findings handed back to commands and rejects anything else', () => {
  assert.ok(isFinding(finding()));
  assert.ok(!isFinding(undefined));
  assert.ok(!isFinding({ title: 'x', line: '3', severity: 'high', confidence: 'high' }));
  assert.ok(!isFinding({ title: 'x', line: 3, severity: 'urgent', confidence: 'high' }));
});
