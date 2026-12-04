/**
 * HTML for the Explain Finding view. Free of `vscode` imports so it runs under
 * plain `node --test`.
 *
 * Every value from a review (title, detail, fix, CWE) is model output about
 * the developer's code and is treated as untrusted: it is HTML-escaped, never
 * interpreted as Markdown or HTML, and the page runs under a CSP that allows
 * only its own nonce-tagged script and style.
 */
import { escapeHtml } from './html.ts';
import type { Finding } from './types.ts';

/** Actions the page may ask for. Anything else a message carries is ignored. */
export const EXPLAIN_ACTIONS = ['open', 'preview', 'apply', 'ignore', 'falsePositive'] as const;
export type ExplainAction = (typeof EXPLAIN_ACTIONS)[number];

export function isExplainAction(value: unknown): value is ExplainAction {
  return typeof value === 'string' && (EXPLAIN_ACTIONS as readonly string[]).includes(value);
}

export interface ExplainView {
  finding: Finding;
  /** Workspace-relative file name, for display. */
  file: string;
  /** Whether the finding is attached to a file, so the code actions make sense. */
  actionable: boolean;
  nonce: string;
  /** The webview's `cspSource`. */
  cspSource: string;
}

/** CWE ids are digits; anything else is not linked. */
function cweNumber(cwe: string | undefined): string | null {
  const id = (cwe ?? '').replace(/^CWE-/i, '');
  return /^\d{1,6}$/.test(id) ? id : null;
}

export function renderExplanationHtml(view: ExplainView): string {
  const { finding, file, actionable, nonce, cspSource } = view;
  const n = escapeHtml(nonce);
  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${n}'`,
    `script-src 'nonce-${n}'`,
    `img-src ${escapeHtml(cspSource)}`,
  ].join('; ');

  const cwe = cweNumber(finding.cwe);
  const cweHtml = cwe
    ? ` · <a href="https://cwe.mitre.org/data/definitions/${cwe}.html">CWE-${cwe}</a>`
    : '';
  const location = `${escapeHtml(file)}:${finding.line}`;

  const buttons: string[] = [];
  if (actionable) {
    buttons.push(`<button data-action="open" class="secondary">Go to code</button>`);
    if (finding.fix) {
      buttons.push(`<button data-action="apply">Apply fix</button>`);
      buttons.push(`<button data-action="preview" class="secondary">Preview diff</button>`);
    }
    buttons.push(`<button data-action="ignore" class="secondary">Ignore here</button>`);
    buttons.push(`<button data-action="falsePositive" class="secondary">Mark as false positive</button>`);
  }

  const fix = finding.fix
    ? `<h2>Suggested fix</h2><pre><code>${escapeHtml(finding.fix.replace(/\r?\n$/, ''))}</code></pre>`
    : '';
  const fixNote = finding.fix_note ? `<p class="note">${escapeHtml(finding.fix_note)}</p>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(finding.title)}</title>
<style nonce="${n}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 16px 24px; line-height: 1.5; }
  h1 { font-size: 1.3em; margin: 16px 0 4px; }
  h2 { font-size: 1.05em; margin-top: 20px; }
  .meta { color: var(--vscode-descriptionForeground); margin: 0 0 12px; }
  .sev { font-weight: 600; text-transform: uppercase; }
  .detail { white-space: pre-wrap; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 8px 12px; overflow-x: auto; border-radius: 4px; }
  code { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  .note { color: var(--vscode-descriptionForeground); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
  button { font: inherit; padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer;
    color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  a { color: var(--vscode-textLink-foreground); }
</style>
</head>
<body>
<h1>${escapeHtml(finding.title)}</h1>
<p class="meta"><span class="sev">${escapeHtml(finding.severity)}</span> · ${escapeHtml(finding.confidence)} confidence${cweHtml} · ${location}</p>
${buttons.length > 0 ? `<div class="actions">${buttons.join('')}</div>` : ''}
<div class="detail">${escapeHtml(finding.detail)}</div>
${fix}
${fixNote}
<script nonce="${n}">
  const vscode = acquireVsCodeApi();
  for (const button of document.querySelectorAll('button[data-action]')) {
    button.addEventListener('click', () => vscode.postMessage({ action: button.dataset.action }));
  }
</script>
</body>
</html>`;
}
