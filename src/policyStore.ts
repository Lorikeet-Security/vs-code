import * as vscode from 'vscode';
import { parseLoryIgnore, parseLorikeetJson, type LorikeetJsonConfig } from './policy.ts';

/**
 * Manages repository-level `.loryignore` and `.lorikeet.json` policy files.
 *
 * Each workspace folder has its own policy. A file is governed by the policy of
 * the folder that contains it; patterns from one root never leak into another.
 * Changes are announced through `onDidChangePolicy` so findings, context keys,
 * and the trees can be re-evaluated without a reload.
 */
export class PolicyStore implements vscode.Disposable {
  private readonly ignores = new Map<string, string[]>();
  private readonly configs = new Map<string, LorikeetJsonConfig>();
  private watcher: vscode.FileSystemWatcher | undefined;
  private readonly onDidChangePolicyEmitter = new vscode.EventEmitter<void>();
  /** Fires after any policy file is created, edited, or deleted, or folders change. */
  readonly onDidChangePolicy = this.onDidChangePolicyEmitter.event;
  /** Serialises reloads so a burst of file events cannot interleave. */
  private reloading: Promise<void> = Promise.resolve();

  async initialise(): Promise<vscode.Disposable> {
    await this.reloadAll();

    this.watcher = vscode.workspace.createFileSystemWatcher('**/.{loryignore,lorikeet.json}');
    const onTouch = (): void => {
      this.reloading = this.reloading
        .then(() => this.reloadAll())
        .then(() => this.onDidChangePolicyEmitter.fire())
        .catch(() => undefined);
    };

    const subscriptions = [
      this.watcher.onDidChange(onTouch),
      this.watcher.onDidCreate(onTouch),
      this.watcher.onDidDelete(onTouch),
      vscode.workspace.onDidChangeWorkspaceFolders?.(onTouch),
    ].filter((d): d is vscode.Disposable => d !== undefined);

    return new vscode.Disposable(() => {
      for (const d of subscriptions) {
        d.dispose();
      }
      this.watcher?.dispose();
    });
  }

  async reloadAll(): Promise<void> {
    const ignores = new Map<string, string[]>();
    const configs = new Map<string, LorikeetJsonConfig>();

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const folderKey = folder.uri.toString();
      const ignore = await readText(vscode.Uri.joinPath(folder.uri, '.loryignore'));
      if (ignore !== undefined) {
        ignores.set(folderKey, parseLoryIgnore(ignore));
      }
      const json = await readText(vscode.Uri.joinPath(folder.uri, '.lorikeet.json'));
      if (json !== undefined) {
        try {
          configs.set(folderKey, parseLorikeetJson(json));
        } catch {
          // A half-typed .lorikeet.json is ignored until it parses again.
        }
      }
    }

    // Swap in one step so a lookup never sees a half-built policy.
    this.ignores.clear();
    this.configs.clear();
    for (const [k, v] of ignores) {
      this.ignores.set(k, v);
    }
    for (const [k, v] of configs) {
      this.configs.set(k, v);
    }
  }

  /**
   * The folder whose policy governs `scope`. Without a scope, only a
   * single-folder workspace has an unambiguous answer.
   */
  private folderKey(scope?: vscode.Uri): string | undefined {
    if (scope) {
      return vscode.workspace.getWorkspaceFolder(scope)?.uri.toString();
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.length === 1 ? folders[0]?.uri.toString() : undefined;
  }

  getIgnorePatterns(scope?: vscode.Uri): string[] {
    const k = this.folderKey(scope);
    return k ? (this.ignores.get(k) ?? []) : [];
  }

  getJsonConfig(scope?: vscode.Uri): LorikeetJsonConfig {
    const k = this.folderKey(scope);
    return k ? (this.configs.get(k) ?? {}) : {};
  }

  dispose(): void {
    this.watcher?.dispose();
    this.onDidChangePolicyEmitter.dispose();
    this.ignores.clear();
    this.configs.clear();
  }
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const data = await vscode.workspace.fs.readFile(uri);
    return new TextDecoder('utf-8').decode(data);
  } catch {
    return undefined;
  }
}
