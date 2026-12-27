import * as http from 'node:http';
import * as vscode from 'vscode';
import type { TokenStore } from './token.ts';
import type { AccountInfo } from './types.ts';
import {
  DEFAULT_SSO_PORT,
  OAUTH_CLIENT_ID,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_AUTH_PATH,
  generatePKCE,
  generateRandomHex,
  renderAuthPage,
  safeEqual,
  exchangeOAuthCode,
  fetchUserInfo,
} from './pkce.ts';

export interface SSOLoginOptions {
  baseUrl: string;
  tokenStore: TokenStore;
  log?: vscode.LogOutputChannel;
  preferredPort?: number;
}

export interface SSOLoginResult {
  success: boolean;
  account?: AccountInfo;
  error?: string;
}

/**
 * Executes the seamless in-IDE OAuth loopback flow.
 *
 * 1. Spawns an ephemeral HTTP listener on 127.0.0.1 (default port 54321 with fallback).
 * 2. Opens the browser to Lorikeet Security OAuth authorize endpoint with PKCE + state.
 * 3. Catches the callback redirect and validates `state`.
 * 4. Exchanges the auth code for a scoped access token (`lkmcp_...`) and a
 *    rotating refresh token, and only then answers the browser.
 * 5. Saves the tokens and account profile securely into SecretStorage.
 *    Nothing is stored when the exchange fails.
 */
