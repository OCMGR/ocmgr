/** The signature on every message from the control plane to a cell. */
import { createHmac, timingSafeEqual } from 'node:crypto';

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
