import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApiKey, lockWorkspace, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { CATALOGUE } from '../src/catalogue.js';
import { routineVolume } from '../src/claude-routine.js';
import {
  cancelMcpSubscription,
  createCallbackVerifier,
  createOutpostClient,
  type EventsClient,
  eventsJobs,
  listEvents,
  mcpEventCatalogue,
  mcpSubscriptions,
  mcpTenantId,
  mcpWorkspaceVolumes,
  publishEvent,
  publishMcpEvent,
  reconcileMcpSubscriptions,
  recordEvent,
  recordEvents,
  recordEventsDeliverySince,
  sweepMcpSubscriptions,
  withEventActor,
} from '../src/index.js';
import { pausedMcpDeliveriesQuery } from '../src/jobs.js';
import { mcpEventVolume, mcpWorkspaceVolumesQuery } from '../src/mcp-catalogue.js';
import { closeMcpFailures } from '../src/mcp-once.js';
import { replayMcpEvents } from '../src/mcp-replay.js';
import { fakeDeliveryServer } from './fake-server.js';

const input = {
  name: 'member.created',
  delivery: {
    mode: 'webhook',
    url: 'https://example.com/callback',
    secret: `whsec_${randomBytes(32).toString('base64')}`,
  },
};
it('uses LRU eviction instead of a process-wide verification cutoff and isolates principal budgets', async () => {
  const post = vi.fn(async (_url, init) =>
    Response.json({ challenge: JSON.parse(String(init?.body)).challenge }),
  );
  const verify = createCallbackVerifier({ capacity: 2, fetch: post, validate: async () => {} });
  for (const p of ['a', 'b', 'c', 'a'])
    await verify(p, new URL(input.delivery.url), input.delivery.secret, p);
  expect(post).toHaveBeenCalledTimes(4);
  const failing = createCallbackVerifier({
    fetch: async () => Response.json({}),
    validate: async () => {},
  });
  for (let i = 0; i < 30; i++)
    await expect(
      failing('abuser', new URL(`https://h${i}.example/x`), input.delivery.secret, 's'),
    ).rejects.toMatchObject({ code: -32015 });
  await expect(
    failing('abuser', new URL('https://new.example/x'), input.delivery.secret, 's'),
  ).rejects.toMatchObject({ code: -32013 });
  await expect(
    failing('other', new URL('https://new.example/x'), input.delivery.secret, 's'),
  ).rejects.toMatchObject({ code: -32015 });
});
it('caps verification to one host across all API keys in a workspace', async () => {
  let now = 0;
  const verify = createCallbackVerifier({
    now: () => now,
    validate: async () => {},
    fetch: async () => Response.json({}),
  });
  const url = new URL(input.delivery.url);
  for (let i = 0; i < 60; i++)
    await expect(
      verify(`workspace:api:${i}`, url, input.delivery.secret, 's'),
    ).rejects.toMatchObject({ code: -32015 });
  await expect(verify('workspace:api:new', url, input.delivery.secret, 's')).rejects.toMatchObject({
    code: -32013,
  });
  await expect(verify('other:api:new', url, input.delivery.secret, 's')).rejects.toMatchObject({
    code: -32015,
  });
  now = 60_001;
  await expect(verify('workspace:api:new', url, input.delivery.secret, 's')).rejects.toMatchObject({
    code: -32015,
  });
});
it('refuses MCP subscriptions under allow and forbids publishing MCP to a workspace tenant', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    await expect(client.assertMcpDelivery?.()).rejects.toThrow('deny delivery egress proxy');
    try {
      await client.assertMcpDelivery?.();
    } catch (error) {
      expect(error).toMatchObject({
        data: { hint: expect.stringContaining('OCMGR_EGRESS_PRIVATE=deny') },
      });
    }
    await expect(
      client.publish({
        id: 'e',
        workspaceId: randomUUID(),
        topic: 'mcp.member.created',
        data: {},
        createdAt: new Date().toISOString(),
        occurredAt: new Date(),
      }),
    ).rejects.toThrow('principal tenant');
    expect(fake.calls).toHaveLength(0);
  } finally {
    await fake.close();
  }
});

