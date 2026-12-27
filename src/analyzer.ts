import { createHash } from 'node:crypto';
import * as vscode from 'vscode';

import { type LoryClient, LoryError } from './client.ts';
import { isExcluded, passesFilter, readConfig, scanBlocker, type LoryConfig } from './config.ts';
import { anchor, isSuppressed, toDiagnostic, type AnchoredFinding } from './diagnostics.ts';
import type { ConsentGate } from './consent.ts';
import { locateSnapshot, shiftSpanAll, sliceLines, type LineChange } from './lines.ts';
import { scanOffline } from './offline.ts';
import type { TokenStore } from './token.ts';
import { SEVERITY_RANK, type Finding, type ReviewRequest } from './types.ts';

export interface ScanRequest {
  document: vscode.TextDocument;
  /** Review only these lines. Absent means the whole file. */
  range?: vscode.Range;
  /** User asked for this directly, so it may prompt and may bypass the cache. */
  explicit?: boolean;
}

export interface ScanState {
  status: 'idle' | 'scanning' | 'error' | 'needs-consent' | 'needs-token' | 'untrusted';
  message?: string;
  counts: Record<string, number>;
}

type StateListener = (state: ScanState) => void;

/** Where a finding's code currently is, verified against the reviewed text. */
export interface LocatedFinding {
  /** 0-based first and last line to replace. */
  startLine: number;
  endLine: number;
}

/**
 * Owns the review lifecycle: when to scan, what to send, what to keep.
 *
 * One in-flight review per document. A new edit aborts the old request rather
 * than racing it, because the old answer is already anchored to line numbers
 * that have moved.
 *
 * Findings are kept per URI independent of whether the document is open, so
 * closing a tab (or VS Code closing a document a workspace scan opened in the
 * background) does not lose them. They are cleared by the Clear commands, by a
 * rescan, or when the file stops being eligible for review.
 */
export class Analyzer implements vscode.Disposable {
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly debounces = new Map<string, NodeJS.Timeout>();
  private readonly inflight = new Map<string, AbortController>();
  /** Document key -> content hash of the last completed review. */
  private readonly reviewed = new Map<string, string>();
  /** Document key -> every finding from the last review, before filtering. */
  private readonly raw = new Map<string, Finding[]>();
  /** Document key -> findings currently displayed. */
  private readonly anchored = new Map<string, AnchoredFinding[]>();
  /** The reviewed source lines behind each finding, for verifying fixes. */
  private readonly snapshots = new WeakMap<Finding, string>();
  private readonly scannedFiles = new Set<string>();
  /** Document key -> why its last workspace scan failed. */
  private readonly failedFiles = new Map<string, string>();
  /** Document key -> last review error, shown when that document is active. */
  private readonly errors = new Map<string, string>();
  private readonly listeners = new Set<StateListener>();
  private readonly onFindingsChangedEmitter = new vscode.EventEmitter<void>();
  /** Fires whenever any finding is added, updated, or cleared. */
  readonly onDidChangeFindings = this.onFindingsChangedEmitter.event;
  /** Error kinds already surfaced, so a background retry loop cannot spam toasts. */
  private readonly warned = new Set<string>();
  private state: ScanState = { status: 'idle', counts: {} };

  constructor(
    private readonly client: LoryClient,
    private readonly consent: ConsentGate,
    private readonly tokens: TokenStore,
    private readonly log: vscode.LogOutputChannel
  ) {
    this.diagnostics = vscode.languages.createDiagnosticCollection('lory');
  }

