import { createHmac } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { attributionFrom } from '@ocmgr/core';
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

/**
 * What people type into a signup form, made into the address they meant. The site
 * accepts anything shaped like `a@b.c`, so a strict check here silently loses real
 * signups: a trailing dot (`gmail.com.`) and an internationalised domain
 * (`bücher.example`) are both deliverable. The domain is read as a host name and
 * stored in its ASCII form; anything still not an address is refused.
 */
export function normaliseWaitlistEmail(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at < 1) return trimmed;
  const domain = trimmed.slice(at + 1).replace(/\.+$/, '');
  const ascii = domainToASCII(domain);
  return `${trimmed.slice(0, at)}@${ascii === '' ? domain : ascii}`;
}

const email = z
  .string()
  .max(320)
  .transform(normaliseWaitlistEmail)
  .pipe(z.string().max(254).pipe(z.email()));
const attribution = z.record(z.string(), z.unknown()).optional();
const signup = z.strictObject({ email, attribution });
// Cached site bundles submit the one-user, one-activity form.
const previousSignup = z
  .strictObject({
    users: z.tuple([z.strictObject({ id: z.string(), email })]),
    activities: z.tuple([
      z.strictObject({
        id: z.string(),
        userId: z.string(),
        type: z.literal('joined_waitlist'),
        occurredAt: z.string(),
        ref: z.string(),
        attribution,
      }),
    ]),
  })
  .transform(({ users: [user], activities: [activity] }, ctx) => {
    if (
      user.id !== user.email ||
      activity.userId !== user.email ||
      activity.id !== `waitlist:${user.email}`
    ) {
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
