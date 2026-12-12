/**
 * Vendor webhook signatures for the pieces whose pinned trigger subscribes
 * without one: Typeform and Calendly both sign a delivery with an HMAC-SHA256
 * of its body when the subscription carries a secret, so the
 * host makes the subscription itself with a per-connection signing key and the
 * gateway checks the signature before anything is stored (ADR 0021: verify →
 * insert → ack). The gateway's secret URL still has to match as well; the
 * signature is what a URL copied out of a vendor dashboard cannot produce.
 *
 * Network-free, constant-time, and silent: nothing here logs a key, a header or
 * a body.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** A signing key shorter than this is refused at subscribe and at delivery. */
export const SIGNING_KEY_MIN_LENGTH = 32;
/** Calendly's documented tolerance for its signature timestamp. */
export const CALENDLY_TOLERANCE_SECONDS = 180;

export type SignatureScheme = 'typeform' | 'calendly';

/** The header each scheme signs in, lower-cased as the gateway sees it. */
export const SIGNATURE_HEADERS: Record<SignatureScheme, string> = {
  typeform: 'typeform-signature',
  calendly: 'calendly-webhook-signature',
};

const same = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

const header = (headers: Record<string, string>, name: string): string | undefined => {
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === name) return value;
  return undefined;
};

/**
 * Whether `raw` was signed with `key` under `scheme`.
 *
 * - Typeform: `Typeform-Signature: sha256=<base64 HMAC-SHA256(key, body)>`.
 * - Calendly: `Calendly-Webhook-Signature: t=<unix seconds>,v1=<hex
 *   HMAC-SHA256(key, "<t>.<body>")>`, refused outside the tolerance window so a
 *   captured delivery cannot be replayed later.
 */
export function verifyWebhookSignature(
  scheme: SignatureScheme,
  key: string,
  headers: Record<string, string>,
  raw: Uint8Array,
  nowMs: number,
): boolean {
  if (key.length < SIGNING_KEY_MIN_LENGTH) return false;
  const value = header(headers, SIGNATURE_HEADERS[scheme]);
  if (value === undefined || value.length === 0 || value.length > 1024) return false;
  if (scheme === 'typeform') {
    const expected = `sha256=${createHmac('sha256', key).update(raw).digest('base64')}`;
    return same(value.trim(), expected);
  }
  const parts = new Map<string, string[]>();
  for (const part of value.split(',')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    parts.set(name, [...(parts.get(name) ?? []), part.slice(at + 1).trim()]);
  }
  const t = parts.get('t')?.[0];
  if (t === undefined || !/^\d{1,12}$/.test(t)) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > CALENDLY_TOLERANCE_SECONDS) return false;
  const expected = createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${t}.`), Buffer.from(raw)]))
    .digest('hex');
  // Every candidate is compared, so the time taken does not say which matched.
  let ok = false;
  for (const candidate of parts.get('v1') ?? []) ok = same(candidate, expected) || ok;
  return ok;
}

/** The headers a test (or a vendor) would send for `raw` signed with `key`. */
export function signWebhook(
  scheme: SignatureScheme,
  key: string,
  raw: Uint8Array,
  nowMs: number,
): Record<string, string> {
  if (scheme === 'typeform')
    return {
      [SIGNATURE_HEADERS.typeform]: `sha256=${createHmac('sha256', key).update(raw).digest('base64')}`,
    };
  const t = Math.floor(nowMs / 1000);
  const v1 = createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${t}.`), Buffer.from(raw)]))
    .digest('hex');
  return { [SIGNATURE_HEADERS.calendly]: `t=${t},v1=${v1}` };
}
