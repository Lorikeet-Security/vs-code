/**
 * SARIF v2.1.0 report builder. Pure module (no `vscode` import) so it runs
 * under plain `node --test`.
 */
import type { Finding, Severity } from './types.ts';

export type SarifLevel = 'error' | 'warning' | 'note';

export interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription?: { text: string };
  helpUri?: string;
  defaultConfiguration: { level: SarifLevel };
  properties?: { tags: string[] };
}

export interface SarifResult {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region: {
        startLine: number;
        endLine?: number;
      };
    };
  }>;
  properties: {
    severity: Severity;
    confidence: Finding['confidence'];
    cwe?: string;
  };
}

export interface SarifLog {
  $schema: string;
  version: '2.1.0';
  runs: Array<{
    tool: {
      driver: {
        name: string;
        informationUri: string;
        version?: string;
        rules: SarifRule[];
      };
    };
    results: SarifResult[];
  }>;
}

export type SarifFindingEntry = Finding | { finding: Finding };

export interface BuildSarifOptions {
  version?: string;
}

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

export function toSarifLevel(severity: Severity): SarifLevel {
  switch (severity) {
    case 'critical':
    case 'high':
      return 'error';
    case 'medium':
      return 'warning';
    case 'low':
    case 'info':
      return 'note';
  }
}

function unwrapFinding(entry: SarifFindingEntry): Finding {
  return 'finding' in entry ? entry.finding : entry;
}

function ruleIdFor(finding: Finding): string {
  if (finding.cwe) {
    return finding.cwe.toUpperCase();
  }
  const slug = finding.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `LORY-${slug}` : 'LORY-FINDING';
}

function buildMessage(finding: Finding): string {
  const parts = [finding.title];
  if (finding.detail) {
    parts.push(finding.detail);
  }
  if (finding.fix_note) {
    parts.push(`Fix: ${finding.fix_note}`);
  }
  return parts.join(' — ');
}

/**
 * Convert findings keyed by document URI into a valid SARIF v2.1.0 document.
 */
export function buildSarif(
  findingsByUri: ReadonlyMap<string, readonly SarifFindingEntry[]>,
  options?: BuildSarifOptions
): SarifLog {
  const rulesById = new Map<string, SarifRule>();
  const results: SarifResult[] = [];

  for (const [uri, entries] of findingsByUri.entries()) {
    for (const entry of entries) {
      const finding = unwrapFinding(entry);
      const ruleId = ruleIdFor(finding);
      const level = toSarifLevel(finding.severity);

      if (!rulesById.has(ruleId)) {
        const rule: SarifRule = {
          id: ruleId,
          name: finding.title,
          shortDescription: { text: finding.title },
          defaultConfiguration: { level },
          properties: {
            tags: finding.cwe ? ['security', finding.cwe] : ['security'],
          },
        };
        if (finding.detail) {
          rule.fullDescription = { text: finding.detail };
        }
        if (finding.cwe) {
          const cweNumber = finding.cwe.replace(/^CWE-/i, '');
          rule.helpUri = `https://cwe.mitre.org/data/definitions/${cweNumber}.html`;
        }
        rulesById.set(ruleId, rule);
      }

      const region: { startLine: number; endLine?: number } = {
        startLine: Math.max(1, finding.line),
      };
      if (finding.end_line !== undefined && finding.end_line > finding.line) {
        region.endLine = finding.end_line;
      }

      const properties: SarifResult['properties'] = {
        severity: finding.severity,
        confidence: finding.confidence,
      };
      if (finding.cwe) {
        properties.cwe = finding.cwe;
      }

      results.push({
        ruleId,
        level,
        message: { text: buildMessage(finding) },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri },
              region,
            },
          },
        ],
        properties,
      });
    }
  }

  const driver: SarifLog['runs'][number]['tool']['driver'] = {
    name: 'Lory',
    informationUri: 'https://lorikeetsecurity.com',
    rules: Array.from(rulesById.values()),
  };
  if (options?.version) {
    driver.version = options.version;
  }

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: { driver },
        results,
      },
    ],
  };
}
