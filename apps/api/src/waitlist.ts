import { createHmac } from 'node:crypto';
import { domainToASCII, domainToUnicode } from 'node:url';
import { attributionFrom, stripIdnaIgnored } from '@ocmgr/core';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { badRequest } from './errors.js';
import type { ApiEnv } from './principal.js';
import { anonymousBucket, RateLimiter, rateLimitHeaders } from './rate-limit.js';
import { clientIp } from './trusted-proxy.js';

/**
 * Per-client budget for the public waitlist receiver, charged before any database
 * work. A marketing site that relays its form through one proxy shares it across
 * its visitors, so it is sized for a launch-day burst rather than one person.
 */
export const WAITLIST_RATE_LIMIT = { limit: 20, intervalSeconds: 60 } as const;

export function waitlistAdmission(): MiddlewareHandler<ApiEnv> {
  const limiter = new RateLimiter(WAITLIST_RATE_LIMIT);
  return async (c, next) => {
    const verdict = limiter.take(anonymousBucket(clientIp(c)));
    if (!verdict.allowed) {
      for (const [name, value] of Object.entries(rateLimitHeaders(verdict))) c.header(name, value);
      throw Object.assign(new Error('Waitlist rate limit exceeded'), { rateLimited: verdict });
    }
    await next();
  };
}

// Keep Zod 4's ASCII mailbox spelling, but allow IDNA top-level domains and
// enforce DNS label lengths and hyphen boundaries after conversion.
const localPart = /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]$/;
const mailDomain =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

export function normaliseWaitlistEmail(value: string): string | null {
  if (value.length > 320) return null;
  const trimmed = value.trim();
  const at = trimmed.indexOf('@');
  if (at < 1 || at > 64) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  // Check before case conversion (e.g. Kelvin sign folds to ASCII k).
  if (!localPart.test(local)) return null;

  // Node parses a URL host and can discard a path, decode escapes or remove
  // tabs. Reject those spellings before they can become someone else's key.
  if (!/^(?:[A-Za-z0-9.-]|\P{ASCII})+$/u.test(domain) || stripIdnaIgnored(domain) !== domain)
    return null;
  // Node 22 maps capital ẞ to "ss", a different DNS name from ß. Leave
  // other case mapping to IDNA so JS doesn't introduce a final Greek sigma.
  const ascii = domainToASCII(domain.replaceAll('ẞ', 'ß')).replace(/\.$/, '');
  if (!mailDomain.test(ascii)) return null;
  if (ascii.includes('xn--')) {
    // Node also accepts noncanonical punycode and hyphens hidden by encoding.
    const decoded = domainToUnicode(ascii);
    if (domainToASCII(decoded) !== ascii || /(?:^|\.)-|-(?:$|\.)/.test(decoded)) return null;
  }
  const address = `${local.toLowerCase()}@${ascii}`;
  return address.length <= 254 ? address : null;
}

const email = z
  .string()
  .transform(normaliseWaitlistEmail)
  .refine((address) => address !== null);
const attribution = z.record(z.string(), z.unknown()).optional();
const signup = z.strictObject({ email, attribution });
// Cached site bundles repeat the address in all three IDs. Compare the same
// canonical mailbox in each, then rebuild the IDs from the signup email.
const activityEmail = z
  .string()
  .startsWith('waitlist:')
  .transform((id) => id.slice('waitlist:'.length))
  .pipe(email);
const previousSignup = z
  .strictObject({
    users: z.tuple([z.strictObject({ id: email, email })]),
    activities: z.tuple([
      z.strictObject({
        id: activityEmail,
        userId: email,
        type: z.literal('joined_waitlist'),
        occurredAt: z.string(),
        ref: z.string(),
        attribution,
      }),
    ]),
  })
  .transform(({ users: [user], activities: [activity] }, ctx) => {
    if (user.id !== user.email || activity.userId !== user.email || activity.id !== user.email) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent signup' });
      return z.NEVER;
    }
    return { email: user.email, attribution: activity.attribution };
  });

/** Why a signup was refused, without the address: what the request log carries. */
export type WaitlistRefusal = 'not_json' | 'not_object' | 'email' | 'unknown_field' | 'shape';

export function waitlistRefusal(input: unknown): {
  reason: WaitlistRefusal;
  fields?: string[];
} {
  if (input === undefined) return { reason: 'not_json' };
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return { reason: 'not_object' };
  const keys = Object.keys(input);
  // Field names, never values; capped and without anything address-shaped,
  // because a sender chooses them.
  const named = (list: string[]) =>
    list
      .filter((key) => !key.includes('@'))
      .slice(0, 5)
      .map((key) => key.slice(0, 32));
  if ('email' in input) {
    const extra = keys.filter((key) => key !== 'email' && key !== 'attribution');
    if (extra.length > 0) return { reason: 'unknown_field', fields: named(extra) };
    if (!signup.shape.email.safeParse((input as { email: unknown }).email).success)
      return { reason: 'email' };
  }
  return { reason: 'shape', fields: named(keys) };
}

export function waitlistDelivery(
  input: unknown,
  now: Date,
  secret: string,
  log?: (message: string, fields: Record<string, unknown>) => void,
) {
  const parsed = z.union([signup, previousSignup]).safeParse(input);
  if (!parsed.success) {
    log?.('waitlist signup refused', waitlistRefusal(input));
    throw badRequest(
      'Enter a valid waitlist signup.',
      'Check the email address: it should look like you@yourcommunity.com.',
    );
  }
  const { email, attribution } = parsed.data;
  const id = `waitlist:${email}`;
  const payload = {
    users: [{ id: email, email }],
    activities: [
      {
        id,
        userId: email,
        type: 'joined_waitlist',
        occurredAt: now.toISOString(),
        ref: 'https://ocmgr.com/',
        attribution: attributionFrom(attribution ?? {}),
      },
    ],
  };
  return {
    raw: Buffer.from(JSON.stringify(payload)),
    providerEventId: `waitlist:${createHmac('sha256', secret).update(email).digest('hex')}`,
  };
}