  onStateChange(listener: StateListener): vscode.Disposable {
    this.listeners.add(listener);
    listener(this.state);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  findingsFor(document: vscode.TextDocument): AnchoredFinding[] {
    return this.anchored.get(key(document)) ?? [];
  }

  /** Automatic reviews never upload code from a workspace the user has not trusted. */
  private trusted(): boolean {
    return vscode.workspace.isTrusted !== false;
  }

  /** Queue a debounced review. Called on every keystroke, so it must stay cheap. */
  schedule(document: vscode.TextDocument): void {
    const config = readConfig(document.uri);
    if (config.scanOn !== 'type' || !this.trusted() || scanBlocker(document, config) !== null) {
      return;
    }

    const id = key(document);
    const existing = this.debounces.get(id);
    if (existing) {
      clearTimeout(existing);
    }

    this.debounces.set(
      id,
      setTimeout(() => {
        this.debounces.delete(id);
        void this.scan({ document });
      }, config.debounceMs)
    );
  }

  /**
   * Run a review now.
   *
   * Safe to call concurrently for different documents; a second call for the
   * same document cancels the first.
   */
  async scan(request: ScanRequest): Promise<void> {
    const { document, range, explicit = false } = request;
    const config = readConfig(document.uri);

    if (!explicit && !this.trusted()) {
      this.refreshState(this.activeDocument());
      return;
    }

    const blocker = scanBlocker(document, config, range);
    if (blocker) {
      if (explicit) {
        void vscode.window.showInformationMessage(blocker);
      }
      return;
    }

    if (!this.tokens.current()) {
      if (config.offlineFallback) {
        this.runOfflineFallback(document, range, config);
      }
      this.publishState({
        status: 'needs-token',
        message: 'Lory requires a Lorikeet Security access token.',
        counts: this.countsFor(document),
      });
      if (explicit) {
        const choice = await vscode.window.showInformationMessage(
          'Lory requires a Lorikeet Security access token to review code.',
          'Sign In with SSO',
          'Set Access Token'
        );
        if (choice === 'Sign In with SSO') {
          await vscode.commands.executeCommand('lory.login');
        } else if (choice === 'Set Access Token') {
          await this.tokens.prompt();
        }
      }
      return;
    }

    if (!(await this.consent.ensure(!explicit))) {
      this.refreshState(this.activeDocument());
      return;
    }

    const id = key(document);
    const text = range ? document.getText(range) : document.getText();
    if (text.trim() === '') {
      return;
    }

    const startLine = range ? range.start.line + 1 : 1;
    const hash = hashOf(text, startLine, config);

    // The same bytes always produce the same review, so re-sending them costs a
    // request and returns what is already on screen. An explicit scan overrides
    // this: asking again is how a developer retries a failed or stale review.
    if (!explicit && !range && this.reviewed.get(id) === hash) {
      return;
    }

    this.cancel(id);
    const controller = new AbortController();
    this.inflight.set(id, controller);

    // Anchoring is done against the version the review was requested for. If the
    // document changes underneath, the results are dropped rather than applied
    // to lines that no longer hold the reviewed code.
    const version = document.version;
    const previous = this.raw.get(id);
    const mergeSelectionFindings = (incoming: Finding[]): Finding[] => {
      if (!range) {
        return incoming;
      }
      const rangeStart = range.start.line + 1;
      const rangeEnd = range.end.line + 1;
      const kept = (previous ?? []).filter((f) => f.line < rangeStart || f.line > rangeEnd);
      const inRange = incoming.filter((f) => f.line >= rangeStart && f.line <= rangeEnd);
      return [...kept, ...inRange];
    };
    const collected: Finding[] = [];
    let streamedAny = false;
    const payload: ReviewRequest = {
      code: text,
      language: document.languageId,
      filename: basename(document.uri),
      start_line: startLine,
      stream: config.stream,
    };

    this.refreshState(this.activeDocument());
    this.log.info(
      `Reviewing ${payload.filename} (${document.languageId}, ` +
        `lines ${startLine}-${startLine + text.split('\n').length - 1})`
    );

    try {
      const result = await this.client.review(
        payload,
        controller.signal,
        config.stream
          ? (finding) => {
              this.snapshot(finding, text, startLine);
              collected.push(finding);
              if (document.version === version && !controller.signal.aborted) {
                streamedAny = true;
                this.render(document, mergeSelectionFindings(collected), config);
              }
            }
          : undefined
      );

      if (controller.signal.aborted) {
        return;
      }
      if (document.version !== version) {
        this.log.debug('Document changed during review; discarding results.');
        return;
      }

      for (const finding of result.findings) {
        this.snapshot(finding, text, startLine);
      }
      if (!range) {
        this.reviewed.set(id, hash);
      }
      this.errors.delete(id);
      this.failedFiles.delete(id);
      this.render(document, mergeSelectionFindings(result.findings), config);
      this.log.info(
        `${result.findings.length} finding(s) in ${payload.filename}. ${result.summary}` +
          (result.meta?.tier ? ` [${result.meta.tier} tier]` : '')
      );
      // A review got through, so whatever was previously broken is not any more.
      this.warned.clear();
    } catch (err) {
      if (err instanceof LoryError && err.kind === 'cancelled') {
        return;
      }
      // A failed stream leaves a prefix of the review on screen, which reads as
      // "clean past this point". Put back what was shown before the review.
      if (streamedAny) {
        if (previous && document.version === version) {
          this.render(document, previous, config);
        } else {
          this.removeKey(id, document.uri);
        }
      }
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(`Review failed: ${message}`);

      if (
        config.offlineFallback &&
        err instanceof LoryError &&
        (err.kind === 'transport' || err.kind === 'server') &&
        document.version === version
      ) {
        const offlineCount = this.runOfflineFallback(document, range, config);
        this.errors.delete(id);
        this.failedFiles.delete(id);
        this.log.warn(
          `Server unreachable; ran offline fallback rules (${offlineCount} finding(s) in ${payload.filename}).`
        );
        return;
      }

      this.errors.set(id, message);
      this.warn(err, explicit);
    } finally {
      if (this.inflight.get(id) === controller) {
        this.inflight.delete(id);
      }
      this.refreshState(this.activeDocument());
    }
  }

  /** Run zero-dependency offline rules locally and render any matches. */
  private runOfflineFallback(
    document: vscode.TextDocument,
    range: vscode.Range | undefined,
    config: LoryConfig
  ): number {
    const text = range ? document.getText(range) : document.getText();
    if (text.trim() === '') {
      return 0;
    }
    const startLine = range ? range.start.line + 1 : 1;
    const findings = scanOffline(text, { language: document.languageId, startLine });
    for (const finding of findings) {
      this.snapshot(finding, text, startLine);
    }
    this.render(document, findings, config);
    return findings.length;
  }

  /** Remember the reviewed lines behind a finding. */
  private snapshot(finding: Finding, text: string, startLine: number): void {
    const lines = sliceLines(
      text,
      finding.line - startLine + 1,
      (finding.end_line ?? finding.line) - startLine + 1
    );
    if (lines !== null) {
      this.snapshots.set(finding, lines);
    }
  }

  /**
   * Surface a failure the developer can act on, at most once per kind.
   *
   * Rate limiting and a rejected token are both configuration problems rather
   * than transient blips, so they are worth a notification -- but the on-type
   * trigger retries on every pause, and a toast per keystroke is worse than the
   * original problem. The latch clears on the next successful review.
   */
  private warn(err: unknown, explicit: boolean): void {
    if (!(err instanceof LoryError)) {
      return;
    }
    if (err.kind !== 'rate-limit' && err.kind !== 'auth') {
      if (explicit) {
        void vscode.window.showErrorMessage(`Lory review failed: ${err.message}`);
      }
      return;
    }
    // An explicit scan always answers, even if the same warning was already
    // shown: the developer just asked, and silence would read as a no-op.
    if (!explicit && this.warned.has(err.kind)) {
      return;
    }
    this.warned.add(err.kind);

    const signIn = 'Sign In';
    const setToken = 'Set token';
    void vscode.window
      .showWarningMessage(err.message, ...(err.kind === 'auth' ? [signIn, setToken] : []))
      .then((choice) => {
        if (choice === setToken) {
          void vscode.commands.executeCommand('lory.setToken');
        } else if (choice === signIn) {
          void vscode.commands.executeCommand('lory.login');
        }
      });
  }

  /** Apply findings to the document, dropping suppressed and filtered ones. */
  private render(
    document: vscode.TextDocument,
    findings: Finding[],
    config: LoryConfig,
    notify = true
  ): AnchoredFinding[] {
    const id = key(document);
    const anchoredFindings: AnchoredFinding[] = [];
    const diagnostics: vscode.Diagnostic[] = [];

    this.raw.set(id, findings);

    // A file that is no longer eligible (excluded, language removed, disabled)
    // keeps no findings: a .loryignore edit should make them go away.
    const eligible =
      config.enable &&
      config.languages.includes(document.languageId) &&
      !isExcluded(document.uri, config.exclude);

    const ordered = eligible
      ? [...findings].sort(
          (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.line - b.line
        )
      : [];

    for (const finding of ordered) {
      if (!passesFilter(finding, config) || isSuppressed(document, finding)) {
        continue;
      }
      const range = anchor(document, finding);
      if (!range) {
        this.log.debug(`Dropping finding on line ${finding.line}: no longer anchorable.`);
        continue;
      }
      anchoredFindings.push({ finding, range });
      diagnostics.push(toDiagnostic(finding, range));
    }

    this.anchored.set(id, anchoredFindings);
    this.diagnostics.set(document.uri, diagnostics);
    this.scannedFiles.add(id);
    if (notify) {
      this.onFindingsChangedEmitter.fire();
    }
    return anchoredFindings;
  }

  /**
   * Apply findings for a document scanned during workspace scan. Returns the
   * findings actually displayed after filters and suppressions.
   */
  applyWorkspaceScanResult(
    document: vscode.TextDocument,
    findings: Finding[],
    config: LoryConfig
  ): AnchoredFinding[] {
    const id = key(document);
    const text = document.getText();
    for (const finding of findings) {
      this.snapshot(finding, text, 1);
    }
    this.failedFiles.delete(id);
    this.errors.delete(id);
    this.reviewed.set(id, hashOf(text, 1, config));
    return this.render(document, findings, config);
  }

  /** Record that a file could not be scanned, so it is never shown as Clean. */
  markScanFailed(uri: vscode.Uri, reason: string): void {
    this.failedFiles.set(uri.toString(), reason);
    this.onFindingsChangedEmitter.fire();
  }

  getFailedFiles(): Map<string, string> {
    return new Map(this.failedFiles);
  }

  getAllFindings(): Map<string, AnchoredFinding[]> {
    return new Map(this.anchored);
  }

  getScannedFiles(): string[] {
    return Array.from(this.scannedFiles);
  }

  getAggregateFindingCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const findings of this.anchored.values()) {
      for (const { finding } of findings) {
        counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
      }
    }
    return counts;
  }

