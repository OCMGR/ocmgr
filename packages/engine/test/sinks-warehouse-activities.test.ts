/** Execute the reviewed Postgres statements against a real warehouse table. */
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { countUsageDay, createDb, lockWorkspace, schema, type TenantDb } from '@ocmgr/db';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import type { JobContext } from '@ocmgr/jobs';
import { createPieceConnector, createWarehouseBatcher, pieceMapping } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bigqueryConnector } from '../../connectors/registry/src/bigquery.js';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { createTag, tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { possibleSinkCopy } from '../src/sinks/copy-evidence.js';
import { sweepSinkEventsPage } from '../src/sinks/selection.js';
import { deterministicId } from '../src/sinks/shared.js';
import {
  backfillSink,
  backfillSinkPage,
  createSink,
  deleteSink,
  deliverSink,
  enqueueSinkDeliveries,
  previewSinkBackfill,
  retrySinkDelivery,
  type SinkRuntime,
  updateSink,
  verifySink,
} from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';
import { unmergeLink } from '../src/unmerge.js';

import { measurePool } from './measure-pool.js';

const connector = createPieceConnector(pieceMapping('postgres'), {}) as unknown as Connector;
describe.skipIf(databaseUrl() === null)('Postgres activity warehouse end to end', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `warehouse:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    await t.pool.query(
      `CREATE TABLE public.ocmgr_activities (activity_id text PRIMARY KEY, member_id text, version text, occurred_at timestamptz, type text, event_name text, source text, connection_id text, container text, ref text, url text, tags text, title text, organisation_ids text, redacted boolean)`,
    );
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: { host: 'warehouse.example', port: '5432', database: 'community' },
          credentials: { user: 'test', password: 'test' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Activity warehouse',
        mapping: 'postgres-activities',
        connectionId: connection.id,
        config: { include_titles: true },
      }),
    );
    let writes = 0;
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      invoke: async (_mapping, invocation) => {
        const props = invocation.propsValue;
        const result = await t.pool.query(String(props.query), props.args as unknown[]);
        if (String(props.query).startsWith('INSERT')) writes++;
        return { ok: true, result: result.rows, store: {} };
      },
    };
    expect((await verifySink(t.db, ws, sink.id, runtime)).ok).toBe(true);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const memberId = randomUUID(),
      identityId = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.members).values({ id: memberId });
      await tx.insert(schema.memberProfiles).values({ memberId, attrs: { name: 'Ada' } });
      await tx.insert(schema.identities).values({
        id: identityId,
        memberId,
        connectionId: connection.id,
        sourceKind: 'github',
        externalId: identityId,
      });
    });
    return { ws, connection, sink, runtime, memberId, identityId, writes: () => writes };
  }
  async function activity(
    f: { ws: string; connection: { id: string }; identityId: string },
    day = 1,
    createdAt?: string,
    type = 'github.issue_opened',
  ) {
    const id = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values({
        id,
        connectionId: f.connection.id,
        identityId: f.identityId,
        externalId: id,
        type,
        occurredAt: sql`${`2020-01-${String(day).padStart(2, '0')}T00:00:00.000002Z`}::timestamptz`,
        ...(createdAt && { createdAt: sql`${createdAt}::timestamptz` }),
        ref: 'org/repo#1',
        payload: { title: 'Private issue', repo: 'org/repo', text: 'Never export' },
      }),
    );
    return id;
  }
  async function enqueue(f: Awaited<ReturnType<typeof fixture>>, id: string) {
    return t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'activity.created',
        payload: { member_id: f.memberId, activity_id: id },
      }),
    );
  }
  async function bigqueryFixture() {
    const f = await fixture();
    const connector = bigqueryConnector as unknown as Connector;
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sink = await t.db.tenant(f.ws, async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'bigquery',
          config: { projectId: 'test-project', dataset: 'community', location: 'EU' },
          credentials: {
            serviceAccountJson: JSON.stringify({
              type: 'service_account',
              client_email: 'warehouse@example.com',
              private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
            }),
          },
        },
        connector,
      );
      const created = await createSink(tx, {
        connectionId: connection.id,
        mapping: 'bigquery-activities',
        name: 'BigQuery activities',
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, created.id));
      return updateSink(tx, created.id, { enabled: true });
    });
    return { f, sink, connector };
  }
  it('takes a nonwaiting lock on an activity owner discovered after the page prelock', async () => {
    const f = await fixture();
    const activityId = await activity(f);
    const newOwner = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.members).values({ id: newOwner });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: newOwner, attrs: { name: 'New owner' } });
      await tx.insert(schema.outboundEvents).values({
        topic: 'activity.created',
        payload: { member_id: f.memberId, activity_id: activityId },
      });
    });
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    let sweepPid = 0;
    const { finished } = await t.db.tenant(f.ws, async (writer) => {
      // The writer stands in for a matcher merge, which holds the old owner
      // FOR UPDATE while it moves identities. A bare identity move no longer
      // blocks the sweep's FOR KEY SHARE prelock, because #437 made the
      // last_seen trigger take FOR NO KEY UPDATE instead.
      await writer.execute(sql`select 1 from members where id = ${f.memberId} for update`);
      await writer
        .update(schema.identities)
        .set({ memberId: newOwner })
        .where(eq(schema.identities.id, f.identityId));
      const {
        rows: [backend],
      } = await writer.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      if (!backend) throw new Error('missing writer pid');
      // The sweep reads the old committed owner, then waits for this move's
      // FOR UPDATE lock. Commit only once the sweep has taken its snapshot.
      const finished = Promise.allSettled([
        db.tenant(f.ws, async (tx) => {
          sweepPid =
            (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
            0;
          return sweepSinkEventsPage(tx, { sinkIds: [f.sink.id] });
        }),
      ]);
      await vi.waitFor(
        async () => {
          const blocked = await t.superuser.query(
            'select $1::int = any(pg_blocking_pids($2::int)) as waiting',
            [backend.pid, sweepPid],
          );
          expect(blocked.rows[0].waiting).toBe(true);
        },
        { timeout: 5000 },
      );
      return { finished };
    });
    const [page] = await finished;
    if (!page || page.status === 'rejected') throw page?.reason ?? new Error('missing page');
    expect(page.value.created).toEqual([
      expect.objectContaining({ activityId, memberId: newOwner }),
    ]);
    expect(
      measured.statements.find((q) => q.text.includes('for key share of locked')),
    ).toMatchObject({ values: [[f.memberId], [activityId]], rows: 1 });
    expect(measured.statements.find((q) => q.text.includes('for key share nowait'))).toMatchObject({
      values: [[newOwner]],
      rows: 1,
    });
  });
  it('records successful BigQuery writes and releases the table for the next activity', async () => {
    const { f, sink, connector } = await bigqueryFixture();
    let writes = 0;
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      bigqueryFetch: async (url, init) => {
        if (String(url) === 'https://oauth2.googleapis.com/token') {
          return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 3600 });
        }
        expect(new URL(String(url)).pathname).toBe('/bigquery/v2/projects/test-project/jobs');
        expect(init?.method).toBe('POST');
        writes++;
        return Response.json({
          status: { state: 'DONE' },
          statistics: { query: { dmlStats: { insertedRowCount: '1' } } },
        });
      },
    };
    for (const day of [1, 2]) {
      const rows = await enqueue(f, await activity(f, day));
      const delivery = rows.find((row) => row.sinkId === sink.id);
      if (!delivery) throw new Error('Missing BigQuery delivery');
      expect((await deliverSink(t.db, f.ws, delivery.deliveryId, runtime)).status).toBe('sent');
      expect((await deliverSink(t.db, f.ws, delivery.deliveryId, runtime)).status).toBe('noop');
    }
    expect(writes).toBe(2);
  });
  it('waits for an accepted BigQuery job across a lost response and erasure', async () => {
    const { f, sink, connector } = await bigqueryFixture();
    const activityId = await activity(f);
    const write = (await enqueue(f, activityId)).find((d) => d.sinkId === sink.id);
    if (!write) throw new Error('Missing BigQuery delivery');
    let finished = false,
      canRead = false,
      jobId = '';
    const writes: boolean[] = [];
    let now = new Date();
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      now: () => now,
      bigqueryFetch: async (url, init) => {
        if (String(url).includes('oauth2'))
          return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 3600 });
        const target = new URL(String(url));
        if (init?.method === 'POST') {
          const request = JSON.parse(String(init.body));
          const fields =
            request.configuration.query.queryParameters[0].parameterValue.arrayValues[0]
              .structValues;
          writes.push(fields.redacted.value === 'true');
          if (writes.length === 1) {
            jobId = request.jobReference.jobId;
            throw new Error('lost acknowledgement');
          }
          return Response.json({ status: { state: 'DONE' } });
        }
        expect(target.pathname.endsWith(`/${jobId}`)).toBe(true);
        if (!canRead) return Response.json({ error: {} }, { status: 403 });
        return Response.json({
          status: { state: finished ? 'DONE' : 'RUNNING' },
          configuration: { labels: { ocmgr_operation: 'write' } },
        });
      },
    };
    expect((await deliverSink(t.db, f.ws, write.deliveryId, runtime)).status).toBe('retry_after');
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'Outstanding BigQuery job' });
    const cleanups = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        topic: 'member.redacted',
        eventId: randomUUID(),
        payload: { member_id: f.memberId, identity_ids: [f.identityId] },
      }),
    );
    const erase = cleanups.find((d) => d.sinkId === sink.id);
    if (!erase) throw new Error('Missing BigQuery erasure');
    for (const permitted of [false, true]) {
      canRead = permitted;
      expect((await deliverSink(t.db, f.ws, erase.deliveryId, runtime)).status).toBe('retry_after');
      expect(writes).toEqual([false]);
      now = new Date(now.getTime() + 61000);
    }
    finished = true;
    expect((await deliverSink(t.db, f.ws, erase.deliveryId, runtime)).status).toBe('sent');
    expect(writes).toEqual([false, true]);
  });
  it.each(['sent', 'uncertain'] as const)(
    'gates a legacy BigQuery %s receipt after a connection change',
    async (state) => {
      const { f, sink, connector } = await bigqueryFixture();
      const key = `warehouse:bigquery:${deterministicId('test-project.community.ocmgr_activities')}`;
      const previous = (await enqueue(f, await activity(f))).find((d) => d.sinkId === sink.id);
      if (!previous) throw new Error('Missing BigQuery fixture');
      const now = new Date();
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .insert(schema.pieceStore)
          .values({ connectionId: sink.connectionId, key, value: {} });
        await tx
          .update(schema.sinkDeliveries)
          .set({
            attempts: state === 'sent' ? 1 : 0,
            status: state === 'sent' ? 'sent' : 'pending',
            lastError: state === 'sent' ? null : 'BigQuery query is still running',
            updatedAt: new Date(now.getTime() - 60000),
            createdAt: new Date(now.getTime() - 120000),
          })
          .where(eq(schema.sinkDeliveries.id, previous.deliveryId));
        await tx
          .update(schema.connections)
          .set({ updatedAt: now })
          .where(eq(schema.connections.id, sink.connectionId));
      });
      const write = (await enqueue(f, await activity(f, 2))).find((d) => d.sinkId === sink.id);
      if (!write) throw new Error('Missing BigQuery successor');
      const calls: string[] = [];
      let sawLegacy = false;
      const runtime: SinkRuntime = {
        connectorFor: () => connector,
        bigqueryFetch: async (url, init) => {
          if (String(url).includes('oauth2'))
            return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 3600 });
          const path = new URL(String(url));
          calls.push(init?.method ?? 'GET');
          if (init?.method === 'POST') return Response.json({ status: { state: 'DONE' } });
          sawLegacy ||= path.searchParams.get('projection') === 'full';
          return Response.json({ kind: 'bigquery#jobList', jobs: [] });
        },
      };
      const outcome = await deliverSink(t.db, f.ws, write.deliveryId, runtime);
      if (state === 'sent') {
        expect(outcome.status).toBe('sent');
        expect(sawLegacy).toBe(true);
        expect(calls).toEqual(['GET', 'POST']);
      } else {
        expect(outcome.status).toBe('retry_after');
        expect(calls).toEqual([]);
      }
    },
  );
  it('erases a possibly committed warehouse write after its retry budget was reset', async () => {
    const f = await fixture();
    const id = await activity(f);
    const [write] = await enqueue(f, id);
    if (!write || !f.runtime.invoke) throw new Error('Missing warehouse delivery');
    // The warehouse commits and the client loses the final acknowledgement.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ attempts: 5 })
        .where(eq(schema.sinkDeliveries.id, write.deliveryId)),
    );
    const invoke = f.runtime.invoke;
    const outcome = await deliverSink(t.db, f.ws, write.deliveryId, {
      ...f.runtime,
      invoke: async (...args) => {
        await invoke(...args);
        return { ok: false, error: 'timeout' };
      },
    });
    expect(outcome.status).toBe('failed');
    const retried = await t.db.tenant(f.ws, (tx) =>
      retrySinkDelivery(tx, write.deliveryId, { actor: { type: 'operator' } }),
    );
    expect(retried.attempts).toBe(0);
    const unsent = await activity(f, 2);
    await enqueue(f, unsent);
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'Warehouse retry evidence' });
    const cleanup = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: f.memberId, identity_ids: [f.identityId] },
      }),
    );
    expect(cleanup.map((r) => r.farId)).toEqual([id]);
    const [tombstone] = cleanup;
    if (!tombstone) throw new Error('Missing warehouse tombstone');
    expect((await deliverSink(t.db, f.ws, tombstone.deliveryId, f.runtime)).status).toBe('sent');
    const far = await t.pool.query('select redacted from ocmgr_activities where activity_id = $1', [
      id,
    ]);
    expect(far.rows).toEqual([{ redacted: true }]);
  });
  it('removes source-defined event kinds from queued, in-flight and previously sent warehouse copies', async () => {
    const f = await fixture();
    const custom = 'registered.private-contact@example.invalid';
    const id = await activity(f, 1, undefined, custom);
    const [write] = await enqueue(f, id);
    if (!write) throw new Error('Missing upsert');
    let entered!: () => void, release!: () => void;
    const enteredVendor = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resumeVendor = new Promise<void>((resolve) => {
      release = resolve;
    });
    const invoke = f.runtime.invoke;
    if (!invoke) throw new Error('Missing warehouse runtime');
    const sending = deliverSink(t.db, f.ws, write.deliveryId, {
      ...f.runtime,
      invoke: async (...args) => {
        entered();
        await resumeVendor;
        return invoke(...args);
      },
    });
    const read = () =>
      t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.sinkId, f.sink.id))
          .orderBy(schema.sinkDeliveries.sequence),
      );
    const erase = () =>
      t.db.tenant(f.ws, (tx) =>
        enqueueSinkDeliveries(tx, {
          eventId: randomUUID(),
          topic: 'member.redacted',
          payload: { member_id: f.memberId, identity_ids: [f.identityId] },
        }),
      );
    const cleanup = await (async () => {
      try {
        await enteredVendor;
        expect((await read())[0]?.analyticsEvent?.type).toBe('redacted');
        await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'Warehouse receipt test' });
        const [cleanup] = await erase();
        if (!cleanup) throw new Error('Missing cleanup');
        expect((await deliverSink(t.db, f.ws, cleanup.deliveryId, f.runtime)).status).toBe(
          'retry_after',
        );
        return cleanup;
      } finally {
        release();
        await sending;
      }
    })();
    // Simulate receipts queued by an older worker before this one claims them.
    const oldEvent = { type: custom, time: Date.parse('2020-01-01T00:00:00Z') };
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ analyticsEvent: oldEvent })
        .where(eq(schema.sinkDeliveries.sinkId, f.sink.id)),
    );
    expect((await deliverSink(t.db, f.ws, cleanup.deliveryId, f.runtime)).status).toBe('sent');
    expect(JSON.stringify(await read())).not.toContain(custom);
    const far = () => t.pool.query('select * from ocmgr_activities where activity_id = $1', [id]);
    expect((await far()).rows[0]).toMatchObject({
      type: 'redacted',
      event_name: 'Community: Redacted',
      redacted: true,
    });
    // A previous release may already have marked the unsafe tombstone sent.
    // Replay erasure and verify incremental consumers get a fresh sequence.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ analyticsEvent: oldEvent })
        .where(eq(schema.sinkDeliveries.id, cleanup.deliveryId)),
    );
    await t.pool.query(
      'update ocmgr_activities set type = $2, event_name = $2 where activity_id = $1',
      [id, custom],
    );
    const [correction] = await erase();
    if (!correction) throw new Error('Missing corrective tombstone');
    expect(correction.deliveryId).not.toBe(cleanup.deliveryId);
    expect((await deliverSink(t.db, f.ws, correction.deliveryId, f.runtime)).status).toBe('sent');
    expect((await far()).rows[0]).toMatchObject({
      activity_id: id,
      type: 'redacted',
      event_name: 'Community: Redacted',
    });
    expect(JSON.stringify(await read())).not.toContain(custom);
    expect(await erase()).toEqual([]);
  });
  it('streams once, gates titles, then writes a retryable tombstone after archive', async () => {
    const f = await fixture(),
      id = await activity(f);
    const now = new Date();
    const runtime = { ...f.runtime, now: () => now };
    const warehouseRow = async () =>
      (
        await t.pool.query(
          "select *, occurred_at = timestamptz '2020-01-01T00:00:00.000002Z' as exact_time from ocmgr_activities where activity_id = $1",
          [id],
        )
      ).rows[0];
    const rows = await enqueue(f, id);
    expect(rows).toHaveLength(1);
    expect((await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, runtime)).status).toBe(
      'sent',
    );
    expect(await warehouseRow()).toMatchObject({
      member_id: f.memberId,
      title: null,
      redacted: false,
      container: 'org/repo',
      exact_time: true,
    });
    expect(await enqueue(f, id)).toHaveLength(0);
    await t.db.tenant(f.ws, (tx) => deleteSink(tx, f.sink.id));
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'warehouse test' });
    const erased = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: f.memberId, identity_ids: [f.identityId] },
      }),
    );
    expect(erased).toHaveLength(1);
    expect((await deliverSink(t.db, f.ws, erased[0]?.deliveryId as string, runtime)).status).toBe(
      'sent',
    );
    const usage = await t.db.tenant(f.ws, (tx) =>
      countUsageDay(tx, now.toISOString().slice(0, 10)),
    );
    expect(usage).toEqual(
      expect.arrayContaining([
        { metric: 'events_out', count: 2 },
        { metric: 'events_out_backfill', count: 0 },
      ]),
    );
    expect(await warehouseRow()).toMatchObject({
      activity_id: id,
      member_id: f.memberId,
      type: 'github.issue_opened',
      exact_time: true,
      redacted: true,
      title: null,
      container: null,
      ref: null,
      url: null,
      tags: '[]',
      organisation_ids: '[]',
    });
  });
  it('preserves unrelated activity on a former holder when a split account is erased', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    const kept = await activity(f);
    const [before] = await enqueue(f, kept);
    if (!before) throw new Error('Missing pre-merge delivery');
    expect((await deliverSink(t.db, f.ws, before.deliveryId, f.runtime)).status).toBe('sent');
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ createdAt: sql`now() - interval '1 hour'`, sentAt: sql`now() - interval '1 hour'` })
        .where(eq(schema.sinkDeliveries.id, before.deliveryId)),
    );
    // The holder's larger component keeps its member ID after the split.
    await activity(f, 2);
    const merged = await t.db.tenant(f.ws, async (tx) => {
      const other = await seedIdentity(tx, f.connection.id);
      await tx.insert(schema.observations).values({
        identityId: other.id,
        field: 'email',
        value: 'person@mixed-corp.example',
        valueNorm: 'person@mixed-corp.example',
        observedAt: new Date(),
        ingestRunId: await seedIngestRun(tx, f.connection.id),
      });
      const joined = await mergeMembers(tx, {
        memberId: f.memberId,
        otherMemberId: other.memberId,
      });
      expect(joined.memberId).toBe(f.memberId);
      return { identityId: other.id, linkId: joined.linkId as string };
    });
    const erased = await activity({ ...f, identityId: merged.identityId }, 3);
    const mixed = await activity(f, 4);
    for (const id of [erased, mixed]) {
      const [write] = await enqueue(f, id);
      if (!write) throw new Error('Missing merged activity');
      expect((await deliverSink(t.db, f.ws, write.deliveryId, f.runtime)).status).toBe('sent');
    }
    const mixedCopy = await t.pool.query(
      'select organisation_ids from ocmgr_activities where activity_id = $1',
      [mixed],
    );
    expect(JSON.parse(mixedCopy.rows[0].organisation_ids)).toHaveLength(1);
    const erasedMember = await t.db.tenant(f.ws, async (tx) => {
      await unmergeLink(tx, merged.linkId, {
        by: { type: 'user', id: 'tester' },
        reason: 'Different people',
        allowPinned: true,
      });
      const [moved] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, merged.identityId));
      if (!moved) throw new Error('Missing split account');
      expect(moved.memberId).not.toBe(f.memberId);
      return moved.memberId;
    });
    const pending = await activity(f, 5);
    const [later] = await enqueue(f, pending);
    if (!later) throw new Error('Missing surviving activity');
    await redactMember(t.db, f.ws, { memberId: erasedMember, reason: 'Warehouse split account' });
    const sweep = () =>
      t.db.tenant(f.ws, (tx) =>
        enqueueSinkDeliveries(tx, {
          eventId: randomUUID(),
          topic: 'member.redacted',
          payload: { member_id: erasedMember, identity_ids: [merged.identityId] },
        }),
      );
    // A pending tombstone from an older worker already occupies this activity's
    // deterministic key. It must also be safe to replay a future real erasure.
    const [legacy] = await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: f.sink.id,
          memberId: f.memberId,
          farId: kept,
          action: 'redact',
          eventId: deterministicId('warehouse-activity-redact', f.sink.id, kept),
        })
        .returning({ id: schema.sinkDeliveries.id }),
    );
    if (!legacy) throw new Error('Missing legacy tombstone');
    expect((await deliverSink(t.db, f.ws, legacy.id, f.runtime)).status).toBe('skipped');
    const cleanup = await sweep();
    expect(cleanup.map((d) => d.farId).sort()).toEqual([erased, mixed].sort());
    expect(await sweep()).toEqual([]);
    for (const d of cleanup)
      expect((await deliverSink(t.db, f.ws, d.deliveryId, f.runtime)).status).toBe('sent');
    expect((await deliverSink(t.db, f.ws, later.deliveryId, f.runtime)).status).toBe('sent');
    const rows = (
      await t.pool.query(
        'select activity_id, redacted from ocmgr_activities where activity_id = any($1)',
        [[kept, mixed, erased, pending]],
      )
    ).rows;
    expect(
      rows
        .filter((r) => r.redacted)
        .map((r) => r.activity_id)
        .sort(),
    ).toEqual([erased, mixed].sort());
    expect(
      rows
        .filter((r) => !r.redacted)
        .map((r) => r.activity_id)
        .sort(),
    ).toEqual([kept, pending].sort());
    const [previous] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, before.deliveryId)),
    );
    expect(previous?.sentFields.activity_id).toBe(kept);
    await redactMember(t.db, f.ws, {
      memberId: f.memberId,
      reason: 'Erase the surviving account now',
    });
    const nowOwed = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: f.memberId, identity_ids: [f.identityId] },
      }),
    );
    expect(nowOwed.map((d) => d.deliveryId)).toContain(legacy.id);
    expect((await deliverSink(t.db, f.ws, legacy.id, f.runtime)).status).toBe('sent');
  });
  it('previews and backfills oldest first in one statement, excludes staff, deduplicates streaming', async () => {
    const f = await fixture();
    const cutoff = '2026-09-14T00:00:00.123456Z';
    const later = await activity(f, 2, cutoff),
      earlier = await activity(f, 1, '2026-09-14T00:00:00.123455Z');
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 0,
      events: 2,
      groups: 0,
    });
    // Resume a stored run. One microsecond on either side of its exact
    // boundary decides which activities belong to it.
    await activity(f, 3, '2026-09-14T00:00:00.123457Z');
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ backfillStartedAt: sql`${cutoff}::timestamptz` })
        .where(eq(schema.sinks.id, f.sink.id)),
    );
    expect((await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id))).startedAt).toBe(cutoff);
    const stale = await t.db.tenant(f.ws, (tx) =>
      backfillSinkPage(tx, f.sink.id, { run: '2000-01-01T00:00:00.000Z' }),
    );
    expect(stale).toMatchObject({ done: true, subject: 'activity', enqueued: 0 });
    const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
    expect(page.enqueued).toBe(2);
    const stored = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, f.sink.id))
        .orderBy(schema.sinkDeliveries.sequence),
    );
    expect(stored.map((r) => r.activityId)).toEqual([earlier, later]);
    expect(stored.every((r) => r.usageBackfill)).toBe(true);
    const batch = createWarehouseBatcher(page.deliveries.map((r) => r.id));
    await Promise.all(
      page.deliveries.map(async (r) => {
        try {
          expect(
            (await deliverSink(t.db, f.ws, r.id, { ...f.runtime, warehouseDispatch: batch }))
              .status,
          ).toBe('sent');
        } finally {
          batch.settled?.(r.id);
        }
      }),
    );
    expect(f.writes()).toBe(1);
    expect(
      (await t.pool.query('SELECT title FROM ocmgr_activities WHERE activity_id = $1', [earlier]))
        .rows[0].title,
    ).toBe('Private issue');
    expect(await enqueue(f, earlier)).toHaveLength(0);
    const tag = await t.db.tenant(f.ws, (tx) => createTag(tx, { name: 'team' }));
    await t.db.tenant(f.ws, (tx) => tagMember(tx, { memberId: f.memberId, tag: tag.id }));
    expect(await enqueue(f, await activity(f, 3))).toHaveLength(0);
  });
  it('re-sends skipped activity upserts on a restarted backfill, but never sent or erased-superseded rows', async () => {
    const f = await fixture();
    const refused = await activity(f, 1, '2026-09-14T00:00:01Z');
    const superseded = await activity(f, 2, '2026-09-14T00:00:02Z');
    const sent = await activity(f, 3, '2026-09-14T00:00:03Z');
    const moved = await activity(f, 4, '2026-09-14T00:00:04Z');
    const copied = await activity(f, 5, '2026-09-14T00:00:05Z');
    const oldOwner = randomUUID();
    await t.db.tenant(f.ws, (tx) => tx.insert(schema.members).values({ id: oldOwner }));
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    expect((await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id))).enqueued).toBe(5);
    const set = (
      activityId: string,
      status: 'skipped' | 'sent',
      lastError: string | null,
      attempts = 1,
      memberId = f.memberId,
    ) =>
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ status, lastError, attempts, memberId, usageBackfill: false })
          .where(
            and(
              eq(schema.sinkDeliveries.sinkId, f.sink.id),
              eq(schema.sinkDeliveries.activityId, activityId),
            ),
          ),
      );
    await set(refused, 'skipped', 'Snowflake refused the write (422)');
    await set(superseded, 'skipped', 'superseded by redact delivery 00000000');
    await set(sent, 'sent', null);
    await set(moved, 'skipped', null, 0, oldOwner);
    await set(copied, 'skipped', null, 1, oldOwner);
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id, { restart: true }));
    const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
    expect(page.enqueued).toBe(2);
    const rows = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, f.sink.id)),
    );
    const by = new Map(rows.map((r) => [r.activityId, r]));
    expect(by.get(refused)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lastError: null,
      usageBackfill: true,
    });
    const evidence = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ copied: possibleSinkCopy() })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.activityId, refused)),
    );
    expect(evidence).toEqual([{ copied: true }]);
    expect(by.get(moved)).toMatchObject({ status: 'pending', memberId: f.memberId });
    expect(by.get(copied)).toMatchObject({ status: 'skipped', attempts: 1, memberId: oldOwner });
    expect(page.deliveries).toEqual([
      { id: by.get(refused)?.id, subjectId: f.memberId, memberId: f.memberId },
      { id: by.get(moved)?.id, subjectId: f.memberId, memberId: f.memberId },
    ]);
    expect(by.get(superseded)).toMatchObject({ status: 'skipped' });
    expect(by.get(sent)).toMatchObject({ status: 'sent' });
    expect(rows).toHaveLength(5);
  });
  it('queues backfill writes while hosting is paused and resumes inline batching after', async () => {
    const f = await fixture();
    const firstActivity = await activity(f);
    await activity(f, 2);
    await pauseHosting(t);
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    const jobs = sinkJobs({ ...f.runtime, hosted: true });
    const enqueue = vi.fn(async () => randomUUID());
    const ctx: JobContext = {
      jobId: randomUUID(),
      jobName: 'sync.backfill_page',
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue,
    };
    const page = { workspaceId: f.ws, sinkId: f.sink.id, pageSize: 1 };
    await jobs.backfillPage.run(page, ctx);
    expect(f.writes()).toBe(0);
    const [row] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, f.sink.id)),
    );
    expect(row).toMatchObject({ activityId: firstActivity, status: 'pending', attempts: 0 });
    if (!row) throw new Error('Missing queued backfill delivery');
    const delivery = {
      workspaceId: f.ws,
      sinkId: f.sink.id,
      deliveryId: row.id,
      subjectId: f.memberId,
      memberId: f.memberId,
    };
    expect(enqueue).toHaveBeenCalledWith(jobs.deliver, delivery);
    expect(enqueue).toHaveBeenCalledTimes(1);
    enqueue.mockClear();
    // Another sweep must leave the unfinished walk on its saved cursor.
    await jobs.sweep.run({ workspaceId: f.ws, prune: false }, ctx);
    expect(enqueue).not.toHaveBeenCalledWith(jobs.backfillPage, expect.anything());
    enqueue.mockClear();
    await jobs.backfillPage.run(page, ctx);
    expect(enqueue).not.toHaveBeenCalled();
    for (const [capDeferrals, startAfter] of [
      [0, 60],
      [1, 120],
    ] as const) {
      await jobs.deliver.run({ ...delivery, capDeferrals }, ctx);
      expect(enqueue).toHaveBeenCalledWith(
        jobs.deliver,
        { ...delivery, capDeferrals: capDeferrals + 1 },
        { startAfter },
      );
    }
    expect(f.writes()).toBe(0);
    await setHosting(t, null);
    await jobs.deliver.run({ ...delivery, capDeferrals: 2 }, ctx);
    expect(f.writes()).toBe(1);
    enqueue.mockClear();
    await jobs.sweep.run({ workspaceId: f.ws, prune: false }, ctx);
    const resume = { workspaceId: f.ws, sinkId: f.sink.id };
    expect(enqueue).toHaveBeenCalledWith(jobs.backfillPage, resume);
    await jobs.backfillPage.run(resume, ctx);
    expect(f.writes()).toBe(2);
  });
  it.each([
    { name: 'fresh', copied: false },
    { name: 'attempted', copied: true, attempts: 1 },
    { name: 'sent', copied: true, status: 'sent' as const },
    { name: 'running BigQuery query', copied: true, lastError: 'BigQuery query is still running' },
    { name: 'refunded copy', copied: true, audit: 'sink.delivery_interrupted' },
    { name: 'reset attempt', copied: true, audit: 'sink.delivery_requeued', priorAttempts: 2 },
    {
      name: 'requeued without a copy',
      copied: false,
      audit: 'sink.delivery_requeued',
      priorAttempts: 0,
    },
  ])('keeps copy evidence two-valued for $name activity deliveries', async (evidence) => {
    const f = await fixture();
    const [queued] = await enqueue(f, await activity(f));
    if (!queued) throw new Error('Missing delivery');
    await t.db.tenant(f.ws, async (tx) => {
      await tx
        .update(schema.sinkDeliveries)
        .set({
          attempts: evidence.attempts ?? 0,
          status: evidence.status ?? 'pending',
          lastError: evidence.lastError ?? null,
        })
        .where(eq(schema.sinkDeliveries.id, queued.deliveryId));
      if (evidence.audit)
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: evidence.audit,
          subjects: { deliveryId: queued.deliveryId },
          after: { attempts: evidence.priorAttempts ?? 0 },
        });
      const [row] = await tx
        .select({ copied: possibleSinkCopy(), fresh: sql`not ${possibleSinkCopy()}` })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, queued.deliveryId));
      expect(row).toEqual({ copied: evidence.copied, fresh: !evidence.copied });
    });
  });
  it.each([null, 'a previous local refusal'])(
    'retries an activity ownership move with last_error=%s without losing its unique upsert',
    async (lastError) => {
      const f = await fixture();
      const id = await activity(f);
      const [queued] = await enqueue(f, id);
      if (!queued) throw new Error('Missing delivery');
      const other = randomUUID();
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .update(schema.sinkDeliveries)
          .set({ lastError })
          .where(eq(schema.sinkDeliveries.id, queued.deliveryId));
        const [evidence] = await tx
          .select({ copied: possibleSinkCopy() })
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, queued.deliveryId));
        expect(evidence?.copied).toBe(false);
        await tx.insert(schema.members).values({ id: other });
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId: other, attrs: { name: 'New owner' } });
      });
      let moved = false;
      // Move the identity after the first owner read but before its member lock.
      const watch = (query: object): object =>
        new Proxy(query, {
          get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            if (typeof value !== 'function') return value;
            if (key === 'then')
              return (fulfilled: (v: unknown) => unknown, rejected: (e: unknown) => unknown) =>
                Promise.resolve(target)
                  .then(async (result) => {
                    const toSQL = Reflect.get(target, 'toSQL');
                    const statement =
                      typeof toSQL === 'function'
                        ? String((Reflect.apply(toSQL, target, []) as { sql: string }).sql)
                        : '';
                    if (
                      !moved &&
                      statement.includes('from "activity_events" inner join "identities"')
                    ) {
                      moved = true;
                      await t.db.tenant(f.ws, async (tx) => {
                        await lockWorkspace(tx, 'shared', 'match.batch');
                        await tx.execute(
                          sql`select id from members where id in (${f.memberId}::uuid, ${other}::uuid) order by id for update`,
                        );
                        await tx
                          .update(schema.identities)
                          .set({ memberId: other })
                          .where(eq(schema.identities.id, f.identityId));
                      });
                    }
                    return result;
                  })
                  .then(fulfilled, rejected);
            return (...args: unknown[]) => {
              const next = Reflect.apply(value, target, args);
              return next !== null && typeof next === 'object' ? watch(next) : next;
            };
          },
        });
      const observed: TenantDb = {
        ...t.db,
        tenant: (ws, run) =>
          t.db.tenant(ws, (tx) =>
            run(
              new Proxy(tx, {
                get(target, key, receiver) {
                  if (key === 'select')
                    return (...args: unknown[]) =>
                      watch(Reflect.apply(target.select, target, args));
                  const value = Reflect.get(target, key, receiver);
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }),
            ),
          ),
      };
      expect(await deliverSink(observed, f.ws, queued.deliveryId, f.runtime)).toMatchObject({
        status: 'retry_after',
      });
      const [unclaimed] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, queued.deliveryId)),
      );
      expect(unclaimed).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
      expect(await deliverSink(t.db, f.ws, queued.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
      expect(
        (await t.pool.query('SELECT member_id FROM ocmgr_activities WHERE activity_id = $1', [id]))
          .rows[0].member_id,
      ).toBe(other);
      const [sent] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, queued.deliveryId)),
      );
      expect(sent).toMatchObject({
        status: 'sent',
        attempts: 1,
        leasedUntil: null,
        memberId: other,
      });
      expect(f.writes()).toBe(1);
    },
  );
  it('keeps written member IDs and uses the survivor for new rows after a merge', async () => {
    const f = await fixture();
    const id = await activity(f);
    const [first] = await enqueue(f, id);
    await deliverSink(t.db, f.ws, first?.deliveryId as string, f.runtime);
    const other = randomUUID();
    let survivor: string = other;
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.members).values({ id: other });
      await tx.insert(schema.memberProfiles).values({ memberId: other, attrs: { name: 'Ada' } });
      await tx.insert(schema.identities).values({
        id: randomUUID(),
        memberId: other,
        connectionId: f.connection.id,
        sourceKind: 'github',
        externalId: randomUUID(),
      });
      survivor = (await mergeMembers(tx, { memberId: other, otherMemberId: f.memberId })).memberId;
    });
    const next = await activity(f, 2);
    const [queued] = await enqueue(f, next);
    expect(queued?.memberId).toBe(survivor);
    await deliverSink(t.db, f.ws, queued?.deliveryId as string, f.runtime);
    expect(
      (await t.pool.query('SELECT member_id FROM ocmgr_activities WHERE activity_id = $1', [id]))
        .rows[0].member_id,
    ).toBe(f.memberId);
    expect(
      (await t.pool.query('SELECT member_id FROM ocmgr_activities WHERE activity_id = $1', [next]))
        .rows[0].member_id,
    ).toBe(survivor);
  });

  it('sends an unrelated activity that being switched off skipped, after a split account is erased', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    await activity(f, 2); // The holder's larger component keeps its member ID.
    const merged = await t.db.tenant(f.ws, async (tx) => {
      const other = await seedIdentity(tx, f.connection.id);
      const joined = await mergeMembers(tx, {
        memberId: f.memberId,
        otherMemberId: other.memberId,
      });
      expect(joined.memberId).toBe(f.memberId);
      return { identityId: other.id, linkId: joined.linkId as string };
    });
    const erased = await activity({ ...f, identityId: merged.identityId }, 3);
    const [write] = await enqueue(f, erased);
    if (!write) throw new Error('Missing merged activity');
    expect((await deliverSink(t.db, f.ws, write.deliveryId, f.runtime)).status).toBe('sent');
    const erasedMember = await t.db.tenant(f.ws, async (tx) => {
      await unmergeLink(tx, merged.linkId, {
        by: { type: 'user', id: 'tester' },
        reason: 'Different people',
        allowPinned: true,
      });
      const [moved] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, merged.identityId));
      if (!moved) throw new Error('Missing split account');
      expect(moved.memberId).not.toBe(f.memberId);
      return moved.memberId;
    });
    const [later] = await enqueue(f, await activity(f, 5));
    if (!later) throw new Error('Missing surviving activity');
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: false }));
    expect((await deliverSink(t.db, f.ws, later.deliveryId, f.runtime)).status).toBe('noop');
    await redactMember(t.db, f.ws, { memberId: erasedMember, reason: 'Warehouse split account' });
    const cleanup = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: erasedMember, identity_ids: [merged.identityId] },
      }),
    );
    // The merged activity was sent under the member that stays.
    expect(cleanup.length).toBeGreaterThan(0);
    for (const d of cleanup) await deliverSink(t.db, f.ws, d.deliveryId, f.runtime);
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: true }));
    expect((await deliverSink(t.db, f.ws, later.deliveryId, f.runtime)).status).toBe('sent');
  });
});
