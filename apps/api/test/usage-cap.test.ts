import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createUsageNotifier } from '@ocmgr/auth';
import { genericConnector } from '@ocmgr/connector-generic';
import type { Connector } from '@ocmgr/core';
import { createBillingWriter, createDb, readUsageLimit, schema } from '@ocmgr/db';
import {
  backfillPageJob,
  createConnection,
  createSink,
  inboundJobs,
  notifyUsageThresholds,
  setCredentials,
  setWorkspaceSettings,
  sinkJobs,
} from '@ocmgr/engine';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { usageProduct } from '../../../packages/auth/test/polar-webhook.js';
import type { JobContext } from '../../../packages/jobs/src/index.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('hosted usage cap', () => {
  let h: ApiHarness, connection: string;
  const secret = 'usage-hook';
  const now = new Date();
  const queued = vi.fn(async (..._args: unknown[]) => randomUUID());
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `usage:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({
      enqueueInbound: async (...args) => {
        await queued(...args);
      },
      billing: (t) => ({
        config: {
          mode: 'polar',
          accessToken: 'test',
          webhookSecret: 'test',
          productStarter: 'starter-test',
          productPro: 'pro-test',
          server: 'sandbox',
        },
        client: {
          products: { get: async ({ id }) => usageProduct(id) },
          checkouts: { create: async () => ({ url: 'unused' }) },
          customerSessions: { create: async () => ({ customerPortalUrl: 'unused' }) },
          subscriptions: { list: async () => ({ result: { items: [] } }) },
        },
        writer: createBillingWriter(t.pool, { mode: 'polar' }),
        planCacheMs: 0,
      }),
    });
    await createBillingWriter(h.t.pool).writePlan(h.workspaceId, {
      status: 'active',
      tier: 'starter',
      includedEvents: 100,
    });
    await h.t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count) values ($1,$2,'events_in',110)",
      [h.workspaceId, now.toISOString().slice(0, 10)],
    );
    connection = (
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const c = await createConnection(
          tx,
          { kind: 'generic', config: {} },
          genericConnector as unknown as Connector,
        );
        await setCredentials(tx, c.id, { secret });
        await setWorkspaceSettings(tx, { usageCapEvents: 10 }, 'polar');
        return c;
      })
    ).id;
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const context = (clock = now): JobContext => ({
    db: h.t.db,
    jobId: randomUUID(),
    jobName: 'usage-test',
    now: () => clock,
    log: () => {},
    enqueue: queued,
  });
  const connectorForSink = () =>
    createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
  async function seedSinkDelivery(action: 'upsert' | 'redact') {
    return h.t.db.tenant(h.workspaceId, async (tx) => {
      const conn = await createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'test-token' },
        },
        connectorForSink(),
      );
      const sink = await createSink(tx, {
        name: `Capped ${action} test`,
        mapping: 'hubspot',
        connectionId: conn.id,
      });
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: now })
        .where(eq(schema.sinks.id, sink.id));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('Missing test member');
      const subject = { sinkId: sink.id, memberId: member.id };
      if (action === 'redact') {
        await tx.insert(schema.sinkDeliveries).values({
          ...subject,
          eventId: randomUUID(),
          action: 'upsert',
          status: 'sent',
          sentAt: now,
        });
      }
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          ...subject,
          eventId: randomUUID(),
          action,
        })
        .returning();
      if (!row) throw new Error('Missing test delivery');
      return { workspaceId: h.workspaceId, sinkId: sink.id, deliveryId: row.id };
    });
  }
  it('stores signed webhooks and generic pushes with 202 and no processing', async ({
    onTestFinished,
  }) => {
    const raw = JSON.stringify({ users: [{ id: 'retained', email: 'kept@example.test' }] });
    const tenant = vi.spyOn(h.t.db, 'tenant');
    onTestFinished(() => tenant.mockRestore());
    const response = await h.request(`/webhooks/generic/${connection}`, {
      method: 'POST',
      body: raw,
      token: null,
      headers: {
        'x-ocmgr-signature': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
      },
    });
    expect(response.status).toBe(202);
    // Credential load is separate; the capped receipt and usage check still commit together.
    expect(tenant).toHaveBeenCalledTimes(2);
    tenant.mockRestore();
    const receipt = (await response.json()) as { inbound_event_id: string; usage_state: string };
    expect(receipt).toMatchObject({ usage_state: 'capped' });
    const stored = await h.t.db.tenant(
      h.workspaceId,
      async (tx) =>
        (
          await tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, receipt.inbound_event_id))
        )[0],
    );
    expect(stored?.payload).toEqual(JSON.parse(raw));
    expect(stored?.status).toBe('received');
    expect(queued).not.toHaveBeenCalled();
    const pushed = await h.request(`/v1/sources/${connection}/push`, { method: 'POST', body: raw });
    expect(pushed.status).toBe(202);
    expect(await pushed.json()).toMatchObject({ usage_state: 'capped' });
    const inbound = inboundJobs({ billingMode: 'polar', dispatch: vi.fn() });
    await inbound.process.run(
      { workspaceId: h.workspaceId, id: receipt.inbound_event_id },
      context(),
    );
    expect(queued).toHaveBeenLastCalledWith(
      inbound.process,
      expect.objectContaining({ id: receipt.inbound_event_id, capDeferrals: 1 }),
      { startAfter: 60 },
    );
  });
  it('keeps reads, exports and tags working; owners can raise or clear the cap', async () => {
    for (const path of ['/v1/usage', '/v1/members'])
      expect((await h.request(path, { token: h.readToken })).status, path).toBe(200);
    // Exports reveal addresses, so they need write scope even at the cap.
    expect((await h.request('/v1/export')).status).toBe(200);
    expect((await h.request('/v1/export', { token: h.readToken })).status).toBe(403);
    expect(
      (await h.request('/v1/tags', { method: 'POST', body: '{"name":"at-cap"}' })).status,
    ).toBe(201);
    expect(
      (await h.request('/v1/settings', { method: 'PATCH', body: '{"usage_cap_events":20}' }))
        .status,
    ).toBe(403);
    expect(
      (
        await h.request('/v1/settings', {
          method: 'PATCH',
          token: h.adminToken,
          body: '{"usage_cap_events":20}',
        })
      ).status,
    ).toBe(200);
    expect(await h.json('/v1/usage')).toMatchObject({ state: 'open' });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setWorkspaceSettings(tx, { usageCapEvents: 10 }, 'polar'),
    );
  });
  it('requeues ingest and sink sends without touching providers; raising resumes ingest', async () => {
    const fetch = vi.fn(async () => ({
      fragments: [],
      activities: [],
      nextCursor: null,
      stats: {},
    }));
    const connector = {
      ...genericConnector,
      configSchema: z.record(z.string(), z.unknown()),
      cursorSchema: z.unknown(),
      backfill: fetch,
    } as unknown as Connector;
    const job = backfillPageJob({
      billingMode: 'polar',
      connectorFor: () => connector,
      credentialsFor: () => ({}),
    });
    const payload = { workspaceId: h.workspaceId, connectionId: connection, deferrals: 0 };
    const pageContext = context();
    await job.run(payload, pageContext);
    expect(fetch).not.toHaveBeenCalled();
    // A capped retry keeps the original page's receipt owner across new queue IDs.
    const deferred = { ...payload, ownerJobId: pageContext.jobId, capDeferrals: 1 };
    expect(queued).toHaveBeenLastCalledWith(job, deferred, { startAfter: 60 });
    const invoke = vi.fn();
    const sinks = sinkJobs({ billingMode: 'polar', connectorFor: connectorForSink, invoke });
    const send = await seedSinkDelivery('upsert');
    await sinks.deliver.run(send, context());
    expect(invoke).not.toHaveBeenCalled();
    expect(queued).toHaveBeenLastCalledWith(
      sinks.deliver,
      { ...send, capDeferrals: 1 },
      { startAfter: 60 },
    );
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setWorkspaceSettings(tx, { usageCapEvents: null }, 'polar'),
    );
    await job.run(deferred, context());
    expect(fetch).toHaveBeenCalledOnce();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setWorkspaceSettings(tx, { usageCapEvents: 10 }, 'polar'),
    );
  });
  it('still delivers an erasure to a sink at the cap; a spending choice cannot withdraw one', async () => {
    const send = await seedSinkDelivery('redact');
    const invoke = vi.fn(async () => ({
      ok: true as const,
      result: { status: 200, body: { results: [{ id: 'far-copy' }] } },
      store: {},
    }));
    const sinks = sinkJobs({ billingMode: 'polar', connectorFor: connectorForSink, invoke });
    queued.mockClear();
    await sinks.deliver.run(send, context());
    expect(invoke).toHaveBeenCalledOnce();
    expect(queued).not.toHaveBeenCalled();
    const [delivery] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, send.deliveryId)),
    );
    expect(delivery).toMatchObject({ status: 'sent', attempts: 1 });
  });
  it('does not alert a zero-overage cap before the included allowance is exhausted', async () => {
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const notify = vi.fn(async () => {});
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setWorkspaceSettings(tx, { usageCapEvents: 0 }, 'polar'),
    );
    expect(await notifyUsageThresholds(h.t.db, h.workspaceId, 'polar', notify, nextMonth)).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setWorkspaceSettings(tx, { usageCapEvents: 10 }, 'polar'),
    );
  });
  it('claims each threshold once across concurrent ticks and uses the mailer for owners', async () => {
    const logs = vi.fn();
    const notifier = createUsageNotifier(h.t.url, { publicUrl: 'https://ocmgr.test', log: logs });
    // The harness has no auth organisation: seed only the restricted auth-side ownership.
    const userId = randomUUID();
    await h.t.superuser.query(
      'insert into auth_user(id,name,email,email_verified,created_at,updated_at) values ($1,$2,$3,true,now(),now())',
      [userId, 'Owner', 'owner@usage.test'],
    );
    await h.t.superuser.query(
      'insert into auth_organization(id,name,slug,created_at) values ($1,$2,$3,now()) on conflict do nothing',
      [h.workspaceId, 'Usage', `usage-${h.workspaceId}`],
    );
    await h.t.superuser.query(
      "insert into auth_member(id,organization_id,user_id,role,created_at) values ($1,$2,$3,'owner',now())",
      [randomUUID(), h.workspaceId, userId],
    );
    try {
      const notify = vi.fn(notifier.notify);
      await Promise.all(
        [1, 2, 3].map(() => notifyUsageThresholds(h.t.db, h.workspaceId, 'polar', notify, now)),
      );
      expect(notify).toHaveBeenCalledTimes(2);
      expect(logs.mock.calls.filter(([line]) => line === 'ocmgr usage alert')).toHaveLength(2);
      const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'usage.alert')),
      );
      expect(rows).toHaveLength(2);
      expect(await h.t.db.tenant(h.workspaceId, (tx) => readUsageLimit(tx, 'off'))).toBeNull();
      expect(await notifyUsageThresholds(h.t.db, h.workspaceId, 'off', notify, now)).toBe(0);
    } finally {
      await notifier.close();
    }
  });
  it('does not pause a workspace whose allowance we have failed to read, and records that once', async () => {
    /*
     * An unknown allowance means our reconciliation has not run; it says
     * nothing about the customer's spending. The cap counts events beyond the
     * allowance, so with no allowance the comparison cannot be made: movement
     * continues, nobody is emailed, and one audit row a month tells the
     * operator their reconciliation is failing.
     */
    const later = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 15));
    const notify = vi.fn(async () => {});
    const writer = createBillingWriter(h.t.pool);
    await writer.writePlan(h.workspaceId, {
      status: 'active',
      tier: 'starter',
      includedEvents: null,
    });
    try {
      expect(
        await h.t.db.tenant(h.workspaceId, (tx) => readUsageLimit(tx, 'polar', later)),
      ).toMatchObject({ state: 'open', overage: null, allowance: 'unknown' });
      expect(await h.json('/v1/usage')).toMatchObject({
        state: 'open',
        allowance: 'unknown',
        allowance_note: expect.stringContaining('has not been read from Polar yet'),
      });
      expect(await h.json('/v1/ops', { token: h.adminToken })).toMatchObject({
        usage: { allowance: 'unknown' },
      });

      const fetch = vi.fn(async () => ({
        fragments: [],
        activities: [],
        nextCursor: null,
        stats: {},
      }));
      const connector = {
        ...genericConnector,
        configSchema: z.record(z.string(), z.unknown()),
        cursorSchema: z.unknown(),
        backfill: fetch,
      } as unknown as Connector;
      const job = backfillPageJob({
        billingMode: 'polar',
        connectorFor: () => connector,
        credentialsFor: () => ({}),
      });
      queued.mockClear();
      await job.run(
        { workspaceId: h.workspaceId, connectionId: connection, deferrals: 0 },
        context(later),
      );
      expect(fetch).toHaveBeenCalledOnce();

      for (let i = 0; i < 3; i += 1)
        expect(await notifyUsageThresholds(h.t.db, h.workspaceId, 'polar', notify, later)).toBe(0);
      expect(notify).not.toHaveBeenCalled();
      const month = later.toISOString().slice(0, 7);
      const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'usage.allowance_unknown')),
      );
      expect(rows.filter((r) => (r.subjects as { month?: string }).month === month)).toHaveLength(
        1,
      );
      expect(
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'usage.alert')),
        ),
      ).toHaveLength(2);
    } finally {
      await writer.writePlan(h.workspaceId, {
        status: 'active',
        tier: 'starter',
        includedEvents: 100,
      });
    }
  });
  it('finds a claim made in the first hours of a UTC month on a Postgres west of UTC', async () => {
    /*
     * The already-claimed check must bound `created_at` in UTC. Casting
     * `'YYYY-MM-01'::timestamptz` uses midnight in the session's time zone:
     * 07:00 UTC in Los Angeles here. A claim at 03:00 UTC on the 1st would be
     * invisible to a tick at 05:00 UTC, allowing a duplicate alert.
     */
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1));
    const key = month.toISOString().slice(0, 7);
    await h.t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count) values ($1,$2,'events_in',110)",
      [h.workspaceId, `${key}-02`],
    );
    const claimed = new Date(month.getTime() + 3 * 60 * 60 * 1000);
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.auditEvents).values(
        (['warning', 'cap'] as const).map((threshold) => ({
          actorType: 'system' as const,
          action: 'usage.alert',
          subjects: { month: key, threshold },
          after: {},
          createdAt: claimed,
        })),
      ),
    );
    const pacific = new pg.Pool({
      connectionString: h.t.url,
      max: 1,
      options: '-c TimeZone=America/Los_Angeles',
    });
    try {
      const notify = vi.fn(async () => {});
      const tick = new Date(month.getTime() + 5 * 60 * 60 * 1000);
      expect(
        await notifyUsageThresholds(createDb(pacific), h.workspaceId, 'polar', notify, tick),
      ).toBe(0);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      await pacific.end();
    }
  });
});
