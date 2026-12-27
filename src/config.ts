import * as vscode from 'vscode';

import { isPathExcluded } from './glob.ts';
import type { PolicyStore } from './policyStore.ts';
import {
  CONFIDENCE_RANK,
  SEVERITY_RANK,
  type Confidence,
  type Finding,
  type Severity,
  isConfidence,
  isSeverity,
} from './types.ts';

/** Default Lorikeet Security platform URL. */
export const DEFAULT_BASE_URL = 'https://lorikeetsecurity.com';

let lastWarnedBaseUrl: string | undefined;

/**
 * Validate `lory.baseUrl` so only `https://` URLs (or `http://localhost` /
 * `http://127.0.0.1` for local development) are accepted.
 */
export function validateBaseUrl(
  raw: string
): { ok: true; url: string } | { ok: false; url: string; message: string } {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return {
      ok: false,
      url: DEFAULT_BASE_URL,
      message: `lory.baseUrl is empty; falling back to ${DEFAULT_BASE_URL}.`,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      url: DEFAULT_BASE_URL,
      message: `Invalid lory.baseUrl "${trimmed}"; falling back to ${DEFAULT_BASE_URL}.`,
    };
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, url: trimmed };
  }
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
  ) {
    return { ok: true, url: trimmed };
  }
  return {
    ok: false,
    url: DEFAULT_BASE_URL,
    message: `Insecure or unsupported lory.baseUrl "${trimmed}". Only https:// URLs (or http://localhost / http://127.0.0.1 for local development) are allowed; falling back to ${DEFAULT_BASE_URL}.`,
  };
}

/** The review endpoint refuses payloads over this many UTF-8 bytes (MAX_CODE_BYTES). */
export const MAX_REVIEW_BYTES = 65536;

export type ScanTrigger = 'type' | 'save' | 'manual';

export interface LoryConfig {
  enable: boolean;
  baseUrl: string;
  scanOn: ScanTrigger;
  debounceMs: number;
  minimumSeverity: Severity;
  minimumConfidence: Confidence;
  languages: string[];
  exclude: string[];
  maxFileLines: number;
  stream: boolean;
  timeoutMs: number;
  offlineFallback: boolean;
}

let activePolicyStore: PolicyStore | undefined;

export function setActivePolicyStore(store: PolicyStore | undefined): void {
  activePolicyStore = store;
}

/**
 * Read settings for a specific document.
 *
 * Scoped per resource so a monorepo can review its services and ignore its
 * generated clients through folder-level settings. Merges VS Code settings
 * with repository-level `.loryignore` and `.lorikeet.json` policy files.
 */
export function readConfig(scope?: vscode.Uri, policyStore?: PolicyStore): LoryConfig {
  const store = policyStore ?? activePolicyStore;
  const c = vscode.workspace.getConfiguration('lory', scope ?? null);
  const jsonCfg = store?.getJsonConfig(scope) ?? {};
  const ignorePatterns = store?.getIgnorePatterns(scope) ?? [];

  const rawSeverity = jsonCfg.minimumSeverity ?? c.get<string>('minimumSeverity', 'low');
  const rawConfidence = jsonCfg.minimumConfidence ?? c.get<string>('minimumConfidence', 'low');

  const baseExclude = c.get<string[]>('exclude', []);
  const jsonExclude = jsonCfg.exclude ?? [];
  // Order matters: a later `!pattern` from .loryignore re-includes a path an
  // earlier pattern excluded, as in .gitignore.
  const combinedExclude = [...baseExclude, ...ignorePatterns, ...jsonExclude];

  const languages = jsonCfg.languages ?? c.get<string[]>('languages', []);

  const rawBaseUrl = c.get<string>('baseUrl', DEFAULT_BASE_URL);
  const validatedUrl = validateBaseUrl(rawBaseUrl);
  if (!validatedUrl.ok) {
    const warnKey = rawBaseUrl.trim();
    if (lastWarnedBaseUrl !== warnKey) {
      lastWarnedBaseUrl = warnKey;
      void vscode.window.showWarningMessage(validatedUrl.message);
    }
  } else {
    lastWarnedBaseUrl = undefined;
  }

  return {
    enable: c.get<boolean>('enable', true),
    baseUrl: validatedUrl.url,
    scanOn: readTrigger(c.get<string>('scanOn', 'type')),
    debounceMs: clamp(c.get<number>('debounceMs', 1500), 400, 15000),
    minimumSeverity: isSeverity(rawSeverity) ? rawSeverity : 'low',
    minimumConfidence: isConfidence(rawConfidence) ? rawConfidence : 'low',
    languages,
    exclude: combinedExclude,
    // The server refuses more than 1600 lines; clamping here turns a wasted
    // round trip into a local skip with a clear reason.
    maxFileLines: clamp(c.get<number>('maxFileLines', 1500), 50, 1600),
    stream: c.get<boolean>('stream', true),
    timeoutMs: clamp(c.get<number>('timeoutMs', 60000), 5000, 180000),
    offlineFallback: c.get<boolean>('offlineFallback', true),
  };
}


