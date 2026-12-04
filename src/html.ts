/**
 * HTML helpers shared by the SSO callback page and the finding explanation
 * webview. Kept free of `vscode` imports so it runs under plain `node --test`.
 */

import { randomBytes } from 'node:crypto';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Escape text for use in HTML element content or a quoted attribute value. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"'`]/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/** A fresh CSP nonce. */
export function makeNonce(): string {
  return randomBytes(16).toString('base64');
}

/**
 * The shortest Markdown code fence that cannot be closed early by the content.
 *
 * A fix that itself contains a run of three backticks (a Markdown snippet, a
 * template literal) would otherwise end a hand-written ``` fence part-way
 * through and render the rest as Markdown.
 */
export function codeFence(content: string): string {
  let longest = 0;
  for (const run of content.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}
