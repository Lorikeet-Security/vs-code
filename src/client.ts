import { readSSE } from './sse.ts';
import { parseFinding, type Finding, type ReviewRequest, type ReviewResult } from './types.ts';

const REVIEW_PATH = '/ptaas/ajax/lory-code-review.php';

export type LoryErrorKind =
  | 'rate-limit'
  | 'auth'
  | 'transport'
  | 'protocol'
  | 'server'
  | 'cancelled';

/** A failure worth showing the user, separated from a bug worth logging. */
export class LoryError extends Error {
  // Declared and assigned rather than a constructor parameter property, so this
  // module stays loadable by `node --test --experimental-strip-types`.
  readonly kind: LoryErrorKind;
  /** Seconds the server asked to wait (from Retry-After), for rate limits. */
  readonly retryAfterSec: number | undefined;

  constructor(message: string, kind: LoryErrorKind, retryAfterSec?: number) {
    super(message);
    this.name = 'LoryError';
    this.kind = kind;
    this.retryAfterSec = retryAfterSec;
  }
}

export interface ClientOptions {
  baseUrl: string;
  timeoutMs: number;
  userAgent: string;
  /**
   * Required `lkmcp_` token.
   *
   * Connects the editor session to an active Lorikeet Security subscription
   * and verifies permissions.
   */
  token?: string | undefined;
  /**
   * Resolve the token to send, renewing an expiring SSO session first. Takes
   * precedence over `token` when set.
   */
  getToken?: (() => Promise<string | undefined>) | undefined;
  /**
   * Called once after a 401. Returns a renewed token to retry with, or
   * undefined when there is nothing better to try.
   */
  onUnauthorized?: (() => Promise<string | undefined>) | undefined;
}

/**
 * Talks to the Lory code review endpoint. Stateless: every review is one
 * request with no conversation history, so two reviews of the same bytes give
 * the same answer and the caller can cache on content alone.
 */
export class LoryClient {
  private options: ClientOptions;

  constructor(options: ClientOptions) {
    this.options = options;
  }

  update(options: Partial<ClientOptions>): void {
    this.options = { ...this.options, ...options };
  }

  get reviewUrl(): string {
    return this.options.baseUrl + REVIEW_PATH;
  }

  /**
   * Review one fragment.
   *
   * When `onFinding` is supplied the request streams and each finding is handed
   * over as it lands, so the first marker appears well before the review ends.
   */
  async review(
    request: ReviewRequest,
    signal: AbortSignal,
    onFinding?: (finding: Finding) => void
  ): Promise<ReviewResult> {
    const token = this.options.getToken ? await this.options.getToken() : this.options.token;
    if (!token || token.trim() === '') {
      throw new LoryError(
        `A valid Lorikeet Security access token is required. Run "Lory: Sign In via Lorikeet SSO" or "Lory: Set Access Token", or subscribe at ${this.options.baseUrl}/pricing.`,
        'auth'
      );
    }

    try {
      return await this.attempt(request, signal, token, onFinding);
    } catch (err) {
      if (err instanceof LoryError && err.kind === 'auth' && this.options.onUnauthorized) {
        const renewed = await this.options.onUnauthorized();
        if (renewed && renewed !== token) {
          return this.attempt(request, signal, renewed, onFinding);
        }
      }
      throw err;
    }
  }

