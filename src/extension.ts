import * as vscode from 'vscode';

import { Analyzer } from './analyzer.ts';
import { LoryCodeActionProvider } from './actions.ts';
import { LoryClient } from './client.ts';
import { readConfig, scanBlocker, setActivePolicyStore } from './config.ts';
import { ConsentGate } from './consent.ts';
import { StatusBar } from './status.ts';
import { TokenStore } from './token.ts';
import { PolicyStore } from './policyStore.ts';
import { WorkspaceScanner } from './workspace.ts';
import { loginSSO } from './auth.ts';
import { fetchUserInfo, refreshOAuthToken } from './pkce.ts';
import { ExplainPanel } from './explain.ts';
import { registerChatParticipant } from './chat.ts';
import { buildSarif } from './sarif.ts';
import {
  LoryDiffProvider,
  FIX_SCHEME,
  previewFindingFix,
  applyFixToDocument,
  ignoreFinding,
  reportFalsePositive,
  type FindingTracker,
} from './diff.ts';
import {
  LoryFindingsTreeProvider,
  LoryAssetsTreeProvider,
  LoryAccountTreeProvider,
  FindingTreeItem,
  AssetTreeItem,
} from './treeview.ts';
import { isFinding, type Finding } from './types.ts';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('Lory', { log: true });
  context.subscriptions.push(log);

  const policyStore = new PolicyStore();
  setActivePolicyStore(policyStore);
  context.subscriptions.push(policyStore, await policyStore.initialise());

  const tokens = new TokenStore(context.secrets);
  // Resolved per call so a changed lory.baseUrl applies without a reload.
  tokens.setServices({
    refresh: (refreshToken) =>
      refreshOAuthToken(readConfig().baseUrl, refreshToken, (m) => log.warn(m)),
    userInfo: (token) => fetchUserInfo(readConfig().baseUrl, token),
  });
  context.subscriptions.push(tokens, await tokens.initialise());

  const config = readConfig();
  const client = new LoryClient({
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    userAgent: `lory-vscode/${version(context)}`,
    token: tokens.current(),
    // Renews an SSO session shortly before it expires, and once more after a 401.
    getToken: () => tokens.ensureFresh(),
    onUnauthorized: () => tokens.ensureFresh(true),
  });

  const consent = new ConsentGate(context.globalState);
  const analyzer = new Analyzer(client, consent, tokens, log);
  const status = new StatusBar();
  const scanner = new WorkspaceScanner(client, consent, tokens, analyzer, log);
  const diffProvider = new LoryDiffProvider();
  const tracker: FindingTracker = {
    locate: (document, finding) => analyzer.locate(document, finding),
    dismiss: (uri, finding) => analyzer.dismiss(uri, finding),
  };

  const explainPanel = new ExplainPanel(async (action, finding, uri) => {
    if (action === 'open') {
      const document = await vscode.workspace.openTextDocument(uri);
      const at = analyzer.locate(document, finding);
      const line = at ? at.startLine : Math.max(0, finding.line - 1);
      await vscode.window.showTextDocument(document, {
        viewColumn: vscode.ViewColumn.One,
        selection: new vscode.Range(line, 0, line, 0),
      });
      return;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    if (action === 'apply') {
      await applyFixToDocument(document, finding, tracker);
    } else if (action === 'preview') {
      await previewFindingFix(document, finding, diffProvider, tracker);
    } else if (action === 'ignore') {
      await ignoreFinding(document, finding, tracker);
    } else if (action === 'falsePositive') {
      await reportFalsePositive(document, finding, tracker, log);
    }
  }, log);

  context.subscriptions.push(
    analyzer,
    status,
    diffProvider,
    explainPanel,
    vscode.workspace.registerTextDocumentContentProvider(FIX_SCHEME, diffProvider),
    analyzer.onStateChange((state) => status.render(state))
  );

  // Setting the token in another window or via SSO takes effect immediately.
  context.subscriptions.push(
    tokens.onDidChange((token) => {
      client.update({ token });
      log.info(token ? 'Access token configured.' : 'Access token cleared.');
      updateContext(vscode.window.activeTextEditor?.document, tokens);
      analyzer.refreshState(vscode.window.activeTextEditor?.document);
    }),
    tokens.onDidSignOut((reason) => {
      log.warn(`Signed out: ${reason}`);
      void vscode.window.showWarningMessage(reason, 'Sign In').then((choice) => {
        if (choice === 'Sign In') {
          void vscode.commands.executeCommand('lory.login');
        }
      });
    })
  );

  // ── Tree views ───────────────────────────────────────────────────────

  const findingsTreeProvider = new LoryFindingsTreeProvider(analyzer);
  const assetsTreeProvider = new LoryAssetsTreeProvider(analyzer);
  const accountTreeProvider = new LoryAccountTreeProvider(tokens);
  const findingsView = vscode.window.createTreeView('lory.findingsView', {
    treeDataProvider: findingsTreeProvider,
    showCollapseAll: true,
  });
  const updateBadge = (): void => {
    const total = analyzer.totalFindings();
    findingsView.badge =
      total > 0 ? { value: total, tooltip: `${total} open Lory finding${total === 1 ? '' : 's'}` } : undefined;
  };
  updateBadge();

  context.subscriptions.push(
    findingsTreeProvider,
    assetsTreeProvider,
    accountTreeProvider,
    findingsView,
    vscode.window.createTreeView('lory.assetsView', { treeDataProvider: assetsTreeProvider }),
    vscode.window.createTreeView('lory.accountView', { treeDataProvider: accountTreeProvider }),
    analyzer.onDidChangeFindings(updateBadge)
  );

  // ── Editor, settings, policy, and trust events ───────────────────────

  /** Re-apply settings and policy everywhere: cache, findings, context, trees. */
  const reapplyConfiguration = async (): Promise<void> => {
    analyzer.invalidateCache();
    await analyzer.rerenderAll();
    const active = vscode.window.activeTextEditor?.document;
    updateContext(active, tokens);
    analyzer.refreshState(active);
    findingsTreeProvider.refresh();
    assetsTreeProvider.refresh();
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length === 0) {
        return;
      }
      // Move findings with their code first, then queue a fresh review.
      analyzer.onDocumentChanged(event);
      analyzer.schedule(event.document);
    }),

    vscode.workspace.onDidSaveTextDocument((document) => {
      // 'manual' means exactly that. 'type' still scans on save so the file is
      // reviewed whole even when the last edit was inside a debounce window.
      if (readConfig(document.uri).scanOn !== 'manual') {
        void analyzer.scan({ document });
      }
    }),

    vscode.workspace.onDidCloseTextDocument((document) => analyzer.forget(document)),

    vscode.window.onDidChangeActiveTextEditor((editor) => {
      updateContext(editor?.document, tokens);
      analyzer.refreshState(editor?.document);
    }),

    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('lory')) {
        return;
      }
      const next = readConfig();
      client.update({ baseUrl: next.baseUrl, timeoutMs: next.timeoutMs });
      // Filter settings change what is displayed rather than what is found, so
      // visible findings are re-filtered in place instead of re-requested.
      void reapplyConfiguration();
    }),

    policyStore.onDidChangePolicy(() => {
      log.info('Policy file changed; re-applying .loryignore and .lorikeet.json.');
      void reapplyConfiguration();
    }),

    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      updateContext(vscode.window.activeTextEditor?.document, tokens);
      analyzer.refreshState(vscode.window.activeTextEditor?.document);
    })
  );

  // ── Commands ─────────────────────────────────────────────────────────

  /**
   * Resolve the (document, finding) a fix/explain command acts on. Called from
   * a quick fix with (document, finding), from the tree with a FindingTreeItem,
   * or (via a keybinding) with nothing at all, which is answered politely.
   */
  const resolveTarget = async (
    first: unknown,
    second: unknown
  ): Promise<{ document: vscode.TextDocument; finding: Finding } | undefined> => {
    if (first instanceof FindingTreeItem) {
      return { document: await vscode.workspace.openTextDocument(first.uri), finding: first.finding };
    }
    if (isTextDocument(first) && isFinding(second)) {
      return { document: first, finding: second };
    }
    if (first instanceof vscode.Uri && isFinding(second)) {
      return { document: await vscode.workspace.openTextDocument(first), finding: second };
    }
    void vscode.window.showInformationMessage(
      'Pick a finding from the Lory view or a quick fix on a Lory diagnostic.'
    );
    return undefined;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('lory.scanFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showInformationMessage('Open a file for Lory to review.');
        return;
      }
      await analyzer.scan({ document: editor.document, explicit: true });
    }),

    vscode.commands.registerCommand('lory.scanSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage('Select the code for Lory to review.');
        return;
      }
      // Whole lines only: a review of half a statement has no context to work
      // with, and the line numbers must line up with the document either way.
      const selection = new vscode.Range(
        new vscode.Position(editor.selection.start.line, 0),
        editor.document.lineAt(editor.selection.end.line).range.end
      );
      await analyzer.scan({ document: editor.document, range: selection, explicit: true });
    }),

    vscode.commands.registerCommand('lory.scanWorkspace', () => scanner.scanWorkspace()),

    vscode.commands.registerCommand('lory.scanChanged', () => scanner.scanChanged()),

    vscode.commands.registerCommand(
      'lory.scanExplorer',
      async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
        const resources =
          selected && selected.length > 0 ? selected : clicked instanceof vscode.Uri ? [clicked] : [];
        await scanner.scanResources(resources);
      }
    ),

    vscode.commands.registerCommand('lory.clearFile', () => {
      const document = vscode.window.activeTextEditor?.document;
      if (document) {
        analyzer.clear(document);
      }
    }),

    vscode.commands.registerCommand('lory.clearAll', () => analyzer.clearAll()),

    vscode.commands.registerCommand('lory.showOutput', () => log.show(true)),

    vscode.commands.registerCommand('lory.refreshFindings', async () => {
      findingsTreeProvider.refresh();
      assetsTreeProvider.refresh();
      if (tokens.current()) {
        const problem = await tokens.refreshAccount();
        if (problem) {
          void vscode.window.showWarningMessage(problem);
        }
      }
      accountTreeProvider.refresh();
    }),

    vscode.commands.registerCommand('lory.toggleAutoScan', async () => {
      const settings = vscode.workspace.getConfiguration('lory');
      const next = settings.get<string>('scanOn', 'type') === 'type' ? 'save' : 'type';
      await settings.update('scanOn', next, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(
        next === 'type' ? 'Lory will review while you type.' : 'Lory will review on save only.'
      );
    }),

    vscode.commands.registerCommand('lory.resetConsent', async () => {
      await consent.reset();
      analyzer.clearAll();
      void vscode.window.showInformationMessage('Lory will ask again before sending code for review.');
    }),

    vscode.commands.registerCommand('lory.explainFinding', (first: unknown, second: unknown) => {
      if (first instanceof FindingTreeItem) {
        explainPanel.show(first.finding, first.uri);
      } else if (isFinding(first)) {
        explainPanel.show(first, second instanceof vscode.Uri ? second : undefined);
      } else {
        void vscode.window.showInformationMessage('Pick a finding in the Lory view to explain.');
      }
    }),

    vscode.commands.registerCommand('lory.previewFix', async (first: unknown, second: unknown) => {
      const target = await resolveTarget(first, second);
      if (target) {
        await previewFindingFix(target.document, target.finding, diffProvider, tracker);
      }
    }),

    vscode.commands.registerCommand('lory.applyFindingFix', async (first: unknown, second: unknown) => {
      const target = await resolveTarget(first, second);
      if (target) {
        await applyFixToDocument(target.document, target.finding, tracker);
      }
    }),

    vscode.commands.registerCommand('lory.reportFalsePositive', async (first: unknown, second: unknown) => {
      const target = await resolveTarget(first, second);
      if (target) {
        await reportFalsePositive(target.document, target.finding, tracker, log);
      }
    }),

    vscode.commands.registerCommand('lory.scanAsset', async (item?: AssetTreeItem) => {
      if (!(item instanceof AssetTreeItem)) {
        void vscode.window.showInformationMessage('Pick a file in the Scanned Assets view to scan.');
        return;
      }
      const doc = await vscode.workspace.openTextDocument(item.uri);
      await analyzer.scan({ document: doc, explicit: true });
    }),

    vscode.commands.registerCommand('lory.login', async () => {
      const result = await loginSSO({ baseUrl: readConfig().baseUrl, tokenStore: tokens, log });
      if (result.success) {
        const who = result.account?.userEmail
          ? ` as ${result.account.userEmail}${result.account.companyName ? ` (${result.account.companyName})` : ''}`
          : '';
        void vscode.window.showInformationMessage(`Signed in to Lorikeet Security${who}.`);
      } else if (result.error) {
        void vscode.window.showErrorMessage(`Sign-in failed: ${result.error}`);
      }
    }),

    vscode.commands.registerCommand('lory.setToken', async () => {
      if (await tokens.prompt()) {
        const email = tokens.getAccountInfo()?.userEmail;
        void vscode.window.showInformationMessage(
          `Lory access token saved${email ? ` for ${email}` : ''}.`
        );
      }
    }),

    vscode.commands.registerCommand('lory.clearToken', async () => {
      await tokens.clear();
      void vscode.window.showInformationMessage(
        'Lory access token removed. Sign in or set a new token to reactivate reviews.'
      );
    }),

    vscode.commands.registerCommand('lory.openDashboard', async () => {
      await vscode.env.openExternal(vscode.Uri.parse(`${readConfig().baseUrl}/talon/dashboard/mcp`));
    }),

    vscode.commands.registerCommand('lory.exportSarif', async () => {
      const allFindings = analyzer.getAllFindings();
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const defaultUri = folder ? vscode.Uri.joinPath(folder, 'lory-report.sarif') : undefined;
      const saveUri = await vscode.window.showSaveDialog({
        ...(defaultUri ? { defaultUri } : {}),
        filters: { 'SARIF Report': ['sarif', 'json'] },
        saveLabel: 'Export SARIF Report',
      });
      if (!saveUri) {
        return;
      }
      const sarif = buildSarif(allFindings, { version: version(context) });
      await vscode.workspace.fs.writeFile(saveUri, Buffer.from(JSON.stringify(sarif, null, 2), 'utf8'));
      const total = analyzer.totalFindings();
      void vscode.window.showInformationMessage(
        `Exported ${total} Lory finding${total === 1 ? '' : 's'} to ${saveUri.fsPath}.`
      );
    })
  );

  // ── Providers ────────────────────────────────────────────────────────

  // Registered for every file and untitled buffer rather than the languages
  // configured at startup: the provider only answers for Lory diagnostics, and
  // a language added later in settings or .lorikeet.json gets quick fixes
  // without a reload.
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      new LoryCodeActionProvider(),
      LoryCodeActionProvider.metadata
    )
  );

  const chatParticipant = registerChatParticipant(analyzer, log);
  if (chatParticipant) {
    context.subscriptions.push(chatParticipant);
  }

  updateContext(vscode.window.activeTextEditor?.document, tokens);
  analyzer.refreshState(vscode.window.activeTextEditor?.document);
  log.info(`Lory active. Endpoint: ${client.reviewUrl}`);

  // Fill in real account details for a token saved before 1.2.0, in the background.
  if (tokens.current() && !tokens.getAccountInfo()?.userEmail) {
    void tokens.refreshAccount().then((problem) => {
      if (problem) {
        log.warn(problem);
      }
    });
  }
}

export function deactivate(): void {
  // Everything is registered in context.subscriptions and disposed by VS Code.
}

/** Drives the `lory.canScan` and `lory.signedIn` when-clauses. */
function updateContext(document: vscode.TextDocument | undefined, tokens: TokenStore): void {
  const canScan =
    document !== undefined && scanBlocker(document, readConfig(document.uri)) === null;
  void vscode.commands.executeCommand('setContext', 'lory.canScan', canScan);
  void vscode.commands.executeCommand('setContext', 'lory.signedIn', tokens.current() !== undefined);
}

function isTextDocument(value: unknown): value is vscode.TextDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    'uri' in value &&
    'getText' in value &&
    typeof (value as { getText: unknown }).getText === 'function'
  );
}

function version(context: vscode.ExtensionContext): string {
  return (context.extension.packageJSON as { version?: string }).version ?? '0.0.0';
}
