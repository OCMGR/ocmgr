import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeWebhookRouter } from '../src/native-webhooks.js';
import type { ApiEnv } from '../src/principal.js';
import { webhookIngress } from '../src/rate-limit.js';

const events = vi.hoisted(() => [] as string[]);
afterEach(() => {
  events.length = 0;
  vi.unstubAllEnvs();
});
vi.mock('@ocmgr/connector-oauth', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/connector-oauth')>()),
  oauthInstanceApp: () => ({ appId: '99', clientId: 'client', clientSecret: 'secret' }),
  oauthAppCredentials: () => ({}),
  verifyHubSpotSignatureV3: () => true,
}));
vi.mock('@ocmgr/engine', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/engine')>()),
  findInstanceAppTenant: async (_tx: unknown, _kind: unknown, portal: string) => ({
    workspaceId: portal,
    connectionId: portal,
  }),
  readCredentialsForReceipt: async (_tx: unknown, id: string) => ({
    connection: {
      id,
      kind: 'generic',
      config: { connector: 'piece:hubspot', enabled: true, hubspotPortalId: id },
    },
    credentials: { app_owner: 'instance' },
  }),
  instanceAppTenants: async (_tx: unknown, id: string) => [{ kind: 'piece:hubspot', tenantId: id }],
  recordInbound: async (_tx: unknown, input: { connectionId: string }) => {
    events.push(`receipt:${input.connectionId}`);
    return { inbound_event_id: input.connectionId, duplicate: false };
  },
  inboundJobGroups: async (_tx: unknown, ids: string[]) =>
    ids.map((id) => ({ id, groupId: `group:${id}` })),
}));
vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  readUsageLimit: async () => undefined,
}));

it('commits every portal receipt before freeing the slot and notifying their groups', async () => {
  const app = new Hono<ApiEnv>();
  app.use('*', webhookIngress());
  app.use('*', async (c, next) => {
    const release = c.get('webhookCommitted');
    c.set('webhookCommitted', () => {
      events.push('released');
      release?.();
    });
    await next();
  });
  app.route(
    '/',
    nativeWebhookRouter({
      db: {
        sweeper: (run: (tx: object) => unknown) => run({}),
        tenant: (_ws: string, run: (tx: object) => unknown) => run({}),
      } as unknown as TenantDb,
      enqueueInbound: async (ws, _id, group) => {
        events.push(`enqueue:${ws}:${group}`);
      },
    }),
  );
  const response = await app.request('/webhooks/hubspot/app', {
    method: 'POST',
    body: JSON.stringify([
      { portalId: 1, appId: 99, subscriptionType: 'contact.creation' },
      { portalId: 2, appId: 99, subscriptionType: 'contact.creation' },
    ]),
  });
  expect(response.status).toBe(202);
  expect(events).toEqual([
    'receipt:1',
    'receipt:2',
    'released',
    'enqueue:1:group:1',
    'enqueue:2:group:2',
  ]);
});

it('skips a shared HubSpot enqueue at capacity after committing its receipt', async () => {
  vi.stubEnv('OCMGR_WEBHOOK_ENQUEUE_INFLIGHT', '1');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const enqueueInbound = vi.fn(async () => held);
  const app = nativeWebhookRouter({
    db: {
      sweeper: (run: (tx: object) => unknown) => run({}),
      tenant: (_ws: string, run: (tx: object) => unknown) => run({}),
    } as unknown as TenantDb,
    enqueueInbound,
  });
  const post = async (portalId: number) =>
    app.request('/webhooks/hubspot/app', {
      method: 'POST',
      body: JSON.stringify([{ portalId, appId: 99, subscriptionType: 'contact.creation' }]),
    });
  const first = post(1);
  await vi.waitFor(() => expect(enqueueInbound).toHaveBeenCalledOnce());
  let response: Response | undefined;
  const second = post(2).then((res) => {
    response = res;
  });
  try {
    await vi.waitFor(() => expect(response?.status).toBe(202), { timeout: 300 });
    expect(events).toEqual(['receipt:1', 'receipt:2']);
    expect(enqueueInbound).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await first;
    await second;
  }
});
