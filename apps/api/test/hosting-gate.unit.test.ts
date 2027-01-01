import { signForward } from '@ocmgr/auth/polar-webhook';
import type { HostingState, TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import { controlHostingRouter } from '../src/control-hosting.js';
import { ApiError } from '../src/errors.js';
import { hostingGate } from '../src/hosting-gate.js';

const ended: HostingState = {
  status: 'canceled',
  readOnlyAt: new Date(1_000),
  pausedAt: null,
  endsAt: null,
  manageUrl: null,
  sentAt: new Date(0),
};

it('applies readOnlyAt within the ten-second cache window and reloads at expiry', async () => {
  let now = 0;
  const tenant = vi.fn().mockResolvedValueOnce(ended).mockResolvedValue(null);
  const gate = hostingGate({ db: { tenant } as unknown as TenantDb, now: () => now });
  expect((await gate.access('ws')).writes).toBe(true);
  now = 1_000;
  expect((await gate.access('ws')).writes).toBe(false);
  now = 9_999;
  expect((await gate.access('ws')).writes).toBe(false);
  expect(tenant).toHaveBeenCalledTimes(1);
  now++;
  expect((await gate.access('ws')).writes).toBe(true);
  expect(tenant).toHaveBeenCalledTimes(2);
});

it('does not cache an older read that finishes after a control update', async () => {
  let finish!: (value: null) => void;
  const old = new Promise<null>((resolve) => {
    finish = resolve;
  });
  const tenant = vi.fn().mockReturnValueOnce(old).mockResolvedValue(ended);
  const gate = hostingGate({ db: { tenant } as unknown as TenantDb, now: () => 2_000 });
  const first = gate.access('ws');
  gate.reset();
  expect((await gate.access('ws')).writes).toBe(false);
  finish(null);
  await first;
  expect((await gate.access('ws')).writes).toBe(false);
  expect(tenant).toHaveBeenCalledTimes(2);
});

it('bounds sentAt by the receiver clock and allows equal future cutoffs', async () => {
  const write = vi.fn().mockResolvedValue(true);
  const now = Date.parse('2026-12-26T12:00:00Z');
  const secret = 'test-control-secret';
  const app = controlHostingRouter({ writer: { write }, controlSecret: secret, now: () => now });
  app.onError((error, c) => c.json({}, error instanceof ApiError ? error.status : 500));
  const send = (offset: number) => {
    const cutoff = new Date(now + 86_400_000);
    const body = JSON.stringify({
      ...ended,
      readOnlyAt: cutoff,
      pausedAt: cutoff,
      sentAt: new Date(now + offset),
    });
    return app.request('/webhooks/control/hosting', {
      method: 'POST',
      body,
      headers: {
        'webhook-id': 'hosting:test',
        'x-ocmgr-forward-signature': signForward(body, 'hosting:test', secret, now / 1000),
      },
    });
  };
  expect((await send(300_001)).status).toBe(400);
  expect((await send(300_000)).status).toBe(202);
  expect(write).toHaveBeenCalledOnce();
});
