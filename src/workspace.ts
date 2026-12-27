import * as vscode from 'vscode';
import { LoryError, type LoryClient } from './client.ts';
import type { ConsentGate } from './consent.ts';
import type { TokenStore } from './token.ts';
import type { Analyzer } from './analyzer.ts';
import { MAX_REVIEW_BYTES, isExcluded, readConfig, scanBlocker } from './config.ts';
import { describeOutcome, isBinaryPath, type ScanOutcome, type StopReason } from './scanReport.ts';
import type { ReviewResult, Severity, WorkspaceScanSummary } from './types.ts';

export interface WorkspaceScanOptions {
  concurrency?: number;
}

/** Directories never worth sending, whatever the settings say. */
const ALWAYS_EXCLUDED = '**/{node_modules,.git}/**';
const MAX_FILES = 2000;
/** Per-request retries on HTTP 429 before counting against the batch limit. */
const MAX_RATE_LIMIT_RETRIES = 2;
/** Fallback pause after a 429 without Retry-After. */
const DEFAULT_BACKOFF_SEC = 30;
/** Longest the scan will wait out a rate limit before giving up. */
const MAX_BACKOFF_SEC = 120;
/** Consecutive rate-limited requests before the batch stops. */
const MAX_RATE_LIMIT_HITS = 3;

/** Minimal slice of the built-in Git extension's API. */
interface GitApi {
  repositories: Array<{
    state: {
      workingTreeChanges: Array<{ uri: vscode.Uri }>;
      indexChanges: Array<{ uri: vscode.Uri }>;
      untrackedChanges?: Array<{ uri: vscode.Uri }>;
      mergeChanges?: Array<{ uri: vscode.Uri }>;
    };
  }>;
}

/**
 * Batch reviews: the whole workspace, an Explorer selection, or the files Git
 * reports as changed.
 *
 * Per-file settings and policy decide what is eligible, and cheap checks
 * (exclusions, binary extensions, size) run before a file is opened. A
 * rejected token stops the batch, a rate limit pauses it, and failures are
 * counted and recorded so a failed file is never shown as clean.
 */
export class WorkspaceScanner {
  constructor(
    private readonly client: LoryClient,
    private readonly consent: ConsentGate,
    private readonly tokens: TokenStore,
    private readonly analyzer: Analyzer,
    private readonly log: vscode.LogOutputChannel
  ) {}

  /** Every eligible file in the open workspace folders. */
  async scanWorkspace(options?: WorkspaceScanOptions): Promise<WorkspaceScanSummary | null> {
    return this.run('Scanning workspace', options, (token) =>
      vscode.workspace.findFiles('**/*', ALWAYS_EXCLUDED, MAX_FILES, token)
    );
  }

  /** Files and folders picked in the Explorer. Folders are scanned recursively. */
  async scanResources(resources: vscode.Uri[], options?: WorkspaceScanOptions): Promise<WorkspaceScanSummary | null> {
    if (resources.length === 0) {
      void vscode.window.showInformationMessage('Select files or folders in the Explorer for Lory to scan.');
      return null;
    }
    return this.run('Scanning selection', options, async (token) => {
      const found: vscode.Uri[] = [];
      for (const resource of resources) {
        let isDirectory = false;
        try {
          isDirectory = ((await vscode.workspace.fs.stat(resource)).type & vscode.FileType.Directory) !== 0;
        } catch {
          continue;
        }
        if (!isDirectory) {
          found.push(resource);
          continue;
        }
        const remaining = MAX_FILES - found.length;
        if (remaining <= 0) {
          break;
        }
        found.push(
          ...(await vscode.workspace.findFiles(
            new vscode.RelativePattern(resource, '**/*'),
            ALWAYS_EXCLUDED,
            remaining,
            token
          ))
        );
      }
      return dedupe(found).slice(0, MAX_FILES);
    });
  }

  /** Staged, unstaged, and untracked files in every Git repository. */
  async scanChanged(options?: WorkspaceScanOptions): Promise<WorkspaceScanSummary | null> {
    const git = await gitApi();
    if (!git) {
      void vscode.window.showWarningMessage('Lory could not find the built-in Git extension.');
      return null;
    }
    const changed: vscode.Uri[] = [];
    for (const repo of git.repositories) {
      const s = repo.state;
      for (const change of [
        ...s.workingTreeChanges,
        ...s.indexChanges,
        ...(s.untrackedChanges ?? []),
        ...(s.mergeChanges ?? []),
      ]) {
        if (change.uri.scheme === 'file') {
          changed.push(change.uri);
        }
      }
    }
    if (changed.length === 0) {
      void vscode.window.showInformationMessage('No changed files to scan.');
      return null;
    }
    return this.run('Scanning changed files', options, async () => dedupe(changed).slice(0, MAX_FILES));
  }

