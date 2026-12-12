import { billingFromEnv } from '@ocmgr/auth';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { describe, expect, it, vi } from 'vitest';
import { signPolarWebhook, subscriptionEvent } from '../../../packages/auth/test/polar-webhook.js';
import { type BillingDeps, polarWebhookRouter } from '../src/billing.js';
import { ApiError } from '../src/errors.js';
import type { ServerDeps } from '../src/types.js';

const secret = 'f'.repeat(64);
const polar = 'polar-unit-secret';
const workspace = '11111111-1111-4111-8111-111111111111';
const raw = JSON.stringify(
  subscriptionEvent({ workspaceId: workspace, productId: 'prod_test', status: 'active' }),
);
function harness(forward = true) {
  const apply = vi.fn(async () => ({ applied: true }));
  const billing = {
    config: {
      mode: 'polar',
      webhookSecret: polar,
      ...(forward ? { forwardSecret: secret } : {}),
      productStarter: 'prod_test',
      productPro: 'prod_pro',
      accessToken: 'test',
      server: 'sandbox',
    },
    writer: { applyPolarEvent: apply },
  } as unknown as BillingDeps;
  const app = polarWebhookRouter({ billing } as ServerDeps & { billing: BillingDeps });
  app.onError((e, c) =>
    c.json(
      { error: 'rejected' },
      e instanceof ApiError && e.code === 'UNAUTHENTICATED' ? 401 : 500,
    ),
  );
  return { app, apply };
}
function forwarded(body = raw, time = Math.floor(Date.now() / 1000)) {
  return {
    'content-type': 'application/json',
    'webhook-id': 'evt_forward',
    'x-ocmgr-forward-signature': signForward(body, 'evt_forward', secret, time),
  };
}
describe('cell forwarding boundary', () => {
  it('applies a valid forwarded event through the same billing interpreter', async () => {
    const { app, apply } = harness();
    expect(
      (await app.request('/webhooks/polar', { method: 'POST', body: raw, headers: forwarded() }))
        .status,
    ).toBe(200);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: workspace,
        eventId: 'evt_forward',
        parsed: true,
        patch: expect.objectContaining({ status: 'active' }),
      }),
    );
  });
  it('rejects expiry, tampering, id changes, malformed timestamps and direct Polar signatures', async () => {
    const { app, apply } = harness();
    const direct = signPolarWebhook(raw, polar);
    for (const [body, headers] of [
      [raw, forwarded(raw, Math.floor(Date.now() / 1000) - 301)],
      [`${raw} `, forwarded()],
      [raw, { ...forwarded(), 'webhook-id': 'changed' }],
      [
        raw,
        {
          ...forwarded(),
          'x-ocmgr-forward-signature': forwarded()['x-ocmgr-forward-signature'].replace(
            't=',
            't=0',
          ),
        },
      ],
      [raw, direct.headers],
    ] as [string, Record<string, string>][]) {
      expect((await app.request('/webhooks/polar', { method: 'POST', body, headers })).status).toBe(
        401,
      );
    }
    expect(apply).not.toHaveBeenCalled();
  });
  it('preserves direct Polar behaviour when unset and rejects forwards', async () => {
    const { app, apply } = harness(false);
    const direct = signPolarWebhook(raw, polar);
    expect(
      (await app.request('/webhooks/polar', { method: 'POST', body: raw, headers: direct.headers }))
        .status,
    ).toBe(200);
    expect(
      (await app.request('/webhooks/polar', { method: 'POST', body: raw, headers: forwarded() }))
        .status,
    ).toBe(401);
    expect(apply).toHaveBeenCalledTimes(1);
  });
  it('allows a cell configuration without the Polar webhook secret', () => {
    const config = billingFromEnv({
      OCMGR_BILLING: 'polar',
      OCMGR_POLAR_FORWARD_SECRET: secret,
      POLAR_ACCESS_TOKEN: 'test',
      POLAR_PRODUCT_STARTER: 'starter',
      POLAR_PRODUCT_PRO: 'pro',
    });
    expect(config).toMatchObject({ mode: 'polar', forwardSecret: secret, webhookSecret: '' });
  });
});
