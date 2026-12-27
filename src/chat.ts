import * as vscode from 'vscode';

import type { Analyzer } from './analyzer.ts';
import type { AnchoredFinding } from './diagnostics.ts';
import type { Finding } from './types.ts';

interface ChatRequest {
  prompt: string;
  command?: string;
}

interface ChatContext {
  history: readonly unknown[];
}

interface ChatResponseStream {
  markdown(value: string): void;
  progress?(value: string): void;
}

interface ChatResult {
  metadata?: { command: string };
}

type ChatRequestHandler = (
  request: ChatRequest,
  context: ChatContext,
  stream: ChatResponseStream,
  token: vscode.CancellationToken
) => Promise<ChatResult | void>;

interface ChatParticipant extends vscode.Disposable {
  iconPath?: vscode.Uri | vscode.ThemeIcon;
}

interface ChatApi {
  createChatParticipant?: (id: string, handler: ChatRequestHandler) => ChatParticipant;
}

const CWE_GUIDE: Record<string, { name: string; summary: string; remediation: string }> = {
  'CWE-22': {
    name: 'Improper Limitation of a Pathname to a Restricted Directory (Path Traversal)',
    summary: 'Untrusted input is used in a file path without canonicalization or boundary checks.',
    remediation: 'Resolve the canonical path (`path.resolve`) and verify it stays inside the intended base directory.',
  },
  'CWE-78': {
    name: 'Improper Neutralization of Special Elements used in an OS Command (OS Command Injection)',
    summary: 'Untrusted input is passed to a shell or OS command interpreter.',
    remediation: 'Use `execFile` or `spawn` with an argument array and `shell: false`, avoiding shell string interpolation.',
  },
  'CWE-79': {
    name: 'Improper Neutralization of Input During Web Page Generation (Cross-site Scripting)',
    summary: 'Untrusted data is rendered as HTML/script in the browser without escaping or sanitization.',
    remediation: 'Use safe text APIs (`textContent`), context-aware framework escaping, or sanitize HTML with DOMPurify.',
  },
  'CWE-89': {
    name: 'Improper Neutralization of Special Elements used in an SQL Command (SQL Injection)',
    summary: 'Untrusted input is concatenated or interpolated into an SQL statement.',
    remediation: 'Use parameterized queries / prepared statements with bound parameters.',
  },
  'CWE-94': {
    name: 'Improper Control of Generation of Code (Code Injection)',
    summary: 'Dynamic code evaluation (`eval`, `new Function`) executes untrusted strings as code.',
    remediation: 'Avoid `eval`/`new Function`; use `JSON.parse()` or a safe, non-executing parser.',
  },
  'CWE-295': {
    name: 'Improper Certificate Validation',
    summary: 'TLS certificate validation is disabled or bypassed, exposing connections to MITM attacks.',
    remediation: 'Keep certificate verification enabled and configure trusted CA certificates if needed.',
  },
  'CWE-319': {
    name: 'Cleartext Transmission of Sensitive Information',
    summary: 'Data is transmitted over plaintext `http://` instead of encrypted `https://`.',
    remediation: 'Use `https://` for all external network endpoints.',
  },
  'CWE-502': {
    name: 'Deserialization of Untrusted Data',
    summary: 'Untrusted serialized payloads are deserialized into executable objects.',
    remediation: 'Use safe data formats like JSON and validate schemas before use.',
  },
  'CWE-798': {
    name: 'Use of Hard-coded Credentials',
    summary: 'API keys, passwords, or private keys are embedded directly in source code.',
    remediation: 'Move secrets to environment variables or a dedicated secret manager and rotate exposed keys.',
  },
  'CWE-918': {
    name: 'Server-Side Request Forgery (SSRF)',
    summary: 'The server fetches a URL controlled by untrusted user input.',
    remediation: 'Validate URLs against an allowlist of schemes/hosts and block private/link-local IP ranges.',
  },
};

/**
 * Register the `@lory` chat participant if the host VS Code version supports
 * the Chat Participant API.
 */