  private async run(
    title: string,
    options: WorkspaceScanOptions | undefined,
    discover: (token: vscode.CancellationToken) => Thenable<vscode.Uri[]>
  ): Promise<WorkspaceScanSummary | null> {
    const concurrency = Math.max(1, Math.min(options?.concurrency ?? 4, 8));

    if (!this.tokens.current()) {
      const choice = await vscode.window.showInformationMessage(
        'Lory requires a Lorikeet Security access token to scan files.',
        'Sign In with SSO',
        'Set Access Token'
      );
      if (choice === 'Sign In with SSO') {
        void vscode.commands.executeCommand('lory.login');
      } else if (choice === 'Set Access Token') {
        await this.tokens.prompt();
      }
      return null;
    }

    // A batch uploads many files at once, so an untrusted workspace (a freshly
    // cloned repository, say) gets an explicit confirmation first.
    if (vscode.workspace.isTrusted === false) {
      const go = 'Scan Anyway';
      const choice = await vscode.window.showWarningMessage(
        'This workspace is not trusted. Send its files to Lorikeet Security for review anyway?',
        { modal: true },
        go
      );
      if (choice !== go) {
        return null;
      }
    }

    if (!(await this.consent.ensure(false))) {
      void vscode.window.showInformationMessage('Lory needs consent to review code. Scan cancelled.');
      return null;
    }

    const startTime = Date.now();
    this.log.info(`${title}...`);

    return vscode.window.withProgress<WorkspaceScanSummary | null>(
      { location: vscode.ProgressLocation.Notification, title: `Lory: ${title}`, cancellable: true },
      async (progress, cancellationToken) => {
        progress.report({ message: 'Finding files...' });
        const discovered = await discover(cancellationToken);
        if (cancellationToken.isCancellationRequested) {
          return null;
        }
        if (discovered.length >= MAX_FILES) {
          this.log.warn(`Workspace file discovery reached the ${MAX_FILES}-file limit; some files may not be scanned.`);
          void vscode.window.showWarningMessage(
            `Lory workspace scan was capped at ${MAX_FILES} files. Use .loryignore or lory.exclude to narrow the scan.`
          );
        }

        const outcome: ScanOutcome = {
          candidates: 0,
          scanned: 0,
          skipped: 0,
          failed: 0,
          findings: 0,
          bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
          stopped: undefined,
        };

        // Cheap filters first, each with the policy of the file's own folder.
        const queue: vscode.Uri[] = [];
        for (const uri of discovered) {
          if (uri.scheme !== 'file' || isBinaryPath(uri.path)) {
            continue;
          }
          const fileConfig = readConfig(uri);
          if (!fileConfig.enable || isExcluded(uri, fileConfig.exclude)) {
            continue;
          }
          queue.push(uri);
        }
        outcome.candidates = queue.length;
        this.log.info(`${queue.length} candidate file(s) after exclusions.`);
        if (queue.length === 0) {
          void vscode.window.showInformationMessage('No eligible source files found to scan.');
          return null;
        }

        const total = queue.length;
        let processed = 0;
        let stop: StopReason;
        let rateLimitHits = 0;
        let pausedUntil = 0;
        const inflight = new Set<AbortController>();
        const halt = (reason: StopReason): void => {
          stop ??= reason;
          for (const c of inflight) {
            c.abort();
          }
        };
        const cancelSub = cancellationToken.onCancellationRequested(() => halt('cancelled'));

        const tick = (rel: string, note: string): void => {
          processed += 1;
          progress.report({
            increment: 100 / total,
            message: `(${processed}/${total}) ${rel}${note ? ` - ${note}` : ''}`,
          });
        };

        const worker = async (): Promise<void> => {
          while (queue.length > 0 && stop === undefined) {
            const wait = pausedUntil - Date.now();
            if (wait > 0) {
              await sleep(wait, cancellationToken);
              continue;
            }
            const uri = queue.shift();
            if (!uri) {
              break;
            }
            const rel = vscode.workspace.asRelativePath(uri);

            let document: vscode.TextDocument;
            try {
              const stat = await vscode.workspace.fs.stat(uri);
              if (stat.size > MAX_REVIEW_BYTES * 4) {
                // Clearly over the limit; do not even load it.
                outcome.skipped += 1;
                tick(rel, 'skipped');
                continue;
              }
              document = await vscode.workspace.openTextDocument(uri);
            } catch {
              // Binary or unreadable: not a review failure, just not reviewable.
              outcome.skipped += 1;
              this.log.debug(`Skipping ${rel}: not a readable text file.`);
              tick(rel, 'skipped');
              continue;
            }

            const fileConfig = readConfig(uri);
            const blocker = scanBlocker(document, fileConfig);
            if (blocker) {
              outcome.skipped += 1;
              this.log.debug(`Skipping ${rel}: ${blocker}`);
              tick(rel, 'skipped');
              continue;
            }

            const controller = new AbortController();
            inflight.add(controller);
            try {
              let result: ReviewResult;
              for (let attempt = 0; ; attempt++) {
                try {
                  result = await this.client.review(
                    {
                      code: document.getText(),
                      language: document.languageId,
                      filename: uri.path.split('/').pop() || 'file',
                      start_line: 1,
                      stream: false,
                    },
                    controller.signal
                  );
                  break;
                } catch (err) {
                  if (
                    err instanceof LoryError &&
                    err.kind === 'rate-limit' &&
                    attempt < MAX_RATE_LIMIT_RETRIES &&
                    stop === undefined &&
                    !cancellationToken.isCancellationRequested
                  ) {
                    const backoffSec =
                      err.retryAfterSec !== undefined
                        ? Math.max(0, Math.min(err.retryAfterSec, MAX_BACKOFF_SEC))
                        : Math.min(DEFAULT_BACKOFF_SEC * 2 ** attempt, MAX_BACKOFF_SEC);
                    this.log.info(
                      `Rate limited on ${rel}; retrying in ${backoffSec}s (attempt ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES}).`
                    );
                    pausedUntil = Math.max(pausedUntil, Date.now() + backoffSec * 1000);
                    progress.report({ message: `Rate limited; retrying in ${backoffSec}s...` });
                    await sleep(backoffSec * 1000, cancellationToken, controller.signal);
                    if (stop !== undefined || cancellationToken.isCancellationRequested) {
                      throw new LoryError('Cancelled', 'cancelled');
                    }
                    continue;
                  }
                  throw err;
                }
              }
              if (stop !== undefined) {
                break;
              }
              rateLimitHits = 0;
              const shown = this.analyzer.applyWorkspaceScanResult(document, result.findings, fileConfig);
              outcome.scanned += 1;
              outcome.findings += shown.length;
              for (const { finding } of shown) {
                outcome.bySeverity[finding.severity as Severity] += 1;
              }
              tick(rel, shown.length > 0 ? `${shown.length} finding(s)` : '');
            } catch (err) {
              if (err instanceof LoryError && err.kind === 'cancelled') {
                break;
              }
              if (err instanceof LoryError && err.kind === 'auth') {
                this.log.warn(`Access token rejected while scanning ${rel}; stopping.`);
                halt('auth');
                void vscode.window
                  .showWarningMessage(err.message, 'Sign In', 'Set Token')
                  .then((choice) => {
                    if (choice === 'Sign In') {
                      void vscode.commands.executeCommand('lory.login');
                    } else if (choice === 'Set Token') {
                      void vscode.commands.executeCommand('lory.setToken');
                    }
                  });
                break;
              }
              if (err instanceof LoryError && err.kind === 'rate-limit') {
                rateLimitHits += 1;
                const delay = Math.min(err.retryAfterSec ?? DEFAULT_BACKOFF_SEC * rateLimitHits, MAX_BACKOFF_SEC);
                if (rateLimitHits >= MAX_RATE_LIMIT_HITS) {
                  this.log.warn('Rate limited repeatedly; stopping the scan.');
                  queue.unshift(uri);
                  halt('rate-limit');
                  break;
                }
                this.log.info(`Rate limited; pausing ${delay}s before continuing.`);
                pausedUntil = Math.max(pausedUntil, Date.now() + delay * 1000);
                progress.report({ message: `Rate limited; resuming in ${delay}s...` });
                queue.unshift(uri);
                continue;
              }
              const msg = err instanceof Error ? err.message : String(err);
              outcome.failed += 1;
              this.analyzer.markScanFailed(uri, msg);
              this.log.warn(`Failed scanning ${rel}: ${msg}`);
              tick(rel, 'failed');
            } finally {
              inflight.delete(controller);
            }
          }
        };

        try {
          await Promise.all(Array.from({ length: concurrency }, () => worker()));
        } finally {
          cancelSub.dispose();
        }

        outcome.stopped = stop;
        const durationMs = Date.now() - startTime;
        const { level, message } = describeOutcome(outcome);
        this.log.info(`${message} (${(durationMs / 1000).toFixed(1)}s)`);

        const view = outcome.findings > 0 ? 'View Findings' : undefined;
        const log = outcome.failed > 0 ? 'Show Log' : undefined;
        const buttons = [view, log].filter((b): b is string => b !== undefined);
        const shown =
          level === 'warn'
            ? vscode.window.showWarningMessage(message, ...buttons)
            : vscode.window.showInformationMessage(message, ...buttons);
        void shown.then((chosen) => {
          if (chosen === view) {
            void vscode.commands.executeCommand('lory.findingsView.focus');
          } else if (chosen === log) {
            void vscode.commands.executeCommand('lory.showOutput');
          }
        });

        return {
          totalFiles: total,
          filesScanned: outcome.scanned,
          totalFindings: outcome.findings,
          findingsBySeverity: outcome.bySeverity,
          durationMs,
          errors: outcome.failed,
        };
      }
    );
  }
}

function dedupe(uris: vscode.Uri[]): vscode.Uri[] {
  const seen = new Set<string>();
  return uris.filter((u) => {
    const k = u.toString();
    if (seen.has(k)) {
      return false;
    }
    seen.add(k);
    return true;
  });
}

function sleep(ms: number, token: vscode.CancellationToken, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || token.isCancellationRequested || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    const sub = token.onCancellationRequested(done);
    signal?.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      sub.dispose();
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

async function gitApi(): Promise<GitApi | undefined> {
  const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
  if (!ext) {
    return undefined;
  }
  try {
    const exports = ext.isActive ? ext.exports : await ext.activate();
    return exports.getAPI(1);
  } catch {
    return undefined;
  }
}
