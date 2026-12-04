/**
 * Line bookkeeping for findings whose document keeps changing.
 *
 * Pure functions, no `vscode` import, so they run under plain `node --test`.
 * Line numbers here are 1-based like `Finding.line`; change coordinates are
 * 0-based like `vscode.Range`.
 */

export interface LineChange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  /** Replacement text. */
  text: string;
}

export interface LineSpan {
  line: number;
  endLine: number;
}

/**
 * Where a finding's lines are after one edit.
 *
 * Edits entirely above the finding (including an insertion at column 0 of its
 * first line, which is what an inserted comment line is) move it; edits below
 * leave it alone; edits inside it grow or shrink its end.
 */
export function shiftSpan(span: LineSpan, change: LineChange): LineSpan {
  const newlines = countNewlines(change.text);
  const delta = newlines - (change.endLine - change.startLine);
  if (delta === 0) {
    return span;
  }
  const first = span.line - 1;
  const last = span.endLine - 1;

  const endsBefore =
    change.endLine < first || (change.endLine === first && change.endCharacter === 0);
  if (endsBefore) {
    return { line: span.line + delta, endLine: span.endLine + delta };
  }
  if (change.startLine > last) {
    return span;
  }
  // The edit touches the finding's own lines.
  return { line: span.line, endLine: Math.max(span.line, span.endLine + delta) };
}

/** Apply a batch of changes from one `onDidChangeTextDocument` event. */
export function shiftSpanAll(span: LineSpan, changes: readonly LineChange[]): LineSpan {
  // Changes in one event are expressed against the pre-edit document. Applying
  // them bottom-up keeps every later change's coordinates valid.
  const ordered = [...changes].sort(
    (a, b) => b.startLine - a.startLine || b.startCharacter - a.startCharacter
  );
  let out = span;
  for (const change of ordered) {
    out = shiftSpan(out, change);
  }
  return out;
}

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      n++;
    }
  }
  return n;
}

/** The text of lines `line`..`endLine` (1-based, inclusive) of `source`. */
export function sliceLines(source: string, line: number, endLine: number): string | null {
  const lines = source.split(/\r?\n/);
  if (line < 1 || endLine < line || endLine > lines.length) {
    return null;
  }
  return lines.slice(line - 1, endLine).join('\n');
}

/**
 * Find where the reviewed code for a finding now lives.
 *
 * Returns the expected position when the lines there still match the snapshot
 * taken at review time; otherwise the single other place the snapshot occurs.
 * Null when the code was edited or now appears more than once, in which case
 * applying a fix written for the old text would be a guess.
 */
export function locateSnapshot(
  documentLines: readonly string[],
  snapshot: string,
  expectedLine: number
): number | null {
  const want = snapshot.split(/\r?\n/);
  const matchesAt = (line: number): boolean => {
    if (line < 1 || line - 1 + want.length > documentLines.length) {
      return false;
    }
    for (let i = 0; i < want.length; i++) {
      if (documentLines[line - 1 + i] !== want[i]) {
        return false;
      }
    }
    return true;
  };

  if (matchesAt(expectedLine)) {
    return expectedLine;
  }
  let found: number | null = null;
  for (let line = 1; line + want.length - 1 <= documentLines.length; line++) {
    if (matchesAt(line)) {
      if (found !== null) {
        return null;
      }
      found = line;
    }
  }
  return found;
}
