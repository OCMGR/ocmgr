import { createHmac } from 'node:crypto';
import { verifyGenericSignature } from '@ocmgr/connector-generic';
import { githubConnector } from '@ocmgr/connector-github';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { readCredentialsForReceipt, recordInbound } from '@ocmgr/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { retryAfterSeconds, toApiError } from '../src/errors.js';
import { inboundWebhookRouter } from '../src/inbound-webhooks.js';
import { nativeWebhookRouter } from '../src/native-webhooks.js';

const fixture = vi.hoisted(() => ({
  id: '11111111-1111-4111-8111-111111111111',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  secret: 'synthetic-secret-with-at-least-32-characters',
}));
vi.mock('@ocmgr/connector-generic', async (original) => {
  const actual = await original<typeof import('@ocmgr/connector-generic')>();
  return { ...actual, verifyGenericSignature: vi.fn(actual.verifyGenericSignature) };
});
vi.mock('@ocmgr/engine', async (original) => {
  const actual = await original<typeof import('@ocmgr/engine')>();
  return {
    ...actual,
    readCredentials: vi.fn(async () => ({
      secret: fixture.secret,
      webhook_secret: fixture.secret,
    })),
    readCredentialsForReceipt: vi.fn(),
    recordInbound: vi.fn(),
    // Receipts are mocked, so the in-transaction group lookup has no database rows to read.
    inboundJobGroups: vi.fn(async (_tx: TenantTx, ids: readonly string[]) =>
      ids.map((id) => ({ id, groupId: undefined })),
    ),
  };
});
const row = { id: fixture.id, workspaceId: fixture.workspaceId, kind: 'generic', config: {} };
const raw = '{"users":[{"id":"one"}]}';
function router(failure?: Error, native = false) {
  let commits = 0;
  const tx = {
    select: () => ({
      from: () => ({
        where: async () => [native ? { ...row, kind: 'github', config: { org: 'example' } } : row],
      }),
    }),
  } as unknown as TenantTx;
  const db = {
    sweeper: async (fn: (tx: TenantTx) => Promise<unknown>) => fn(tx),
    tenant: async (_ws: string, fn: (tx: TenantTx) => Promise<unknown>) => {
      const value = await fn(tx);
      if (++commits === 2 && failure) throw failure;
      return value;
    },
  } as unknown as TenantDb;
  const app = native ? nativeWebhookRouter({ db }) : inboundWebhookRouter({ db });
  app.onError((error, c) => {
    const api = toApiError(error);
    const after = retryAfterSeconds(api);
    if (after) c.header('Retry-After', String(after));
    return c.json(api.body, api.status);
  });
  return app;
}
function post(app: ReturnType<typeof router>, signature?: string) {
  return app.request(`/webhooks/generic/${fixture.id}`, {
    method: 'POST',
    body: raw,
    headers: {
      'content-type': 'application/json',
      'x-ocmgr-signature':
        signature ?? `sha256=${createHmac('sha256', fixture.secret).update(raw).digest('hex')}`,
    },
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readCredentialsForReceipt).mockResolvedValue({
    connection: row,
    credentials: { secret: fixture.secret, webhook_secret: fixture.secret },
  } as unknown as Awaited<ReturnType<typeof readCredentialsForReceipt>>);
  const seen = new Set<string>();
  vi.mocked(recordInbound).mockImplementation(async (_tx, input) => {
    const key = input.providerEventId ?? '';
    const duplicate = seen.has(key);
    seen.add(key);
    return { inbound_event_id: fixture.id, duplicate };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe('verified intake transaction boundary', () => {
  it('verifies GitHub once and retains the signed-body key over an uncertain commit', async () => {
    vi.mocked(readCredentialsForReceipt).mockResolvedValue({
      connection: { ...row, kind: 'github', config: { org: 'example' } },
      credentials: { secret: fixture.secret, webhook_secret: fixture.secret },
    } as unknown as Awaited<ReturnType<typeof readCredentialsForReceipt>>);
    const verify = vi.spyOn(githubConnector, 'verifyWebhook');
    const app = router(Object.assign(new Error('commit reply lost'), { code: '08006' }), true);
    const response = await app.request(`/webhooks/github/${fixture.id}`, {
      method: 'POST',
      body: raw,
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'star',
        'x-github-delivery': 'guid-one',
        'x-hub-signature-256': `sha256=${createHmac('sha256', fixture.secret).update(raw).digest('hex')}`,
      },
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ duplicate: true });
    expect(verify).toHaveBeenCalledTimes(1);
    const calls = vi.mocked(recordInbound).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]).toEqual(calls[1]?.[1]);
    expect(calls[0]?.[1].providerEventId).toMatch(/^[a-f0-9]{64}$/);
  });

  it('verifies once and reuses the same receipt key after an uncertain commit', async () => {
    const response = await post(
      router(Object.assign(new Error('lost acknowledgement'), { code: '57P01' })),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ duplicate: true });
    expect(verifyGenericSignature).toHaveBeenCalledTimes(1);
    expect(recordInbound).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(recordInbound).mock.calls;
    expect(calls[0]?.[1]).toEqual(calls[1]?.[1]);
  });
  it('retries a commit whose lost session drizzle reports as a failed rollback', async () => {
    // The g3 load test's 01:09 500s: COMMIT failed on a dead client, and drizzle's
    // ROLLBACK on the same client replaced its error with this one.
    const response = await post(
      router(
        new Error('Failed query: rollback\nparams: ', {
          cause: new Error('Client has encountered a connection error and is not queryable'),
        }),
      ),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ duplicate: true });
    expect(recordInbound).toHaveBeenCalledTimes(2);
  });
  it('does not retry a permanent commit error', async () => {
    const response = await post(
      router(Object.assign(new Error('invalid input'), { code: '22P02' })),
    );
    expect(response.status).not.toBe(202);
    expect(recordInbound).toHaveBeenCalledTimes(1);
    expect(verifyGenericSignature).toHaveBeenCalledTimes(1);
  });
  it('refuses invalid signatures before any receipt attempt', async () => {
    expect((await post(router(), 'sha256=invalid')).status).toBe(404);
    expect(recordInbound).not.toHaveBeenCalled();
  });
  it('renders exhausted commit errors as 503 with Retry-After', async () => {
    vi.stubEnv('OCMGR_INTAKE_DB_RETRY_MS', '0');
    const response = await post(router(new Error('Connection terminated')));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(recordInbound).toHaveBeenCalledTimes(1);
  });
});