function readTrigger(value: string): ScanTrigger {
  return value === 'save' || value === 'manual' ? value : 'type';
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/** True when the finding clears both the severity and confidence floors. */
export function passesFilter(finding: Finding, config: LoryConfig): boolean {
  return (
    SEVERITY_RANK[finding.severity] <= SEVERITY_RANK[config.minimumSeverity] &&
    CONFIDENCE_RANK[finding.confidence] <= CONFIDENCE_RANK[config.minimumConfidence]
  );
}

/**
 * Decide whether a document may be sent for review.
 *
 * Returns a human-readable reason when it may not, so the status bar and the
 * manual command can say why nothing happened rather than failing silently.
 */
export function scanBlocker(
  document: vscode.TextDocument,
  config: LoryConfig,
  range?: vscode.Range
): string | null {
  if (!config.enable) {
    return 'Lory is disabled for this file (lory.enable).';
  }
  // Untitled buffers are fine to review; other non-file schemes are not. A
  // git: diff view or an output channel is a read-only projection, and marking
  // it up helps nobody.
  if (document.uri.scheme !== 'file' && document.uri.scheme !== 'untitled') {
    return `Lory does not review ${document.uri.scheme}: documents.`;
  }
  if (!config.languages.includes(document.languageId)) {
    return `Lory is not configured for ${document.languageId} (lory.languages).`;
  }
  if (isExcluded(document.uri, config.exclude)) {
    return 'This file matches a lory.exclude or .loryignore pattern.';
  }
  // Size limits apply to what is actually sent: the selection when there is
  // one, so a selection is the way to review part of a large file.
  const lineCount = range ? range.end.line - range.start.line + 1 : document.lineCount;
  const what = range ? 'Selection' : 'File';
  if (lineCount > config.maxFileLines) {
    return range
      ? `Selection is ${lineCount} lines, over the ${config.maxFileLines} line limit. Select a smaller region.`
      : `File is ${lineCount} lines, over the ${config.maxFileLines} line limit. Select a region and run Lory: Scan Selection.`;
  }
  const text = range ? document.getText(range) : document.getText();
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_REVIEW_BYTES) {
    return (
      `${what} is ${Math.ceil(bytes / 1024)} KB, over Lory's 64 KB review limit. ` +
      (range ? 'Select a smaller region.' : 'Select a region and run Lory: Scan Selection, or exclude generated and minified files.')
    );
  }
  if (text.trim() === '') {
    return `${what} is empty.`;
  }
  return null;
}

export function isExcluded(uri: vscode.Uri, patterns: string[]): boolean {
  // Checked against both forms: a workspace-relative pattern like `dist/**`
  // only matches the relative path, while an absolute pattern a user pasted in
  // only matches fsPath.
  return isPathExcluded(patterns, vscode.workspace.asRelativePath(uri, false), uri.fsPath);
}
