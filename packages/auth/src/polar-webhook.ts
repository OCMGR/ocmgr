/** Database-free webhook boundary shared by the cells and the control plane. */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { validateEvent, WebhookVerificationError } from '@polar-sh/sdk/webhooks';

export class PolarSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolarSignatureError';
  }
}

/** Include the delivery id: otherwise a captured request could bypass cell deduplication. */
export function signForward(
  body: string | Buffer,
  eventId: string,
  secret: string,
  timestamp = Math.floor(Date.now() / 1000),
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${eventId}.`)
    .update(body)
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

export function verifyForward(
  body: string | Buffer,
  headers: Record<string, string>,
  secret: string,
  now = Date.now(),
): void {
  const value = headers['x-ocmgr-forward-signature'] ?? '';
  const match = /^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(value);
  const id = headers['webhook-id'];
  if (!match || !id || Math.abs(now / 1000 - Number(match[1])) > 300) {
    throw new PolarSignatureError('Invalid forward signature or timestamp');
  }
  const expected = signForward(body, id, secret, Number(match[1]));
  if (
    value.length !== expected.length ||
    !timingSafeEqual(Buffer.from(value), Buffer.from(expected))
  ) {
    throw new PolarSignatureError('Invalid forward signature');
  }
}

/** The SDK verifies first, then parses. Keep its signature failure distinct. */
export function validatePolarEvent(
  body: string | Buffer,
  headers: Record<string, string>,
  secret: string,
) {
  try {
    return validateEvent(body, headers, secret);
  } catch (error) {
    if (error instanceof WebhookVerificationError)
      throw new PolarSignatureError('Invalid Polar signature');
    throw error;
  }
}

export function verifyPolar(
  body: string | Buffer,
  headers: Record<string, string>,
  secret: string,
): void {
  try {
    validatePolarEvent(body, headers, secret);
  } catch (error) {
    if (error instanceof PolarSignatureError) throw error;
    // A signed payload unknown to the SDK is still a delivery to forward.
  }
}

/**
 * The SDK exposes no standalone parser. After authenticating the forward,
 * supply a locally signed Standard Webhooks envelope to its unchanged parser.
 * These generated headers never leave the process.
 */
export function validateForwardedEvent(
  body: string | Buffer,
  headers: Record<string, string>,
  secret: string,
) {
  verifyForward(body, headers, secret);
  const id = headers['webhook-id'] ?? '';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret)
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest('base64');
  return validatePolarEvent(
    body,
    { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` },
    secret,
  );
}