describe.skipIf(databaseUrl() === null)('MCP independent principal delivery', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(db.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => db.db.tenant(ws, fn);
    const key = await run((tx) =>
      createApiKey(tx, { name: 'review', scopes: ['read'], createdBy: { type: 'system' } }),
    );
    await run((tx) => recordEventsDeliverySince(tx, new Date('2000-01-01')));
    const acks: { eventId: string; destinationId: string; status: string; code?: string }[] = [];
    const attempts = vi.fn(async () => ({ attempts: acks }));
    const publish = vi.fn(async (_: import('../src/outpost.js').PublishInput) => {});
    const verify = vi.fn(async () => {});
    const upsert = vi.fn(async (_tenant: string, _input: unknown) => {});
    const client = {
      publish,
      attempts,
      upsertMcpDestination: upsert,
      deleteMcpDestination: async () => {},
    } as unknown as EventsClient;
    const principal = `api:${key.id}`;
    const service = () =>
      mcpSubscriptions({ run, workspaceId: ws, principal: { principal }, client, verify });
    const record = () =>
      run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
    return { ws, run, principal, client, publish, attempts, acks, verify, upsert, service, record };
  }
  it('reconciles acknowledgements while paused but stops at the first undelivered creation until payment', async () => {
    const s = await setup();
    await s.record();
    const first = (await s.run((tx) => listEvents(tx, { limit: 1 }))).events[0];
    const member = await s.run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const event = await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: member.memberId, sources: ['github'] },
      }),
    );
    await s.record();
    const sub = await s.service().subscribe({ ...input, cursor: '0' });
    // Only the middle creation is waiting for matching when replay starts.
    expect(s.publish).toHaveBeenCalledTimes(2);
    await s.run((tx) =>
      tx
        .update(schema.identities)
        .set({ initialMatchedAt: new Date() })
        .where(eq(schema.identities.id, member.id)),
    );
    const remove = vi.fn(async () => {});
    const client = {
      ...s.client,
      deleteMcpDestination: remove,
      mcpDestinationIds: async () => ['orphan'],
    };
    const jobs = eventsJobs({ hosted: true, client: () => client });
    const ctx = { db: db.db, log: vi.fn(), enqueue: vi.fn() };
    await pauseHosting(db);
    try {
      for (const [sent] of s.publish.mock.calls)
        s.acks.push({ eventId: sent.id, destinationId: sub.id, status: 'success' });
      s.publish.mockClear();
      await jobs.mcpReconcile.run({}, ctx as never);
      expect(remove).toHaveBeenCalledWith(s.ws, 'orphan');
      expect(s.publish).not.toHaveBeenCalled();
      expect(ctx.log).not.toHaveBeenCalled();
      const [row] = await s.run((tx) =>
        tx.select().from(schema.mcpSubscriptions).where(eq(schema.mcpSubscriptions.id, sub.id)),
      );
      expect(row).toMatchObject({ replayCursor: first?.position });
    } finally {
      await setHosting(db, null);
    }
    await jobs.mcpReconcile.run({}, ctx as never);
    expect(s.publish).toHaveBeenCalledTimes(1);
    expect(s.publish.mock.calls[0]?.[0].id).toContain(event.id);
    await s.service().unsubscribe(input);
  });

  it('pages only eligible erasures across principals and within one principal while paused', async () => {
    const s = await setup();
    const ordinary = await s.record();
    const erased = await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    await s.run(async (tx) => {
      await tx.insert(schema.mcpEventDeliveries).values(
        Array.from({ length: 101 }, (_, i) => ({
          eventId: ordinary.id,
          principal: `api:00000000-${i}`,
        })),
      );
      for (let i = 0; i < 10; i++) {
        const event = await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        });
        await tx
          .insert(schema.mcpEventDeliveries)
          .values({ eventId: event.id, principal: s.principal });
      }
      await tx.insert(schema.mcpEventDeliveries).values({
        eventId: erased.id,
        principal: s.principal,
        attempts: 1,
        lastAttemptAt: new Date(0),
      });
    });
    const jobs = eventsJobs({ hosted: true, client: () => s.client });
    const ctx = { db: db.db, now: () => new Date(), log: vi.fn(), enqueue: vi.fn() };
    await pauseHosting(db);
    try {
      await jobs.mcpSweep.run({}, ctx as never);
      expect(ctx.enqueue.mock.calls).toEqual([
        [jobs.mcpPublish, { workspaceId: s.ws, principal: s.principal, eventId: erased.id }],
        [jobs.mcpReconcile, {}],
      ]);
      await s.run((tx) =>
        tx
          .update(schema.mcpEventDeliveries)
          .set({ lastAttemptAt: new Date() })
          .where(eq(schema.mcpEventDeliveries.eventId, erased.id)),
      );
      ctx.enqueue.mockClear();
      await jobs.mcpSweep.run({}, ctx as never);
      expect(ctx.enqueue.mock.calls).toEqual([[jobs.mcpReconcile, {}]]);
    } finally {
      await setHosting(db, null);
      // Later sweeps in this suite share the instance.
      await s.run((tx) => tx.update(schema.mcpEventDeliveries).set({ publishedAt: new Date() }));
    }
  });

  it('holds independent MCP sends while the subscription is paused without spending attempts, but delivers erasure', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    await s.service().subscribe({ ...input, name: 'member.redacted' });
    const event = await s.record();
    const erased = await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    await publishEvent(s.run, s.ws, event.id, s.client);
    await publishEvent(s.run, s.ws, erased.id, s.client);
    await pauseHosting(db);
    const jobs = eventsJobs({ hosted: true, client: () => s.client });
    const ctx = { db: db.db, now: () => new Date(), log: () => {}, enqueue: vi.fn() };
    const payload = { workspaceId: s.ws, eventId: event.id, principal: s.principal };
    s.publish.mockClear();
    await jobs.mcpPublish.run(payload, ctx as never);
    expect(s.publish).not.toHaveBeenCalled();
    const [held] = await s.run((tx) =>
      tx
        .select()
        .from(schema.mcpEventDeliveries)
        .where(eq(schema.mcpEventDeliveries.eventId, event.id)),
    );
    expect(held).toMatchObject({ attempts: 0, lastAttemptAt: null, publishedAt: null });
    await jobs.mcpPublish.run({ ...payload, eventId: erased.id }, ctx as never);
    expect(s.publish).toHaveBeenCalledTimes(1);
    await setHosting(db, null);
    await jobs.mcpPublish.run(payload, ctx as never);
    expect(s.publish).toHaveBeenCalledTimes(2);
  });

  it('preserves once-per-member reservations through a purpose-only renewal', async () => {
    const s = await setup();
    const args = { once_per_member: true, purpose: 'Draft a welcome' };
    const sub = await s.service().subscribe({ ...input, arguments: args });
    const member = await s.run(
      async (tx) => (await tx.insert(schema.members).values({}).returning())[0],
    );
    if (!member) throw new Error('missing member');
    const data = { member_id: member.id, sources: ['github'] };
    const event = await s.run((tx) => recordEvent(tx, { topic: 'member.created', data }));
    await publishEvent(s.run, s.ws, event.id, s.client);
    await publishMcpEvent(s.run, s.ws, event.id, s.principal, s.client, 'https://ocmgr.test');
    const before = await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers));
    expect(before).toMatchObject([
      { subscriptionId: sub.id, eventId: event.id, acceptedAt: expect.any(Date) },
    ]);
    const renewed = await s
      .service()
      .subscribe({ ...input, arguments: { ...args, purpose: 'Prepare a welcome draft' } });
    expect(renewed.id).toBe(sub.id);
    expect(await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toEqual(before);
    const next = await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data,
      }),
    );
    await publishEvent(s.run, s.ws, next.id, s.client);
    s.publish.mockClear();
    await publishMcpEvent(s.run, s.ws, next.id, s.principal, s.client, 'https://ocmgr.test');
    expect(s.publish).not.toHaveBeenCalled();
  });
  it.each(['live', 'replay'])('takes the graph fence before reserving a %s event', async (mode) => {
    const s = await setup();
    const sub = await s.service().subscribe({ ...input, arguments: { once_per_member: true } });
    const [member] = await s.run((tx) => tx.insert(schema.members).values({}).returning());
    if (!member) throw new Error('missing member');
    const e = await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: member.id, sources: ['github'] },
      }),
    );
    await publishEvent(s.run, s.ws, e.id, s.client);
    const locks: string[] = [];
    s.client.publishCurrent = async (_tenant, read) => {
      const query = vi.spyOn(pg.Client.prototype, 'query');
      try {
        const publication = await read();
        expect(publication?.destinationId).toBe(sub.id);
        for (const [config] of query.mock.calls) {
          const text = typeof config === 'string' ? config : (config as { text: string }).text;
          if (text.includes('lock_workspace(')) locks.push('graph');
          if (/from outbound_events\b[\s\S]*for update/i.test(text)) locks.push('event');
        }
        return undefined;
      } finally {
        query.mockRestore();
      }
    };
    if (mode === 'live')
      await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    else
      await s
        .service()
        .subscribe({ ...input, arguments: { once_per_member: true }, cursor: sub.cursor });
    expect(locks.slice(0, 2)).toEqual(['graph', 'event']);
    expect(await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toMatchObject([
      { subscriptionId: sub.id, eventId: e.id, acceptedAt: expect.any(Date) },
    ]);
  });
  it.each(['live', 'replay'])(
    'delivers %s events while another transaction holds the graph fence',
    async (mode) => {
      const s = await setup();
      const sub = await s.service().subscribe(input);
      const e = await s.record();
      await publishEvent(s.run, s.ws, e.id, s.client);
      s.publish.mockClear();
      let release!: () => void;
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocker = s.run(async (tx) => {
        await lockWorkspace(tx);
        locked();
        await hold;
      });
      await ready;
      try {
        const run: typeof s.run = (fn) =>
          s.run(async (tx) => {
            await tx.execute(sql`set local lock_timeout = '200ms'`);
            return fn(tx);
          });
        if (mode === 'live')
          await publishMcpEvent(run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
        else {
          const [row] = await run((tx) =>
            tx.select().from(schema.mcpSubscriptions).where(eq(schema.mcpSubscriptions.id, sub.id)),
          );
          if (!row) throw new Error('missing subscription');
          await replayMcpEvents(run, row, s.client, sub.cursor, 'https://ocmgr.test');
        }
        expect(s.publish).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await blocker;
      }
    },
  );
  it('dispatches replay-only creation on reconciliation after settlement or deadline', async () => {
    for (const matched of [true, false]) {
      const s = await setup();
      const member = await s.run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
      const e = await s.run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: member.memberId, sources: ['github'] },
        }),
      );
      await s.service().subscribe({ ...input, cursor: '0' });
      expect(s.publish).not.toHaveBeenCalled();
      if (matched)
        await s.run((tx) =>
          tx
            .update(schema.identities)
            .set({ initialMatchedAt: new Date() })
            .where(eq(schema.identities.id, member.id)),
        );
      await reconcileMcpSubscriptions(s.run, s.ws, s.client);
      expect(s.publish).not.toHaveBeenCalled();
      await reconcileMcpSubscriptions(
        s.run,
        s.ws,
        s.client,
        new Date(Date.now() + (matched ? 0 : 300001)),
        'https://ocmgr.test',
        true,
      );
      expect(s.publish).toHaveBeenCalledTimes(1);
      expect(s.publish.mock.calls[0]?.[0].id).toContain(e.id);
      expect(JSON.stringify(s.publish.mock.calls[0])).toContain('https://ocmgr.test');
    }
  });
  it('selects ready work ahead of ten settling creations', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    for (let i = 0; i < 10; i++) {
      const member = await s.run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
      const e = await s.run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: member.memberId, sources: ['github'] },
        }),
      );
      await publishEvent(s.run, s.ws, e.id, s.client);
    }
    const ready = await s.record();
    await publishEvent(s.run, s.ws, ready.id, s.client);
    // Retried ready work would sort behind every untouched pending creation.
    await s.run((tx) =>
      tx
        .update(schema.mcpEventDeliveries)
        .set({ attempts: 1, lastAttemptAt: new Date('2000-01-01') })
        .where(eq(schema.mcpEventDeliveries.eventId, ready.id)),
    );
    const queued: unknown[] = [];
    const jobs = eventsJobs({ client: () => s.client });
    const ctx = {
      db: db.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job: { name: string }, payload: unknown) => {
        if (job.name === 'events.mcp_publish') queued.push(payload);
        return null;
      },
    } as unknown as import('@ocmgr/jobs').JobContext;
    await jobs.mcpSweep.run({}, ctx);
    expect(queued).toContainEqual({ workspaceId: s.ws, eventId: ready.id, principal: s.principal });
  });
  it('uses a deterministic principal tenant and verifies an unchanged callback only once across refreshes', async () => {
    const s = await setup();
    const first = await s.service().subscribe(input);
    await s.service().subscribe(input);
    expect(s.verify).toHaveBeenCalledTimes(1);
    expect(s.upsert.mock.calls[0]?.[0]).toBe(mcpTenantId(s.ws, s.principal));
    expect(mcpTenantId(s.ws, s.principal)).not.toBe(mcpTenantId(randomUUID(), s.principal));
    await s.service().subscribe({
      ...input,
      delivery: { ...input.delivery, secret: `whsec_${randomBytes(32).toString('base64')}` },
    });
    expect(s.verify).toHaveBeenCalledTimes(2);
    expect(Date.parse(first.refreshBefore) - Date.now()).toBeGreaterThan(29 * 86400_000);
  });
  it('publishes native first, isolates MCP failures, and targets each authorized subscription', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    await s.service().subscribe({ ...input, arguments: { source: 'github' } });
    const e = await s.record();
    s.publish
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('MCP offline'));
    expect(await publishEvent(s.run, s.ws, e.id, s.client)).toEqual({ status: 'published' });
    expect(s.attempts).not.toHaveBeenCalled();
    expect(s.publish.mock.calls.map(([p]) => p.topic)).toEqual([
      'member.created',
      'commonroom.contact',
    ]);
    expect(await s.run((tx) => tx.select().from(schema.mcpEventDeliveries))).toHaveLength(1);
    await expect(
      publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test'),
    ).rejects.toThrow('MCP offline');
    expect(
      (
        await s.run((tx) =>
          tx.select().from(schema.outboundEventRead).where(eq(schema.outboundEventRead.id, e.id)),
        )
      )[0]?.publishedAt,
    ).not.toBeNull();
    await publishMcpEvent(
      s.run,
      s.ws,
      e.id,
      s.principal,
      s.client,
      'https://ocmgr.test',
      new Date(Date.now() + 30_001),
    );
    expect(s.publish.mock.calls.map(([p]) => p.topic)).toEqual([
      'member.created',
      'commonroom.contact',
      'mcp.member.created',
      'mcp.member.created',
      'mcp.member.created',
    ]);
    expect(s.publish.mock.calls[2]?.[0]).toMatchObject({
      workspaceId: mcpTenantId(s.ws, s.principal),
    });
    expect(s.publish.mock.calls[2]?.[0].destinationId).toMatch(/^sub_/);
    expect(s.attempts).not.toHaveBeenCalled();
    expect(new Set(s.publish.mock.calls.slice(3).map(([p]) => p.id)).size).toBe(2);
  });
  it('reuses failed and in-flight live identities on replay, but isolates a new destination', async () => {
    const s = await setup();
    const sub = await s.service().subscribe(input);
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    const live = s.publish.mock.calls.at(-1)?.[0];
    if (!live) throw new Error('missing live publish');
    // Before the first attempt is visible, durable live work still supplies its id.
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(s.publish.mock.calls.at(-1)?.[0]).toMatchObject({ id: live.id, retryFailed: false });
    s.acks.push({ eventId: live.id, destinationId: sub.id, status: 'failed' });
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(s.publish.mock.calls.at(-1)?.[0]).toMatchObject({ id: live.id, retryFailed: true });
    const other = await s
      .service()
      .subscribe({ ...input, arguments: { source: 'github' }, cursor: sub.cursor });
    expect(s.publish.mock.calls.at(-1)?.[0].id).toBe(`mcp.${s.ws}.${e.id}.${other.id}`);
    s.acks.push({ eventId: live.id, destinationId: sub.id, status: 'success' });
    const before = s.publish.mock.calls.length;
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(s.publish).toHaveBeenCalledTimes(before);
  });
  it.each(['410', '413'])(
    'advances past HTTP %s only for the rejecting MCP subscription',
    async (code) => {
      const s = await setup();
      const otherInput = { ...input, arguments: { source: 'github' } };
      const sub = await s.service().subscribe(input);
      const other = await s.service().subscribe(otherInput);
      const e = await s.record();
      await publishEvent(s.run, s.ws, e.id, s.client);
      await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
      for (const [p] of s.publish.mock.calls) {
        if (!p.destinationId) continue;
        s.acks.push({
          eventId: p.id,
          destinationId: p.destinationId,
          status: 'failed',
          code: p.destinationId === sub.id ? code : '503',
        });
      }
      s.publish.mockClear();
      const refreshed = await s.service().subscribe({ ...input, cursor: sub.cursor });
      expect(refreshed.cursor).not.toBe(sub.cursor);
      expect(s.publish).not.toHaveBeenCalled();
      const pending = await s.service().subscribe({ ...otherInput, cursor: other.cursor });
      expect(pending.cursor).toBe(other.cursor);
      expect(s.publish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ destinationId: other.id, retryFailed: true }),
      );
    },
  );
  it('keeps the live ID when replay beats native publishing and no attempt is logged yet', async () => {
    const s = await setup();
    const sub = await s.service().subscribe(input);
    const e = await s.record();
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    const id = s.publish.mock.calls.at(-1)?.[0].id;
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(s.publish.mock.calls.at(-1)?.[0].id).toBe(id);
    await publishEvent(s.run, s.ws, e.id, s.client);
    await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    expect(s.publish.mock.calls.at(-1)?.[0].id).toBe(id);
  });
  it('skips cancelled, expired and revoked destinations without blocking another subscription', async () => {
    const s = await setup();
    const good = await s.service().subscribe(input);
    const expired = await s.service().subscribe({ ...input, arguments: { source: 'github' } });
    const cancelled = await s.service().subscribe({ ...input, arguments: { skip_self: false } });
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    await s.run(async (tx) => {
      await tx
        .update(schema.mcpSubscriptions)
        .set({ expiresAt: new Date(0) })
        .where(eq(schema.mcpSubscriptions.id, expired.id));
      await tx.delete(schema.mcpSubscriptions).where(eq(schema.mcpSubscriptions.id, cancelled.id));
    });
    await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    expect(
      s.publish.mock.calls
        .filter(([p]) => p.topic.startsWith('mcp.'))
        .map(([p]) => p.destinationId),
    ).toEqual([good.id]);
    expect(s.attempts).not.toHaveBeenCalled();
  });
  it('partitions live and settled replay destinations at the exact creation microsecond', async () => {
    const s = await setup();
    const early = await s.service().subscribe(input);
    const equal = await s.service().subscribe({ ...input, arguments: { source: 'github' } });
    const late = await s.service().subscribe({ ...input, arguments: { skip_self: false } });
    const e = await s.record();
    await db.system.execute(
      sql`update outbound_events set created_at = date_trunc('milliseconds', created_at) + interval '500 microseconds' where id = ${e.id}`,
    );
    await s.run((tx) =>
      tx.execute(sql`update mcp_subscriptions set created_at =
      (select created_at from outbound_events where id = ${e.id}) +
      case when id = ${early.id} then interval '-1 microsecond'
           when id = ${equal.id} then interval '0' else interval '1 microsecond' end`),
    );
    await publishEvent(s.run, s.ws, e.id, s.client);
    await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    expect(
      s.publish.mock.calls
        .filter(([p]) => p.topic.startsWith('mcp.'))
        .map(([p]) => p.destinationId)
        .sort(),
    ).toEqual([early.id, equal.id].sort());
    s.publish.mockClear();
    await reconcileMcpSubscriptions(s.run, s.ws, s.client, new Date(), 'https://ocmgr.test', true);
    expect(s.publish.mock.calls.map(([p]) => p.id)).toEqual([`mcp.${s.ws}.${e.id}.${late.id}`]);
  });
  it('checks expiry again before handing off each destination', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    await s.service().subscribe({ ...input, arguments: { source: 'github' } });
    const event = await s.record();
    await publishEvent(s.run, s.ws, event.id, s.client);
    s.publish.mockClear();
    s.publish.mockImplementationOnce(async () => {
      await s.run((tx) => tx.update(schema.mcpSubscriptions).set({ expiresAt: new Date(0) }));
    });
    await publishMcpEvent(s.run, s.ws, event.id, s.principal, s.client, 'https://ocmgr.test');
    expect(s.publish).toHaveBeenCalledTimes(1);
    expect((await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]).toMatchObject({
      destinationIds: [s.publish.mock.calls[0]?.[0].destinationId],
      publishedAt: expect.any(Date),
    });
  });
  it('does not let a revoked OAuth client block another client of the same person', async () => {
    const s = await setup();
    const user = randomUUID();
    const resource = `https://ocmgr.test/mcp/${s.ws}`;
    await db.system
      .insert(schema.authUser)
      .values({ id: user, email: `${user}@example.com`, name: user });
    await db.system.insert(schema.authOrganization).values({ id: s.ws, name: user, slug: user });
    await db.system
      .insert(schema.authMember)
      .values({ id: user, userId: user, organizationId: s.ws, role: 'member' });
    const ids = [];
    const grants = [randomUUID(), randomUUID()];
    for (const grant of grants) {
      await db.system.insert(schema.oauthClient).values({ id: grant, clientId: grant });
      await db.system.insert(schema.oauthConsent).values({
        id: grant,
        userId: user,
        clientId: grant,
        resources: [resource],
        scopes: ['read'],
      });
      const sub = await mcpSubscriptions({
        run: s.run,
        workspaceId: s.ws,
        principal: { principal: `user:${user}`, clientId: grant, grantId: grant, resource },
        client: s.client,
        verify: async () => {},
      }).subscribe(input);
      ids.push(sub.id);
    }
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    await db.system
      .delete(schema.oauthConsent)
      .where(eq(schema.oauthConsent.id, grants[0] as string));
    await publishMcpEvent(s.run, s.ws, e.id, `user:${user}`, s.client, 'https://ocmgr.test');
    expect(
      s.publish.mock.calls
        .filter(([p]) => p.topic.startsWith('mcp.'))
        .map(([p]) => p.destinationId),
    ).toEqual([ids[1]]);
    expect(
      (await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]?.publishedAt,
    ).not.toBeNull();
    expect(s.attempts).not.toHaveBeenCalled();
  });
  it('keeps the ninth in-flight attempt and its once-per-member reservation alive during recovery', async () => {
    const s = await setup();
    const sub = await s.service().subscribe({ ...input, arguments: { once_per_member: true } });
    const member = await s.run(
      async (tx) => (await tx.insert(schema.members).values({}).returning())[0],
    );
    if (!member) throw new Error('missing member');
    const e = await s.run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: member.id, sources: ['github'] },
      }),
    );
    await publishEvent(s.run, s.ws, e.id, s.client);
    const now = new Date();
    await s.run((tx) =>
      tx
        .update(schema.mcpEventDeliveries)
        .set({
          attempts: 8,
          lastAttemptAt: new Date(now.getTime() - 4 * 60 * 60_000),
        })
        .where(eq(schema.mcpEventDeliveries.eventId, e.id)),
    );
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.publish.mockClear();
    s.publish.mockImplementation(async () => {
      started();
      await hold;
    });
    const publishing = publishMcpEvent(
      s.run,
      s.ws,
      e.id,
      s.principal,
      s.client,
      'https://ocmgr.test',
      now,
    );
    await ready;
    try {
      // This is the same recovery operation the minute sweep invokes.
      await s.run((tx) => closeMcpFailures(tx, s.principal, new Date(now.getTime() + 1000)));
      await publishMcpEvent(
        s.run,
        s.ws,
        e.id,
        s.principal,
        s.client,
        'https://ocmgr.test',
        new Date(now.getTime() + 1000),
      );
      expect((await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]).toMatchObject({
        attempts: 9,
        failedAt: null,
        publishedAt: null,
      });
      expect(await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toMatchObject([
        { subscriptionId: sub.id, eventId: e.id, acceptedAt: null },
      ]);
    } finally {
      release();
      await publishing;
    }
    expect(s.publish).toHaveBeenCalledTimes(1);
    expect((await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]).toMatchObject({
      attempts: 9,
      failedAt: null,
      publishedAt: now,
    });
    expect(
      (await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers)))[0]?.acceptedAt,
    ).toBeInstanceOf(Date);
  });
  it.each(['abandoned', 'partial failure'] as const)(
    'releases only unaccepted final-attempt reservations after %s',
    async (mode) => {
      const s = await setup();
      const first = await s.service().subscribe({ ...input, arguments: { once_per_member: true } });
      const second = await s
        .service()
        .subscribe({ ...input, arguments: { once_per_member: true, source: 'github' } });
      const member = await s.run(
        async (tx) => (await tx.insert(schema.members).values({}).returning())[0],
      );
      if (!member) throw new Error('missing member');
      const e = await s.run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: member.id, sources: ['github'] },
        }),
      );
      await publishEvent(s.run, s.ws, e.id, s.client);
      const now = new Date();
      if (mode === 'abandoned') {
        await s.run(async (tx) => {
          await tx
            .update(schema.mcpEventDeliveries)
            .set({ attempts: 9, lastAttemptAt: now })
            .where(eq(schema.mcpEventDeliveries.eventId, e.id));
          await tx.insert(schema.mcpSubscriptionMembers).values([
            { subscriptionId: first.id, memberId: member.id, eventId: e.id, acceptedAt: now },
            { subscriptionId: second.id, memberId: member.id, eventId: e.id },
          ]);
        });
        await s.run((tx) =>
          closeMcpFailures(tx, s.principal, new Date(now.getTime() + 128 * 60_000 - 1)),
        );
        expect(
          (await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]?.failedAt,
        ).toBeNull();
        expect(await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers))).toHaveLength(
          2,
        );
        await s.run((tx) =>
          closeMcpFailures(tx, s.principal, new Date(now.getTime() + 128 * 60_000)),
        );
      } else {
        await s.run((tx) =>
          tx
            .update(schema.mcpEventDeliveries)
            .set({
              attempts: 8,
              lastAttemptAt: new Date(now.getTime() - 4 * 60 * 60_000),
            })
            .where(eq(schema.mcpEventDeliveries.eventId, e.id)),
        );
        s.publish.mockClear();
        s.publish.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'));
        await expect(
          publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test', now),
        ).rejects.toThrow('offline');
        expect(s.publish).toHaveBeenCalledTimes(2);
      }
      const reservations = await s.run((tx) => tx.select().from(schema.mcpSubscriptionMembers));
      expect(reservations).toHaveLength(1);
      expect(reservations[0]?.acceptedAt).toBeInstanceOf(Date);
      expect(reservations[0]?.subscriptionId).toBe(
        mode === 'abandoned' ? first.id : s.publish.mock.calls[0]?.[0].destinationId,
      );
      expect((await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]).toMatchObject({
        attempts: 9,
        failedAt: expect.any(Date),
        publishedAt: null,
      });
    },
  );
  it('gives up after nine durable attempts even when a fresh queue job tries again', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    s.publish.mockClear();
    s.publish.mockRejectedValue(new Error('offline'));
    const started = Date.now();
    let elapsed = 0;
    for (let i = 0; i < 9; i++) {
      await expect(
        publishMcpEvent(
          s.run,
          s.ws,
          e.id,
          s.principal,
          s.client,
          'https://ocmgr.test',
          new Date(started + elapsed),
        ),
      ).rejects.toThrow('offline');
      if (i < 8) elapsed += 30_000 * 2 ** i;
    }
    expect(elapsed).toBe(127.5 * 60_000);
    await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    expect(s.publish).toHaveBeenCalledTimes(9);
    expect((await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]).toMatchObject({
      attempts: 9,
      failedAt: expect.any(Date),
      publishedAt: null,
    });
  });
  it('enqueues native work before separate MCP cleanup and recovers pending principal fan-out', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    const enqueued: { name: string; payload: unknown }[] = [];
    const inspect = vi.fn(async (_tenant: string) => []);
    const jobs = eventsJobs({
      client: () => ({ ...s.client, mcpDestinationIds: inspect }),
      pending: async () => [{ workspaceId: s.ws, eventId: e.id }],
    });
    const ctx = {
      db: db.db,
      now: () => new Date(),
      jobId: randomUUID(),
      jobName: 'events.sweep',
      log: () => {},
      enqueue: async (job: { name: string }, payload: unknown) => {
        enqueued.push({ name: job.name, payload });
        return randomUUID();
      },
    } as unknown as import('@ocmgr/jobs').JobContext;
    await jobs.sweep.run({}, ctx);
    expect(enqueued.map((p) => p.name)).toEqual([
      'events.publish_drain',
      'events.publish_drain',
      'events.mcp_sweep',
    ]);
    expect(inspect).not.toHaveBeenCalled();
    enqueued.length = 0;
    await jobs.mcpSweep.run({}, ctx);
    expect(enqueued).toContainEqual({
      name: 'events.mcp_publish',
      payload: { workspaceId: s.ws, eventId: e.id, principal: s.principal },
    });
    expect(
      jobs.mcpPublish.sendOptions?.({ workspaceId: s.ws, eventId: e.id, principal: s.principal }),
    ).toEqual({ singletonKey: `${e.id}:${s.principal}` });
  });
  it('rotates full sweep pages across principals and workspaces and caps each principal', async () => {
    const s = await setup();
    const other = await setup();
    const ordered = [s, other].sort((a, b) => a.ws.localeCompare(b.ws));
    const first = ordered[0] as typeof s;
    const last = ordered[1] as typeof s;
    await first.run((tx) =>
      tx.insert(schema.mcpEventDeliveries).values(
        Array.from({ length: 110 }, (_, i) => ({
          eventId: randomUUID(),
          principal: i < 11 ? 'api:000' : `api:${String(i).padStart(3, '0')}`,
        })),
      ),
    );
    const eventId = randomUUID();
    await last.run((tx) =>
      tx.insert(schema.mcpEventDeliveries).values({ eventId, principal: 'api:last' }),
    );
    const enqueued: { name: string; payload: Record<string, string> }[] = [];
    const jobs = eventsJobs({ client: () => s.client });
    const ctx = {
      db: db.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job: { name: string }, payload: Record<string, string>) => {
        enqueued.push({ name: job.name, payload });
        return randomUUID();
      },
    } as unknown as import('@ocmgr/jobs').JobContext;
    await jobs.mcpSweep.run({ afterWorkspace: first.ws, afterPrincipal: '' }, ctx);
    expect(enqueued.filter((e) => e.payload.principal === 'api:000')).toHaveLength(10);
    const next = enqueued.find((e) => e.name === 'events.mcp_sweep');
    expect(next).toBeDefined();
    enqueued.length = 0;
    await jobs.mcpSweep.run(next?.payload ?? {}, ctx);
    expect(enqueued).toContainEqual({
      name: 'events.mcp_publish',
      payload: { workspaceId: last.ws, eventId, principal: 'api:last' },
    });
  });
  it('reads acknowledgements once per principal in a sweep, never for each live event', async () => {
    const s = await setup();
    const sub = await s.service().subscribe(input);
    for (let i = 0; i < 3; i++) {
      const e = await s.record();
      await publishEvent(s.run, s.ws, e.id, s.client);
      await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
      s.acks.push({
        eventId: s.publish.mock.calls.at(-1)?.[0].id as string,
        destinationId: sub.id,
        status: 'success',
      });
    }
    expect(s.attempts).not.toHaveBeenCalled();
    await reconcileMcpSubscriptions(s.run, s.ws, s.client);
    expect(s.attempts).toHaveBeenCalledTimes(1);
    expect(s.attempts).toHaveBeenCalledWith(
      mcpTenantId(s.ws, s.principal),
      expect.objectContaining({ since: expect.any(Date) }),
    );
    const [row] = await s.run((tx) => tx.select().from(schema.mcpSubscriptions));
    expect(row?.replayCursor).not.toBe(sub.cursor);
  });
  it('bounds acknowledgement history by the oldest creation time after the minimum watermark', async () => {
    const s = await setup();
    const acknowledged = await s.record();
    await s.service().subscribe(input);
    const first = await s.record();
    await s.service().subscribe({ ...input, arguments: { source: 'github' } });
    const late = await s.record();
    const now = new Date();
    const oldest = new Date(now.getTime() - 3 * 86400_000);
    // Commit order need not be creation-time order. The acknowledged event is
    // older still, and must not widen this principal's history scan.
    await db.superuser.query(
      `update outbound_events set created_at = case id
      when $1::uuid then $4::timestamptz - interval '20 days'
      when $2::uuid then $4::timestamptz - interval '2 days'
      else $5::timestamptz end where id in ($1, $2, $3)`,
      [acknowledged.id, first.id, late.id, now, oldest],
    );
    await reconcileMcpSubscriptions(s.run, s.ws, s.client, now);
    expect(s.attempts).toHaveBeenCalledExactlyOnceWith(mcpTenantId(s.ws, s.principal), {
      pageLimit: 1000,
      since: oldest,
    });
  });
  it('retains idle principal tenants for accounting then deletes them, retrying remote failures', async () => {
    const s = await setup();
    const sub = await s.service().subscribe(input);
    const remove = vi.fn(async () => {});
    const client = { ...s.client, deleteMcpTenant: remove };
    await cancelMcpSubscription(s.run, s.ws, client, sub.id);
    await reconcileMcpSubscriptions(s.run, s.ws, client);
    expect(remove).not.toHaveBeenCalled();
    const later = new Date(Date.now() + 31 * 86400_000);
    remove.mockRejectedValueOnce(new Error('offline'));
    await expect(reconcileMcpSubscriptions(s.run, s.ws, client, later)).rejects.toThrow('offline');
    expect(await s.run((tx) => tx.select().from(schema.mcpPrincipalTenants))).toHaveLength(1);
    await reconcileMcpSubscriptions(s.run, s.ws, client, later);
    expect(remove).toHaveBeenLastCalledWith(mcpTenantId(s.ws, s.principal));
    expect(await s.run((tx) => tx.select().from(schema.mcpPrincipalTenants))).toHaveLength(0);
  });
  it('only the restricted sweeper can prune published work older than thirty days', async () => {
    const s = await setup();
    const old = new Date(Date.now() - 31 * 86400_000);
    const ids = Array.from({ length: 4 }, () => randomUUID());
    await s.run((tx) =>
      tx.insert(schema.mcpEventDeliveries).values(
        ids.map((eventId, i) => ({
          eventId,
          principal: s.principal,
          publishedAt: i === 0 ? old : i === 1 ? new Date() : null,
          failedAt: i === 3 ? old : null,
        })),
      ),
    );
    await expect(s.run((tx) => tx.delete(schema.mcpEventDeliveries))).rejects.toThrow();
    await db.db.sweeper((tx) =>
      tx.execute(sql`delete from mcp_event_deliveries where workspace_id = ${s.ws}`),
    );
    expect(
      (await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))
        .map((r) => r.eventId)
        .sort(),
    ).toEqual(ids.slice(1, 3).sort());
  });
  it('spaces attempts during repeated five-second sweeps through a short outage', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    s.publish.mockClear();
    s.publish.mockRejectedValue(new Error('offline'));
    const jobs = eventsJobs({ client: () => s.client });
    const started = Date.now();
    const attempted: number[] = [];
    for (let seconds = 0; seconds <= 90; seconds += 5) {
      const now = new Date(started + seconds * 1000);
      const ctx = {
        db: db.db,
        now: () => now,
        log: () => {},
        enqueue: async (job: { name: string }, payload: { eventId?: string }) => {
          if (job.name === 'events.mcp_publish' && payload.eventId === e.id) {
            attempted.push(seconds);
            await expect(
              publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test', now),
            ).rejects.toThrow('offline');
          }
          return randomUUID();
        },
      } as unknown as import('@ocmgr/jobs').JobContext;
      await jobs.mcpSweep.run({ afterWorkspace: s.ws, afterPrincipal: '' }, ctx);
      // A duplicate queue job cannot spend the budget either.
      await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test', now);
    }
    expect(attempted).toEqual([0, 30, 90]);
    expect((await s.run((tx) => tx.select().from(schema.mcpEventDeliveries)))[0]).toMatchObject({
      attempts: 3,
      failedAt: null,
    });
  });
  it('enqueues deliveries while a separate acknowledgement job is stalled', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.attempts.mockImplementation(async () => {
      entered();
      await blocked;
      return { attempts: [] };
    });
    const jobs = eventsJobs({ client: () => s.client });
    const enqueue = vi.fn(async () => randomUUID());
    const ctx = {
      db: db.db,
      now: () => new Date(),
      log: () => {},
      enqueue,
    } as unknown as import('@ocmgr/jobs').JobContext;
    const maintenance = jobs.mcpReconcile.run({}, ctx);
    try {
      await started;
      await jobs.mcpSweep.run({ afterWorkspace: s.ws, afterPrincipal: '' }, ctx);
      expect(enqueue).toHaveBeenCalledWith(jobs.mcpPublish, {
        workspaceId: s.ws,
        eventId: e.id,
        principal: s.principal,
      });
      expect(s.attempts).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ since: expect.any(Date) }),
      );
    } finally {
      release();
      await maintenance;
    }
  });
  it('keeps separate replay IDs after all live subscriptions expired before dispatch', async () => {
    const s = await setup();
    const first = await s.service().subscribe(input);
    const otherInput = { ...input, arguments: { source: 'github' } };
    const second = await s.service().subscribe(otherInput);
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    await s.run((tx) => tx.update(schema.mcpSubscriptions).set({ expiresAt: new Date(0) }));
    await publishMcpEvent(s.run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    const [work] = await s.run((tx) => tx.select().from(schema.mcpEventDeliveries));
    expect(work).toMatchObject({ destinationIds: [], publishedAt: expect.any(Date) });
    s.publish.mockClear();
    await s.service().subscribe({ ...input, cursor: first.cursor });
    await s.service().subscribe({ ...otherInput, cursor: second.cursor });
    expect(s.publish.mock.calls.map(([p]) => p.id)).toEqual([
      `mcp.${s.ws}.${e.id}.${mcpTenantId(s.ws, s.principal)}.${first.id}`,
      `mcp.${s.ws}.${e.id}.${mcpTenantId(s.ws, s.principal)}.${second.id}`,
    ]);
  });
  it('uses one short authorization transaction per live destination', async () => {
    const s = await setup();
    for (let i = 0; i < 12; i++)
      await s
        .service()
        .subscribe({ ...input, delivery: { ...input.delivery, url: `https://example.com/${i}` } });
    const e = await s.record();
    await publishEvent(s.run, s.ws, e.id, s.client);
    let transactions = 0;
    const run: typeof s.run = (fn) => {
      transactions++;
      return s.run(fn);
    };
    s.publish.mockClear();
    await publishMcpEvent(run, s.ws, e.id, s.principal, s.client, 'https://ocmgr.test');
    expect(s.publish).toHaveBeenCalledTimes(12);
    expect(transactions).toBe(2 + s.publish.mock.calls.length); // Preparation, one check per send, completion.
  });
  it('backfills the cleanup registry under FORCE RLS as the non-superuser owner', async () => {
    const s = await setup();
    await s.service().subscribe(input);
    await s.run(async (tx) => {
      await tx
        .insert(schema.mcpEventDeliveries)
        .values({ eventId: randomUUID(), principal: 'api:ended' });
      await tx.delete(schema.mcpPrincipalTenants);
    });
    const migration = readFileSync(
      new URL('../../db/migrations/0181_mcp_tenant_retention.sql', import.meta.url),
      'utf8',
    );
    const backfill = migration.slice(migration.indexOf('DO $$'), migration.indexOf('END $$;') + 7);
    const connection = await db.pool.connect();
    try {
      await connection.query('begin');
      await connection.query(backfill);
      await connection.query('commit');
    } finally {
      await connection.query('rollback');
      connection.release();
    }
    expect(
      (await s.run((tx) => tx.select().from(schema.mcpPrincipalTenants)))
        .map((r) => r.principal)
        .sort(),
    ).toEqual(['api:ended', s.principal].sort());
  });
  it('uses the pending and retention indexes on populated sweep queries', async () => {
    const s = await setup();
    await s.run((tx) =>
      tx.execute(sql`
      insert into mcp_event_deliveries (event_id, principal, published_at, failed_at, attempts)
      select gen_random_uuid(), 'api:' || (n % 100),
        case when n > 200 then now() else null end,
        case when n <= 10 then now() - interval '31 days' else null end,
        case when n <= 20 then 9 else 0 end
      from generate_series(1, 20000) n`),
    );
    await db.superuser.query('analyze mcp_event_deliveries');
    const group = await db.db.sweeper((tx) =>
      tx.execute(sql`
      explain (format json) select distinct workspace_id, principal from mcp_event_deliveries
      where published_at is null and failed_at is null order by workspace_id, principal limit 100`),
    );
    expect(JSON.stringify(group.rows)).toContain('mcp_event_deliveries_unpublished_idx');
    for (const query of [
      sql`select event_id from mcp_event_deliveries where principal = 'api:15' and published_at is null and failed_at is null and attempts < 9 and (last_attempt_at is null or last_attempt_at <= now() - interval '30 seconds' * power(2, greatest(0, attempts - 1))) order by last_attempt_at nulls first, event_id limit 10`,
      sql`update mcp_event_deliveries set failed_at = now() where principal = 'api:15' and published_at is null and failed_at is null and attempts >= 9`,
    ]) {
      const plan = await s.run((tx) => tx.execute(sql`explain (format json) ${query}`));
      expect(JSON.stringify(plan.rows)).toContain('mcp_event_deliveries_unpublished_idx');
    }
    const prune = await db.db.sweeper((tx) =>
      tx.execute(sql`
      explain (format json) delete from mcp_event_deliveries where (workspace_id, event_id, principal) in (
        select workspace_id, event_id, principal from mcp_event_deliveries
        where coalesce(published_at, failed_at) < now() - interval '30 days'
        order by coalesce(published_at, failed_at) limit 1000)`),
    );
    expect(JSON.stringify(prune.rows)).toContain('mcp_event_deliveries_retention_idx');
  });
  it('uses the topic index for seven-day volume and paused erasure discovery', async () => {
    const s = await setup();
    await s.run((tx) =>
      tx.execute(sql`
        insert into outbound_events (topic, payload, occurred_at)
        select case when n = 1 then 'member.redacted'
          when n % 2 = 0 then 'member.created' else 'member.updated' end,
          '{}'::jsonb, now() - case when n <= 200 then interval '1 hour' else interval '8 days' end
        from generate_series(1, 20000) n`),
    );
    await db.superuser.query('analyze outbound_events');
    const plan = await s.run((tx) =>
      tx.execute(sql`explain (format json) ${mcpWorkspaceVolumesQuery()}`),
    );
    const encoded = JSON.stringify(plan.rows);
    // Fresh inserts need not be all-visible yet; either index or index-only
    // access is valid, but the count must seek through the topic index.
    expect(encoded).toContain('outbound_events_topic_idx');
    expect(encoded).not.toContain('Seq Scan');

    await s.run((tx) =>
      tx.execute(sql`insert into mcp_event_deliveries (event_id, principal)
        select id, 'api:pending' from outbound_events order by occurred_at desc limit 2000`),
    );
    await db.superuser.query('analyze mcp_event_deliveries');
    const paused = await s.run((tx) =>
      tx.execute(sql`explain (format json) ${pausedMcpDeliveriesQuery(new Date(), '', 100)}`),
    );
    expect(JSON.stringify(paused.rows)).toContain('outbound_events_topic_idx');
    expect(JSON.stringify(paused.rows)).not.toContain('Seq Scan');
  });
  it('counts activity through now in both seven-day volume previews', async () => {
    const s = await setup();
    await s.run(async (tx) => {
      // activity.created keeps the time the source supplied.
      await tx.execute(sql`insert into outbound_events (topic, payload, occurred_at) values
        ('activity.created', '{}', now() - interval '8 days'),
        ('activity.created', '{}', now()),
        ('activity.created', '{}', now() + interval '1 microsecond')`);
      const { rows } = await tx.execute(mcpWorkspaceVolumesQuery());
      expect(rows.find((r) => r.topic === 'activity.created')?.total).toBe('1');
      expect(await routineVolume(tx, { topics: ['activity.created'] })).toMatchObject({
        eventsLast7Days: 1,
      });
    });
  });
  it('matches grouped seven-day counts for catalogue topics, excluding legacy topics', async () => {
    const s = await setup();
    const other = await setup();
    await s.run((tx) =>
      tx.execute(sql`
        insert into outbound_events (topic, payload, occurred_at) values
          ('member.created', '{}', now() - interval '1 hour'),
          ('member.created', '{}', now() - interval '2 hours'),
          ('member.updated', '{}', now() - interval '1 hour'),
          ('commonroom.contact', '{}', now() - interval '1 hour'),
          ('member.created', '{}', now() - interval '8 days'),
          ('member.merged', '{}', now() - interval '8 days'),
          ('legacy.unknown', '{}', now() - interval '1 hour')`),
    );
    await other.run((tx) =>
      tx.execute(sql`
        insert into outbound_events (topic, payload, occurred_at) values
          ('member.created', '{}', now()), ('activity.created', '{}', now())`),
    );
    const grouped = await s.run((tx) =>
      tx.execute<{ topic: string; total: string }>(sql`
        select topic, count(*) as total from outbound_events
        where occurred_at >= now() - interval '7 days' group by topic`),
    );
    const known = new Set(CATALOGUE.map((entry) => entry.topic));
    const volumes = await mcpWorkspaceVolumes(s.run, s.ws);
    expect(volumes).toEqual(
      Object.fromEntries(
        grouped.rows.filter((r) => known.has(r.topic)).map((r) => [r.topic, Number(r.total)]),
      ),
    );
    expect(volumes).toEqual({ 'member.created': 2, 'member.updated': 1, 'commonroom.contact': 1 });
    expect(grouped.rows).toContainEqual({ topic: 'legacy.unknown', total: '1' });
    expect(volumes).not.toHaveProperty('legacy.unknown');
    for (const topic of ['activity.created', 'member.merged']) {
      expect(volumes).not.toHaveProperty(topic);
      expect(mcpEventVolume(topic, volumes)).toEqual({ eventsLast7Days: 0, highVolume: false });
    }
  });
  it('advances from batched live acknowledgements and never reports another page as truncation', async () => {
    const s = await setup();
    const sub = await s.service().subscribe(input);
    for (let i = 0; i < 105; i++) {
      const e = await s.record();
      s.acks.push({
        eventId:
          i % 3 === 0
            ? `mcp.${s.ws}.${e.id}.${mcpTenantId(s.ws, s.principal)}`
            : i % 3 === 1
              ? `mcp.${s.ws}.${e.id}.${sub.id}`
              : `mcp.${s.ws}.${e.id}.${mcpTenantId(s.ws, s.principal)}.${sub.id}`,
        destinationId: sub.id,
        status: 'success',
      });
    }
    const result = await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(result.truncated).toBe(false);
    expect(result.cursor).toBe(
      (await s.run((tx) => listEvents(tx, { limit: 1 }))).events[0]?.position,
    );
    expect(s.attempts).toHaveBeenCalledTimes(1);
    expect(s.publish).not.toHaveBeenCalled();
  });
  it('does not hold a subscription advisory lock or event row locks while reading attempts or replaying', async () => {
    const s = await setup();
    const sub = await s.service().subscribe(input);
    const e = await s.record();
    const assertUnlocked = async () =>
      s.run(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '100ms'`);
        await tx.execute(sql`select id from outbound_events where id = ${e.id} for update`);
        const lock = await tx.execute<{ ok: boolean }>(
          sql`select pg_try_advisory_xact_lock(20261016, hashtext(${`${s.ws}:${sub.id}`})) as ok`,
        );
        expect(lock.rows[0]?.ok).toBe(true);
      });
    s.attempts.mockImplementation(async () => {
      await assertUnlocked();
      return { attempts: [] };
    });
    s.publish.mockImplementation(async () => {
      await assertUnlocked();
    });
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(s.publish).toHaveBeenCalledOnce();
  });
  it('skips only the acting client, preserving web UI and other clients of the same person', async () => {
    const s = await setup();
    // Use an API subscription's authenticated client binding to isolate filtering semantics.
    const sub = await s.service().subscribe(input);
    for (const clientId of [s.principal, 'oauth:other', undefined])
      await withEventActor(
        { type: 'user', id: 'same-person', ...(clientId ? { clientId } : {}) },
        () => s.record(),
      );
    await s.service().subscribe({ ...input, cursor: sub.cursor });
    expect(s.publish).toHaveBeenCalledTimes(2);
    expect(
      s.publish.mock.calls.map(
        ([p]) => (p.data.data as { actor: { clientId: string | null } }).actor.clientId,
      ),
    ).toEqual(['oauth:other', null]);
  });
  it('counts workspace events once, caches briefly, and flags volume without blocking', async () => {
    const s = await setup();
    await s.run((tx) =>
      recordEvents(
        tx,
        Array.from({ length: 1001 }, () => ({
          topic: 'member.updated',
          data: { member_id: randomUUID(), changed: ['profile'] },
        })),
      ),
    );
    const calls = vi.fn();
    const observed: typeof s.run = (fn) => {
      calls();
      return s.run(fn);
    };
    const v = await mcpWorkspaceVolumes(observed, s.ws);
    expect(await mcpWorkspaceVolumes(observed, s.ws)).toEqual(v);
    expect(calls).toHaveBeenCalledOnce();
    expect(mcpEventCatalogue(v).find((e) => e.name === 'member.updated')).toMatchObject({
      eventsLast7Days: 1001,
      highVolume: true,
      description: expect.stringContaining('1001 times in this workspace'),
    });
    expect((await s.service().subscribe({ ...input, name: 'member.updated' })).highVolume).toBe(
      true,
    );
  });
  it('never calls Outpost for a workspace with no subscription rows during the sweep', async () => {
    const s = await setup();
    const active = await setup();
    const another = await setup();
    await active.service().subscribe(input);
    await another.service().subscribe(input);
    let now = Date.now();
    const inspected = vi.fn(async (_tenant: string) => {
      now += 20_001;
      return [];
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // One workspace consumes the sweep's time budget. Follow its cursor just
      // like the queued job does instead of assuming a fleet fits in one call.
      let after: string | undefined;
      const cursors = new Set<string>();
      do {
        after = await sweepMcpSubscriptions(
          db.db,
          { ...s.client, mcpDestinationIds: inspected },
          after,
        );
        if (after) {
          expect(cursors.has(after)).toBe(false);
          cursors.add(after);
          expect(cursors.size).toBeLessThan(100);
        }
      } while (after);
    } finally {
      clock.mockRestore();
    }
    expect(inspected.mock.calls.some(([tenant]) => tenant === s.ws)).toBe(false);
    expect(inspected.mock.calls.some(([tenant]) => tenant === active.ws)).toBe(true);
    expect(inspected.mock.calls.some(([tenant]) => tenant === another.ws)).toBe(true);
  });
});

it('never rewrites an admin wildcard when an agent subscribes or publishes', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    // The double is local; production's deny-mode refusal is tested separately.
    client.assertMcpDelivery = async () => {};
    const workspace = randomUUID();
    const tenant = mcpTenantId(workspace, 'api:person');
    const native = await client.createDestination(workspace, {
      type: 'webhook',
      topics: '*',
      config: { url: 'https://example.com/native' },
    });
    const before = structuredClone(fake.tenants.get(workspace)?.get(native.destination.id));
    const id = `sub_${'a'.repeat(64)}`;
    await client.upsertMcpDestination?.(tenant, {
      id,
      principal: 'api:person',
      name: 'member.created',
      url: input.delivery.url,
      secret: input.delivery.secret,
      filter: null,
      expiresAt: new Date(Date.now() + 86400_000),
    });
    await client.publish({
      id: 'event',
      workspaceId: tenant,
      topic: 'mcp.member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    expect(fake.tenants.get(workspace)?.get(native.destination.id)).toEqual(before);
    expect(before?.topics).toContain('member.created');
    expect(before?.topics).not.toContain('commonroom.contact');
    expect(
      fake.calls.filter(
        (c) => c.method === 'PUT' && c.path.endsWith(`/destinations/${native.destination.id}`),
      ),
    ).toEqual([]);
    expect(fake.tenants.get(workspace)?.has(id)).toBe(false);
    expect(fake.tenants.get(tenant)?.has(id)).toBe(true);
  } finally {
    await fake.close();
  }
});

it('bounds and invalidates the ensured-tenant cache', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const first = mcpTenantId(randomUUID(), 'api:first');
    await client.ensureTenant(first);
    for (let i = 0; i < 1000; i++) await client.ensureTenant(`mcp_${i}`);
    await client.ensureTenant(first);
    expect(
      fake.calls.filter((c) => c.method === 'PUT' && c.path === `/tenants/${first}`),
    ).toHaveLength(2);
    await client.deleteMcpTenant?.(first);
    expect(fake.tenants.has(first)).toBe(false);
    await client.ensureTenant(first);
    expect(fake.tenants.has(first)).toBe(true);
  } finally {
    await fake.close();
  }
});
