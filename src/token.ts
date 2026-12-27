import * as vscode from 'vscode';
import { ACCESS_TOKEN_PATTERN, type AccountInfo } from './types.ts';
import type { TokenResult, UserInfoResult } from './pkce.ts';

export { ACCESS_TOKEN_PATTERN };

const SECRET_KEY = 'lory.accessToken';
const ACCOUNT_KEY = 'lory.accountInfo';
const SESSION_KEY = 'lory.oauthSession';

/** Refresh this long before the access token actually expires. */
const REFRESH_MARGIN_MS = 2 * 60 * 1000;

/** OAuth refresh state, kept beside the access token in SecretStorage. */
export interface OAuthSession {
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt?: number | undefined;
}

/** Network calls the store needs, injected so it stays testable. */
export interface TokenServices {
  refresh(refreshToken: string): Promise<TokenResult>;
  userInfo(token: string): Promise<UserInfoResult>;
}

/**
 * Storage for the required Lorikeet Security `lkmcp_` access token and account metadata.
 *
 * Kept in `SecretStorage` rather than in settings on purpose: `settings.json`
 * is synced, is frequently committed to dotfile repos, and is readable by every
 * other extension in the window. A credential does not belong there.
 *
 * SSO sign-ins also store a rotating refresh token: OAuth access tokens live
 * one hour, so the store renews them shortly before expiry and on a 401.
 */
export class TokenStore {
  private readonly onChanged = new vscode.EventEmitter<string | undefined>();
  /** Fires whenever the stored token changes, including from another window. */
  readonly onDidChange = this.onChanged.event;

  private readonly onAccountChangedEmitter = new vscode.EventEmitter<AccountInfo | undefined>();
  readonly onDidChangeAccount = this.onAccountChangedEmitter.event;

  private readonly onSignedOutEmitter = new vscode.EventEmitter<string>();
  /** Fires with a reason when an SSO session ends because it could not be renewed. */
  readonly onDidSignOut = this.onSignedOutEmitter.event;

  private cached: string | undefined;
  private cachedAccount: AccountInfo | undefined;
  private cachedSession: OAuthSession | undefined;
  private refreshing: Promise<string | undefined> | null = null;
  private services: TokenServices | undefined;

  constructor(private readonly secrets: vscode.SecretStorage) {}

  setServices(services: TokenServices): void {
    this.services = services;
  }

  /** Load the persisted token and start watching for external changes. */
  async initialise(): Promise<vscode.Disposable> {
    this.cached = await this.read();
    this.cachedAccount = await this.readAccount();
    this.cachedSession = await this.readSession();
    return this.secrets.onDidChange(async (event) => {
      // Our own writes update the cache first, so only a genuine external
      // change (another window) produces a second event.
      if (event.key === SECRET_KEY) {
        const next = await this.read();
        if (next !== this.cached) {
          this.cached = next;
          this.onChanged.fire(this.cached);
        }
      } else if (event.key === ACCOUNT_KEY) {
        const next = await this.readAccount();
        if (JSON.stringify(next) !== JSON.stringify(this.cachedAccount)) {
          this.cachedAccount = next;
          this.onAccountChangedEmitter.fire(this.cachedAccount);
        }
      } else if (event.key === SESSION_KEY) {
        this.cachedSession = await this.readSession();
      }
    });
  }

  /** The token as of the last load. Synchronous so the client can read it cheaply. */
  current(): string | undefined {
    return this.cached;
  }

  getAccountInfo(): AccountInfo | undefined {
    return this.cachedAccount;
  }

  getSession(): OAuthSession | undefined {
    return this.cachedSession;
  }

  private async read(): Promise<string | undefined> {
    const value = await this.secrets.get(SECRET_KEY);
    return value && value.trim() !== '' ? value.trim() : undefined;
  }

  private async readAccount(): Promise<AccountInfo | undefined> {
    return parseJson<AccountInfo>(await this.secrets.get(ACCOUNT_KEY));
  }

  private async readSession(): Promise<OAuthSession | undefined> {
    const session = parseJson<OAuthSession>(await this.secrets.get(SESSION_KEY));
    return session && typeof session.refreshToken === 'string' ? session : undefined;
  }

  /**
   * Save a token. Passing `session` records an OAuth refresh token; omitting it
   * (a manually pasted token) drops any previous session.
   */
  async setToken(token: string, info?: AccountInfo, session?: OAuthSession): Promise<void> {
    const cleanToken = token.trim();
    this.cachedSession = session;
    if (session) {
      await this.secrets.store(SESSION_KEY, JSON.stringify(session));
    } else {
      await this.secrets.delete(SESSION_KEY);
    }
    const changed = cleanToken !== this.cached;
    this.cached = cleanToken;
    await this.secrets.store(SECRET_KEY, cleanToken);
    if (changed) {
      this.onChanged.fire(this.cached);
    }

    if (info) {
      await this.setAccountInfo(info);
    }
  }

  async setAccountInfo(info: AccountInfo | undefined): Promise<void> {
    this.cachedAccount = info;
    if (info) {
      await this.secrets.store(ACCOUNT_KEY, JSON.stringify(info));
    } else {
      await this.secrets.delete(ACCOUNT_KEY);
    }
    this.onAccountChangedEmitter.fire(this.cachedAccount);
  }