export function registerChatParticipant(
  analyzer: Analyzer,
  log: vscode.LogOutputChannel
): vscode.Disposable | undefined {
  const chatApi = (vscode as unknown as { chat?: ChatApi }).chat;
  if (!chatApi?.createChatParticipant) {
    log.debug('VS Code Chat Participant API is unavailable on this host; skipping @lory registration.');
    return undefined;
  }

  const participant = chatApi.createChatParticipant('lory.chat', async (request, _ctx, stream, token) => {
    const command = request.command ?? '';
    const prompt = request.prompt.trim();
    const editor = vscode.window.activeTextEditor;

    if (token.isCancellationRequested) {
      return { metadata: { command } };
    }

    if (command === 'scan') {
      if (!editor) {
        stream.markdown('Open a file first so Lory can scan it.');
        return { metadata: { command } };
      }
      stream.progress?.('Scanning active file with Lory...');
      await analyzer.scan({ document: editor.document, explicit: true });
      const findings = analyzer.findingsFor(editor.document);
      stream.markdown(formatFindingsSummary(editor.document, findings));
      return { metadata: { command } };
    }

    const cweMatch = /\bCWE-(\d{1,4})\b/i.exec(prompt);
    if (cweMatch) {
      const cweId = `CWE-${cweMatch[1]}`;
      stream.markdown(formatCweExplanation(cweId));
      if (editor) {
        const matching = analyzer
          .findingsFor(editor.document)
          .filter((a) => a.finding.cwe?.toUpperCase() === cweId);
        if (matching.length > 0) {
          stream.markdown('\n\n### Matching Findings in Active File\n\n');
          stream.markdown(formatFindingsList(matching, editor.document.languageId, command === 'fix'));
        }
      }
      return { metadata: { command } };
    }

    if (!editor) {
      stream.markdown(
        'No active editor is open. Open a file to inspect its Lory findings, or ask about a CWE (for example, `@lory explain CWE-89`).'
      );
      return { metadata: { command } };
    }

    const findings = analyzer.findingsFor(editor.document);
    if (findings.length === 0) {
      stream.markdown(
        `No open Lory findings in \`${basename(editor.document.uri)}\`. Run \`@lory /scan\` to scan this file.`
      );
      return { metadata: { command } };
    }

    const filtered = filterByPrompt(findings, prompt);
    const targetFindings = filtered.length > 0 ? filtered : findings;
    const includeFixes = command === 'fix' || /\bfix|remediat|patch|resolve|secure\b/i.test(prompt);

    if (includeFixes) {
      stream.markdown(`### Suggested Fixes for \`${basename(editor.document.uri)}\`\n\n`);
    } else {
      stream.markdown(`### Security Findings in \`${basename(editor.document.uri)}\`\n\n`);
    }
    stream.markdown(formatFindingsList(targetFindings, editor.document.languageId, includeFixes));
    return { metadata: { command } };
  });

  participant.iconPath = new vscode.ThemeIcon('shield');
  return participant;
}

function filterByPrompt(findings: readonly AnchoredFinding[], prompt: string): AnchoredFinding[] {
  if (!prompt) {
    return [];
  }
  const lineMatch = /\bline\s+(\d+)\b/i.exec(prompt);
  if (lineMatch) {
    const line = Number(lineMatch[1]);
    const byLine = findings.filter(
      (a) => line >= a.finding.line && line <= (a.finding.end_line ?? a.finding.line)
    );
    if (byLine.length > 0) {
      return byLine;
    }
  }
  const lower = prompt.toLowerCase();
  const terms = lower.split(/\s+/).filter((t) => t.length >= 3);
  return findings.filter(({ finding }) => {
    const haystack = `${finding.title} ${finding.detail} ${finding.cwe ?? ''}`.toLowerCase();
    return terms.some((term) => haystack.includes(term));
  });
}

function formatCweExplanation(cweId: string): string {
  const num = cweId.replace(/^CWE-/i, '');
  const url = `https://cwe.mitre.org/data/definitions/${num}.html`;
  const entry = CWE_GUIDE[cweId.toUpperCase()];
  if (!entry) {
    return `### [${cweId}](${url})\n\nSee the [MITRE ${cweId} definition](${url}) for full details and remediation guidance.`;
  }
  return [
    `### [${cweId}: ${entry.name}](${url})`,
    '',
    entry.summary,
    '',
    `**Remediation:** ${entry.remediation}`,
  ].join('\n');
}

function formatFindingsSummary(
  document: vscode.TextDocument,
  findings: readonly AnchoredFinding[]
): string {
  const name = basename(document.uri);
  if (findings.length === 0) {
    return `Lory scanned \`${name}\` and found no open security issues.`;
  }
  return [
    `Lory found **${findings.length}** issue${findings.length === 1 ? '' : 's'} in \`${name}\`:`,
    '',
    formatFindingsList(findings, document.languageId, true),
  ].join('\n');
}

function formatFindingsList(
  findings: readonly AnchoredFinding[],
  languageId: string,
  includeFixes: boolean
): string {
  return findings.map(({ finding }) => formatSingleFinding(finding, languageId, includeFixes)).join('\n\n');
}

function formatSingleFinding(finding: Finding, languageId: string, includeFixes: boolean): string {
  const lines: string[] = [];
  const lineLabel =
    finding.end_line && finding.end_line > finding.line
      ? `lines ${finding.line}-${finding.end_line}`
      : `line ${finding.line}`;
  const cwePart = finding.cwe
    ? ` ([${finding.cwe}](https://cwe.mitre.org/data/definitions/${finding.cwe.replace(/^CWE-/i, '')}.html))`
    : '';

  lines.push(
    `- **${finding.title}** (${finding.severity}, ${finding.confidence} confidence) at ${lineLabel}${cwePart}`
  );
  if (finding.detail) {
    lines.push(`  ${finding.detail}`);
  }
  if (includeFixes) {
    if (finding.fix_note) {
      lines.push(`  **Fix:** ${finding.fix_note}`);
    } else if (finding.cwe && CWE_GUIDE[finding.cwe.toUpperCase()]) {
      lines.push(`  **Fix:** ${CWE_GUIDE[finding.cwe.toUpperCase()]!.remediation}`);
    }
    if (finding.fix) {
      lines.push(`\`\`\`${languageId}\n${finding.fix}\n\`\`\``);
    }
  }
  return lines.join('\n');
}

function basename(uri: vscode.Uri): string {
  const parts = uri.path.split('/');
  return parts[parts.length - 1] || 'untitled';
}
