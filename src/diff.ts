import * as vscode from 'vscode';
import { commentFor, falsePositiveComment } from './suppress.ts';
import type { Finding } from './types.ts';

export const FIX_SCHEME = 'lory-fix';

/** Where a finding's reviewed code is now (0-based, inclusive). */
export interface FixLocation {
  startLine: number;
  endLine: number;
}

/**
 * What the fix helpers need from the analyzer: where the reviewed code is now,
 * and a way to stop showing a finding once it has been dealt with.
 */
export interface FindingTracker {
  /** Null when the code changed since the review, so a fix would be a guess. */
  locate(document: vscode.TextDocument, finding: Finding): FixLocation | null;
  dismiss(uri: vscode.Uri, finding: Finding): void;
}

const STALE_MESSAGE =
  'The code for this finding changed since Lory reviewed it. Scan the file again before applying the fix.';

/**
 * TextDocumentContentProvider providing virtual documents representing
 * proposed code fixes for side-by-side diff previews.
 */
export class LoryDiffProvider implements vscode.TextDocumentContentProvider {
  private readonly previews = new Map<string, string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  private counter = 0;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.previews.get(uri.toString()) ?? '';
  }

  /** A fresh URI for a preview of `document`. */
  nextUri(document: vscode.TextDocument): vscode.Uri {
    this.counter += 1;
    return vscode.Uri.from({
      scheme: FIX_SCHEME,
      path: document.uri.path,
      query: `preview=${this.counter}`,
    });
  }

  setPreview(uri: vscode.Uri, content: string): void {
    this.previews.set(uri.toString(), content);
    this.onDidChangeEmitter.fire(uri);
  }

  clearPreview(uri: vscode.Uri): void {
    this.previews.delete(uri.toString());
  }

  /** Number of previews held in memory. */
  get size(): number {
    return this.previews.size;
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
    this.previews.clear();
  }
}

/**
 * Generates the full file content with the finding's proposed fix applied at
 * `location`, the verified current position of the reviewed code.
 */
export function generateFixedContent(
  document: vscode.TextDocument,
  finding: Finding,
  location: FixLocation
): string | null {
  if (!finding.fix) {
    return null;
  }
  const { startLine, endLine } = location;
  if (startLine < 0 || endLine < startLine || endLine >= document.lineCount) {
    return null;
  }

  const startOffset = document.offsetAt(new vscode.Position(startLine, 0));
  const endOffset = document.offsetAt(document.lineAt(endLine).range.end);
  const fullText = document.getText();
  return fullText.slice(0, startOffset) + stripTrailingNewline(finding.fix) + fullText.slice(endOffset);
}

/**
 * Opens a side-by-side diff preview between the real document and the proposed
 * fix, and asks whether to apply it. The preview is released however the
 * prompt ends: applied, kept, or dismissed.
 */
export async function previewFindingFix(
  document: vscode.TextDocument,
  finding: Finding,
  diffProvider: LoryDiffProvider,
  tracker: FindingTracker
): Promise<void> {
  if (!finding.fix) {
    void vscode.window.showInformationMessage(
      `No automated quick fix is available for "${finding.title}".`
    );
    return;
  }

  const location = tracker.locate(document, finding);
  const fixedContent = location ? generateFixedContent(document, finding, location) : null;
  if (fixedContent === null) {
    void vscode.window.showWarningMessage(STALE_MESSAGE);
    return;
  }

  const previewUri = diffProvider.nextUri(document);
  diffProvider.setPreview(previewUri, fixedContent);
  try {
    await vscode.commands.executeCommand(
      'vscode.diff',
      document.uri,
      previewUri,
      `Original ↔ Lory Fix: ${finding.title}`,
      { preview: true }
    );

    const choice = await vscode.window.showInformationMessage(
      `Apply Lory's suggested fix for "${finding.title}"?`,
      'Apply Fix',
      'Keep Original'
    );
    if (choice === 'Apply Fix') {
      // Located again: the file may have been edited while the diff was open.
      await applyFixToDocument(document, finding, tracker);
    }
  } finally {
    await closeDiffTabs(previewUri);
    diffProvider.clearPreview(previewUri);
  }
}

/** Close any diff editor still showing `previewUri`. Best effort. */
async function closeDiffTabs(previewUri: vscode.Uri): Promise<void> {
  const groups = vscode.window.tabGroups;
  if (!groups || typeof vscode.TabInputTextDiff !== 'function') {
    return;
  }
  const target = previewUri.toString();
  const tabs = groups.all
    .flatMap((group) => group.tabs)
    .filter(
      (tab) =>
        tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === target
    );
  if (tabs.length > 0) {
    try {
      await groups.close(tabs, true);
    } catch {
      // Already closed.
    }
  }
}

/**
 * Applies a finding's fix to the lines where its reviewed code is now. Refuses
 * when that code was edited since the review rather than overwrite whatever
 * happens to sit at the old line numbers.
 */