  private async attempt(
    request: ReviewRequest,
    signal: AbortSignal,
    token: string,
    onFinding?: (finding: Finding) => void
  ): Promise<ReviewResult> {
    const stream = request.stream !== false && onFinding !== undefined;

    // A caller-supplied signal cancels on the next keystroke; the timeout
    // cancels a server that never answers or stalls mid-stream. Either aborts
    // the same fetch and the same stream read.
    const deadline = withTimeout(signal, this.options.timeoutMs);
    const timeoutMessage = `Lory did not answer within ${Math.round(this.options.timeoutMs / 1000)}s.`;

    try {
      let response: Response;
      try {
        response = await fetch(this.reviewUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: stream ? 'text/event-stream' : 'application/json',
            'User-Agent': this.options.userAgent,
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ ...request, stream }),
          signal: deadline.signal,
        });
      } catch (err) {
        if (signal.aborted) {
          throw new LoryError('Review cancelled.', 'cancelled');
        }
        if (deadline.timedOut()) {
          throw new LoryError(timeoutMessage, 'transport');
        }
        throw new LoryError(`Could not reach ${this.reviewUrl}: ${errorText(err)}`, 'transport');
      }

      if (response.status === 401) {
        throw new LoryError(
          'Your Lorikeet Security access token was rejected, expired, or your subscription is inactive. ' +
            `Sign in again or run "Lory: Set Access Token", or manage your subscription at ${this.options.baseUrl}.`,
          'auth'
        );
      }
      if (response.status === 429) {
        const retry = response.headers.get('retry-after');
        const limit = response.headers.get('x-ratelimit-limit');
        throw new LoryError(
          `Lory rate limit exceeded${limit ? ` (${limit}/min)` : ''}.` +
            `${retry ? ` Retry in ${retry}s.` : ''} Check your usage at ${this.options.baseUrl}.`,
          'rate-limit',
          parseRetryAfter(retry)
        );
      }
      if (response.status >= 500) {
        throw new LoryError(`Lory returned HTTP ${response.status}.`, 'server');
      }
      if (!response.ok) {
        throw new LoryError(`Lory returned HTTP ${response.status}.`, 'protocol');
      }

      const contentType = response.headers.get('content-type') ?? '';

      // The endpoint falls back to a JSON error body when it rejects a streaming
      // request, so content-type decides how to read it, not what we asked for.
      try {
        if (stream && contentType.includes('text/event-stream')) {
          return await this.readStream(response, onFinding!, deadline.signal);
        }
        return await this.readJson(response);
      } catch (err) {
        if (signal.aborted) {
          throw new LoryError('Review cancelled.', 'cancelled');
        }
        if (deadline.timedOut()) {
          throw new LoryError(timeoutMessage, 'transport');
        }
        if (err instanceof LoryError) {
          throw err;
        }
        throw new LoryError(`The review was interrupted: ${errorText(err)}`, 'transport');
      }
    } finally {
      deadline.dispose();
    }
  }

  private async readJson(response: Response): Promise<ReviewResult> {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new LoryError('Lory returned a body that is not JSON.', 'protocol');
    }

    if (typeof body !== 'object' || body === null) {
      throw new LoryError('Lory returned an unexpected body.', 'protocol');
    }
    const data = body as Record<string, unknown>;

    if (data['success'] === false) {
      throw new LoryError(String(data['error'] ?? 'Lory rejected the request.'), 'server');
    }
    if (!Array.isArray(data['findings'])) {
      throw new LoryError('Lory returned no findings array.', 'protocol');
    }

    return {
      findings: data['findings'].map(parseFinding).filter((f): f is Finding => f !== null),
      summary: typeof data['summary'] === 'string' ? data['summary'] : '',
      ...(isMeta(data['meta']) ? { meta: data['meta'] } : {}),
    };
  }

  private async readStream(
    response: Response,
    onFinding: (finding: Finding) => void,
    signal: AbortSignal
  ): Promise<ReviewResult> {
    if (!response.body) {
      throw new LoryError('Lory returned an empty stream.', 'protocol');
    }

    const findings: Finding[] = [];
    let summary = '';
    let meta: ReviewResult['meta'];
    let streamError: string | null = null;
    let finished = false;

    for await (const event of readSSE(response.body, signal)) {
      if (event.name === 'finding') {
        const finding = parseFinding(event.data);
        if (finding) {
          findings.push(finding);
          onFinding(finding);
        }
      } else if (event.name === 'done') {
        finished = true;
        const data = (event.data ?? {}) as Record<string, unknown>;
        summary = typeof data['summary'] === 'string' ? data['summary'] : '';
        if (isMeta(data['meta'])) {
          meta = data['meta'];
        }
      } else if (event.name === 'error') {
        const data = (event.data ?? {}) as Record<string, unknown>;
        streamError = String(data['error'] ?? 'Lory reported an error.');
      }
    }

    // readSSE stops quietly when the signal trips; the caller decides whether
    // that was a cancellation or the timeout.
    if (signal.aborted) {
      throw new LoryError('Review cancelled.', 'cancelled');
    }

    // A mid-stream error invalidates the whole review: the findings received so
    // far are a prefix, and showing a prefix as if it were complete tells the
    // developer their file is clean past the point the stream broke.
    if (streamError) {
      throw new LoryError(streamError, 'server');
    }
    // The server always ends a review with `done` or `error`. A stream that
    // simply stops was cut off, and its findings are an incomplete prefix.
    if (!finished) {
      throw new LoryError('The review stream ended before Lory finished.', 'transport');
    }

    return { findings, summary, ...(meta ? { meta } : {}) };
  }
}

function isMeta(value: unknown): value is ReviewResult['meta'] & object {
  return typeof value === 'object' && value !== null;
}

/**
 * Combine the caller's signal with a deadline.
 *
 * `AbortSignal.any` landed in Node 20 and the extension targets Node 18, so
 * this is the portable equivalent. `dispose` detaches the listener and clears
 * the timer as soon as the request settles, instead of leaving both attached
 * for the full timeout.
 */
function withTimeout(
  signal: AbortSignal,
  timeoutMs: number
): { signal: AbortSignal; timedOut(): boolean; dispose(): void } {
  const controller = new AbortController();
  let expired = false;
  const abort = () => controller.abort();
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, timeoutMs);

  if (signal.aborted) {
    controller.abort();
  } else {
    signal.addEventListener('abort', abort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => expired,
    dispose: () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    },
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Retry-After as whole seconds (delta form only; dates are rare here). */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || !/^\s*\d+\s*$/.test(value)) {
    return undefined;
  }
  return Number(value.trim());
}
