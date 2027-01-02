import { randomUUID } from 'node:crypto';
import { ConnectorRateLimitError } from '@ocmgr/core';
import { SWEEPER_ROLE, schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { PieceCapacityError } from '@ocmgr/pieces-host';
import { installRegistry } from '@ocmgr/telemetry';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ConnectionConfigChangedError } from '../src/errors.js';
import {
  getInbound,
  INBOUND_RETENTION_DAYS,
  type InboundPrepare,
  inboundHealth,
  listInbound,
  markInboundDispatched,
  pendingInbound,
  processInbound,
  pushSourceData,
  recordInbound,
  replayInbound,
  sweepInbound,
} from '../src/inbound.js';
import { inboundJobs, MEMBER_BUSY_DEFERRALS } from '../src/inbound-jobs.js';
import { replayedAfterFailure } from '../src/inbound-replays.js';
import { intakeRetry } from '../src/intake-retry.js';
import { PieceStateConflictError } from '../src/piece-store.js';
import { listActivity } from '../src/query.js';
import { hasLiveRoutingRule } from '../src/routing/queries.js';

describe.skipIf(databaseUrl() === null)('durable inbound transport', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  let connection: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
  });
  afterAll(async () => {
    await t?.close();
  });
  const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
  it('retains signed delivery claims across the transport sweep, scoped to a connection', async () => {
    const workspace = await seedWorkspace(t.system);
    const tenant = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
      t.db.tenant(workspace, fn);
    const input = {
      connectionId: await tenant((tx) => seedConnection(tx, 'generic')),
      raw: Buffer.from('{"users":[]}'),
      verified: true,
      rememberDelivery: true,
      now: new Date(Date.now() - (INBOUND_RETENTION_DAYS + 1) * 86400_000),
    };
    const first = await tenant((tx) => recordInbound(tx, input));
    const retry = { ...input, now: new Date() };
    expect(await tenant((tx) => recordInbound(tx, retry))).toEqual({ ...first, duplicate: true });
    expect(await t.db.sweeper((tx) => sweepInbound(tx, workspace))).toBe(1);
    // A late repeat is acknowledged under the original receipt, and stores nothing.
    expect(await tenant((tx) => recordInbound(tx, retry))).toEqual({ ...first, duplicate: true });
    expect(
      await tenant((tx) =>
        tx
          .select({ id: schema.inboundEvents.id })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.connectionId, input.connectionId)),
      ),
    ).toEqual([]);
    const second = await tenant((tx) => seedConnection(tx, 'generic'));
    const fresh = { ...retry, raw: Buffer.from('{"activities":[]}') };
    expect((await tenant((tx) => recordInbound(tx, fresh))).duplicate).toBe(false);
    expect(
      (await tenant((tx) => recordInbound(tx, { ...retry, connectionId: second }))).duplicate,
    ).toBe(false);
  });
  it('deduplicates a receipt when the first commit succeeded but its acknowledgement was lost', async () => {
    // Keep this new receipt out of the shared workspace's paging/retention fixtures.
    const retryWorkspace = await seedWorkspace(t.system);
    const retryRun = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
      t.db.tenant(retryWorkspace, fn);
    const input = {
      connectionId: await retryRun((tx) => seedConnection(tx, 'generic')),
      providerEventId: randomUUID(),
      raw: Buffer.from('{"users":[]}'),
      verified: true,
    };
    let firstId: string | undefined;
    const receipt = await intakeRetry({ sleep: async () => {} })(async () => {
      const saved = await retryRun((tx) => recordInbound(tx, input));
      if (!firstId) {
        firstId = saved.inbound_event_id;
        throw Object.assign(new Error('Connection terminated'), { code: 'ECONNRESET' });
      }
      return saved;
    });
    expect(receipt).toEqual({ inbound_event_id: firstId, duplicate: true });
    const rows = await retryRun((tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.providerEventId, input.providerEventId)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('received');
  });

  it('persists and deduplicates before processing; secret headers never persist', async () => {
    const input = {
      connectionId: connection,
      raw: Buffer.from('{"users":[{"id":"ada","email":"ada@example.test"}]}'),
      verified: true,
      headers: {
        authorization: 'secret',
        'x-ocmgr-gateway-token': 'synthetic-gateway-secret',
        cookie: 'session',
        'x-hub-signature-256': 'secret',
        'x-github-event': 'star',
      },
    };
    // Aged from the wall: this row stays in `ws`, where the sweeper may delete
    // anything past `now() - 14 days`. A pinned date would eventually expire.
    const observedAt = new Date(Date.now() - 10 * 86400000);
    const first = await run((tx) => recordInbound(tx, { ...input, now: observedAt }));
    const duplicate = await run((tx) => recordInbound(tx, { ...input, now: new Date() }));
    expect(duplicate).toEqual({ ...first, duplicate: true });
    const page = await run((tx) => listInbound(tx));
    expect(page.events[0]).toMatchObject({ id: first.inbound_event_id, status: 'received' });
    expect(JSON.stringify(page)).not.toContain('ada@example.test');
    const [row] = await run((tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, first.inbound_event_id)),
    );
    expect(row?.headers).toEqual({ 'x-github-event': 'star' });
    expect(row?.observedAt).toEqual(observedAt);
    expect(row?.receivedAt).toEqual(observedAt);
    expect(
      (await t.db.sweeper((tx) => pendingInbound(tx))).some((r) => r.id === first.inbound_event_id),
    ).toBe(true);
  });
  it('processes, preserves the dispatch receipt and replays without duplicate effects', async () => {
    const received = await run((tx) =>
      pushSourceData(tx, {
        id: connection,
        payload: {
          users: [{ id: 'user2', email: 'two@example.test' }],
          activities: [
            { id: 'event2', userId: 'user2', type: 'joined', occurredAt: '2026-09-10T00:00:00Z' },
          ],
        },
      }),
    );
    const effects = await processInbound(t.db, ws, received.inbound_event_id);
    expect(effects?.identityIds).toHaveLength(1);
    expect(effects?.activityIds).toHaveLength(1);
    expect(await processInbound(t.db, ws, received.inbound_event_id)).toEqual(effects);
    await run((tx) => markInboundDispatched(tx, received.inbound_event_id));
    expect(await processInbound(t.db, ws, received.inbound_event_id)).toBeNull();
    const replay = await run((tx) => replayInbound(tx, received.inbound_event_id));
    expect(await processInbound(t.db, ws, replay.inbound_event_id)).toMatchObject({
      identityIds: [],
      activityIds: [],
    });
    const rows = await run((tx) => tx.select().from(schema.observations));
    expect(rows.filter((r) => r.value === 'two@example.test')).toHaveLength(1);
    const original = await run((tx) => getInbound(tx, received.inbound_event_id));
    const copy = await run((tx) => getInbound(tx, replay.inbound_event_id));
    expect(copy.observedAt).toBe(original.observedAt);
    expect(copy.replayedFrom).toBe(original.id);
    // A replay is old evidence, so Outcomes must not take it as a fresh read.
    const runs = await run((tx) =>
      tx
        .select({ id: schema.inboundEvents.id, counts: schema.ingestRuns.counts })
        .from(schema.inboundEvents)
        .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.inboundEvents.ingestRunId))
        .where(inArray(schema.inboundEvents.id, [original.id, copy.id])),
    );
    expect(runs.find((r) => r.id === original.id)?.counts).not.toHaveProperty('partialRead');
    expect(runs.find((r) => r.id === copy.id)?.counts).toHaveProperty('partialRead', 1);
  });
  it.each([
    ['connector', 3600000, false],
    ['connector', 3600001, true],
    ['csv-upload', 3600001, false],
  ] as const)('checks freshness of %s after %i ms', async (adapter, lag, partial) => {
    const workspace = await seedWorkspace(t.system);
    const received = new Date();
    const receipt = await t.db.tenant(workspace, async (tx) => {
      const upload = adapter === 'csv-upload';
      const connectionId = await seedConnection(tx, upload ? 'csv' : 'generic');
      if (upload) await tx.update(schema.connections).set({ config: { connector: 'csv' } });
      return recordInbound(tx, {
        connectionId,
        adapter,
        raw: Buffer.from(
          upload ? '{"fragments":[],"activities":[]}' : '{"users":[{"id":"one","name":"One"}]}',
        ),
        verified: true,
        now: received,
      });
    });
    await processInbound(
      t.db,
      workspace,
      receipt.inbound_event_id,
      undefined,
      () => new Date(received.getTime() + lag),
    );
    const [run] = await t.db.tenant(workspace, (tx) => tx.select().from(schema.ingestRuns));
    expect(run?.status).toBe('succeeded');
    expect(run?.counts.partialRead).toBe(partial ? 1 : undefined);
  });
  it('records receipt-to-commit freshness once, excluding re-dispatch of existing effects', async () => {
    const receipt = await run((tx) =>
      pushSourceData(tx, {
        id: connection,
        payload: {
          users: [{ id: 'freshness-canary', email: 'freshness-canary@example.test' }],
        },
      }),
    );
    const now = () => new Date(Date.now() + 5000);
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    try {
      await processInbound(t.db, ws, receipt.inbound_event_id, undefined, now);
      await processInbound(t.db, ws, receipt.inbound_event_id, undefined, now);
      const samples = record.mock.calls.filter(([name]) => name === 'datum.inbound.commit.lag');
      expect(samples).toHaveLength(1);
      expect(samples[0]?.[1]).toBeGreaterThanOrEqual(5);
      expect(samples[0]?.[2]).toEqual({});
    } finally {
      reset();
    }
  });
  it('refuses invalid and empty pushes before a normal receipt, and explains ignored webhooks', async () => {
    const id = await run((tx) => seedConnection(tx, 'generic'));
    for (const [payload, message] of [
      [{ people: [{ id: 'x' }] }, /mapping|maps to/],
      [{ users: [42] }, /non-object record/],
      [
        { activities: [{ id: 'a', user_id: 'u', type: 'joined', occurred_at: '2026-01-01' }] },
        // The standard mapping expects userId/occurredAt; preserve its specific,
        // permanent validation error rather than the generic mapping fallback.
        'JSON activity needs an actor, type and valid timestamp',
      ],
    ] as const)
      await expect(run((tx) => pushSourceData(tx, { id, payload }))).rejects.toThrow(message);
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: id,
        verified: true,
        raw: Buffer.from('{"people":[{"id":"repairable","name":"Ada"}]}'),
      }),
    );
    await processInbound(t.db, ws, received.inbound_event_id);
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      status: 'ignored',
      error: expect.stringContaining('maps to no people'),
    });
    const [stored] = await run((tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, received.inbound_event_id)),
    );
    expect(stored).toMatchObject({
      redactedAt: null,
      payload: { people: [{ id: 'repairable', name: 'Ada' }] },
    });
    const { mappingById } = await import('@ocmgr/connector-catalogue');
    const mapping = structuredClone(mappingById('generic-users-activities'));
    if (!mapping.streams.users) throw new Error('Missing users stream');
    mapping.streams.users.records = '/people';
    await run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'generic', mapping } })
        .where(eq(schema.connections.id, id)),
    );
    const replay = await run((tx) => replayInbound(tx, received.inbound_event_id));
    expect((await processInbound(t.db, ws, replay.inbound_event_id))?.identityIds).toHaveLength(1);
  });
  it('rolls back a bad mapping and can replay after repair', async () => {
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        verified: true,
        raw: Buffer.from(JSON.stringify({ users: [{ email: 'missing-id@example.test' }] })),
      }),
    );
    await expect(processInbound(t.db, ws, received.inbound_event_id)).rejects.toThrow(
      'external ID',
    );
    expect((await run((tx) => getInbound(tx, received.inbound_event_id))).status).toBe('failed');
    const [count] = await run((tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.observations)
        .where(eq(schema.observations.value, 'missing-id@example.test')),
    );
    expect(count?.n).toBe(0);
    // Use the canonical mapping's email as the ID for this deliberately unusual source.
    const { mappingById } = await import('@ocmgr/connector-catalogue');
    const mapping = structuredClone(mappingById('generic-users-activities'));
    const users = mapping.streams.users;
    if (!users) throw new Error('Missing users stream');
    users.external_id.from = ['email'];
    await run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'generic', mapping } })
        .where(eq(schema.connections.id, connection)),
    );
    // A queued retry after editing the mapping must not erase the original failure.
    expect(await processInbound(t.db, ws, received.inbound_event_id)).toBeNull();
    expect((await run((tx) => getInbound(tx, received.inbound_event_id))).status).toBe('failed');
    const replay = await run((tx) => replayInbound(tx, received.inbound_event_id));
    expect((await processInbound(t.db, ws, replay.inbound_event_id))?.identityIds).toHaveLength(1);
    await run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'generic' } })
        .where(eq(schema.connections.id, connection)),
    );
  });
  /**
   * During a rolling deploy, a worker can receive a receipt whose adapter
   * is only available in a newer release. It leaves the receipt untouched
   * for the recovery sweep to hand to an upgraded worker, and logs that once.
   */
  it('leaves a delivery whose adapter this release does not know for an upgraded worker', async () => {
    const receipt = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        raw: Buffer.from('{"users":[{"id":"from-the-future"}]}'),
        verified: true,
        adapter: 'adapter-from-a-newer-release',
      }),
    );
    expect((await run((tx) => getInbound(tx, receipt.inbound_event_id))).live).toBe(false);
    const logged: unknown[] = [];
    const log = (message: string, fields?: Record<string, unknown>) =>
      logged.push({ message, fields });
    for (let attempt = 0; attempt < 2; attempt++)
      expect(
        await processInbound(
          t.db,
          ws,
          receipt.inbound_event_id,
          undefined,
          undefined,
          undefined,
          undefined,
          log,
        ),
      ).toBeNull();
    const [row] = await run((tx) =>
      tx
        .select({
          status: schema.inboundEvents.status,
          error: schema.inboundEvents.error,
          dispatchedAt: schema.inboundEvents.dispatchedAt,
          ingestRunId: schema.inboundEvents.ingestRunId,
        })
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(row).toEqual({ status: 'received', error: null, dispatchedAt: null, ingestRunId: null });
    expect(logged).toEqual([
      {
        message: 'inbound: delivery adapter unknown to this release; left for an upgraded worker',
        fields: { adapter: 'adapter-from-a-newer-release' },
      },
    ]);
    // Retained, but this release cannot let it occupy the recovery window.
    expect(
      (await t.db.sweeper((tx) => pendingInbound(tx))).some(
        (p) => p.id === receipt.inbound_event_id,
      ),
    ).toBe(false);
    // Out of the way of the tests below, which count what is pending here.
    await run((tx) => markInboundDispatched(tx, receipt.inbound_event_id));
  });

  it('does not let 1001 unknown adapters starve a supported Retry-After receipt', async () => {
    const isolated = await seedWorkspace(t.system);
    const c = await t.db.tenant(isolated, (tx) => seedConnection(tx, 'generic'));
    const now = new Date();
    await t.db.tenant(isolated, (tx) =>
      tx.execute(sql`
      insert into inbound_events(connection_id,provider_event_id,adapter,verified,received_at)
      select ${c}::uuid,'unknown-'||g,'future-adapter',true,now()-interval '1 day'
      from generate_series(1,1001) g`),
    );
    const [known] = await t.db.tenant(isolated, (tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId: c,
          providerEventId: 'supported-retry',
          adapter: 'connector',
          verified: true,
          nextAttemptAt: new Date(now.getTime() - 1000),
        })
        .returning({ id: schema.inboundEvents.id }),
    );
    expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, now))).toContainEqual({
      workspaceId: isolated,
      id: known?.id,
    });
    // End this fixture without removing transport history.
    await t.db.tenant(isolated, (tx) => tx.update(schema.inboundEvents).set({ dispatchedAt: now }));
  });

  /**
   * Deduplication uses the provider event id, which a generic push derives
   * from the payload, not `live`. Historical and live pushes of the same
   * payload are one delivery, and the first delivery’s kind wins. The receipt,
   * inbound log and replay expose that kind.
   */
  it('keeps the first delivery’s live flag for a repeated push, and says so on every surface', async () => {
    const payload = (id: string) => ({ users: [{ id, email: `${id}@example.test` }] });
    const history = await run((tx) =>
      pushSourceData(tx, { id: connection, payload: payload('first-history') }),
    );
    expect(history).toMatchObject({ duplicate: false, live: false });
    const retriedLive = await run((tx) =>
      pushSourceData(tx, { id: connection, live: true, payload: payload('first-history') }),
    );
    expect(retriedLive).toEqual({
      inbound_event_id: history.inbound_event_id,
      duplicate: true,
      live: false,
    });

    const live = await run((tx) =>
      pushSourceData(tx, { id: connection, live: true, payload: payload('first-live') }),
    );
    expect(live).toMatchObject({ duplicate: false, live: true });
    const retriedHistory = await run((tx) =>
      pushSourceData(tx, { id: connection, payload: payload('first-live') }),
    );
    expect(retriedHistory).toEqual({
      inbound_event_id: live.inbound_event_id,
      duplicate: true,
      live: true,
    });

    expect((await run((tx) => getInbound(tx, history.inbound_event_id))).live).toBe(false);
    expect((await run((tx) => getInbound(tx, live.inbound_event_id))).live).toBe(true);
    const listed = new Map(
      (await run((tx) => listInbound(tx, { connection }))).events.map((row) => [row.id, row.live]),
    );
    expect(listed.get(history.inbound_event_id)).toBe(false);
    expect(listed.get(live.inbound_event_id)).toBe(true);

    // A replay inherits what the stored delivery is, not what a repeat asked.
    const replayedHistory = await run((tx) => replayInbound(tx, history.inbound_event_id));
    expect(replayedHistory).toMatchObject({ duplicate: false, live: false });
    const replayedLive = await run((tx) => replayInbound(tx, live.inbound_event_id));
    expect(replayedLive).toMatchObject({ duplicate: false, live: true });
    expect((await run((tx) => getInbound(tx, replayedHistory.inbound_event_id))).live).toBe(false);
  });

  /**
   * A push with no event id of its own is keyed on its body’s hash, and a
   * repeated body is a duplicate whatever arrives in between: an at-least-once
   * sender’s late retry of X after Y must never revert the newer value. A
   * sender that means “the same body again is a new event” uses `dedupeKey`.
   */
  it('treats a late retry of an earlier push body as a duplicate, keeping the newer value', async () => {
    const isolated = await seedWorkspace(t.system);
    const c = await t.db.tenant(isolated, (tx) => seedConnection(tx, 'generic'));
    const push = (title: string) =>
      t.db.tenant(isolated, (tx) =>
        pushSourceData(tx, { id: c, payload: { users: [{ id: 'retries', title }] } }),
      );
    const first = await push('Engineer');
    await processInbound(t.db, isolated, first.inbound_event_id);
    const second = await push('Manager');
    await processInbound(t.db, isolated, second.inbound_event_id);
    const retry = await push('Engineer');
    expect(retry).toEqual({ ...first, duplicate: true });
    await processInbound(t.db, isolated, retry.inbound_event_id);
    const titles = await t.db.tenant(isolated, (tx) =>
      tx
        .select({ value: schema.observations.value })
        .from(schema.observations)
        .where(eq(schema.observations.field, 'title'))
        .orderBy(schema.observations.observedAt, schema.observations.id),
    );
    expect(titles.map((r) => r.value)).toEqual(['Engineer', 'Manager']);
  });

  /**
   * ADR 0037’s amendment: a standard-format activity may carry a short title,
   * stored where Title contains and routing read it. The cap is the Manual
   * source’s, refused before anything is stored.
   */
  it('stores a short pushed activity title and refuses one past 200 characters', async () => {
    const isolated = await seedWorkspace(t.system);
    const c = await t.db.tenant(isolated, (tx) => seedConnection(tx, 'generic'));
    const activity = (id: string, title: string) => ({
      users: [{ id: 'ines', name: 'Ines' }],
      activities: [
        {
          id,
          userId: 'ines',
          type: 'message',
          occurredAt: '2026-11-07T10:00:00Z',
          threadId: 'topic-7',
          title,
          text: 'the words themselves',
        },
      ],
    });
    const tooLong = t.db.tenant(isolated, (tx) =>
      pushSourceData(tx, { id: c, payload: activity('long', 'x'.repeat(201)) }),
    );
    await expect(tooLong).rejects.toThrow(
      /activities\[0\]\.title: A title is a short label of at most 200 characters/,
    );
    expect(await t.db.tenant(isolated, (tx) => listInbound(tx))).toMatchObject({ events: [] });

    const ok = await t.db.tenant(isolated, (tx) =>
      pushSourceData(tx, { id: c, payload: activity('short', 'Is there a Lagos meetup?') }),
    );
    await processInbound(t.db, isolated, ok.inbound_event_id);
    const feed = await t.db.tenant(isolated, (tx) => listActivity(tx, { title: 'lagos' }));
    expect(feed.events).toHaveLength(1);
    expect(feed.events[0]).toMatchObject({ title: 'Is there a Lagos meetup?' });
    const [row] = await t.db.tenant(isolated, (tx) =>
      tx.select({ payload: schema.activityEvents.payload }).from(schema.activityEvents),
    );
    expect(JSON.stringify(row?.payload)).not.toContain('the words themselves');
  });

  /**
   * A replayed delivery is a delayed live delivery, not history.
   * A replay only ingests what the original delivery never committed (an
   * applied one returns its stored effects), so what it ingests arrives now,
   * through the webhook path, and a tag-filtered rule treats it as live — the
   * same as the time guards already treat a webhook delayed by an outage.
   * The webhook here is live; a replay keeps what the original said, so a
   * historical push replays as a `push` run.
   */
  it('ingests a replayed live delivery as a webhook run, whatever its age, and a replayed historical push as a push run', async () => {
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        verified: true,
        raw: Buffer.from(
          JSON.stringify({
            users: [{ email: 'replayed@example.test' }],
            activities: [
              {
                id: 'replayed-event',
                userId: 'replayed@example.test',
                type: 'joined',
                occurredAt: '2026-01-01T00:00:00Z',
              },
            ],
          }),
        ),
      }),
    );
    await expect(processInbound(t.db, ws, received.inbound_event_id)).rejects.toThrow(
      'external ID',
    );
    const { mappingById } = await import('@ocmgr/connector-catalogue');
    const mapping = structuredClone(mappingById('generic-users-activities'));
    const users = mapping.streams.users;
    if (!users) throw new Error('Missing users stream');
    users.external_id.from = ['email'];
    await run((tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'generic', mapping } })
        .where(eq(schema.connections.id, connection)),
    );
    try {
      const replay = await run((tx) => replayInbound(tx, received.inbound_event_id));
      const effects = await processInbound(t.db, ws, replay.inbound_event_id);
      expect(effects?.activityIds).toHaveLength(1);
      const kinds = await run((tx) =>
        tx
          .select({ kind: schema.ingestRuns.kind })
          .from(schema.activityEvents)
          .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId))
          .where(eq(schema.activityEvents.id, effects?.activityIds[0] as string)),
      );
      expect(kinds).toEqual([{ kind: 'webhook' }]);
      const historical = await run((tx) =>
        pushSourceData(tx, {
          id: connection,
          payload: {
            users: [{ email: 'historical@example.test' }],
            activities: [
              {
                id: 'historical-event',
                userId: 'historical@example.test',
                type: 'joined',
                occurredAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        }),
      );
      const replayed = await run((tx) => replayInbound(tx, historical.inbound_event_id));
      const historicalEffects = await processInbound(t.db, ws, replayed.inbound_event_id);
      const [historicalKind] = await run((tx) =>
        tx
          .select({ kind: schema.ingestRuns.kind })
          .from(schema.activityEvents)
          .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId))
          .where(eq(schema.activityEvents.id, historicalEffects?.activityIds[0] as string)),
      );
      expect(historicalKind).toEqual({ kind: 'push' });
    } finally {
      await run((tx) =>
        tx
          .update(schema.connections)
          .set({ config: { connector: 'generic' } })
          .where(eq(schema.connections.id, connection)),
      );
    }
  });
  it('retains and replays only documented Gainsight references, including historical binary receipts', async () => {
    const workspace = await seedWorkspaceWithPersonalData(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx, 'gainsight-cc');
      const headers = { 'x-ocmgr-provider-event': 'question.Replied' };
      const refs = {
        id: '2',
        questionId: '1',
        publicReplyId: '200',
        publicId: '100',
        authorId: '8',
      };
      const payload = { ...refs, content: 'old fixture text', ipAddress: '192.0.2.7' };
      const raw = Buffer.from(JSON.stringify(payload));
      const received = await recordInbound(tx, { connectionId, headers, raw, verified: true });
      const [stored] = await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, received.inbound_event_id));
      expect(stored?.payload).toEqual(refs);
      expect(stored?.rawPayload).toBeNull();
      const [legacy] = await tx
        .insert(schema.inboundEvents)
        .values({
          connectionId,
          providerEventId: randomUUID(),
          headers,
          verified: true,
          adapter: 'connector',
          rawPayload: raw,
        })
        .returning({ id: schema.inboundEvents.id });
      if (!legacy) throw new Error('Missing fixture receipt');
      expect((await getInbound(tx, legacy.id)).payload).toEqual(refs);
      const replay = await replayInbound(tx, legacy.id);
      expect((await getInbound(tx, replay.inbound_event_id)).payload).toEqual(refs);
      const badge = await recordInbound(tx, {
        connectionId,
        headers: { 'x-ocmgr-provider-event': 'Yip.UserBadgeEarned' },
        raw: Buffer.from(
          JSON.stringify({
            userId: '2000',
            newBadgeId: '40',
            newBadgeName: ' Super\u0000star ',
            newBadgeImage: 'star.png',
            badgeList: { Superstar: 'star.png', Newcomer: 'new.png' },
            badgeIdList: ['40', '12'],
          }),
        ),
        verified: true,
      });
      expect((await getInbound(tx, badge.inbound_event_id)).payload).toEqual({
        userId: '2000',
        newBadgeId: '40',
        newBadgeName: 'Superstar',
      });
      const unknown = await recordInbound(tx, {
        connectionId,
        providerEventId: randomUUID(),
        headers: { 'x-ocmgr-provider-event': 'question.NotMapped' },
        raw,
        verified: true,
      });
      expect((await getInbound(tx, unknown.inbound_event_id)).payload).toEqual(payload);
    });
  });
  it('gates payload inspection, isolates tenants and preserves pagination', async () => {
    const page = await run((tx) => listInbound(tx, { limit: 1 }));
    const id = page.events[0]?.id;
    if (!id || !page.nextCursor) throw new Error('Missing test delivery');
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({ payloadVisible: false });
    expect(
      (await run((tx) => listInbound(tx, { limit: 1, cursor: page.nextCursor }))).events[0]?.id,
    ).not.toBe(id);
    await run((tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ privacy: { events_include_personal_data: true } })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { privacy: { events_include_personal_data: true } },
        }),
    );
    expect(await run((tx) => getInbound(tx, id))).toHaveProperty('payload');
    await expect(t.db.tenant(other, (tx) => getInbound(tx, id))).rejects.toThrow('not found');
    expect((await t.db.tenant(other, (tx) => listInbound(tx))).events).toEqual([]);
    await expect(
      t.db.tenant(other, (tx) => pushSourceData(tx, { id: connection, payload: {} })),
    ).rejects.toThrow('not found');
  });
  it('recovers only the matching replay family at the provider ID length boundary', async () => {
    await t.db.tenant(await seedWorkspace(t.system), async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const prefix = 'x'.repeat(512);
      const fail = async (id: string) => {
        await tx
          .update(schema.inboundEvents)
          .set({ status: 'failed', failedAt: sql`clock_timestamp()` })
          .where(eq(schema.inboundEvents.id, id));
        return id;
      };
      const failed = async (providerEventId: string) =>
        fail(
          (
            await recordInbound(tx, {
              connectionId,
              providerEventId,
              verified: true,
              raw: Buffer.from('{"users":[]}'),
            })
          ).inbound_event_id,
        );
      const short = await failed(prefix);
      const long = await failed(prefix + 'a'.repeat(128));
      const other = await failed(`${prefix}b`);
      const unicode = await failed('x'.repeat(511) + '🌐'.repeat(64));
      // Over 512 bytes, but too few characters for any replay key to cut.
      const wide = await failed('会'.repeat(200));
      const replay = async (id: string) => (await replayInbound(tx, id)).inbound_event_id;
      const succeed = async (id: string) => {
        await tx
          .update(schema.inboundEvents)
          .set({ status: 'processed', processedAt: sql`clock_timestamp()` })
          .where(eq(schema.inboundEvents.id, id));
      };
      const recovered = async () =>
        (
          await tx.execute<{ id: string }>(sql`
        select e.id from inbound_events e where e.status = 'failed'
        and exists (select 1 from inbound_events r where ${replayedAfterFailure})
        order by e.id`)
        ).rows.map((row) => row.id);
      // A retained replay written by the old code names only the 512-character prefix.
      const legacy = await failed(`${prefix}legacy`);
      const legacyChild = randomUUID();
      await tx.insert(schema.inboundEvents).values({
        id: legacyChild,
        connectionId,
        providerEventId: `${prefix}#replay-${legacy}-1`,
        verified: true,
        replayedFrom: legacy,
        payload: { users: [] },
      });
      await succeed(legacyChild);
      expect(await recovered()).toEqual([legacy]);

      const child = await fail(await replay(long));
      await succeed(await replay(child));
      expect(await recovered()).toEqual([legacy, long, child].sort());
      await succeed(await replay(unicode));
      await succeed(await replay(short));
      expect(await recovered()).toEqual([legacy, long, child, unicode, short].sort());
      await succeed(await replay(other));
      expect(await recovered()).toEqual([legacy, long, child, unicode, short, other].sort());
      await succeed(await replay(wide));
      expect(await recovered()).toEqual([legacy, long, child, unicode, short, other, wide].sort());
    });
  });
  it('keeps microsecond receipt times in both log views and connection health', async () => {
    await t.db.tenant(await seedWorkspace(t.system), async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx.execute(sql`set local time zone 'Asia/Kathmandu'`);
      const second = new Date().toISOString().split('.')[0];
      const times = {
        receivedAt: `${second}.127411Z`,
        observedAt: `${second}.127409Z`,
        processedAt: `${second}.127412Z`,
        dispatchedAt: `${second}.127413Z`,
        nextAttemptAt: null,
      };
      const id = randomUUID();
      await tx.insert(schema.inboundEvents).values({
        id,
        connectionId,
        providerEventId: 'processed',
        verified: true,
        status: 'processed',
        receivedAt: sql`${times.receivedAt}::timestamptz`,
        observedAt: sql`${times.observedAt}::timestamptz`,
        processedAt: sql`${times.processedAt}::timestamptz`,
        dispatchedAt: sql`${times.dispatchedAt}::timestamptz`,
      });
      expect((await listInbound(tx)).events).toMatchObject([times]);
      expect(await getInbound(tx, id)).toMatchObject(times);
      expect(await inboundHealth(tx, connectionId)).toMatchObject({
        lastReceivedAt: times.receivedAt,
        lastProcessedAt: times.processedAt,
      });
    });
  });
  it('copies exact arrival and retry times through nested replays, even with clock skew', async () => {
    await t.db.tenant(await seedWorkspace(t.system), async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const second = new Date(Date.now() + 86400_000).toISOString().split('.')[0];
      const receivedAt = `${second}.100136Z`;
      const nextAttemptAt = `${second}.170136Z`;
      for (const observedAt of [`${second}.100135Z`, `${second}.100137Z`]) {
        let id: string = randomUUID();
        await tx.insert(schema.inboundEvents).values({
          id,
          connectionId,
          providerEventId: observedAt,
          verified: true,
          payload: { users: [] },
          receivedAt: sql`${receivedAt}::timestamptz`,
          observedAt: sql`${observedAt}::timestamptz`,
          nextAttemptAt: sql`${nextAttemptAt}::timestamptz`,
        });
        const arrival = observedAt < receivedAt ? observedAt : receivedAt;
        for (let depth = 0; depth < 2; depth++) {
          id = (await replayInbound(tx, id)).inbound_event_id;
          const expected = {
            observedAt: arrival,
            nextAttemptAt,
            processedAt: null,
            dispatchedAt: null,
          };
          expect(await getInbound(tx, id)).toMatchObject(expected);
          expect((await listInbound(tx)).events.find((event) => event.id === id)).toMatchObject(
            expected,
          );
        }
      }
    });
  });
  it('preserves microseconds when paging deliveries within one millisecond', async () => {
    const isolated = await seedWorkspace(t.system);
    await t.db.tenant(isolated, async (tx) => {
      const source = await seedConnection(tx, 'generic');
      const ids: string[] = [];
      for (const fraction of ['000900', '000800', '000100']) {
        const [row] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId: source,
            providerEventId: fraction,
            verified: true,
            receivedAt: sql`${`2030-01-01T00:00:00.${fraction}Z`}::timestamptz`,
          })
          .returning({ id: schema.inboundEvents.id });
        if (!row) throw new Error('Missing test delivery');
        ids.push(row.id);
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const history = await listInbound(tx, {
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...history.events.map((row) => row.id));
        if (!history.nextCursor) break;
        cursor = history.nextCursor;
      }
      expect(seen).toEqual(ids);
      const since = '2030-01-01T00:00:00.0008Z';
      const exact = await listInbound(tx, { since });
      expect(exact.events.map(({ id }) => id)).toEqual(ids.slice(0, 2));
      expect(exact.events[1]?.receivedAt).toBe(since);
      expect((await getInbound(tx, ids[1] as string)).receivedAt).toBe(since);
      await expect(
        listInbound(tx, { cursor: `2030-02-30T00:00:00.000900Z|${ids[0]}` }),
      ).rejects.toThrow('Invalid inbound cursor');
    });
  });
  it('recovers a crash after ingest commits without writing the source data twice', async () => {
    const receipt = await run((tx) =>
      pushSourceData(tx, {
        id: connection,
        payload: { users: [{ id: 'receipt-crash', email: 'receipt@example.test' }] },
      }),
    );
    let attempts = 0;
    const inspectDispatch = vi.fn(async () => ({ derivedDirty: true, routes: attempts > 0 }));
    const jobs = inboundJobs({
      inspectDispatch,
      dispatch: async (_ctx, _workspaceId, effects) => {
        // A retry must inspect again, rather than reuse the previous decision.
        expect(effects.dispatchInspection?.routes).toBe(attempts > 0);
        if (++attempts === 1) throw new Error('queue unavailable');
      },
    });
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'ingest.inbound',
      now: () => new Date(),
      log: () => {},
      enqueue: async () => randomUUID(),
    };
    await expect(
      jobs.process.run({ workspaceId: ws, id: receipt.inbound_event_id }, ctx),
    ).rejects.toThrow('queue unavailable');
    expect(await run((tx) => getInbound(tx, receipt.inbound_event_id))).toMatchObject({
      status: 'processed',
      dispatchedAt: null,
    });
    expect(
      (await t.db.sweeper((tx) => pendingInbound(tx))).some(
        (r) => r.id === receipt.inbound_event_id,
      ),
    ).toBe(true);
    await jobs.process.run({ workspaceId: ws, id: receipt.inbound_event_id }, ctx);
    const rows = await run((tx) =>
      tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.value, 'receipt@example.test')),
    );
    expect(rows).toHaveLength(1);
    expect(
      (await run((tx) => getInbound(tx, receipt.inbound_event_id))).dispatchedAt,
    ).not.toBeNull();
    expect(attempts).toBe(2);
    expect(inspectDispatch).toHaveBeenCalledTimes(2);
  });
  it.each([false, true])(
    'uses three worker transactions and commits dispatch despite a health lock (locked=%s)',
    async (locked) => {
      const own = await run((tx) => seedConnection(tx, 'generic'));
      const receipt = await run((tx) =>
        pushSourceData(tx, {
          id: own,
          payload: { users: [{ id: `transaction-count-${own}`, email: `${own}@example.test` }] },
        }),
      );
      const log = vi.fn();
      const dispatch = vi.fn(async (_ctx, _workspaceId, effects) => {
        expect(effects.dispatchInspection).toEqual({ derivedDirty: true, routes: false });
      });
      const inspectDispatch = vi.fn(async (tx: import('@ocmgr/db').TenantTx) => ({
        derivedDirty:
          (
            await tx
              .select({ id: schema.members.id })
              .from(schema.members)
              .where(sql`${schema.members.derivedDirtyAt} is not null`)
              .limit(1)
          ).length > 0,
        routes: await hasLiveRoutingRule(tx),
      }));
      const job = inboundJobs({
        dispatch,
        inspectDispatch,
        // The real core worker has this: its forwarding probe must use loaded.
        forwardPiece: inboundJobs({ dispatch: vi.fn() }).process,
      }).process;
      const ctx: JobContext = {
        db: t.db,
        jobId: randomUUID(),
        jobName: 'ingest.inbound',
        now: () => new Date(),
        log,
        enqueue: vi.fn(),
      };
      const deliver = async () => {
        const tenant = vi.spyOn(t.db, 'tenant');
        try {
          await job.run({ workspaceId: ws, id: receipt.inbound_event_id }, ctx);
          // Loaded, ingest+inspection, then dispatch mark+health savepoint (ADR 0053).
          expect(tenant).toHaveBeenCalledTimes(3);
          expect(inspectDispatch).toHaveBeenCalledTimes(1);
          expect(dispatch).toHaveBeenCalledTimes(1);
        } finally {
          tenant.mockRestore();
        }
        // Read while the competing SHARE lock is still held. A timeout must
        // not roll back the earlier dispatched mark in the same transaction.
        expect(
          (await run((tx) => getInbound(tx, receipt.inbound_event_id))).dispatchedAt,
        ).not.toBeNull();
      };
      if (locked) {
        await run(async (tx) => {
          await tx
            .select()
            .from(schema.connections)
            .where(eq(schema.connections.id, own))
            .for('share');
          await deliver();
        });
        expect(log).toHaveBeenCalledWith(
          'inbound: could not record the connection success time',
          expect.objectContaining({ inbound_id: receipt.inbound_event_id, pg_code: '55P03' }),
        );
      } else await deliver();
      const [connection] = await run((tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, own)),
      );
      if (locked) expect(connection?.lastSuccessAt).toBeNull();
      else expect(connection?.lastSuccessAt).toBeInstanceOf(Date);
    },
  );
  it('records a connection success at most once a minute, and never waits for it', async () => {
    const own = await run((tx) => seedConnection(tx, 'generic'));
    const push = (n: number) =>
      run((tx) =>
        pushSourceData(tx, {
          id: own,
          payload: { users: [{ id: `success-${n}`, email: `success-${n}@example.test` }] },
        }),
      );
    const successAt = async () =>
      (
        await run((tx) =>
          tx
            .select({ at: schema.connections.lastSuccessAt })
            .from(schema.connections)
            .where(eq(schema.connections.id, own)),
        )
      )[0]?.at ?? null;
    const base = new Date();
    const at = (seconds: number) => () => new Date(base.getTime() + seconds * 1000);
    await processInbound(t.db, ws, (await push(1)).inbound_event_id, undefined, at(0));
    expect(await successAt()).toEqual(at(0)());
    // Inside the minute: the row is not written, so it is not locked either.
    await processInbound(t.db, ws, (await push(2)).inbound_event_id, undefined, at(10));
    expect(await successAt()).toEqual(at(0)());
    // Past it, with another delivery's commit holding the row FOR SHARE: the
    // ingest still completes, and the health write gives way rather than queue.
    const third = (await push(3)).inbound_event_id;
    await run(async (tx) => {
      await tx.select().from(schema.connections).where(eq(schema.connections.id, own)).for('share');
      const started = Date.now();
      await processInbound(t.db, ws, third, undefined, at(61));
      expect(Date.now() - started).toBeLessThan(5_000);
    });
    expect((await run((tx) => getInbound(tx, third))).status).toBe('processed');
    expect(await successAt()).toEqual(at(0)());
    await processInbound(t.db, ws, (await push(4)).inbound_event_id, undefined, at(62));
    expect(await successAt()).toEqual(at(62)());
  });
  it('defers local piece capacity pressure durably and processes after admission recovers', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: native,
        raw: Buffer.from('{}'),
        verified: true,
      }),
    );
    let now = new Date();
    const capacity = new PieceCapacityError();
    const retryAt = new Date(now.getTime() + capacity.retryAfterSeconds * 1000);
    await processInbound(
      t.db,
      ws,
      received.inbound_event_id,
      async () => {
        throw new Error('private context', { cause: capacity });
      },
      () => now,
    );
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      status: 'received',
      nextAttemptAt: retryAt.toISOString(),
      processedAt: null,
      error: 'Piece worker is busy; processing will resume after capacity is available.',
    });
    expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, now))).not.toContainEqual({
      workspaceId: ws,
      id: received.inbound_event_id,
    });
    now = retryAt;
    expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, now))).toContainEqual({
      workspaceId: ws,
      id: received.inbound_event_id,
    });
    await processInbound(
      t.db,
      ws,
      received.inbound_event_id,
      async () => ({
        page: { fragments: [], activities: [] },
      }),
      () => now,
    );
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      status: 'processed',
      nextAttemptAt: null,
      error: null,
    });
  });
  it('logs what a generic inbound failure hides, without the provider message', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: native,
        raw: Buffer.from('{}'),
        verified: true,
      }),
    );
    const logged: [string, Record<string, unknown> | undefined][] = [];
    await expect(
      processInbound(
        t.db,
        ws,
        received.inbound_event_id,
        async () => {
          throw Object.assign(new Error('Bearer secret-sentinel'), { code: '22P02' });
        },
        () => new Date(),
        undefined,
        undefined,
        (message, fields) => logged.push([message, fields]),
      ),
    ).rejects.toThrow('Mapping or connector processing failed');
    expect(logged).toEqual([
      [
        'inbound: processing failed',
        expect.objectContaining({
          inbound_id: received.inbound_event_id,
          error_class: 'Error',
          pg_code: '22P02',
        }),
      ],
    ]);
    expect(JSON.stringify(logged)).not.toContain('secret-sentinel');
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      error:
        'Mapping or connector processing failed; verify the connection and replay the delivery.',
    });
  });
  it('defers a delivery the database was too busy for, then fails it visibly past the cap', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const received = await run((tx) =>
      recordInbound(tx, { connectionId: native, raw: Buffer.from('{}'), verified: true }),
    );
    let now = new Date();
    const busy = [
      Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      new Error('wrapped', { cause: new Error('timeout exceeded when trying to connect') }),
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      Object.assign(new Error('terminating connection'), { code: '08006' }),
      Object.assign(new Error('could not obtain lock'), { code: '55P03' }),
      Object.assign(new Error('could not serialize access'), { code: '40001' }),
    ];
    for (const [n, error] of busy.entries()) {
      // Deferred, not failed: nothing is thrown, so the queue does not count a failure.
      await expect(
        processInbound(
          t.db,
          ws,
          received.inbound_event_id,
          async () => {
            throw error;
          },
          () => now,
        ),
      ).resolves.toBeNull();
      const row = await run((tx) => getInbound(tx, received.inbound_event_id));
      expect(row).toMatchObject({
        status: 'received',
        processedAt: null,
        error: `The database was busy during processing (attempt ${n + 1} of 6); processing will retry shortly.`,
      });
      const waited = new Date(row.nextAttemptAt ?? 0).getTime() - now.getTime();
      expect(waited).toBeGreaterThanOrEqual(15_000 * 2 ** n);
      expect(waited).toBeLessThanOrEqual(Math.min(480_000, 30_000 * 2 ** n));
      now = new Date(row.nextAttemptAt ?? 0);
    }
    await expect(
      processInbound(
        t.db,
        ws,
        received.inbound_event_id,
        async () => {
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        },
        () => now,
      ),
    ).resolves.toBeNull();
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      status: 'failed',
      nextAttemptAt: null,
      error:
        'The database stayed busy while processing this delivery; replay it when the instance is quieter.',
    });
  });
  it('defers an initial pool timeout and preserves a newer terminal outcome', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const { inbound_event_id: id } = await run((tx) =>
      recordInbound(tx, { connectionId: native, raw: Buffer.from('{}'), verified: true }),
    );
    let checkout = 0;
    const db: typeof t.db = {
      ...t.db,
      tenant: (wsId, fn) => {
        if (++checkout === 1)
          return Promise.reject(new Error('timeout exceeded when trying to connect'));
        return t.db.tenant(wsId, fn);
      },
    };
    const prepare = vi.fn(async () => ({ page: { fragments: [], activities: [] } }));
    await expect(processInbound(db, ws, id, prepare)).resolves.toBeNull();
    const deferred = await run((tx) => getInbound(tx, id));
    expect(deferred).toMatchObject({
      status: 'received',
      error: expect.stringContaining('attempt 1 of 6'),
    });
    await processInbound(
      db,
      ws,
      id,
      prepare,
      () => new Date(new Date(deferred.nextAttemptAt ?? 0).getTime() - 1),
    );
    expect(prepare).not.toHaveBeenCalled();

    const due = () => new Date(deferred.nextAttemptAt ?? 0);
    // A second worker finishes while the first is still preparing this receipt.
    await processInbound(
      db,
      ws,
      id,
      async () => {
        await expect(
          processInbound(
            db,
            ws,
            id,
            async () => {
              throw new Error('invalid payload');
            },
            due,
          ),
        ).rejects.toThrow('Mapping or connector');
        throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      },
      due,
    );
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({
      status: 'failed',
      nextAttemptAt: null,
      error: expect.stringContaining('Mapping or connector'),
    });
  });
  it('defers a busy pause check before running the connector', async () => {
    const { inbound_event_id: id } = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        raw: Buffer.from('{}'),
        verified: true,
      }),
    );
    let first = true;
    const db: typeof t.db = {
      ...t.db,
      tenant: (wsId, fn) => {
        if (first) {
          first = false;
          return Promise.reject(new Error('timeout exceeded when trying to connect'));
        }
        return t.db.tenant(wsId, fn);
      },
    };
    const prepare = vi.fn();
    const dispatch = vi.fn();
    const jobs = inboundJobs({ hosted: true, prepare, dispatch });
    await jobs.process.run(
      { workspaceId: ws, id },
      {
        db,
        jobId: randomUUID(),
        jobName: 'ingest.inbound',
        now: () => new Date(),
        log: () => {},
        enqueue: vi.fn(),
      },
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({
      status: 'received',
      error: expect.stringContaining('attempt 1 of 6'),
      nextAttemptAt: expect.any(String),
    });
  });
  it('recovers committed effects after a lost commit acknowledgment', async () => {
    const { inbound_event_id: id } = await run((tx) =>
      pushSourceData(tx, {
        id: connection,
        payload: { users: [{ id: 'ambiguous-commit', name: 'Committed webhook' }] },
      }),
    );
    let transactions = 0;
    const db: typeof t.db = {
      ...t.db,
      tenant: async (wsId, fn) => {
        const result = await t.db.tenant(wsId, fn);
        if (++transactions === 2) throw new Error('Connection terminated unexpectedly');
        return result;
      },
    };
    await expect(processInbound(db, ws, id)).resolves.toBeNull();
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({
      status: 'processed',
      dispatchedAt: null,
      nextAttemptAt: null,
      error: null,
    });
    expect(await processInbound(t.db, ws, id)).toMatchObject({ identityIds: [expect.any(String)] });
    const rows = await run((tx) =>
      tx
        .select({ id: schema.observations.id })
        .from(schema.observations)
        .where(eq(schema.observations.value, 'Committed webhook')),
    );
    expect(rows).toHaveLength(1);
  });
  it('keeps a delivery that was being prepared while the settings were saved', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const { inbound_event_id: id } = await run((tx) =>
      recordInbound(tx, { connectionId: native, raw: Buffer.from('{}'), verified: true }),
    );
    const prepared: unknown[] = [];
    const prepare: InboundPrepare = async ({ row, connection: { config }, runId }) => {
      prepared.push(config.org);
      if (prepared.length === 1)
        await run((tx) =>
          tx
            .update(schema.connections)
            .set({ config: { org: 'renamed' } })
            .where(eq(schema.connections.id, native)),
        );
      return {
        page: {
          fragments: [
            {
              source: 'github',
              connectionId: native,
              externalId: 'settings-saved',
              field: 'name',
              value: 'Kept',
              verified: false,
              observedAt: row.observedAt.toISOString(),
              ingestRunId: runId,
            },
          ],
          activities: [],
        },
      };
    };
    await processInbound(t.db, ws, id, prepare);
    const waiting = await run((tx) => getInbound(tx, id));
    expect(waiting).toMatchObject({
      status: 'received',
      error: expect.stringContaining('attempt 1 of 6'),
    });
    const due = () => new Date(waiting.nextAttemptAt ?? 0);
    expect(await processInbound(t.db, ws, id, prepare, due)).toMatchObject({
      identityIds: [expect.any(String)],
    });
    // Prepared again under the settings that were saved.
    expect(prepared).toEqual([undefined, 'renamed']);
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({ status: 'processed' });
  });
  it('keeps a delivery whose credentials changed while they were being looked up', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const { inbound_event_id: id } = await run((tx) =>
      recordInbound(tx, { connectionId: native, raw: Buffer.from('{}'), verified: true }),
    );
    await processInbound(t.db, ws, id, async () => {
      throw new ConnectionConfigChangedError();
    });
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({
      status: 'received',
      error: expect.stringContaining('attempt 1 of 6'),
    });
  });
  it('keeps one retry budget when database pressure and piece revision conflicts alternate', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const { inbound_event_id: id } = await run((tx) =>
      recordInbound(tx, { connectionId: native, raw: Buffer.from('{}'), verified: true }),
    );
    let now = new Date();
    for (let attempt = 1; attempt <= 7; attempt++) {
      await processInbound(
        t.db,
        ws,
        id,
        async () => {
          if (attempt % 2 === 0) throw new PieceStateConflictError();
          if (attempt === 3) throw new Error('Query read timeout');
          throw Object.assign(new Error('too many connections'), { code: '53300' });
        },
        () => now,
      );
      const row = await run((tx) => getInbound(tx, id));
      if (attempt === 7) {
        expect(row).toMatchObject({
          status: 'failed',
          nextAttemptAt: null,
          error: expect.stringContaining('database stayed busy'),
        });
      } else {
        expect(row.error).toContain(`attempt ${attempt} of 6`);
        now = new Date(row.nextAttemptAt ?? 0);
      }
    }
  });
  it('rolls back ingest writes on a database timeout and recovers the delivery once due', async () => {
    const { inbound_event_id: id } = await run((tx) =>
      pushSourceData(tx, {
        id: connection,
        payload: { users: [{ id: 'busy-recovery', name: 'Recovered webhook' }] },
      }),
    );
    const observations = () =>
      run((tx) =>
        tx
          .select({ id: schema.observations.id })
          .from(schema.observations)
          .where(eq(schema.observations.value, 'Recovered webhook')),
      );
    const inspect = vi.fn(async (tx: import('@ocmgr/db').TenantTx) => {
      // Abort through PostgreSQL after ingest and the receipt update, before COMMIT.
      await tx.execute(
        sql`do $$ begin raise exception 'test statement timeout' using errcode = '57014'; end $$`,
      );
      return { derivedDirty: false, routes: false };
    });
    await processInbound(
      t.db,
      ws,
      id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { inspectDispatch: inspect },
    );
    expect(inspect).toHaveBeenCalledOnce();
    expect(await observations()).toHaveLength(0);
    const row = await run((tx) => getInbound(tx, id));
    expect(row).toMatchObject({
      status: 'received',
      processedAt: null,
      ingestRunId: null,
      error: expect.stringContaining('attempt 1 of 6'),
    });
    const due = () => new Date(row.nextAttemptAt ?? 0);
    expect(await processInbound(t.db, ws, id, undefined, due)).toMatchObject({
      identityIds: expect.any(Array),
    });
    await processInbound(t.db, ws, id, undefined, due);
    expect(await observations()).toHaveLength(1);
    expect(await run((tx) => getInbound(tx, id))).toMatchObject({
      status: 'processed',
      nextAttemptAt: null,
      error: null,
    });
  });
  it('persists Retry-After across lost queue jobs, early retries and replay without exposing provider errors', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: native,
        raw: Buffer.from('{"rateLimited":true}'),
        verified: true,
      }),
    );
    let now = new Date();
    const retryAt = new Date(now.getTime() + 3600_000);
    let attempts = 0;
    const dispatched: string[][] = [];
    const jobs = inboundJobs({
      prepare: async ({ row, runId }) => {
        attempts++;
        if (attempts === 1)
          throw new Error('Provider error contains bearer SUPER_SECRET', {
            cause: new ConnectorRateLimitError(3600),
          });
        return {
          page: {
            fragments: [
              {
                source: 'github',
                connectionId: native,
                externalId: 'limited-user',
                field: 'name',
                value: 'Rate limited user',
                verified: false,
                observedAt: row.observedAt.toISOString(),
                ingestRunId: runId,
              },
            ],
            activities: [],
          },
        };
      },
      dispatch: async (_ctx, _ws, effects) => {
        dispatched.push(effects.identityIds);
      },
    });
    const queued: string[] = [];
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'ingest.inbound',
      now: () => now,
      log: () => {},
      enqueue: async (_job, payload) => {
        queued.push((payload as { id: string }).id);
        return randomUUID();
      },
    };
    // A rate limit succeeds as a durable deferral instead of exhausting pg-boss retries.
    await jobs.process.run({ workspaceId: ws, id: received.inbound_event_id }, ctx);
    const first = await run((tx) => getInbound(tx, received.inbound_event_id));
    expect(first).toMatchObject({
      status: 'received',
      processedAt: null,
      dispatchedAt: null,
      nextAttemptAt: retryAt.toISOString(),
    });
    expect(JSON.stringify(first)).not.toContain('SUPER_SECRET');
    expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, now))).not.toContainEqual({
      workspaceId: ws,
      id: received.inbound_event_id,
    });
    const replay = await run((tx) => replayInbound(tx, received.inbound_event_id));
    expect(await run((tx) => getInbound(tx, replay.inbound_event_id))).toMatchObject({
      nextAttemptAt: retryAt.toISOString(),
      observedAt: first.observedAt,
    });
    await jobs.process.run({ workspaceId: ws, id: received.inbound_event_id }, ctx);
    await jobs.process.run({ workspaceId: ws, id: replay.inbound_event_id }, ctx);
    expect(attempts).toBe(1);
    expect(dispatched).toEqual([]);
    // No delayed queue child is needed: a fresh recovery sweep finds the durable timestamp.
    now = retryAt;
    await jobs.sweep.run({}, ctx);
    expect(queued).toContain(received.inbound_event_id);
    expect(queued).toContain(replay.inbound_event_id);
    await jobs.process.run({ workspaceId: ws, id: received.inbound_event_id }, ctx);
    await jobs.process.run({ workspaceId: ws, id: replay.inbound_event_id }, ctx);
    expect(attempts).toBe(3);
    expect(dispatched.map((ids) => ids.length)).toEqual([1, 0]);
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      status: 'processed',
      nextAttemptAt: null,
      error: null,
    });
  });
  it('extends a durable deferral when the source remains rate limited', async () => {
    const native = await run((tx) => seedConnection(tx, 'github'));
    const received = await run((tx) =>
      recordInbound(tx, {
        connectionId: native,
        raw: Buffer.from('{"rateLimited":"again"}'),
        verified: true,
      }),
    );
    const firstAt = new Date();
    let now = firstAt;
    const prepare = async () => {
      throw new ConnectorRateLimitError(120);
    };
    await expect(
      processInbound(t.db, ws, received.inbound_event_id, prepare, () => now),
    ).resolves.toBeNull();
    now = new Date(firstAt.getTime() + 120_000);
    await expect(
      processInbound(t.db, ws, received.inbound_event_id, prepare, () => now),
    ).resolves.toBeNull();
    expect(await run((tx) => getInbound(tx, received.inbound_event_id))).toMatchObject({
      status: 'received',
      nextAttemptAt: new Date(firstAt.getTime() + 240_000).toISOString(),
    });
    expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, now))).not.toContainEqual({
      workspaceId: ws,
      id: received.inbound_event_id,
    });
  });
  it('caps bytes and retains invalid JSON as raw bytes', async () => {
    await expect(
      run((tx) =>
        recordInbound(tx, {
          connectionId: connection,
          raw: Buffer.alloc(1024 * 1024 + 1),
          verified: true,
        }),
      ),
    ).rejects.toThrow('1 MiB');
    const raw = Buffer.from([0xff, 0x01]);
    const saved = await run((tx) =>
      recordInbound(tx, { connectionId: connection, raw, verified: true }),
    );
    expect((await run((tx) => getInbound(tx, saved.inbound_event_id))).rawPayload).toBe(
      raw.toString('base64'),
    );
  });
  it('keeps jsonb for literal \\u escapes and falls back only for real NUL or lone surrogates', async () => {
    // A value that literally spells a backslash-u-0000 escape is storable;
    // only the code point is not. `JSON.stringify` doubles the backslash, so
    // checking its output would confuse the two.
    const literal = Buffer.from(JSON.stringify({ pattern: 'matches \\u0000 and \\ud83d' }));
    const stored = await run((tx) =>
      recordInbound(tx, { connectionId: connection, raw: literal, verified: true }),
    );
    const kept = await run((tx) => getInbound(tx, stored.inbound_event_id));
    expect(kept.rawPayload).toBeUndefined();
    expect(kept.payload).toEqual({ pattern: 'matches \\u0000 and \\ud83d' });

    for (const [what, json] of [
      ['nul', '{"v":"a\\u0000b"}'],
      ['lone surrogate', '{"v":"a\\ud83db"}'],
      ['nul in a key', '{"a\\u0000b":1}'],
      ['nested', '{"v":[{"w":"\\udca9"}]}'],
    ] as const) {
      const row = await run((tx) =>
        recordInbound(tx, {
          connectionId: connection,
          raw: Buffer.from(json),
          providerEventId: `unstorable-${what}`,
          verified: true,
        }),
      );
      const back = await run((tx) => getInbound(tx, row.inbound_event_id));
      expect(back.rawPayload, what).toBe(Buffer.from(json).toString('base64'));
    }
    // A matched pair is an ordinary astral character and stays jsonb.
    const pair = Buffer.from('{"v":"\\ud83d\\udca9"}');
    const emoji = await run((tx) =>
      recordInbound(tx, { connectionId: connection, raw: pair, verified: true }),
    );
    expect((await run((tx) => getInbound(tx, emoji.inbound_event_id))).rawPayload).toBeUndefined();
  });
  it('grants the sweeper only the inbound eligibility columns, including adapter', async () => {
    const allowed = [
      'id',
      'workspace_id',
      'received_at',
      'status',
      'dispatched_at',
      'next_attempt_at',
      'adapter',
    ].sort();
    const { rows } = await t.superuser.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema='public' and table_name='inbound_events'
       and has_column_privilege($1,'public.inbound_events',column_name,'SELECT')`,
      [SWEEPER_ROLE],
    );
    expect(rows.map((r) => r.column_name).sort()).toEqual(allowed);
    await expect(
      t.db.sweeper((tx) =>
        tx.select({ adapter: schema.inboundEvents.adapter }).from(schema.inboundEvents).limit(1),
      ),
    ).resolves.toBeDefined();
  });
  it('sweeper cannot read payloads and app cannot rewrite or delete transport', async () => {
    await expect(
      t.db.sweeper((tx) =>
        tx.select({ payload: schema.inboundEvents.payload }).from(schema.inboundEvents),
      ),
    ).rejects.toThrow();
    await expect(
      run((tx) => tx.update(schema.inboundEvents).set({ payload: {} })),
    ).rejects.toThrow();
    await expect(run((tx) => tx.delete(schema.inboundEvents))).rejects.toThrow();
    expect(
      await t.db.sweeper((tx) =>
        tx.delete(schema.inboundEvents).returning({ id: schema.inboundEvents.id }),
      ),
    ).toEqual([]);
  });
  it('retains recent replays when an old parent expires, with a tenant-scoped sweep', async () => {
    const ancient = new Date(Date.now() - 31 * 86400000);
    const a = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        raw: Buffer.from('{"old":1}'),
        verified: true,
        now: ancient,
      }),
    );
    const bConn = await t.db.tenant(other, (tx) => seedConnection(tx, 'generic'));
    const b = await t.db.tenant(other, (tx) =>
      recordInbound(tx, {
        connectionId: bConn,
        raw: Buffer.from('{}'),
        verified: true,
        now: ancient,
      }),
    );
    const replay = await run((tx) => replayInbound(tx, a.inbound_event_id));
    expect(await t.db.sweeper((tx) => sweepInbound(tx, ws))).toBe(1);
    await expect(run((tx) => getInbound(tx, a.inbound_event_id))).rejects.toThrow('not found');
    expect((await run((tx) => getInbound(tx, replay.inbound_event_id))).replayedFrom).toBeNull();
    expect(await t.db.tenant(other, (tx) => getInbound(tx, b.inbound_event_id))).toHaveProperty(
      'id',
    );
    expect((await run((tx) => inboundHealth(tx, connection))).last24h).toBeGreaterThan(0);
  });
  it('expires receipts after fourteen days, and the database refuses a younger delete', async () => {
    expect(INBOUND_RETENTION_DAYS).toBe(14);
    const day = 86400000;
    const old = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        raw: Buffer.from('{"fifteen":1}'),
        verified: true,
        now: new Date(Date.now() - 15 * day),
      }),
    );
    const young = await run((tx) =>
      recordInbound(tx, {
        connectionId: connection,
        raw: Buffer.from('{"thirteen":1}'),
        verified: true,
        now: new Date(Date.now() - 13 * day),
      }),
    );
    // Straight past the application's own age filter: only migration 0337's
    // restrictive policy stands between the sweeper and the younger row.
    expect(
      await t.db.sweeper((tx) =>
        tx
          .delete(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, young.inbound_event_id))
          .returning({ id: schema.inboundEvents.id }),
      ),
    ).toEqual([]);
    expect(await t.db.sweeper((tx) => sweepInbound(tx, ws))).toBe(1);
    await expect(run((tx) => getInbound(tx, old.inbound_event_id))).rejects.toThrow('not found');
    expect(await run((tx) => getInbound(tx, young.inbound_event_id))).toHaveProperty('id');
  });
  it('steps a delivery aside and bounds the fairness attempt after the cap', async () => {
    const push = (activity: string) =>
      run((tx) =>
        pushSourceData(tx, {
          id: connection,
          payload: {
            users: [{ id: 'busy-member', name: 'Busy member' }],
            activities: [
              {
                id: activity,
                userId: 'busy-member',
                type: 'joined',
                occurredAt: '2026-09-11T00:00:00Z',
              },
            ],
          },
        }),
      );
    const seeded = await processInbound(t.db, ws, (await push('busy-seed')).inbound_event_id);
    const identity = seeded?.identityIds[0];
    if (!identity) throw new Error('missing seeded identity');
    const [owner] = await run((tx) =>
      tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, identity)),
    );
    if (!owner) throw new Error('missing seeded member');
    // Hold the member row the way a concurrent commit or matcher batch does.
    const hold = () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready!: () => void;
      const holding = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const done = t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`select id from members where id = ${owner.memberId}::uuid for update`);
        ready();
        await released;
      });
      return { holding, release, done };
    };
    const dispatch = vi.fn(async () => {});
    const job = inboundJobs({ dispatch }).process;
    const enqueue = vi.fn(async () => randomUUID());
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'ingest.inbound',
      now: () => new Date(),
      log: () => {},
      enqueue,
    };
    const receipt = await push('busy-second');
    const first = hold();
    await first.holding;
    try {
      await job.run({ workspaceId: ws, id: receipt.inbound_event_id }, ctx);
    } finally {
      first.release();
      await first.done;
    }
    // Nothing committed: no dispatch, still received, and one deferred copy.
    expect(dispatch).not.toHaveBeenCalled();
    expect(await run((tx) => getInbound(tx, receipt.inbound_event_id))).toMatchObject({
      status: 'received',
      dispatchedAt: null,
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, payload, options] = enqueue.mock.calls[0] as unknown as [
      unknown,
      { busyDeferrals: number },
      { startAfter: number },
    ];
    expect(payload).toMatchObject({ id: receipt.inbound_event_id, busyDeferrals: 1 });
    expect(options.startAfter).toBeGreaterThanOrEqual(1);
    expect(options.startAfter).toBeLessThanOrEqual(2);
    expect(job.sendOptions?.(payload as never)).toEqual({
      singletonKey: receipt.inbound_event_id,
    });
    ctx.now = () => new Date(Date.now() + 10_000);
    // Past the short-wait threshold, contention still has a small bound.
    const second = hold();
    await second.holding;
    const started = performance.now();
    try {
      await job.run(
        { workspaceId: ws, id: receipt.inbound_event_id, busyDeferrals: MEMBER_BUSY_DEFERRALS },
        ctx,
      );
      expect(performance.now() - started).toBeLessThan(5000);
      expect(dispatch).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(2);
    } finally {
      second.release();
      await second.done;
    }
    ctx.now = () => new Date(Date.now() + 20_000);
    await job.run(
      { workspaceId: ws, id: receipt.inbound_event_id, busyDeferrals: MEMBER_BUSY_DEFERRALS + 1 },
      ctx,
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(await run((tx) => getInbound(tx, receipt.inbound_event_id))).toMatchObject({
      status: 'processed',
    });
  });
});
