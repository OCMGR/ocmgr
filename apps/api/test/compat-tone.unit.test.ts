import type { TenantDb, TenantTx } from '@ocmgr/db';
import { runTonePass } from '@ocmgr/engine';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { currentDatabaseDeadline } from '../../../packages/db/src/deadline.js';
import { communityV1Router } from '../src/compat/router.js';
import type { ApiEnv } from '../src/principal.js';
import { webhookIngress } from '../src/rate-limit.js';

vi.mock('@ocmgr/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/engine')>()),
  runTonePass: vi.fn(),
}));
vi.mock('../src/compat/connection.js', () => ({
  compatConnection: async () => ({ id: 'connection' }),
}));
vi.mock('../src/compat/inbound.js', () => ({
  loggedCompatPush: async () => ({ inbound_event_id: 'receipt' }),
}));

it('acks a compat push while detached tone work has its own database lifetime', async () => {
  let finish!: () => void;
  const tone = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(runTonePass).mockImplementation(() => {
    expect(currentDatabaseDeadline()).toBeUndefined();
    return tone;
  });
  const tenant = vi.fn(async (_workspace: string, run: (tx: TenantTx) => Promise<unknown>) => {
    expect(currentDatabaseDeadline()).toBeDefined();
    return run({} as TenantTx);
  });
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('principal', {
      kind: 'api_key',
      purpose: 'integration',
      workspaceId: 'workspace',
      scopes: ['write'],
      keyId: 'key',
      keyName: 'test',
    });
    await next();
  });
  app.post('/community/v1/source/:id/activity', webhookIngress());
  app.route('/community/v1', communityV1Router({ db: { tenant } as unknown as TenantDb }));
  try {
    const response = await app.request('/community/v1/source/one/activity', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'activity', activityType: 'replied', user: { id: 'author' } }),
    });
    expect(response.status).toBe(202);
    expect(runTonePass).toHaveBeenCalledOnce();
    expect(tenant).toHaveBeenCalledOnce();
  } finally {
    finish();
  }
});
