import { createHmac } from 'node:crypto';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/errors.js';
import { nativeWebhookRouter } from '../src/native-webhooks.js';
import type { ServerDeps } from '../src/types.js';

const secret = 'cell-forward-test';
const vendorSecret = 'vendor-test';
const now = new Date();
afterEach(() => vi.unstubAllEnvs());
function harness(controlSecret: string | undefined = secret) {
  vi.stubEnv('OCMGR_AUTH_SECRET', 'a'.repeat(32));
  vi.stubEnv('OCMGR_HUBSPOT_APP_ID', '42');
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_ID', 'client');
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_SECRET', vendorSecret);
  const sweeper = vi.fn();
  const app = nativeWebhookRouter({
    db: { sweeper },
    controlSecret,
    now: () => now,
    publicUrl: 'https://cell.test',
    githubInstanceApp: { appId: '42', webhookSecret: vendorSecret },
    slackInstanceApp: { appId: 'A1', signingSecret: vendorSecret },
  } as unknown as ServerDeps);
  app.onError((error, c) =>
    c.json(
      { error: 'refused' },
      error instanceof ApiError && error.code === 'UNAUTHENTICATED' ? 401 : 500,
    ),
  );
  return { app, sweeper };
}
const bodies = {
  github: '{}',
  slack: '{"type":"url_verification","challenge":"hi"}',
  hubspot: '[]',
};
function directHeaders(vendor: string, body: string): Record<string, string> {
  if (vendor === 'github')
    return {
      'x-hub-signature-256': `sha256=${createHmac('sha256', vendorSecret).update(body).digest('hex')}`,
    };
  if (vendor === 'slack') {
    const timestamp = String(Math.floor(now.getTime() / 1000));
    return {
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': `v0=${createHmac('sha256', vendorSecret).update(`v0:${timestamp}:${body}`).digest('hex')}`,
    };
  }
  const timestamp = String(now.getTime());
  return {
    'x-hubspot-request-timestamp': timestamp,
    'x-hubspot-signature-v3': createHmac('sha256', vendorSecret)
      .update(`POSThttps://cell.test/webhooks/hubspot/app${body}${timestamp}`)
      .digest('base64'),
  };
}
it.each(['github', 'slack', 'hubspot'] as const)(
  '%s accepts fresh forwards and direct vendor delivery, refuses bad forwards without falling through',
  async (vendor) => {
    const { app, sweeper } = harness();
    const body = bodies[vendor];
    const path = `/webhooks/${vendor}/app`;
    const id = `app:${vendor}:test`;
    const direct = directHeaders(vendor, body);
    expect((await app.request(path, { method: 'POST', body, headers: direct })).ok).toBe(true);
    const forward = {
      'webhook-id': id,
      'x-ocmgr-forward-signature': signForward(body, id, secret, Math.floor(now.getTime() / 1000)),
    };
    expect((await app.request(path, { method: 'POST', body, headers: forward })).ok).toBe(true);
    for (const invalid of [
      '',
      'bad',
      signForward(body, id, 'wrong'),
      signForward(body, id, secret, Math.floor(now.getTime() / 1000) - 301),
    ])
      expect(
        (
          await app.request(path, {
            method: 'POST',
            body,
            headers: { ...direct, ...forward, 'x-ocmgr-forward-signature': invalid },
          })
        ).status,
      ).toBe(401);
    for (const otherId of [
      'app-tenants:other',
      'sign-in:other',
      `app:${vendor === 'github' ? 'slack' : 'github'}:other`,
    ])
      expect(
        (
          await app.request(path, {
            method: 'POST',
            body,
            headers: {
              ...direct,
              'webhook-id': otherId,
              'x-ocmgr-forward-signature': signForward(body, otherId, secret),
            },
          })
        ).status,
      ).toBe(401);
    expect(
      (
        await harness('').app.request(path, {
          method: 'POST',
          body,
          headers: { ...direct, ...forward },
        })
      ).status,
    ).toBe(401);
    expect(sweeper).not.toHaveBeenCalled();
  },
);
