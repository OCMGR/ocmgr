import { createHmac } from 'node:crypto';
import { expect } from 'vitest';
import { type AuthHarness, jar } from './harness.js';

/** Independent RFC 6238 generator, using the base32 key the QR actually carries. */
export function totp(uri: string, time = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const secret = new URL(uri).searchParams.get('secret') ?? '';
  const bits = [...secret.toUpperCase().replace(/=+$/, '')]
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const hash = createHmac('sha1', key).update(counter).digest();
  const offset = (hash[hash.length - 1] ?? 0) & 15;
  return ((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}
export async function emailSignIn(
  h: AuthHarness,
  email: string,
  cookies: string[] = [],
  demo = false,
) {
  const request = await h.call('/auth/sign-in/magic-link', {
    body: {
      email,
      callbackURL: '/settings?section=security',
      ...(demo ? { metadata: { demoWorkspaceId: h.auth.demoWorkspaceId } } : {}),
    },
  });
  expect(request.status).toBe(200);
  return h.call(h.links.at(-1)?.url ?? '', { cookies });
}
export async function enroll(h: AuthHarness, cookies: string[]) {
  const enabled = await h.call('/auth/two-factor/enable', { cookies, body: {} });
  expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
  const { totpURI, backupCodes } = enabled.body as { totpURI: string; backupCodes: string[] };
  expect(backupCodes).toHaveLength(10);
  expect(new URL(totpURI).searchParams.get('issuer')).toBe('Datum');
  const verified = await h.call('/auth/two-factor/verify-totp', {
    cookies,
    body: { code: totp(totpURI) },
  });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  return { cookies: jar(cookies, verified.cookies), totpURI, backupCodes };
}
