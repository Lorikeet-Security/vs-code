import * as vscode from 'vscode';

import { isExplainAction, renderExplanationHtml, type ExplainAction } from './explainHtml.ts';
import { makeNonce } from './html.ts';
import type { Finding } from './types.ts';

/**
 * One reusable panel for finding explanations.
 *
 * Replaces the old untitled-Markdown-plus-preview pair, which left two tabs
 * behind per explanation and offered no way to act on the finding. The page
 * only says which button was pressed; the finding and file it acts on are
 * held here, never taken from the page.
 */
export class ExplainPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private current: { finding: Finding; uri: vscode.Uri | undefined } | undefined;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private readonly onAction: (action: ExplainAction, finding: Finding, uri: vscode.Uri) => Promise<void>,
    private readonly log?: vscode.LogOutputChannel
  ) {}

  show(finding: Finding, uri: vscode.Uri | undefined): void {
    this.current = { finding, uri };
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'lory.explain',
        'Lory Finding',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
        { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: false }
      );
      this.subscriptions.push(
        this.panel.onDidDispose(() => {
          this.panel = undefined;
          this.current = undefined;
          this.releaseSubscriptions();
        }),
        this.panel.webview.onDidReceiveMessage((message: unknown) => {
          const action = (message as { action?: unknown } | null)?.action;
          const target = this.current;
          if (!isExplainAction(action) || !target?.uri) {
            return;
          }
          void this.onAction(action, target.finding, target.uri).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.log?.error(`Explain action "${action}" failed: ${msg}`);
            void vscode.window.showErrorMessage(`Lory action failed: ${msg}`);
          });
        })
      );
    } else {
      this.panel.reveal(vscode.ViewColumn.Beside, false);
    }

    this.panel.title = `Lory: ${finding.title}`;
    this.panel.webview.html = renderExplanationHtml({
      finding,
      file: uri ? vscode.workspace.asRelativePath(uri) : 'unknown file',
      actionable: uri !== undefined,
      nonce: makeNonce(),
      cspSource: this.panel.webview.cspSource,
    });
  }

  private releaseSubscriptions(): void {
    for (const d of this.subscriptions.splice(0)) {
      d.dispose();
    }
  }

  dispose(): void {
    this.panel?.dispose();
    this.releaseSubscriptions();
  }
}
