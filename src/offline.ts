/**
 * Zero-dependency offline/local static pattern rules.
 *
 * Used as a fallback when `lory.offlineFallback` is enabled and the Lorikeet
 * server is unreachable (or unauthenticated). Pure module (no `vscode` import)
 * so it runs under plain `node --test`.
 */
import type { Confidence, Finding, Severity } from './types.ts';

interface OfflineRule {
  id: string;
  pattern: RegExp;
  severity: Severity;
  confidence: Confidence;
  title: string;
  detail: string;
  cwe: string;
  fixNote: string;
  /** Optional predicate to filter out benign matches (e.g. localhost URLs). */
  accept?: (line: string, match: RegExpExecArray) => boolean;
}

const PLACEHOLDER_SECRET =
  /^(?:changeme|example|placeholder|your[_-]?|dummy|test[_-]?key|xxx+|redacted|<[^>]+>)$/i;

const SAFE_HTTP_URL =
  /^http:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|schemas\.|www\.w3\.org|xmlns\.)/i;

const OFFLINE_RULES: readonly OfflineRule[] = [
  {
    id: 'hardcoded-token',
    pattern:
      /(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|lkmcp_[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/,
    severity: 'high',
    confidence: 'high',
    title: '[offline] Hardcoded API key or private key',
    detail: 'A credential or private key literal appears directly in source code.',
    cwe: 'CWE-798',
    fixNote: 'Move the credential to an environment variable or secret manager.',
  },
  {
    id: 'hardcoded-secret-assign',
    pattern:
      /\b(?:api[_-]?key|api[_-]?secret|secret[_-]?key|auth[_-]?token|access[_-]?token|private[_-]?key|password|passwd)\b\s*[:=]\s*(['"])([^'"\s]{8,})\1/i,
    severity: 'high',
    confidence: 'medium',
    title: '[offline] Hardcoded secret or password',
    detail: 'A sensitive credential is assigned a hardcoded string literal.',
    cwe: 'CWE-798',
    fixNote: 'Load secrets from environment variables or a secrets vault instead of hardcoding them.',
    accept: (_line, match) => {
      const value = match[2] ?? '';
      return !PLACEHOLDER_SECRET.test(value) && !value.startsWith('${');
    },
  },
  {
    id: 'eval-code-injection',
    pattern: /\b(?:eval|new\s+Function)\s*\(/,
    severity: 'high',
    confidence: 'medium',
    title: '[offline] Dynamic code execution via eval/Function',
    detail: 'eval() and new Function() execute arbitrary strings as code and can lead to code injection.',
    cwe: 'CWE-94',
    fixNote: 'Replace eval/Function with JSON.parse() or a safe parser.',
  },
  {
    id: 'command-injection',
    pattern:
      /\b(?:execSync|exec|shell_exec|os\.system|subprocess\.(?:Popen|run|call))\s*\([^)]*(?:\+|`\$\{|shell\s*[:=]\s*(?:true|True))/,
    severity: 'high',
    confidence: 'medium',
    title: '[offline] Potential OS command injection',
    detail: 'Executing a shell command with interpolated strings or shell=true can allow command injection.',
    cwe: 'CWE-78',
    fixNote: 'Use execFile/spawn with an argument array and shell disabled.',
  },
  {
    id: 'dom-xss',
    pattern: /(?:\.(?:innerHTML|outerHTML)\s*=|\bdocument\.write\s*\(|\bdangerouslySetInnerHTML\b|\bv-html\s*=)/,
    severity: 'medium',
    confidence: 'medium',
    title: '[offline] Potential DOM XSS sink',
    detail: 'Writing unescaped HTML directly to the DOM can execute attacker-controlled scripts.',
    cwe: 'CWE-79',
    fixNote: 'Use textContent/innerText or sanitize HTML with DOMPurify before rendering.',
  },
  {
    id: 'sql-concatenation',
    pattern:
      /(?:`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{[^}]+\}[^`]*`|['"][^'"]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^'"]*['"]\s*(?:\+|%\s*|\.format\s*\())/i,
    severity: 'high',
    confidence: 'medium',
    title: '[offline] Potential SQL injection via string concatenation',
    detail: 'SQL queries built with string concatenation or template interpolation are vulnerable to SQL injection.',
    cwe: 'CWE-89',
    fixNote: 'Use parameterized queries or prepared statements with bound parameters.',
  },
  {
    id: 'insecure-http',
    pattern: /(['"`])http:\/\/[^\s'"`]+\1/i,
    severity: 'low',
    confidence: 'medium',
    title: '[offline] Insecure plaintext HTTP URL',
    detail: 'Traffic over http:// is unencrypted and vulnerable to interception or tampering.',
    cwe: 'CWE-319',
    fixNote: 'Use https:// for external network endpoints.',
    accept: (_line, match) => {
      const raw = match[0].slice(1, -1);
      return !SAFE_HTTP_URL.test(raw);
    },
  },
  {
    id: 'tls-verification-disabled',
    pattern:
      /(?:rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true|CURLOPT_SSL_VERIFYPEER\s*,\s*(?:false|0))/,
    severity: 'high',
    confidence: 'high',
    title: '[offline] TLS certificate verification disabled',
    detail: 'Disabling TLS certificate validation allows man-in-the-middle attacks.',
    cwe: 'CWE-295',
    fixNote: 'Remove the bypass and configure trusted CA certificates instead.',
  },
];

function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('--')
  );
}

export interface OfflineScanOptions {
  startLine?: number;
  language?: string;
}

/**
 * Run fast, zero-dependency static security checks on source text.
 */
export function scanOffline(code: string, options?: OfflineScanOptions): Finding[] {
  const startLine = options?.startLine ?? 1;
  const lines = code.split(/\r?\n/);
  const findings: Finding[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (trimmed === '' || isCommentLine(trimmed)) {
      continue;
    }

    const lineNumber = startLine + i;
    const matchedRules = new Set<string>();

    for (const rule of OFFLINE_RULES) {
      if (matchedRules.has(rule.id)) {
        continue;
      }
      const match = rule.pattern.exec(line);
      if (!match) {
        continue;
      }
      if (rule.accept && !rule.accept(line, match)) {
        continue;
      }
      matchedRules.add(rule.id);
      findings.push({
        line: lineNumber,
        severity: rule.severity,
        title: rule.title,
        detail: rule.detail,
        confidence: rule.confidence,
        cwe: rule.cwe,
        fix_note: rule.fixNote,
      });
    }
  }

  return findings;
}
