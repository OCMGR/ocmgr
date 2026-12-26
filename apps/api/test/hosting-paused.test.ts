import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { genericConnector } from '@ocmgr/connector-generic';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  backfillPageJob,
  createConnection,
  createSink,
  inboundJobs,
  setCredentials,
  sinkJobs,
} from '@ocmgr/engine';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { pauseHosting, setHosting } from '../../../packages/db/test/harness.js';
import type { JobContext } from '../../../packages/jobs/src/index.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

/** From `pausedAt`, ingest and sends wait. Everything received is kept, and paying resumes it. */
describe.skipIf(databaseUrl() === null)('a paused hosted instance', () => {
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
      hosted: true,
    });
    connection = (
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const c = await createConnection(
          tx,
          { kind: 'generic', config: {} },
          genericConnector as unknown as Connector,
        );
        await setCredentials(tx, c.id, { secret });
        return c;
      })
    ).id;
    await pauseHosting(h.t);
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
        name: `Paused ${action} test`,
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
  it('keeps signed webhooks with 202 and no processing, and refuses pushes', async ({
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
    // Credential load is separate; the receipt and the pause check still commit together.
    expect(tenant).toHaveBeenCalledTimes(2);
    tenant.mockRestore();
    const receipt = (await response.json()) as { inbound_event_id: string; paused: boolean };
    expect(receipt).toMatchObject({ paused: true });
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
    // A push is a write by somebody holding a key, who can be told no. A webhook is kept.
    const pushed = await h.request(`/v1/sources/${connection}/push`, { method: 'POST', body: raw });
    expect(pushed.status).toBe(402);
    const inbound = inboundJobs({ hosted: true, dispatch: vi.fn() });
    // The minute sweep must not undo the intake decision. After renewal
    // the same receipt is discoverable without another delivery from the source.
    const sweep = () => inbound.sweep.run({}, context(new Date(Date.now() + 60_000)));
    await sweep();
    expect(queued).not.toHaveBeenCalled();
    await setHosting(h.t, null);
    await sweep();
    expect(queued).toHaveBeenCalledWith(
      inbound.process,
      { workspaceId: h.workspaceId, id: receipt.inbound_event_id },
      expect.any(Object),
    );
    await pauseHosting(h.t);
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
  it('keeps reads and exports working', async () => {
    for (const path of ['/v1/usage', '/v1/members'])
      expect((await h.request(path, { token: h.readToken })).status, path).toBe(200);
    // Exports reveal addresses, so they need write scope on a paused instance too.
    expect((await h.request('/v1/export')).status).toBe(200);
    expect((await h.request('/v1/export', { token: h.readToken })).status).toBe(403);
  });
  it('requeues ingest and sink sends without touching providers; paying resumes ingest', async () => {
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
      hosted: true,
      connectorFor: () => connector,
      credentialsFor: () => ({}),
    });
    const payload = { workspaceId: h.workspaceId, connectionId: connection, deferrals: 0 };
    const pageContext = context();
    await job.run(payload, pageContext);
    expect(fetch).not.toHaveBeenCalled();
    // A deferred retry keeps the original page's receipt owner across new queue IDs.
    const deferred = { ...payload, ownerJobId: pageContext.jobId, capDeferrals: 1 };
    expect(queued).toHaveBeenLastCalledWith(job, deferred, { startAfter: 60 });
    const invoke = vi.fn();
    const sinks = sinkJobs({ hosted: true, connectorFor: connectorForSink, invoke });
    const send = await seedSinkDelivery('upsert');
    await sinks.deliver.run(send, context());
    expect(invoke).not.toHaveBeenCalled();
    expect(queued).toHaveBeenLastCalledWith(
      sinks.deliver,
      { ...send, capDeferrals: 1 },
      { startAfter: 60 },
    );
    await setHosting(h.t, null);
    await job.run(deferred, context());
    expect(fetch).toHaveBeenCalledOnce();
    await pauseHosting(h.t);
  });
  it('still delivers an erasure to a sink; an unpaid invoice cannot withdraw one', async () => {
    const send = await seedSinkDelivery('redact');
    const invoke = vi.fn(async () => ({
      ok: true as const,
      result: { status: 200, body: { results: [{ id: 'far-copy' }] } },
      store: {},
    }));
    const sinks = sinkJobs({ hosted: true, connectorFor: connectorForSink, invoke });
    queued.mockClear();
    await sinks.deliver.run(send, context());
    expect(invoke).toHaveBeenCalledOnce();
    expect(queued).not.toHaveBeenCalled();
    const [delivery] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, send.deliveryId)),
    );
    expect(delivery).toMatchObject({ status: 'sent', attempts: 1 });
  });
});
