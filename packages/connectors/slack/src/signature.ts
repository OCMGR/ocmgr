/** Slack webhook authentication, independent of connector runtime dependencies. */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SlackSignatureRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  rawBody: string;
}

/** Requests older than this are refused however well they are signed. */
export const SIGNATURE_MAX_AGE_S = 300;
export const SIGNATURE_VERSION = 'v0';

export class SlackWebhookError extends Error {
  constructor(
    readonly reason:
      | 'no_signing_secret'
      | 'missing_headers'
      | 'stale_timestamp'
      | 'bad_signature'
      | 'invalid_json'
      | 'wrong_workspace',
    message: string,
  ) {
    super(message);
    this.name = 'SlackWebhookError';
  }
}

function header(req: SlackSignatureRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() === wanted) return v;
  }
  return undefined;
}

/**
 * Throw unless the request carries a fresh, correct Slack signature.
 *
 * `nowMs` is injected so tests can sign a fixed timestamp; in production it is
 * the connector's clock.
 */
export function verifySignature(
  req: SlackSignatureRequest,
  signingSecret: string,
  nowMs: number,
): void {
  if (signingSecret.length === 0) {
    throw new SlackWebhookError(
      'no_signing_secret',
      'no Slack signing secret: set SLACK_SIGNING_SECRET (Basic Information → App Credentials)',
    );
  }
  const signature = header(req, 'x-slack-signature');
  const timestamp = header(req, 'x-slack-request-timestamp');
  if (signature === undefined || timestamp === undefined) {
    throw new SlackWebhookError(
      'missing_headers',
      'missing X-Slack-Signature or X-Slack-Request-Timestamp',
    );
  }
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > SIGNATURE_MAX_AGE_S) {
    throw new SlackWebhookError(
      'stale_timestamp',
      `X-Slack-Request-Timestamp ${timestamp} is outside the ${SIGNATURE_MAX_AGE_S}s window`,
    );
  }
  const expected = signRequest(signingSecret, timestamp, req.rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  // `timingSafeEqual` throws on a length mismatch, which is itself a leak of
  // nothing useful (the length is fixed) but still has to be handled.
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new SlackWebhookError('bad_signature', 'X-Slack-Signature does not match');
  }
}

/** The `v0=…` value Slack would send for this body. Exported for tests and docs. */
export function signRequest(signingSecret: string, timestamp: string, rawBody: string): string {
  const mac = createHmac('sha256', signingSecret);
  mac.update(`${SIGNATURE_VERSION}:${timestamp}:${rawBody}`);
  return `${SIGNATURE_VERSION}=${mac.digest('hex')}`;
}
