import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { scanOffline } from './offline.ts';

test('scanOffline detects hardcoded secrets and API keys', () => {
  const code = [
    'const openai = "sk-abcdefghijklmnopqrstuvwx";',
    'const apiKey = "supersecretvalue123";',
    'const placeholder = "changeme";',
  ].join('\n');

  const findings = scanOffline(code);
  assert.equal(findings.length, 2);
  assert.equal(findings[0]?.line, 1);
  assert.equal(findings[0]?.cwe, 'CWE-798');
  assert.ok(findings[0]?.title.includes('[offline]'));
  assert.equal(findings[1]?.line, 2);
});

test('scanOffline detects eval and command injection', () => {
  const code = [
    'const x = eval(userInput);',
    'execSync("ls " + dir);',
  ].join('\n');

  const findings = scanOffline(code);
  assert.equal(findings.length, 2);
  assert.equal(findings[0]?.cwe, 'CWE-94');
  assert.equal(findings[1]?.cwe, 'CWE-78');
});

test('scanOffline detects innerHTML XSS and SQL concatenation', () => {
  const code = [
    'el.innerHTML = req.body.bio;',
    'const q = `SELECT * FROM users WHERE id = ${id}`;',
  ].join('\n');

  const findings = scanOffline(code);
  assert.equal(findings.length, 2);
  assert.equal(findings[0]?.cwe, 'CWE-79');
  assert.equal(findings[1]?.cwe, 'CWE-89');
});

test('scanOffline detects insecure http:// URLs while ignoring localhost', () => {
  const code = [
    'const local = "http://localhost:3000/api";',
    'const remote = "http://api.example.com/v1/users";',
  ].join('\n');

  const findings = scanOffline(code);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 2);
  assert.equal(findings[0]?.cwe, 'CWE-319');
});

test('scanOffline detects disabled TLS verification and respects startLine and comments', () => {
  const code = [
    '// rejectUnauthorized: false',
    'const agent = new https.Agent({ rejectUnauthorized: false });',
  ].join('\n');

  const findings = scanOffline(code, { startLine: 20 });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 21);
  assert.equal(findings[0]?.cwe, 'CWE-295');
  assert.ok(findings[0]?.title.startsWith('[offline]'));
});