export async function loginSSO(options: SSOLoginOptions): Promise<SSOLoginResult> {
  const { baseUrl, tokenStore, log, preferredPort = DEFAULT_SSO_PORT } = options;

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Lory: Sign In via Lorikeet SSO',
      cancellable: true,
    },
    async (progress, cancellationToken) => {
      progress.report({ message: 'Starting local OAuth callback listener...' });

      const state = generateRandomHex(16);
      const pkce = generatePKCE();

      return new Promise<SSOLoginResult>((resolve) => {
        let server: http.Server | null = null;
        let timeoutHandle: NodeJS.Timeout | null = null;
        let resolved = false;
        let handling = false;

        const cleanup = () => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          if (server) {
            try {
              server.close();
              // close() only stops new connections; a browser keep-alive socket
              // would otherwise hold the loopback port open.
              server.closeAllConnections?.();
            } catch {
              // Ignore close error
            }
            server = null;
          }
        };

        const finish = (result: SSOLoginResult) => {
          if (!resolved) {
            resolved = true;
            cleanup();
            resolve(result);
          }
        };

        cancellationToken.onCancellationRequested(() => {
          log?.info('SSO login was cancelled by user.');
          finish({ success: false, error: 'Sign in cancelled by user.' });
        });

        // Set a 2-minute timeout for browser authentication
        timeoutHandle = setTimeout(() => {
          log?.warn('SSO login timed out after 120 seconds.');
          finish({ success: false, error: 'SSO login timed out. Please try again.' });
        }, 120_000);

        server = http.createServer(async (req, res) => {
          try {
            if (req.method !== 'GET') {
              res.writeHead(405, { Allow: 'GET', Connection: 'close' });
              res.end();
              return;
            }
            const reqUrl = new URL(req.url || '/', `http://127.0.0.1`);
            if (reqUrl.pathname !== '/callback') {
              res.writeHead(404, { 'Content-Type': 'text/plain' });
              res.end('Not Found');
              return;
            }

            const send = (status: number, success: boolean, message: string) =>
              new Promise<void>((done) => {
                const page = renderAuthPage(success, message);
                res.writeHead(status, page.headers);
                // Resolve once the page is flushed, so closing the server
                // afterwards cannot cut the response short.
                res.end(page.body, () => done());
              });

            // Validate state before looking at anything else in the query: a
            // request without the exact state this login generated did not come
            // from our authorization redirect, so it is answered with a fixed
            // page and otherwise ignored.
            const incomingState = reqUrl.searchParams.get('state');
            if (!incomingState || !safeEqual(incomingState, state)) {
              log?.warn('Ignored OAuth callback with a missing or mismatched state parameter.');
              await send(400, false, 'This sign-in link is invalid or has expired. Start the sign-in again from VS Code.');
              return;
            }

            const code = reqUrl.searchParams.get('code');
            const authError = reqUrl.searchParams.get('error');

            if (authError) {
              await send(400, false, 'Sign-in was denied or failed. Return to VS Code for details.');
              const errCode = /^[a-z_]{1,64}$/.test(authError) ? authError : 'authorization_error';
              finish({ success: false, error: `Authorization server returned ${errCode}.` });
              return;
            }

            // Only the authorization-code flow is accepted. A bearer token in a
            // URL would land in browser history and could be planted by anyone
            // who can make the browser load this page.
            if (!code) {
              await send(400, false, 'Missing authorization code.');
              finish({ success: false, error: 'No authorization credentials returned from SSO' });
              return;
            }

            if (handling || resolved) {
              await send(409, false, 'This sign-in has already been handled. Return to VS Code.');
              return;
            }
            handling = true;

            progress.report({ message: 'Exchanging authorization code for access token...' });
            const redirectUri = `http://127.0.0.1:${actualPort}/callback`;
            const tokens = await exchangeOAuthCode(baseUrl, code, redirectUri, pkce.verifier, (msg) =>
              log?.error(msg)
            );

            if (!tokens) {
              await send(400, false, 'Sign-in could not be completed. Return to VS Code and try again.');
              finish({
                success: false,
                error: 'The sign-in server did not issue an access token. See the Lory log for details.',
              });
              return;
            }

            let { userEmail, companyName, companyId, tier } = tokens;
            if (!userEmail || !companyName || !tier) {
              const info = await fetchUserInfo(baseUrl, tokens.accessToken);
              if (info.ok) {
                userEmail = userEmail ?? info.info.userEmail;
                companyName = companyName ?? info.info.companyName;
                companyId = companyId ?? info.info.companyId;
                tier = tier ?? info.info.tier;
              }
            }

            const account: AccountInfo = {
              userEmail,
              companyName,
              companyId,
              tier,
              authMethod: 'oauth',
              authenticatedAt: new Date().toISOString(),
            };

            await tokenStore.setToken(
              tokens.accessToken,
              account,
              tokens.refreshToken
                ? { refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt }
                : undefined
            );
            log?.info(
              `SSO authentication successful for ${account.userEmail ?? 'unknown user'}` +
                (account.companyName ? ` (${account.companyName})` : '')
            );
            await send(200, true, 'Authentication successful! You can close this window and return to VS Code.');
            finish({ success: true, account });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log?.error(`Error handling OAuth loopback: ${msg}`);
            try {
              const page = renderAuthPage(false, 'Sign-in failed. Return to VS Code for details.');
              res.writeHead(500, page.headers);
              res.end(page.body);
            } catch {
              // Ignore write failure
            }
            finish({ success: false, error: msg });
          }
        });

        let actualPort = preferredPort;

        const startListener = (portToTry: number) => {
          server!.listen(portToTry, '127.0.0.1', async () => {
            const addr = server!.address();
            if (typeof addr === 'object' && addr !== null) {
              actualPort = addr.port;
            }
            log?.info(`OAuth loopback server listening on http://127.0.0.1:${actualPort}/callback`);

            const redirectUri = `http://127.0.0.1:${actualPort}/callback`;
            const authUrl =
              `${baseUrl.replace(/\/+$/, '')}${OAUTH_AUTH_PATH}` +
              `?response_type=code` +
              `&client_id=${encodeURIComponent(OAUTH_CLIENT_ID)}` +
              `&redirect_uri=${encodeURIComponent(redirectUri)}` +
              `&state=${encodeURIComponent(state)}` +
              `&code_challenge=${encodeURIComponent(pkce.challenge)}` +
              `&code_challenge_method=S256` +
              `&scope=${encodeURIComponent(OAUTH_DEFAULT_SCOPE)}`;

            progress.report({ message: 'Opening browser to authorize with Lorikeet Security...' });
            let opened = false;
            try {
              opened = await vscode.env.openExternal(vscode.Uri.parse(authUrl));
            } catch {
              opened = false;
            }
            if (!opened) {
              log?.warn('Failed to open external browser for SSO login.');
              finish({
                success: false,
                error: 'Could not open the browser for sign-in.',
              });
              void vscode.window
                .showWarningMessage(
                  'Lory could not open your browser to sign in. Copy the sign-in URL or use an access token instead.',
                  'Copy Sign-In URL'
                )
                .then((choice) => {
                  if (choice === 'Copy Sign-In URL') {
                    void vscode.env.clipboard.writeText(authUrl);
                  }
                });
            }
          });
        };

        server.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code === 'EADDRINUSE' && actualPort === preferredPort) {
            log?.warn(`Port ${preferredPort} in use; falling back to dynamic ephemeral port.`);
            actualPort = 0;
            startListener(0);
          } else {
            const message = `Failed to start local OAuth loopback server: ${err.message}`;
            log?.error(message);
            finish({ success: false, error: message });
          }
        });

        startListener(preferredPort);
      });
    }
  );
}
