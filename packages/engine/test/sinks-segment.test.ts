/** Analytics keeps the sink's existing ordering, erasure and billing contracts. */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { countUsageDay, schema } from '@ocmgr/db';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { analyticsAdapter, SEGMENT_NO_DELETION_TOKEN } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mixpanelConnector, segmentConnector } from '../../connectors/registry/src/analytics.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { createTag, tagMember } from '../src/labels.js';
import { redactMember } from '../src/redact.js';
import {
  analyticsThrottleWait,
  rememberAnalyticsThrottle,
} from '../src/sinks/analytics-throttle.js';
import {
  backfillSink,
  backfillSinkPage,
  closeHeldSinkErasure,
  createSink,
  deleteSink,
  deliverSink,
  enqueueSinkDeliveries,
  listSinkDeliveries,
  previewSinkBackfill,
  recoverSinkDeliveries,
  type SinkRuntime,
  sinkCounts,
  updateSink,
  verifySink,
} from '../src/sinks.js';

const connectorFor = () => segmentConnector as unknown as Connector;
describe.skipIf(databaseUrl() === null)('Segment analytics sinks', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `analytics:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(
    config: Record<string, unknown> = { user_key: 'member_id' },
    credentials: Record<string, string> = {
      writeKey: 'test-write-key',
      publicApiToken: 'test-public-token',
    },
  ) {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'segment',
          config: { connector: 'segment', region: 'eu' },
          credentials,
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, async (tx) => {
      const sink = await createSink(tx, {
        name: 'Community analytics',
        mapping: 'segment',
        connectionId: connection.id,
        config,
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      return updateSink(tx, sink.id, { enabled: true });
    });
    const person = await member(ws, connection.id);
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    const runtime: SinkRuntime = {
      connectorFor,
      analyticsFetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calls.push({ path, body });
        if (path !== '/regulations') return Response.json({});
        return Response.json({
          data: init?.method === 'GET' ? { regulations: [] } : { regulateId: 'reg-123' },
        });
      },
    };
    return { ws, connection, sink, ...person, calls, runtime };
  }
  async function member(ws: string, connectionId: string) {
    return t.db.tenant(ws, async (tx) => {
      const memberId = randomUUID();
      const identityId = randomUUID();
      await tx.insert(schema.members).values({ id: memberId });
      await tx.insert(schema.memberProfiles).values({ memberId, attrs: { name: 'Ada' } });
      await tx.insert(schema.identities).values({
        id: identityId,
        connectionId,
        memberId,
        sourceKind: 'slack',
        externalId: identityId,
      });
      return { memberId, identityId };
    });
  }
  async function activity(f: Awaited<ReturnType<typeof fixture>>, date = '2020-01-01T00:00:00Z') {
    const id = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values({
        id,
        connectionId: f.connection.id,
        identityId: f.identityId,
        externalId: id,
        type: 'message',
        occurredAt: new Date(date),
        ref: '#help',
        payload: { title: 'not sent', text: 'never sent' },
      }),
    );
    return id;
  }
  async function enqueue(
    f: Awaited<ReturnType<typeof fixture>>,
    topic: string,
    extra: Record<string, unknown> = {},
  ) {
    return t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic,
        payload: { member_id: f.memberId, ...extra },
      }),
    );
  }
  async function identify(f: Awaited<ReturnType<typeof fixture>>) {
    const rows = await enqueue(f, 'member.created');
    expect(rows).toHaveLength(1);
    expect(await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'sent',
    });
  }

  async function mixpanelConnection(ws: string) {
    return t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'mixpanel',
          config: { region: 'eu' },
          credentials: { projectToken: 'test-project', gdprToken: 'test-gdpr' },
        },
        mixpanelConnector as unknown as Connector,
      ),
    );
  }

  it('checks active Mixpanel group names against the effective format on create and update', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await mixpanelConnection(ws);
    const create = (group_type: string) =>
      t.db.tenant(ws, (tx) =>
        createSink(tx, {
          name: 'Grouped events',
          mapping: 'mixpanel',
          connectionId: connection.id,
          config: { user_key: 'member_id', groups: true, group_type },
        }),
      );
    for (const key of ['Community Source', 'Community Title', 'ocmgr_activity_id', 'time'])
      await expect(create(key)).rejects.toThrow(/Mixpanel group_type/);
    const sink = await create('source');
    const update = (config: Record<string, unknown>) =>
      t.db.tenant(ws, (tx) =>
        updateSink(tx, sink.id, {
          config: { user_key: 'member_id', groups: true, ...config },
        }),
      );
    await expect(update({ group_type: 'source', event_format: 'classic' })).rejects.toThrow(
      /Mixpanel group_type/,
    );
    await update({ group_type: 'company', event_format: 'classic' });
    await expect(update({ group_type: 'tags' })).rejects.toThrow(/Mixpanel group_type/);
    await update({ groups: false, group_type: 'tags' });
  });

  it('honours Mixpanel short exponential waits across paced retries without spending attempts', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = mixpanelConnector as unknown as Connector;
    const connection = await mixpanelConnection(ws);
    const sink = await t.db.tenant(ws, async (tx) => {
      const sink = await createSink(tx, {
        name: 'Mixpanel retries',
        mapping: 'mixpanel',
        connectionId: connection.id,
        config: { user_key: 'member_id' },
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      return updateSink(tx, sink.id, { enabled: true });
    });
    const person = await member(ws, connection.id);
    const rows = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.created',
        payload: { member_id: person.memberId },
      }),
    );
    let tick = Date.now();
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      now: () => new Date(tick),
      analyticsFetch: async () => Response.json({}, { status: 429 }),
    };
    for (const base of [2, 4, 8]) {
      const result = await deliverSink(t.db, ws, rows[0]?.deliveryId as string, runtime);
      expect(result.status).toBe('retry_after');
      if (result.status !== 'retry_after') throw new Error('expected quota retry');
      expect(result.seconds).toBeGreaterThanOrEqual(base + 1);
      expect(result.seconds).toBeLessThanOrEqual(base + 5);
      tick += 120_000;
    }
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(row?.attempts).toBe(0);
    runtime.analyticsFetch = async () => Response.json({}, { status: 503 });
    const result = await deliverSink(t.db, ws, rows[0]?.deliveryId as string, runtime);
    expect(result.status).toBe('retry_after');
    if (result.status === 'retry_after') {
      expect(result.seconds).toBeGreaterThanOrEqual(17);
      expect(result.seconds).toBeLessThanOrEqual(21);
    }
  });

  it('verifies with a read-only Public API request through native configuration', async () => {
    const f = await fixture();
    const result = await verifySink(t.db, f.ws, f.sink.id, f.runtime);
    expect(result.ok).toBe(true);
    expect(f.calls).toEqual([{ path: '/regulations', body: {} }]);
  });

  const owner = {
    actor: { type: 'user' as const, id: 'owner' },
    confirm: true,
    reason: 'TICKET-2',
  };
  const emails = ['ada@example.com', 'previous@example.com'] as const;

  async function pendingErasure(email = false, withToken = false) {
    const f = await fixture(undefined, withToken ? undefined : { writeKey: 'test-write-key' });
    let tick = Date.now();
    const now = () => new Date(tick);
    f.runtime.now = now;
    if (email) {
      await t.db.tenant(f.ws, async (tx) => {
        await setEventsIncludePersonalData(tx, true);
        await updateSink(tx, f.sink.id, { config: { user_key: 'verified_email' } });
        for (const farId of emails)
          await tx.insert(schema.sinkDeliveries).values({
            sinkId: f.sink.id,
            memberId: f.memberId,
            eventId: randomUUID(),
            action: 'upsert',
            status: 'sent',
            attempts: 1,
            farId,
          });
      });
    } else await identify(f);
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'test erasure' });
    const [erasure] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    const id = erasure?.deliveryId as string;
    return {
      ...f,
      id,
      now,
      advance(ms: number) {
        tick += ms;
      },
      deliver: () => deliverSink(t.db, f.ws, id, f.runtime),
      read: async () =>
        (
          await t.db.tenant(f.ws, (tx) =>
            tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
          )
        )[0],
      patch: (publicApiToken: string | null) =>
        t.db.tenant(f.ws, (tx) =>
          updateConnection(tx, {
            connectionId: f.connection.id,
            config: {},
            credentials: { publicApiToken },
            connectorFor,
            now,
          }),
        ),
      confirm: () =>
        t.db.tenant(f.ws, (tx) =>
          closeHeldSinkErasure(tx, id, { ...owner, action: 'confirm_vendor_deletion', now: now() }),
        ),
    };
  }

  const tokenHold = { status: 'retry_after', seconds: 3600, sweepWakes: true };

  it('holds hourly without spending attempts and wakes on a token patch', async () => {
    const f = await pendingErasure();
    expect(SEGMENT_NO_DELETION_TOKEN).toMatch(/Nothing was sent.*publicApiToken.*retried hourly/);
    for (let i = 0; i < 7; i++) {
      if (i) f.advance(3600_000);
      expect(await f.deliver()).toEqual(tokenHold);
      expect(await f.read()).toMatchObject({
        attempts: 0,
        leasedUntil: null,
        nextAttemptAt: new Date(f.now().getTime() + 3600_000),
      });
    }
    const held = await t.db.tenant(f.ws, (tx) =>
      listSinkDeliveries(tx, { sinkId: f.sink.id, heldErasures: true }),
    );
    expect(held.deliveries).toMatchObject([
      { id: f.id, status: 'pending', lastError: SEGMENT_NO_DELETION_TOKEN },
    ]);
    expect(await t.db.tenant(f.ws, sinkCounts)).toMatchObject({
      heldForReconnect: { total: 1, erasures: 1 },
    });
    const beforeVerify = await f.read();
    expect(await verifySink(t.db, f.ws, f.sink.id, f.runtime)).toMatchObject({
      ok: true,
      message: expect.stringContaining(
        'cannot delete a person from Segment until you add a Public API token',
      ),
    });
    expect(await f.read()).toEqual(beforeVerify);
    expect(await f.deliver()).toEqual({ ...tokenHold, reason: 'not_due' });
    await identify({ ...f, ...(await member(f.ws, f.connection.id)) });
    expect(f.calls.map((c) => c.path)).toEqual(['/v1/batch', '/v1/batch']);

    // Past the 100 ms privacy budget, well before the next hourly retry.
    f.advance(1000);
    await f.patch('test-public-token');
    expect(await f.read()).toMatchObject({
      status: 'pending',
      lastError: null,
      nextAttemptAt: null,
    });
    const due = await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, f.now()));
    expect(due.map((row) => row.id)).toEqual([f.id]);
    expect(await f.deliver()).toMatchObject({ status: 'sent' });
    expect(f.calls.at(-1)).toMatchObject({
      path: '/regulations',
      body: { subjectIds: [f.memberId] },
    });
  });

  it('wakes a stale missing-token hold after verifying with the Public API token', async () => {
    const f = await pendingErasure(false, true);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          lastError: SEGMENT_NO_DELETION_TOKEN,
          nextAttemptAt: new Date(f.now().getTime() + 3600_000),
        })
        .where(eq(schema.sinkDeliveries.id, f.id)),
    );
    expect((await verifySink(t.db, f.ws, f.sink.id, f.runtime)).ok).toBe(true);
    expect(f.calls.at(-1)).toEqual({ path: '/regulations', body: {} });
    expect(await f.read()).toMatchObject({
      nextAttemptAt: null,
      lastError: SEGMENT_NO_DELETION_TOKEN,
    });
    expect(await f.deliver()).toMatchObject({ status: 'sent' });
    expect((await f.read())?.lastError).toBeNull();
  });

  it('keeps the confirmed email IDs while waiting for a token without asking twice', async () => {
    const f = await pendingErasure(true);
    expect(await f.deliver()).toMatchObject({ reason: 'awaiting admin confirmation' });
    const confirmed = await f.confirm();
    const confirmation = confirmed.delivery.deletion?.confirmation;
    expect(confirmation?.confirmedAt).toBeDefined();
    expect(confirmation?.userIds.slice().sort()).toEqual(emails);
    expect(await f.deliver()).toEqual(tokenHold);
    expect(await f.read()).toMatchObject({
      lastError: SEGMENT_NO_DELETION_TOKEN,
      deletion: { state: 'confirmed', confirmation },
    });
    expect((await f.confirm()).status).toBe('already_confirmed');
    expect(f.calls).toEqual([]);
    f.advance(1000);
    await f.patch('test-public-token');
    expect(await f.deliver()).toMatchObject({ status: 'sent' });
    expect(f.calls).toMatchObject([
      { path: '/regulations', body: { subjectIds: confirmation?.userIds } },
    ]);
  });

  it('never releases an unconfirmed email deletion on token addition or verification', async () => {
    const f = await pendingErasure(true);
    expect(await f.deliver()).toMatchObject({ reason: 'awaiting admin confirmation' });
    const held = await f.read();
    await f.patch('test-public-token');
    expect(await f.read()).toEqual(held);
    expect((await verifySink(t.db, f.ws, f.sink.id, f.runtime)).ok).toBe(true);
    expect(await f.read()).toEqual(held);
    expect(f.calls).toEqual([{ path: '/regulations', body: {} }]);
  });

  it('does not revive a missing-token hold the owner closed', async () => {
    const f = await pendingErasure();
    expect(await f.deliver()).toEqual(tokenHold);
    expect(await t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, owner))).toMatchObject({
      status: 'closed',
    });
    await f.patch('test-public-token');
    expect(await f.read()).toMatchObject({ status: 'skipped' });
    expect(await f.deliver()).toMatchObject({ status: 'noop' });
    expect(f.calls.map((c) => c.path)).toEqual(['/v1/batch']);
  });

  it('keeps accepted IDs through token removal and sends only the rest on return', async () => {
    const f = await pendingErasure(true, true);
    expect(await f.deliver()).toMatchObject({ reason: 'awaiting admin confirmation' });
    const confirmed = await f.confirm();
    if (!confirmed.delivery.deletion) throw new Error('expected confirmed deletion');
    const partial = {
      ...confirmed.delivery.deletion,
      state: 'requested' as const,
      userIds: [emails[0]],
      references: ['reg-first'],
    };
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ deletion: partial })
        .where(eq(schema.sinkDeliveries.id, f.id)),
    );
    await f.patch(null);
    expect(await f.deliver()).toEqual(tokenHold);
    expect((await f.read())?.deletion).toEqual(partial);
    expect(f.calls).toEqual([]);
    f.advance(1000);
    await f.patch('test-public-token');
    expect(await f.deliver()).toMatchObject({ status: 'sent' });
    expect(f.calls).toMatchObject([{ path: '/regulations', body: { subjectIds: [emails[1]] } }]);
    expect((await f.read())?.deletion).toMatchObject({
      userIds: emails,
      references: ['reg-first', 'reg-123'],
      confirmation: partial.confirmation,
    });
  });

  it('does not park an in-flight tokenless attempt after the token arrives', async () => {
    const f = await pendingErasure();
    expect(await f.deliver()).toEqual(tokenHold);
    f.advance(3600_000);
    const adapter = analyticsAdapter('segment');
    const request = adapter.requestDeletion.bind(adapter);
    const spy = vi.spyOn(adapter, 'requestDeletion').mockImplementationOnce(async (...args) => {
      const result = await request(...args);
      await f.patch('test-public-token');
      return result;
    });
    try {
      await f.deliver();
      expect(spy).toHaveBeenCalledOnce();
      expect(await f.read()).toMatchObject({
        attempts: 0,
        leasedUntil: null,
        lastError: null,
        nextAttemptAt: null,
      });
    } finally {
      spy.mockRestore();
    }
    f.advance(1000);
    expect(await f.deliver()).toMatchObject({ status: 'sent' });
  });

  it('isolates persisted cooldowns by adapter, connection and privacy scope', async () => {
    const f = await fixture();
    const now = new Date();
    await t.db.tenant(f.ws, async (tx) => {
      await rememberAnalyticsThrottle(
        tx,
        f.connection.id,
        'segment',
        undefined,
        new Date(now.getTime() + 86400_000),
        'privacy',
      );
      expect(
        await analyticsThrottleWait(tx, f.connection.id, 'segment', undefined, now, 'privacy'),
      ).toBe(86400);
      expect(await analyticsThrottleWait(tx, f.connection.id, 'segment', undefined, now)).toBe(0);
      expect(
        await analyticsThrottleWait(tx, f.connection.id, 'mixpanel', undefined, now, 'privacy'),
      ).toBe(0);
      expect(
        await analyticsThrottleWait(tx, randomUUID(), 'segment', undefined, now, 'privacy'),
      ).toBe(0);
    });
  });

  it('refuses email keys and titles without the personal-data switch on create/update/enable', async () => {
    const f = await fixture();
    await expect(
      t.db.tenant(f.ws, (tx) =>
        createSink(tx, { name: 'Email', mapping: 'segment', connectionId: f.connection.id }),
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { config: { user_key: 'verified_email' } }),
      ),
    ).rejects.toThrow('events_include_personal_data');
    await expect(
      t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { config: { user_key: 'member_id', include_titles: true } }),
      ),
    ).rejects.toThrow('events_include_personal_data');
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, { enabled: false, config: { user_key: 'verified_email' } });
      await setEventsIncludePersonalData(tx, false);
    });
    await expect(
      t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: true })),
    ).rejects.toThrow('events_include_personal_data');
    await expect(t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).rejects.toThrow(
      'events_include_personal_data',
    );
  });

  it('excludes team and classified bots from identifies, events and preview', async () => {
    const f = await fixture();
    await activity(f);
    await t.db.tenant(f.ws, async (tx) => {
      const tag = await createTag(tx, { name: 'team' });
      await tagMember(tx, { memberId: f.memberId, tag: tag.id });
    });
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 0,
      events: 0,
      groups: 0,
    });
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'skipped',
      });
    const bot = await fixture();
    await activity(bot);
    await t.db.tenant(bot.ws, (tx) =>
      tx.insert(schema.nonPersonAccounts).values({
        connectionId: bot.connection.id,
        externalId: bot.identityId,
        evidence: 'bot',
        evidenceAt: new Date(),
        classifiedAt: new Date(),
      }),
    );
    expect(await t.db.tenant(bot.ws, (tx) => previewSinkBackfill(tx, bot.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 0,
      events: 0,
      groups: 0,
    });
    for (const row of await enqueue(bot, 'member.updated'))
      expect(await deliverSink(t.db, bot.ws, row.deliveryId, bot.runtime)).toMatchObject({
        status: 'skipped',
      });
    expect([...f.calls, ...bot.calls]).toEqual([]);
  });

  it('uses only a verified primary email and keeps it after the primary address changes', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, { config: { user_key: 'verified_email' } });
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: { email: 'Ada@Example.com' } })
        .where(eq(schema.memberProfiles.memberId, f.memberId));
    });
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'skipped',
      });
    await t.db.tenant(f.ws, async (tx) => {
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: f.connection.id, kind: 'poll' })
        .returning();
      await tx.insert(schema.observations).values({
        identityId: f.identityId,
        ingestRunId: run?.id as string,
        field: 'email',
        value: 'Ada@Example.com',
        valueNorm: 'ada@example.com',
        verified: true,
        observedAt: new Date(),
      });
    });
    await identify(f);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { email: 'different@example.com' } })
        .where(eq(schema.memberProfiles.memberId, f.memberId)),
    );
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
        farId: 'ada@example.com',
      });
    expect(f.calls.at(-1)?.body.batch).toMatchObject([
      { userId: 'ada@example.com', traits: { ocmgr_member_id: f.memberId } },
    ]);
  });

  it('keeps microsecond activity cursors exact so a full page cannot repeat forever', async () => {
    const f = await fixture();
    const id = await activity(f);
    // Activity rows are append-only. Insert the precise timestamp, not an UPDATE.
    const microId = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values({
        id: microId,
        connectionId: f.connection.id,
        identityId: f.identityId,
        externalId: microId,
        type: 'github.issue_opened',
        occurredAt: sql`'2020-01-01 00:00:00.123456+00'::timestamptz`,
      }),
    );
    // The API clock can lag the database that stamped both committed activities.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2019-01-01T00:00:00Z'));
      await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    } finally {
      vi.useRealTimers();
    }
    let done = false;
    const seen: string[] = [];
    for (let i = 0; i < 12 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      for (const row of page.deliveries) {
        await deliverSink(t.db, f.ws, row.id, f.runtime);
        const [d] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, row.id)),
        );
        if (d?.activityId) seen.push(d.activityId);
      }
      done = page.done;
    }
    expect(done).toBe(true);
    expect(seen).toEqual([id, microId]);
  });

  it('orders identify before track, preserves deterministic message IDs and sends no message text', async () => {
    const f = await fixture();
    const activityId = await activity(f);
    const rows = await enqueue(f, 'activity.created', { activity_id: activityId });
    expect(rows).toHaveLength(2);
    expect(await deliverSink(t.db, f.ws, rows[1]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'retry_after',
    });
    expect(f.calls).toEqual([]);
    for (const row of rows)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls.map((c) => c.path)).toEqual(['/v1/batch', '/v1/batch']);
    expect(f.calls[0]?.body.batch).toMatchObject([{ type: 'identify', userId: f.memberId }]);
    expect(f.calls[1]?.body.batch).toMatchObject([
      {
        type: 'track',
        userId: f.memberId,
        event: 'Community: Message Sent',
        properties: {
          community_source: 'Slack',
          community_channel: '#help',
          community_activity_category: 'Conversation',
          community_is_contribution: true,
        },
        timestamp: '2020-01-01T00:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(f.calls)).not.toContain('never sent');
    expect(JSON.stringify(f.calls)).not.toContain('not sent');
    expect(await enqueue(f, 'activity.created', { activity_id: activityId })).toEqual([]);
  });

  it.each(['verified_email', 'custom_field:product_id'])(
    'holds Segment %s erasure until confirmation, then requests the regulation once',
    async (userKey) => {
      const f = await fixture();
      const userId = userKey === 'verified_email' ? 'ada@example.com' : 'product-user-123';
      await t.db.tenant(f.ws, async (tx) => {
        await setEventsIncludePersonalData(tx, true);
        await updateSink(tx, f.sink.id, { config: { user_key: userKey } });
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: f.sink.id,
          memberId: f.memberId,
          eventId: randomUUID(),
          action: 'upsert',
          status: 'sent',
          attempts: 1,
          farId: userId,
        });
      });
      await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'TICKET-1' });
      const [row] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
      const id = row?.deliveryId as string;
      expect(await deliverSink(t.db, f.ws, id, f.runtime)).toEqual({
        status: 'noop',
        reason: 'awaiting admin confirmation',
      });
      const warning =
        'Confirming asks Segment to delete everything it holds for this user ID, including your own product data that Datum never sent. Close instead if you only want Datum to stop sending.';
      const held = await t.db.tenant(f.ws, (tx) =>
        listSinkDeliveries(tx, { sinkId: f.sink.id, heldErasures: true }),
      );
      expect(held.deliveries).toMatchObject([
        {
          id,
          attempts: 0,
          lastError: 'awaiting_admin_confirmation',
          hint: warning,
          deletion: { state: 'awaiting_admin_confirmation', confirmation: { userIds: [userId] } },
        },
      ]);
      expect(f.calls).toEqual([]);
      expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.pieceStore))).toEqual([]);
      const options = {
        actor: { type: 'operator' as const, id: 'admin' },
        action: 'confirm_vendor_deletion' as const,
        confirm: true,
        reason: 'TICKET-2',
      };
      expect(
        await t.db.tenant(f.ws, (tx) =>
          closeHeldSinkErasure(tx, id, { ...options, confirm: false }),
        ),
      ).toMatchObject({ status: 'preview', warning, delivery: { hint: warning } });
      expect(f.calls).toEqual([]);
      await t.db.tenant(f.ws, (tx) => deleteSink(tx, f.sink.id));
      expect(await t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, id, options))).toMatchObject({
        status: 'confirmed',
        warning,
      });
      expect(await deliverSink(t.db, f.ws, id, f.runtime)).toMatchObject({ status: 'sent' });
      expect(f.calls).toEqual([
        {
          path: '/regulations',
          body: { regulationType: 'DELETE_ONLY', subjectType: 'USER_ID', subjectIds: [userId] },
        },
      ]);
      const sent = await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { sinkId: f.sink.id }));
      expect(sent.deliveries.find((d) => d.id === id)?.deletion).toMatchObject({
        state: 'requested',
        userIds: [userId],
        references: ['reg-123'],
        confirmation: { userIds: [userId], confirmedAt: expect.any(String) },
      });
      const store = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.pieceStore));
      expect(store.some((r) => r.key === 'ocmgr:segment:privacy:last')).toBe(true);
      expect(await t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, id, options))).toMatchObject({
        status: 'already_confirmed',
      });
      await deliverSink(t.db, f.ws, id, f.runtime);
      expect(f.calls).toHaveLength(1);
    },
  );

  it('requests erasure from archived sinks and retains the regulation reference', async () => {
    const f = await fixture();
    await identify(f);
    await t.db.tenant(f.ws, (tx) => deleteSink(tx, f.sink.id));
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'test erasure' });
    const rows = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    expect(rows).toHaveLength(1);
    expect(await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'sent',
    });
    expect(f.calls.at(-1)).toEqual({
      path: '/regulations',
      body: { regulationType: 'DELETE_ONLY', subjectType: 'USER_ID', subjectIds: [f.memberId] },
    });
    const view = await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { sinkId: f.sink.id }));
    expect(view.deliveries.find((d) => d.action === 'redact')?.deletion).toMatchObject({
      state: 'requested',
      references: ['reg-123'],
      userIds: [f.memberId],
    });
    expect(await enqueue(f, 'member.updated')).toEqual([]);
    const store = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.pieceStore));
    expect(
      store.some(
        (r) => r.connectionId === f.connection.id && r.key === 'ocmgr:segment:privacy:last',
      ),
    ).toBe(true);
  });

  it('sets current segment membership and marks the merged loser without aliasing', async () => {
    const f = await fixture();
    const segmentId = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.segments).values({ id: segmentId, name: 'Champions' });
      await tx.insert(schema.segmentMemberships).values({ segmentId, memberId: f.memberId });
    });
    for (const row of await enqueue(f, 'segment.member_entered', { segment_id: segmentId }))
      await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls.at(-1)?.body.batch).toMatchObject([
      { type: 'identify', traits: { ocmgr_segments: ['Champions'] } },
    ]);
    const survivor = await member(f.ws, f.connection.id);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: survivor.memberId })
        .where(eq(schema.members.id, f.memberId)),
    );
    for (const row of await enqueue(f, 'member.merged', {
      member_id: survivor.memberId,
      merged_member_ids: [f.memberId],
    }))
      await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls.at(-1)?.body.batch).toMatchObject([
      { type: 'identify', userId: f.memberId, traits: { ocmgr_merged_into: survivor.memberId } },
    ]);
    expect(JSON.stringify(f.calls)).not.toContain('alias');
  });

  it('keeps previews read-only and backfill ordered and free, with groups between users and events', async () => {
    const f = await fixture({ user_key: 'member_id', groups: true });
    const organisationId = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.organisations).values({
        id: organisationId,
        key: 'domain:acme.io',
        kind: 'email_domain',
        name: 'Acme',
        domain: 'acme.io',
        memberCount: 1,
      });
      await tx.insert(schema.organisationMembers).values({ organisationId, memberId: f.memberId });
      // A one-person organisation's name is personal data (ADR 0031's second
      // amendment), so its group is only sent with this on.
      await setEventsIncludePersonalData(tx, true);
    });
    await activity(f, '2022-01-01T00:00:00Z');
    await activity(f, '2020-01-01T00:00:00Z');
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 1,
      events: 2,
      groups: 1,
    });
    expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries))).toEqual([]);
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    let done = false;
    for (let i = 0; i < 12 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      for (const row of page.deliveries)
        expect(await deliverSink(t.db, f.ws, row.id, f.runtime)).toMatchObject({ status: 'sent' });
      done = page.done;
    }
    expect(done).toBe(true);
    const writes = f.calls.flatMap((c) => c.body.batch as { type: string; timestamp?: string }[]);
    expect(writes.map((w) => w.type)).toEqual(['identify', 'group', 'track', 'track']);
    expect(writes.slice(2).map((w) => w.timestamp)).toEqual([
      '2020-01-01T00:00:00.000Z',
      '2022-01-01T00:00:00.000Z',
    ]);
    const stored = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(stored.every((d) => d.usageBackfill)).toBe(true);
    const usage = await t.db.tenant(f.ws, (tx) =>
      countUsageDay(tx, new Date().toISOString().slice(0, 10)),
    );
    expect(usage.find((u) => u.metric === 'events_out')?.count).toBe(0);
    expect(usage.find((u) => u.metric === 'events_out_backfill')?.count).toBe(4);
  });

  it('persists Segment project throttling under its own adapter key without spending attempts', async () => {
    const f = await fixture();
    const now = new Date();
    f.runtime.now = () => now;
    f.runtime.analyticsFetch = async () =>
      Response.json({}, { status: 429, headers: { 'Retry-After': '120' } });
    const rows = await enqueue(f, 'member.created');
    expect(await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'retry_after',
      seconds: 120,
    });
    const [row] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(row?.attempts).toBe(0);
    const stored = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.pieceStore));
    expect(
      stored.some(
        (r) => r.key === 'ocmgr:segment:cooldown:project' && r.connectionId === f.connection.id,
      ),
    ).toBe(true);
    expect(stored.some((r) => r.key.includes('amplitude'))).toBe(false);
  });

  it('K3: an old group cleanup is skipped when a replacement with another group type wrote the group', async () => {
    const f = await fixture({ user_key: 'member_id', groups: true });
    const organisationId = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.organisations).values({
        id: organisationId,
        key: 'domain:acme.io',
        kind: 'email_domain',
        name: 'Acme',
        domain: 'acme.io',
        memberCount: 1,
      });
      await tx.insert(schema.organisationMembers).values({ organisationId, memberId: f.memberId });
      await setEventsIncludePersonalData(tx, true);
    });
    const next = async (topic: string) => {
      const [row] = await enqueue(f, topic, { organisation_id: organisationId });
      if (!row) throw new Error('missing delivery');
      return row.deliveryId;
    };
    const send = async (id: string) => (await deliverSink(t.db, f.ws, id, f.runtime)).status;
    expect(await send(await next('organisation.updated'))).toBe('sent');
    const cleanup = await next('organisation.dissolved');
    await t.db.tenant(f.ws, async (tx) => {
      await deleteSink(tx, f.sink.id);
      const second = await createSink(tx, {
        name: 'Next',
        mapping: 'segment',
        connectionId: f.connection.id,
        config: { user_key: 'member_id', groups: true, group_type: 'employers' },
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, second.id));
      await updateSink(tx, second.id, { enabled: true });
    });
    expect(await send(await next('organisation.updated'))).toBe('sent');
    // Segment's group call names the group and no type: it is one record.
    expect(await send(cleanup)).toBe('skipped');
  });
});
