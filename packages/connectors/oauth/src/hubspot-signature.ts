/**
 * HubSpot's v3 request signature, the one its webhooks carry for a public app
 * (https://developers.hubspot.com/docs/apps/legacy-apps/authentication/validating-requests).
 *
 * `X-HubSpot-Signature-v3` is the base64 HMAC-SHA256, keyed with the app's
 * client secret, of method + URI + body + `X-HubSpot-Request-Timestamp`, with
 * no separators. The timestamp is in milliseconds and a request more than five
 * minutes from now is refused, so a captured delivery cannot be replayed later.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const HUBSPOT_SIGNATURE_MAX_SKEW_MS = 5 * 60 * 1000;

// HubSpot signs the URI with these escapes decoded, and no others.
const DECODED: Readonly<Record<string, string>> = {
  '%3A': ':',
  '%2F': '/',
  '%3F': '?',
  '%40': '@',
  '%21': '!',
  '%24': '$',
  '%27': "'",
  '%28': '(',
  '%29': ')',
  '%2A': '*',
  '%2C': ',',
  '%3B': ';',
};

export function hubSpotSignedUri(uri: string): string {
  return uri.replace(
    /%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi,
    (m) => DECODED[m.toUpperCase()] ?? m,
  );
}

export function verifyHubSpotSignatureV3(input: {
  method: string;
  /** The full URI HubSpot called: scheme, host, path and query. */
  uri: string;
  rawBody: string;
  signature: string | undefined;
  timestamp: string | undefined;
  clientSecret: string;
  nowMs: number;
}): boolean {
  if (!input.signature || !input.timestamp || !/^[0-9]{1,16}$/.test(input.timestamp)) return false;
  if (Math.abs(input.nowMs - Number(input.timestamp)) > HUBSPOT_SIGNATURE_MAX_SKEW_MS) return false;
  const expected = createHmac('sha256', input.clientSecret)
    .update(
      `${input.method.toUpperCase()}${hubSpotSignedUri(input.uri)}${input.rawBody}${input.timestamp}`,
    )
    .digest();
  const given = Buffer.from(input.signature, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