  /**
   * Return a usable access token, renewing an SSO session when it is close to
   * expiry (or always, with `force`, after the server answered 401).
   *
   * Concurrent callers share one refresh: the server rotates refresh tokens and
   * treats a replayed one as theft, so two parallel refreshes would sign the
   * user out.
   */
  async ensureFresh(force = false): Promise<string | undefined> {
    const session = this.cachedSession;
    if (!session || !this.services) {
      return this.cached;
    }
    const due =
      force || (session.expiresAt !== undefined && session.expiresAt - Date.now() < REFRESH_MARGIN_MS);
    if (!due) {
      return this.cached;
    }
    if (!this.refreshing) {
      this.refreshing = this.doRefresh(session).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(session: OAuthSession): Promise<string | undefined> {
    const result = await this.services!.refresh(session.refreshToken);
    if (result.ok) {
      const { tokens } = result;
      const account: AccountInfo = {
        ...this.cachedAccount,
        authMethod: 'oauth',
        ...(tokens.userEmail ? { userEmail: tokens.userEmail } : {}),
        ...(tokens.companyName ? { companyName: tokens.companyName } : {}),
        ...(tokens.companyId ? { companyId: tokens.companyId } : {}),
        ...(tokens.tier ? { tier: tokens.tier } : {}),
      };
      await this.setToken(tokens.accessToken, account, {
        // A server that stops rotating keeps the old refresh token valid.
        refreshToken: tokens.refreshToken ?? session.refreshToken,
        expiresAt: tokens.expiresAt,
      });
      return this.cached;
    }
    if (result.permanent) {
      await this.clear();
      this.onSignedOutEmitter.fire(`Your Lorikeet SSO session ended (${result.message}). Sign in again.`);
      return undefined;
    }
    // Transient failure: keep the session and let the caller try the old token.
    return this.cached;
  }

  /**
   * Check a token against the OAuth userinfo endpoint.
   * Returns the account on success, `invalid` when the server rejected it, or
   * `unreachable` with a reason when it could not be checked.
   */
  async verify(
    token: string
  ): Promise<{ kind: 'ok'; account: AccountInfo } | { kind: 'invalid' | 'unreachable'; message: string }> {
    if (!this.services) {
      return { kind: 'unreachable', message: 'Verification is unavailable.' };
    }
    const result = await this.services.userInfo(token);
    if (result.ok) {
      return {
        kind: 'ok',
        account: {
          userEmail: result.info.userEmail,
          companyName: result.info.companyName,
          companyId: result.info.companyId,
          ...(result.info.tier ? { tier: result.info.tier } : {}),
        },
      };
    }
    if (result.status === 401 || result.status === 403) {
      return { kind: 'invalid', message: result.message };
    }
    return { kind: 'unreachable', message: result.message };
  }

  /** Refresh the stored account details from userinfo. Returns an error message, if any. */
  async refreshAccount(): Promise<string | undefined> {
    let token = await this.ensureFresh();
    if (!token) {
      return undefined;
    }
    let check = await this.verify(token);
    if (check.kind === 'invalid' && this.cachedSession) {
      token = await this.ensureFresh(true);
      if (!token) {
        return 'Your SSO session has ended. Sign in again.';
      }
      check = await this.verify(token);
    }
    if (check.kind === 'ok') {
      await this.setAccountInfo({
        ...this.cachedAccount,
        ...check.account,
        authMethod: this.cachedSession ? 'oauth' : 'token',
      });
      return undefined;
    }
    return check.kind === 'invalid'
      ? `Your access token was rejected: ${check.message}`
      : `Could not refresh account details: ${check.message}`;
  }

  /**
   * Prompt for a token, verify it with the server, and store it.
   * Returns false if the user backed out or the token was rejected.
   */
  async prompt(): Promise<boolean> {
    for (;;) {
      const entered = await vscode.window.showInputBox({
        title: 'Lory access token',
        prompt: 'Required. Connects your editor to your active Lorikeet Security subscription.',
        placeHolder: 'lkmcp_...',
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => {
          const trimmed = value.trim();
          if (trimmed === '') {
            return 'Paste a token, or press Escape to cancel.';
          }
          return ACCESS_TOKEN_PATTERN.test(trimmed)
            ? undefined
            : 'That does not look like a Lory token. They start with lkmcp_.';
        },
      });

      if (entered === undefined) {
        return false;
      }
      const token = entered.trim();
      if (!ACCESS_TOKEN_PATTERN.test(token)) {
        return false;
      }

      const check = await this.verify(token);
      if (check.kind === 'ok') {
        await this.setToken(token, {
          ...check.account,
          authMethod: 'token',
          authenticatedAt: new Date().toISOString(),
        });
        return true;
      }
      if (check.kind === 'invalid') {
        const retry = await vscode.window.showErrorMessage(
          `Lorikeet Security rejected that token (${check.message}). Check that it is active and not expired.`,
          'Try Again'
        );
        if (retry === 'Try Again') {
          continue;
        }
        return false;
      }
      const save = await vscode.window.showWarningMessage(
        `Lory could not verify the token right now (${check.message}). Save it anyway?`,
        'Save Anyway',
        'Cancel'
      );
      if (save !== 'Save Anyway') {
        return false;
      }
      await this.setToken(token, { authMethod: 'token', authenticatedAt: new Date().toISOString() });
      return true;
    }
  }

  async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
    await this.secrets.delete(ACCOUNT_KEY);
    await this.secrets.delete(SESSION_KEY);
    const had = this.cached !== undefined;
    this.cached = undefined;
    this.cachedAccount = undefined;
    this.cachedSession = undefined;
    if (had) {
      this.onChanged.fire(undefined);
    }
    this.onAccountChangedEmitter.fire(undefined);
  }

  dispose(): void {
    this.onChanged.dispose();
    this.onAccountChangedEmitter.dispose();
    this.onSignedOutEmitter.dispose();
  }
}

function parseJson<T>(raw: string | undefined): T | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}
