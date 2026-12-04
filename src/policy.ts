import type { Confidence, Severity } from './types.ts';
import { isConfidence, isSeverity } from './types.ts';

export interface LorikeetJsonConfig {
  exclude?: string[];
  languages?: string[];
  minimumSeverity?: Severity;
  minimumConfidence?: Confidence;
}

/**
 * Parses a .loryignore file into glob patterns.
 *
 * Supports:
 * - Empty lines and whitespace
 * - Comments starting with #
 * - Directory patterns ending with /
 * - Root-relative patterns starting with /
 * - Bare names matching anywhere (files, or directories and their contents)
 * - `!pattern` negation, evaluated in order as in .gitignore
 */
export function parseLoryIgnore(content: string): string[] {
  const patterns: string[] = [];
  const lines = content.split(/\r?\n/);

  for (let line of lines) {
    line = line.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }

    // `!pattern` re-includes what an earlier pattern excluded.
    let prefix = '';
    if (line.startsWith('!')) {
      prefix = '!';
      line = line.slice(1).trim();
      if (line === '') {
        continue;
      }
    }
    // `\#` and `\!` escape a literal leading character.
    if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1);
    }

    // Trailing slash e.g. "dist/" or "build/": the directory's contents.
    if (line.endsWith('/')) {
      const base = line.slice(0, -1);
      if (base.startsWith('/')) {
        patterns.push(`${prefix}${base.slice(1)}/**`);
      } else if (base.includes('/')) {
        patterns.push(`${prefix}${base}/**`);
      } else {
        patterns.push(`${prefix}**/${base}/**`);
      }
      continue;
    }

    // Leading slash e.g. "/vendor": relative to the workspace root. Anything
    // else without a slash matches at any depth.
    const base = line.startsWith('/')
      ? line.slice(1)
      : line.includes('/')
        ? line
        : `**/${line}`;
    patterns.push(`${prefix}${base}`);
    // A literal name can be a directory too, as in .gitignore, so its contents
    // are covered. Wildcard and `**` patterns are left alone rather than
    // doubled into noise like `*.tmp/**`.
    if (isLiteral(line)) {
      patterns.push(`${prefix}${base}/**`);
    }
  }

  return patterns;
}

function isLiteral(pattern: string): boolean {
  return !/[*?[\]]/.test(pattern);
}

/**
 * Parses and validates a .lorikeet.json file.
 */
export function parseLorikeetJson(content: string): LorikeetJsonConfig {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null) {
      return {};
    }

    const result: LorikeetJsonConfig = {};

    if (Array.isArray(parsed.exclude)) {
      result.exclude = parsed.exclude.filter((x): x is string => typeof x === 'string');
    }

    if (Array.isArray(parsed.languages)) {
      result.languages = parsed.languages.filter((x): x is string => typeof x === 'string');
    }

    if (isSeverity(parsed.minimumSeverity)) {
      result.minimumSeverity = parsed.minimumSeverity;
    }

    if (isConfidence(parsed.minimumConfidence)) {
      result.minimumConfidence = parsed.minimumConfidence;
    }

    return result;
  } catch {
    return {};
  }
}
