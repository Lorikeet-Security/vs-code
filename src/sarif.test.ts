import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { buildSarif, toSarifLevel } from './sarif.ts';
import type { Finding } from './types.ts';

const sampleFinding = (over: Partial<Finding> = {}): Finding => ({
  line: 10,
  severity: 'high',
  title: 'SQL injection',
  detail: 'User input is concatenated into SQL query.',
  confidence: 'high',
  cwe: 'CWE-89',
  ...over,
});

test('toSarifLevel maps Lory severities to SARIF v2.1.0 levels', () => {
  assert.equal(toSarifLevel('critical'), 'error');
  assert.equal(toSarifLevel('high'), 'error');
  assert.equal(toSarifLevel('medium'), 'warning');
  assert.equal(toSarifLevel('low'), 'note');
  assert.equal(toSarifLevel('info'), 'note');
});

test('buildSarif produces a valid empty SARIF v2.1.0 document', () => {
  const sarif = buildSarif(new Map(), { version: '1.2.0' });
  assert.equal(sarif.version, '2.1.0');
  assert.ok(sarif.$schema.includes('sarif-2.1.0'));
  assert.equal(sarif.runs.length, 1);
  assert.equal(sarif.runs[0]?.tool.driver.name, 'Lory');
  assert.equal(sarif.runs[0]?.tool.driver.version, '1.2.0');
  assert.deepEqual(sarif.runs[0]?.tool.driver.rules, []);
  assert.deepEqual(sarif.runs[0]?.results, []);
});

test('buildSarif maps findings, deduplicates rules, and includes CWE metadata', () => {
  const map = new Map<string, Array<{ finding: Finding }>>([
    [
      'file:///repo/src/db.ts',
      [
        { finding: sampleFinding({ line: 12, end_line: 14, fix_note: 'Use parameterized queries.' }) },
        { finding: sampleFinding({ line: 25 }) },
      ],
    ],
    [
      'file:///repo/src/ui.ts',
      [
        {
          finding: {
            line: 5,
            severity: 'medium',
            title: 'Unsafe innerHTML assignment',
            detail: 'Assigning untrusted input to innerHTML.',
            confidence: 'medium',
          },
        },
      ],
    ],
  ]);

  const sarif = buildSarif(map);
  const run = sarif.runs[0]!;
  assert.equal(run.tool.driver.rules.length, 2);
  assert.equal(run.results.length, 3);

  const sqliRule = run.tool.driver.rules[0]!;
  assert.equal(sqliRule.id, 'CWE-89');
  assert.equal(sqliRule.helpUri, 'https://cwe.mitre.org/data/definitions/89.html');
  assert.equal(sqliRule.defaultConfiguration.level, 'error');

  const firstResult = run.results[0]!;
  assert.equal(firstResult.ruleId, 'CWE-89');
  assert.equal(firstResult.level, 'error');
  assert.equal(firstResult.locations[0]?.physicalLocation.artifactLocation.uri, 'file:///repo/src/db.ts');
  assert.deepEqual(firstResult.locations[0]?.physicalLocation.region, { startLine: 12, endLine: 14 });
  assert.ok(firstResult.message.text.includes('Use parameterized queries.'));

  const xssRule = run.tool.driver.rules[1]!;
  assert.equal(xssRule.id, 'LORY-unsafe-innerhtml-assignment');
  assert.equal(xssRule.helpUri, undefined);
  assert.equal(run.results[2]?.level, 'warning');
});