  totalFindings(): number {
    let total = 0;
    for (const findings of this.anchored.values()) {
      total += findings.length;
    }
    return total;
  }

  private countsFor(document: vscode.TextDocument): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const { finding } of this.findingsFor(document)) {
      counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
    }
    return counts;
  }

  private activeDocument(): vscode.TextDocument | undefined {
    return vscode.window.activeTextEditor?.document;
  }

  /** Recompute the status bar for whichever document is now in front. */
  refreshState(document: vscode.TextDocument | undefined): void {
    const id = document ? key(document) : undefined;
    if (id && this.inflight.has(id)) {
      this.publishState({ status: 'scanning', counts: this.countsFor(document!) });
      return;
    }
    if (!this.tokens.current()) {
      this.publishState({
        status: 'needs-token',
        message: 'Lory requires an active Lorikeet Security subscription and access token.',
        counts: document ? this.countsFor(document) : {},
      });
      return;
    }
    if (!this.consent.granted()) {
      this.publishState({
        status: 'needs-consent',
        message: 'Lory needs permission to send code for review.',
        counts: {},
      });
      return;
    }
    if (!this.trusted()) {
      this.publishState({
        status: 'untrusted',
        message: 'Automatic reviews are paused until you trust this workspace.',
        counts: document ? this.countsFor(document) : {},
      });
      return;
    }
    const error = id ? this.errors.get(id) : undefined;
    if (error) {
      this.publishState({ status: 'error', message: error, counts: this.countsFor(document!) });
      return;
    }
    this.publishState({
      status: 'idle',
      counts: document ? this.countsFor(document) : {},
    });
  }

  /**
   * Keep findings attached to their code while the document is edited.
   *
   * Lines inserted or removed above a finding move it; the findings are then
   * re-rendered, which also drops one the developer just silenced with an
   * inserted `lory-ignore` comment, in every scan mode.
   */
  onDocumentChanged(event: vscode.TextDocumentChangeEvent): void {
    const id = key(event.document);
    const findings = this.raw.get(id);
    if (!findings || findings.length === 0 || event.contentChanges.length === 0) {
      return;
    }
    const changes: LineChange[] = event.contentChanges.map((c) => ({
      startLine: c.range.start.line,
      startCharacter: c.range.start.character,
      endLine: c.range.end.line,
      endCharacter: c.range.end.character,
      text: c.text,
    }));
    let moved = false;
    for (const finding of findings) {
      const before = { line: finding.line, endLine: finding.end_line ?? finding.line };
      const after = shiftSpanAll(before, changes);
      if (after.line !== before.line || after.endLine !== before.endLine) {
        moved = true;
        finding.line = Math.max(1, after.line);
        if (after.endLine > finding.line) {
          finding.end_line = after.endLine;
        } else {
          delete finding.end_line;
        }
      }
    }
    const shownBefore = this.anchored.get(id)?.length ?? 0;
    const shown = this.render(event.document, findings, readConfig(event.document.uri), false);
    if (moved || shown.length !== shownBefore) {
      this.onFindingsChangedEmitter.fire();
      this.refreshState(this.activeDocument());
    }
  }

  /**
   * Where a finding's code is now, or null when it changed since the review.
   * Used before applying a fix so it never overwrites the wrong lines.
   */
  locate(document: vscode.TextDocument, finding: Finding): LocatedFinding | null {
    const lines: string[] = [];
    for (let i = 0; i < document.lineCount; i++) {
      lines.push(document.lineAt(i).text);
    }
    const snapshot = this.snapshots.get(finding);
    const span = (finding.end_line ?? finding.line) - finding.line;
    if (snapshot === undefined) {
      return null;
    }
    const line = locateSnapshot(lines, snapshot, finding.line);
    if (line === null) {
      return null;
    }
    return { startLine: line - 1, endLine: line - 1 + span };
  }

  /** Stop showing one finding (after a fix or a suppression). */
  dismiss(uri: vscode.Uri, finding: Finding): void {
    const id = uri.toString();
    const raw = this.raw.get(id);
    if (raw) {
      this.raw.set(
        id,
        raw.filter((f) => f !== finding)
      );
    }
    const shown = this.anchored.get(id);
    if (shown) {
      const remaining = shown.filter((a) => a.finding !== finding);
      this.anchored.set(id, remaining);
      this.diagnostics.set(
        uri,
        remaining.map((a) => toDiagnostic(a.finding, a.range))
      );
    }
    this.onFindingsChangedEmitter.fire();
    this.refreshState(this.activeDocument());
  }

  clear(document: vscode.TextDocument): void {
    this.cancel(key(document));
    this.removeKey(key(document), document.uri);
    this.refreshState(document);
  }

  private removeKey(id: string, uri: vscode.Uri): void {
    this.diagnostics.delete(uri);
    this.raw.delete(id);
    this.anchored.delete(id);
    this.reviewed.delete(id);
    this.scannedFiles.delete(id);
    this.failedFiles.delete(id);
    this.errors.delete(id);
    this.onFindingsChangedEmitter.fire();
  }

  clearAll(): void {
    for (const controller of this.inflight.values()) {
      controller.abort();
    }
    this.inflight.clear();
    for (const timer of this.debounces.values()) {
      clearTimeout(timer);
    }
    this.debounces.clear();
    this.diagnostics.clear();
    this.raw.clear();
    this.anchored.clear();
    this.reviewed.clear();
    this.scannedFiles.clear();
    this.failedFiles.clear();
    this.errors.clear();
    this.refreshState(this.activeDocument());
    this.onFindingsChangedEmitter.fire();
  }

  /** Forget cached hashes so the next scan re-reviews. Used when settings change. */
  invalidateCache(): void {
    this.reviewed.clear();
  }

  /** Re-apply filters and suppressions to what is already on screen. */
  rerender(document: vscode.TextDocument): void {
    const existing = this.raw.get(key(document));
    if (!existing) {
      return;
    }
    this.render(document, existing, readConfig(document.uri));
  }

  /**
   * Re-apply settings and policy files to every file with findings, open or
   * not. Closed files are opened (without showing them) to re-check
   * suppressions and anchoring.
   */
  async rerenderAll(): Promise<void> {
    const open = new Map<string, vscode.TextDocument>();
    for (const doc of vscode.workspace.textDocuments ?? []) {
      open.set(key(doc), doc);
    }
    for (const id of [...this.raw.keys()]) {
      let doc = open.get(id);
      if (!doc) {
        const uri = vscode.Uri.parse(id);
        if (uri.scheme !== 'file') {
          continue;
        }
        try {
          doc = await vscode.workspace.openTextDocument(uri);
        } catch {
          // The file is gone; its findings go with it.
          this.removeKey(id, uri);
          continue;
        }
      }
      this.rerender(doc);
    }
    this.refreshState(this.activeDocument());
  }

  /**
   * A document closed. Its findings stay (in the tree and the Problems panel)
   * until cleared or rescanned; only pending work for it stops. Untitled
   * buffers are gone for good once closed, so they are dropped entirely.
   */
  forget(document: vscode.TextDocument): void {
    const id = key(document);
    this.cancel(id);
    if (document.uri.scheme === 'untitled') {
      this.removeKey(id, document.uri);
    }
  }

  private cancel(id: string): void {
    const timer = this.debounces.get(id);
    if (timer) {
      clearTimeout(timer);
      this.debounces.delete(id);
    }
    this.inflight.get(id)?.abort();
    this.inflight.delete(id);
  }

  private publishState(state: ScanState): void {
    this.state = state;
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  dispose(): void {
    this.clearAll();
    this.diagnostics.dispose();
    this.listeners.clear();
    this.onFindingsChangedEmitter.dispose();
  }
}

function key(document: vscode.TextDocument): string {
  return document.uri.toString();
}

function basename(uri: vscode.Uri): string {
  const parts = uri.path.split('/');
  return parts[parts.length - 1] || 'untitled';
}

/**
 * Cache key.
 *
 * Covers the settings that change what comes back, so tightening
 * `minimumSeverity` and scanning again is not a silent no-op.
 */
function hashOf(text: string, startLine: number, config: LoryConfig): string {
  return createHash('sha256')
    .update(`${startLine} ${config.minimumSeverity} ${config.minimumConfidence} `)
    .update(text)
    .digest('hex');
}
