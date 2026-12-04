/**
 * Pure helpers for batch scans. Free of `vscode` imports so they run under
 * plain `node --test`.
 */
import type { Severity } from './types.ts';

/** Extensions that are never source code, skipped before any file is opened. */
const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'icns', 'webp', 'avif', 'tif', 'tiff', 'psd',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war', 'ear', 'apk', 'aab', 'ipa',
  'exe', 'dll', 'so', 'dylib', 'a', 'o', 'obj', 'lib', 'bin', 'dat', 'class', 'pyc', 'pyo', 'wasm',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'webm', 'wav',
  'flac', 'ogg', 'sqlite', 'db', 'vsix', 'node', 'lockb', 'map',
]);

/** True for files with an extension that is never reviewable text. */
export function isBinaryPath(path: string): boolean {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  return BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export type StopReason = 'cancelled' | 'auth' | 'rate-limit' | undefined;

export interface ScanOutcome {
  /** Files that passed the cheap pre-filters and were considered. */
  candidates: number;
  /** Files a review completed for. */
  scanned: number;
  /** Files skipped locally (language, size, excluded, not text). */
  skipped: number;
  /** Files whose review failed. */
  failed: number;
  /** Findings actually shown, after filters and suppressions. */
  findings: number;
  bySeverity: Record<Severity, number>;
  stopped: StopReason;
}

/**
 * The completion message. Never claims the code is clean unless every
 * candidate was actually reviewed: a batch that failed, or stopped early, says
 * so rather than reading as an all-clear.
 */
export function describeOutcome(o: ScanOutcome): { level: 'info' | 'warn'; message: string } {
  const files = (n: number): string => `${n} file${n === 1 ? '' : 's'}`;
  const parts: string[] = [];
  if (o.findings > 0) {
    const b = o.bySeverity;
    parts.push(
      `${o.findings} finding${o.findings === 1 ? '' : 's'} in ${files(o.scanned)} reviewed ` +
        `(${b.critical} critical, ${b.high} high, ${b.medium} medium, ${b.low} low).`
    );
  } else if (o.scanned > 0) {
    parts.push(`No findings in ${files(o.scanned)} reviewed.`);
  } else {
    parts.push('No files were reviewed.');
  }
  if (o.failed > 0) {
    parts.push(`${files(o.failed)} could not be reviewed; see Lory: Show Log.`);
  }
  if (o.skipped > 0) {
    parts.push(`${files(o.skipped)} skipped (language, size, or exclusions).`);
  }

  let prefix = 'Lory scan complete:';
  if (o.stopped === 'cancelled') {
    prefix = 'Lory scan cancelled:';
  } else if (o.stopped === 'auth') {
    prefix = 'Lory scan stopped because the access token was rejected:';
  } else if (o.stopped === 'rate-limit') {
    prefix = 'Lory scan stopped by the rate limit:';
  }
  const level = o.failed > 0 || o.stopped === 'auth' || o.stopped === 'rate-limit' ? 'warn' : 'info';
  return { level, message: `${prefix} ${parts.join(' ')}` };
}
