import * as crypto from 'node:crypto';

import { escapeHtml, makeNonce } from './html.ts';
import { ACCESS_TOKEN_PATTERN } from './types.ts';

export const DEFAULT_SSO_PORT = 54321;
export const OAUTH_CLIENT_ID = 'nXAJUzhrz6lh6MoWskBKVg';
export const OAUTH_DEFAULT_SCOPE = 'findings:read kb:read compliance:read';
export const OAUTH_AUTH_PATH = '/talon/mcp/oauth/authorize';
export const OAUTH_TOKEN_PATH = '/talon/mcp/oauth/token';

export interface PKCEPair {
  verifier: string;
  challenge: string;
}

export function generatePKCE(): PKCEPair {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function generateRandomHex(bytes = 16): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export const OAUTH_USERINFO_PATH = '/talon/mcp/oauth/userinfo';

const OAUTH_HTTP_TIMEOUT_MS = 15_000;

export interface OAuthTokens {
  accessToken: string;
  /** Rotating refresh token (`lkrt_...`). Absent if the server issued none. */
  refreshToken?: string | undefined;
  /** Epoch milliseconds at which the access token expires. */
  expiresAt?: number | undefined;
  userEmail?: string | undefined;
  companyName?: string | undefined;
  companyId?: string | undefined;
  tier?: string | undefined;
}

/** Result of a token-endpoint call. `permanent` means retrying will not help. */
export type TokenResult =
  | { ok: true; tokens: OAuthTokens }
  | { ok: false; permanent: boolean; message: string };

export interface UserInfo {
  userEmail?: string | undefined;
  companyName?: string | undefined;
  companyId?: string | undefined;
  tier?: string | undefined;
}

export type UserInfoResult =
  | { ok: true; info: UserInfo }
  | { ok: false; status: number; message: string };

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function str(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** Parse a token endpoint JSON body. */
export function parseTokenResponse(data: Record<string, unknown>, now = Date.now()): OAuthTokens | null {
  const accessToken = str(data.access_token);
  if (!accessToken || !ACCESS_TOKEN_PATTERN.test(accessToken)) {
    return null;
  }
  const expiresIn = Number(data.expires_in);
  return {
    accessToken,
    refreshToken: str(data.refresh_token),
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : undefined,
    userEmail: str(data.user_email) ?? str(data.email),
    companyName: str(data.company_name) ?? str(data.org_name),
    companyId: str(data.company_id),
    tier: str(data.plan) ?? str(data.tier) ?? str(data.subscription_tier),
  };
}

async function postToken(
  baseUrl: string,
  params: Record<string, string>,
  logError?: (msg: string) => void
): Promise<TokenResult> {
  const tokenUrl = `${trimBase(baseUrl)}${OAUTH_TOKEN_PATH}`;
  let res: Response;
  try {
    res = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logError?.(`Token request failed: ${msg}`);
    return { ok: false, permanent: false, message: `Could not reach the sign-in server: ${msg}` };
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (!res.ok) {
    const code = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    logError?.(`Token endpoint returned ${res.status} (${code}).`);
    // invalid_grant / invalid_client are final: the code or refresh token is
    // spent, revoked or expired. 5xx and rate limits are worth retrying later.
    const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
    return { ok: false, permanent, message: `Sign-in server rejected the request (${code}).` };
  }

  const tokens = parseTokenResponse(data);
  if (!tokens) {
    logError?.('Token endpoint did not return a valid access_token.');
    return { ok: false, permanent: true, message: 'Sign-in server did not return a valid access token.' };
  }
  return { ok: true, tokens };
}

/**
 * Exchanges authorization code and PKCE verifier at the Lorikeet OAuth token endpoint.
 * Returns null on any failure; the caller must store nothing in that case.
 */
export async function exchangeOAuthCode(
  baseUrl: string,
  code: string,
  redirectUri: string,
  verifier: string,
  logError?: (msg: string) => void
): Promise<OAuthTokens | null> {
  const result = await postToken(
    baseUrl,
    {
      grant_type: 'authorization_code',
      client_id: OAUTH_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    },
    logError
  );
  return result.ok ? result.tokens : null;
}

/** Rotate a refresh token for a fresh access/refresh pair. */
export async function refreshOAuthToken(
  baseUrl: string,
  refreshToken: string,
  logError?: (msg: string) => void
): Promise<TokenResult> {
  return postToken(
    baseUrl,
    { grant_type: 'refresh_token', client_id: OAUTH_CLIENT_ID, refresh_token: refreshToken },
    logError
  );
}

/** Look up the account behind an access token via the OAuth userinfo endpoint. */
export async function fetchUserInfo(baseUrl: string, token: string): Promise<UserInfoResult> {
  let res: Response;
  try {
    res = await fetch(`${trimBase(baseUrl)}${OAUTH_USERINFO_PATH}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, message: `Could not reach the account server: ${msg}` };
  }
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }
  if (!res.ok) {
    const desc = str(data.error_description) ?? str(data.error) ?? `HTTP ${res.status}`;
    return { ok: false, status: res.status, message: desc };
  }
  return {
    ok: true,
    info: {
      userEmail: str(data.user_email) ?? str(data.email),
      companyName: str(data.company_name) ?? str(data.org_name),
      companyId: str(data.company_id),
      tier: str(data.plan) ?? str(data.tier) ?? str(data.subscription_tier),
    },
  };
}

/**
 * Constant-time string comparison. Both sides are hashed first so inputs of
 * different lengths do not short-circuit (or throw) and leak timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

export interface AuthPage {
  headers: Record<string, string>;
  body: string;
}

/**
 * Build the local callback page plus the headers that lock it down.
 *
 * The page carries no script at all; the only inline style is allowed by a
 * per-response nonce, and everything interpolated into the markup is escaped.
 */
export function renderAuthPage(success: boolean, message: string): AuthPage {
  const nonce = makeNonce();
  return {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'none'; ` +
        `base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      Connection: 'close',
    },
    body: renderAuthHtml(success, message, nonce),
  };
}

/**
 * Renders an HTML page matching Lorikeet brand colors and styling.
 * `message` is always HTML-escaped.
 */
export function renderAuthHtml(success: boolean, message: string, nonce?: string): string {
  const title = success ? 'Authentication Successful' : 'Authentication Failed';
  const color = success ? '#34d399' : '#f87171';
  const badgeColor = success ? '#ba5663' : '#ef4444';
  const badgeText = success ? 'Lorikeet Security Connected' : 'Error';
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | Lorikeet Security</title>
  <style${nonceAttr}>
    :root {
      --bg: #0a1628;
      --card: #142b49;
      --border: #1a375d;
      --crimson: #ba5663;
      --crimson-glow: rgba(186, 86, 99, 0.4);
      --text: #f8fafc;
      --muted: #94a3b8;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 40px 32px;
      max-width: 440px;
      width: 100%;
      text-align: center;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      background: rgba(10, 22, 40, 0.7);
      padding: 6px 16px;
      border-radius: 9999px;
      border: 1px solid var(--border);
      margin-bottom: 24px;
      font-size: 0.85rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: #fff;
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 700;
      margin: 0 0 12px;
      color: ${color};
    }
    p {
      color: var(--muted);
      font-size: 0.95rem;
      line-height: 1.5;
      margin: 0 0 20px;
    }
    .badge {
      display: inline-block;
      padding: 8px 18px;
      background: ${badgeColor};
      color: #fff;
      border-radius: 9999px;
      font-size: 0.85rem;
      font-weight: 600;
      box-shadow: 0 4px 12px var(--crimson-glow);
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <svg width="20" height="22" viewBox="0 0 28 32" fill="none">
        <path d="M14 1.5L2 6.5V15C2 22.5 7.1 29.1 14 31C20.9 29.1 26 22.5 26 15V6.5L14 1.5Z" fill="#142b49" stroke="#1a375d" stroke-width="1.2"/>
        <path d="M14 1.5V31C20.9 29.1 26 22.5 26 15V6.5L14 1.5Z" fill="#ba5663" fill-opacity="0.3"/>
        <path d="M14 7.5C15.2 11.5 15.2 15.5 14 19.5" stroke="#ba5663" stroke-width="2" stroke-linecap="round"/>
      </svg>
      LORIKEET SECURITY
    </div>
    <h1>${title}</h1>
    <p>${escapeHtml(message)}</p>
    <div class="badge">${badgeText}</div>
  </div>
</body>
</html>`;
}