export async function applyFixToDocument(
  document: vscode.TextDocument,
  finding: Finding,
  tracker: FindingTracker
): Promise<boolean> {
  if (!finding.fix) {
    return false;
  }

  const location = tracker.locate(document, finding);
  if (!location || location.endLine >= document.lineCount) {
    void vscode.window.showWarningMessage(STALE_MESSAGE);
    return false;
  }

  const replaceRange = new vscode.Range(
    new vscode.Position(location.startLine, 0),
    document.lineAt(location.endLine).range.end
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, replaceRange, stripTrailingNewline(finding.fix));

  const success = await vscode.workspace.applyEdit(edit);
  if (success) {
    tracker.dismiss(document.uri, finding);
    void vscode.window.showInformationMessage(`Fix applied for "${finding.title}".`);
  } else {
    void vscode.window.showErrorMessage(`Could not apply the fix for "${finding.title}".`);
  }
  return success;
}

/**
 * Mark a finding as a false positive.
 *
 * Lorikeet has no endpoint that accepts false-positive reports for editor
 * reviews yet, so nothing is sent anywhere. The finding is silenced here with
 * a `lory-ignore` comment that records the reason in the code, where a
 * reviewer will see it. "Copy Details" puts a plain-text summary (no source
 * code) on the clipboard for anyone who wants to pass it on to Lorikeet.
 */
export async function reportFalsePositive(
  document: vscode.TextDocument,
  finding: Finding,
  tracker: FindingTracker,
  log?: vscode.LogOutputChannel
): Promise<boolean> {
  const reason = await vscode.window.showInputBox({
    title: `Mark as false positive: ${finding.title}`,
    prompt:
      'Lory will add a lory-ignore comment above this code. Optionally say why it is safe; the reason is kept in the comment.',
    placeHolder: 'e.g. input is validated by the allow-list on line 42',
    ignoreFocusOut: true,
  });
  if (reason === undefined) {
    return false;
  }

  const comment = falsePositiveComment(document.languageId, finding.title, reason);
  const line = await insertIgnoreComment(document, finding, tracker, comment);
  if (line === null) {
    return false;
  }
  const file = vscode.workspace.asRelativePath(document.uri);
  log?.info(`Marked "${finding.title}" in ${file}:${line} as a false positive.`);

  const copy = 'Copy Details';
  const choice = await vscode.window.showInformationMessage(
    `Suppressed "${finding.title}" with a lory-ignore comment. ` +
      'Lory does not send false-positive reports to Lorikeet yet; use Copy Details to pass it on.',
    copy
  );
  if (choice === copy) {
    await vscode.env.clipboard.writeText(
      falsePositiveSummary(finding, file, line + 1, reason)
    );
  }
  return true;
}

/** Silence one finding with a `lory-ignore` comment above its code. */
export async function ignoreFinding(
  document: vscode.TextDocument,
  finding: Finding,
  tracker: FindingTracker
): Promise<boolean> {
  const comment = commentFor(document.languageId, `lory-ignore ${finding.title}`);
  return (await insertIgnoreComment(document, finding, tracker, comment)) !== null;
}

/**
 * Insert `comment` on its own line above the finding's current position and
 * stop showing the finding. Returns the 1-based line of the comment, or null
 * when the code moved or the edit failed (the user has been told why).
 */
async function insertIgnoreComment(
  document: vscode.TextDocument,
  finding: Finding,
  tracker: FindingTracker,
  comment: string
): Promise<number | null> {
  const location = tracker.locate(document, finding);
  if (!location) {
    void vscode.window.showWarningMessage(
      'The code for this finding changed since Lory reviewed it. Scan the file again first.'
    );
    return null;
  }
  const target = document.lineAt(location.startLine);
  const indent = target.text.slice(0, target.firstNonWhitespaceCharacterIndex);
  const edit = new vscode.WorkspaceEdit();
  edit.insert(document.uri, new vscode.Position(location.startLine, 0), `${indent}${comment}\n`);
  if (!(await vscode.workspace.applyEdit(edit))) {
    void vscode.window.showErrorMessage(`Could not add a lory-ignore comment for "${finding.title}".`);
    return null;
  }
  tracker.dismiss(document.uri, finding);
  return location.startLine + 1;
}

/** Plain-text summary of a false positive. Never includes the source code. */
export function falsePositiveSummary(
  finding: Finding,
  file: string,
  line: number,
  reason: string
): string {
  return [
    'Lory false positive',
    `Finding: ${finding.title}`,
    `Severity: ${finding.severity} (confidence ${finding.confidence})`,
    ...(finding.cwe ? [`CWE: ${finding.cwe}`] : []),
    `Location: ${file}:${line}`,
    `Reason: ${reason.trim() || '(none given)'}`,
  ].join('\n');
}

function stripTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, '');
}
