import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { stripTrailingCharacters } from '@ocmgr/core';
import { assertPublicDestination, egressFetch, readJsonBounded } from '@ocmgr/egress';

// Keep the deployed ChatGPT codes internally. The hosted MCP adapter maps
// them to SEP-3415's assignments for extension clients.
export class McpEventError extends Error {
  /**
   * For the operator's log only, never the client: the class and HTTP status of
   * the delivery-service error this one wraps. Never its message or body.
   */
  diagnostic?: { errorClass?: string; status?: number };
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpEventError';
  }
  /** Attach the wrapped error's class and status, for the operator log. */
  because(cause: unknown): this {
    const status = (cause as { statusCode?: unknown } | null)?.statusCode;
    this.diagnostic = {
      errorClass: cause instanceof Error ? cause.name || cause.constructor.name : typeof cause,
      ...(typeof status === 'number' ? { status } : {}),
    };
    return this;
  }
}
export function callbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpEventError(-32602, 'Invalid callback URL');
  }
  if (url.protocol !== 'https:')
    throw new McpEventError(-32602, 'HTTPS is required', { reason: 'https_required' });
  if (url.username || url.password || url.hash)
    throw new McpEventError(-32602, 'Callback must have no credentials or fragment');
  return url;
}
export function validWebhookSecret(value: string): boolean {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const encoded = value.slice(6);
  const bytes = Buffer.from(encoded, 'base64');
  return (
    bytes.length >= 24 &&
    bytes.length <= 64 &&
    stripTrailingCharacters(bytes.toString('base64'), '=') === stripTrailingCharacters(encoded, '=')
  );
}
export type CallbackReason =
  | 'connection_refused'
  | 'timeout'
  | 'tls_error'
  | 'http_4xx'
  | 'http_5xx'
  | 'challenge_failed';
export function callbackFailure(error: unknown): CallbackReason {
  const e = error as { name?: string; code?: string; cause?: unknown } | null;
  if (
    e?.name === 'TimeoutError' ||
    e?.name === 'AbortError' ||
    /TIMEOUT|TIMEDOUT/.test(e?.code ?? '')
  )
    return 'timeout';
  if (/TLS|SSL|CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e?.code ?? '')) return 'tls_error';
  if (e?.cause) return callbackFailure(e.cause);
  return 'connection_refused';
}

// Callback proof-of-control and challenge abuse budgets are separate from delivery retries.
export function createCallbackVerifier(
  options: {
    fetch?: typeof fetch;
    validate?: (url: URL) => Promise<unknown>;
    now?: () => number;
    capacity?: number;
  } = {},
) {
  const verified = new Map<string, number>();
  const principals = new Map<string, { until: number; count: number }>();
  const capacity = options.capacity ?? 10_000;
  function touch<T>(map: Map<string, T>, key: string, value: T) {
    map.delete(key);
    map.set(key, value);
    if (map.size > capacity) map.delete(map.keys().next().value as string);
  }
  const workspaceHosts = new Map<string, { until: number; count: number }>();
  const hosts = new Map<string, { until: number; count: number }>();
  const now = options.now ?? Date.now;
  const post = options.fetch ?? egressFetch('deny');
  const validate = options.validate ?? ((url: URL) => assertPublicDestination(url, 'deny'));
  return async (principal: string, url: URL, secret: string, id: string) => {
    try {
      await validate(url);
    } catch {
      throw new McpEventError(-32602, 'Callback address is not public', {
        reason: 'callback_address_not_allowed',
      });
    }
    const key = createHash('sha256').update(`${principal}\0${url.href}\0${secret}`).digest('hex');
    const at = now();
    for (const [k, until] of verified) if (until <= at) verified.delete(k);
    for (const [k, bucket] of hosts) if (bucket.until <= at) hosts.delete(k);
    if ((verified.get(key) ?? 0) > at) {
      touch(verified, key, verified.get(key) as number);
      return;
    }
    // Production callers prefix their principal with workspace UUID + ':'.
    const workspace = principal.split(':')[0] as string;
    const workspaceHostKey = `${workspace}\0${url.hostname}`;
    const previousWorkspace = workspaceHosts.get(workspaceHostKey);
    const workspaceBucket =
      previousWorkspace && previousWorkspace.until > at
        ? previousWorkspace
        : { until: at + 60_000, count: 0 };
    const hostKey = `${principal}\0${url.hostname}`;
    const bucket = hosts.get(hostKey) ?? { until: at + 60_000, count: 0 };
    const old = principals.get(principal);
    const caller = old && old.until > at ? old : { until: at + 60_000, count: 0 };
    if (bucket.count >= 10 || caller.count >= 30 || workspaceBucket.count >= 60)
      throw new McpEventError(-32013, 'Callback verification rate limit reached', {
        limit: 'verification',
        retryAfterMs: 60_000,
      });
    workspaceBucket.count++;
    touch(workspaceHosts, workspaceHostKey, workspaceBucket);
    bucket.count++;
    caller.count++;
    touch(hosts, hostKey, bucket);
    touch(principals, principal, caller);
    const challenge = randomBytes(32).toString('base64url');
    const body = JSON.stringify({ type: 'verification', challenge });
    // Control envelopes carry `msg_<type>_<random>` webhook-ids (the draft,
    // Outpost's MCP Events spec and Hookdeck's ChatGPT-tested demo).
    const eventId = `msg_verification_${randomBytes(16).toString('hex')}`;
    const timestamp = String(Math.floor(at / 1000));
    const signature = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
      .update(`${eventId}.${timestamp}.${body}`)
      .digest('base64');
    let reason: CallbackReason | undefined;
    try {
      const response = await post(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          'content-type': 'application/json',
          'webhook-id': eventId,
          'webhook-timestamp': timestamp,
          'webhook-signature': `v1,${signature}`,
          'X-MCP-Subscription-Id': id,
        },
        body,
      });
      if (!response.ok) {
        reason =
          response.status >= 500
            ? 'http_5xx'
            : response.status >= 400
              ? 'http_4xx'
              : 'challenge_failed';
        // Cleanup cannot delay or replace the refusal already established by headers.
        void response.body?.cancel().catch(() => undefined);
      } else {
        let echo: unknown;
        try {
          echo = await readJsonBounded(response, { maxBytes: 4096, timeoutMs: 10_000 });
        } catch {
          reason = 'challenge_failed';
        }
        const received = (echo as { challenge?: unknown } | null)?.challenge;
        const bytes = Buffer.from(typeof received === 'string' ? received : '');
        const expected = Buffer.from(challenge);
        if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected))
          reason = 'challenge_failed';
      }
    } catch (error) {
      reason = callbackFailure(error);
    }
    if (reason) {
      const messages: Record<CallbackReason, string> = {
        connection_refused:
          'Could not connect to the callback. Check that it is publicly reachable.',
        timeout: 'The callback timed out. Respond to verification within ten seconds.',
        tls_error: 'The callback TLS connection failed. Check its HTTPS certificate.',
        http_4xx:
          'The callback refused verification with an HTTP 4xx response. Check its authentication and route.',
        http_5xx: 'The callback returned an HTTP 5xx response. Fix the endpoint and retry.',
        challenge_failed:
          'The callback did not return the verification challenge. Reply to the signed verification POST with a successful JSON response containing the same challenge value.',
      };
      throw new McpEventError(-32015, `CallbackEndpointError: ${messages[reason]}`, { reason });
    }
    touch(verified, key, now() + 30 * 86400_000);
  };
}
export const verifyMcpCallback = createCallbackVerifier();
