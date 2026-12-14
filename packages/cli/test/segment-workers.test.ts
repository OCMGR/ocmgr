/**
 * `segment.sweep` → `segment.refresh`, through a real queue and a real worker
 * (ADR 0025).
 *
 * Every other path that maintains a materialised membership is a hook: a row
 * changed, and the transaction that changed it re-evaluated the people it
 * touched. These two jobs are what covers the cases where *no row changed at
 * all* —
 *
 * - a filter that says "in the last 30 days" stopping matching somebody at
 *   midnight, which nothing in the database can notice, and
 * - a request that was deferred rather than done: a definition rewritten
 *   (`updateSegment` nulls `evaluated_at`), or a hook that found more members
 *   than it would re-check inline.
 *
 * Both come down to the same claim, and it is a claim about two processes and a
 * queue rather than about a function: a segment left marked stale gets walked,
 * without anybody running a command. So this drives the real parts — pg-boss,
 * `buildWorker`'s own catalogue and cron registration, and the tenant
 * transaction the runner opens for the job — rather than calling
 * `refreshSegment` and asserting it works, which `packages/engine/test` already
 * does.
 *
 * Finding stale segments across tenants requires access `ocmgr_app` does not
 * have. `ocmgr_sweeper` reads four columns of `segments` (migration 0049),
 * then a tenant transaction per workspace reads the names. The sweep must
 * enumerate every workspace whether or not `OCMGR_WORKSPACE` is set.
 */
import { schema } from '@ocmgr/db';
import {
  createSegment,
  evaluateSegmentsFor,
  INLINE_MEMBER_LIMIT,
  ingest,
  rebuildKeys,
  recomputeProfiles,
  SEGMENT_SWEEP_BATCH,
  SEGMENT_SWEEP_QUEUE,
} from '@ocmgr/engine';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { buildWorker, createRelabelRouter } from '../src/worker.js';

const hasDb = databaseUrl() !== null;

async function until<T>(check: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the queue');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasDb)('segment.sweep → segment.refresh', () => {
  let dbx: TestDatabase;
  let ws: string;
  let segmentId: string;

  beforeAll(async () => {
    dbx = await freshDatabase();
    ws = await seedWorkspace(dbx.system);
    await dbx.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: ['ada', 'bob'].flatMap((handle) =>
          (['name', 'handle', 'company'] as const).map((field) => ({
            source: 'github' as const,
            connectionId,
            externalId: handle,
            field,
            value: field === 'company' ? (handle === 'ada' ? 'Acme Inc' : 'Beta Co') : handle,
            verified: false,
            observedAt: new Date().toISOString(),
            ingestRunId,
          })),
        ),
        activities: [],
      });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const rows = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities);
      await recomputeProfiles(
        tx,
        rows.map((r) => r.memberId),
      );
      /*
       * A filter that is relative to `now()`, which is the whole reason these
       * two jobs exist. Both people are inside the window when it is saved, so
       * the create-time walk enters both — and the membership is true at the
       * moment it is written and can stop being true with nothing to react to.
       */
      const created = await createSegment(tx, {
        name: 'Recently active',
        definition: {
          filter: { field: 'contact.last_seen', op: 'within_last', value: { days: 7 } },
        },
      });
      segmentId = created.id;
    });
  }, 180_000);

  afterAll(async () => {
    await dbx?.close();
  });

  const openMembers = () =>
    dbx.db.tenant(ws, (tx) =>
      tx
        .select({ memberId: schema.segmentMemberships.memberId })
        .from(schema.segmentMemberships)
        .where(
          and(
            eq(schema.segmentMemberships.segmentId, segmentId),
            isNull(schema.segmentMemberships.leftAt),
          ),
        ),
    );

  it('walks a segment nobody asked it to, and finds what the clock changed', async () => {
    expect(await openMembers()).toHaveLength(2);

    /*
     * The clock passing, in the only form a test can produce: one person's last
     * activity moves outside the window. Written straight to `identities`,
     * because that is what makes this the case the sweep is for — no engine
     * call, no hook, no row anybody could have reacted to, and a materialised
     * membership that is now a lie.
     */
    await dbx.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.identities)
        .set({ lastSeen: new Date(Date.now() - 90 * 86_400_000) })
        .where(eq(schema.identities.externalId, 'bob'));
      /*
       * And the hour turning, which is the other half of the same fiction: the
       * sweep deliberately skips a segment walked within the window, so a test
       * that did not age `evaluated_at` would be asserting that a freshly
       * materialised segment is walked again immediately — which it is not, and
       * should not be.
       */
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: new Date(Date.now() - 2 * 3_600_000) })
        .where(eq(schema.segments.id, segmentId));
    });
    expect(await openMembers()).toHaveLength(2);

    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      env: { ...process.env, OCMGR_WORKSPACE: ws },
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    try {
      /*
       * The cron would send this at seven minutes past the hour. A test that
       * waited for the hour would be an hour long, so it sends the same payload
       * to the same queue and waits for the same worker — the registration
       * itself is what `buildWorker` is being driven for.
       */
      await handles.worker.boss.send(SEGMENT_SWEEP_QUEUE, {});

      const rows = await until(async () => {
        const found = await openMembers();
        return found.length < 2 ? found : undefined;
      });
      // Bob left and Ada did not: the sweep enqueued a refresh and the refresh
      // ran the filter, rather than emptying a segment it could not evaluate.
      expect(rows).toHaveLength(1);

      const [segment] = await until(async () => {
        const found = await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ evaluatedAt: schema.segments.evaluatedAt })
            .from(schema.segments)
            .where(eq(schema.segments.id, segmentId)),
        );
        return found[0]?.evaluatedAt !== null ? found : undefined;
      });
      expect(segment?.evaluatedAt).not.toBeNull();
      // Count open membership rows: a stored count updated only by refresh
      // would be unreliable while `evaluated_at` is null.
      expect(await openMembers()).toHaveLength(1);

      /*
       * And the second sweep is not a second answer. `segment.refresh`
       * coalesces on the segment id and the refresh itself is idempotent, so an
       * hourly cron on a community that has not moved writes nothing — which is
       * what makes it safe to run hourly forever.
       */
      await handles.worker.boss.send(SEGMENT_SWEEP_QUEUE, {});
      await new Promise((r) => setTimeout(r, 2_000));
      expect(await openMembers()).toHaveLength(1);
      const events = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ topic: schema.outboundEvents.topic })
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'segment.member_left')),
      );
      expect(events).toHaveLength(1);
    } finally {
      await handles.worker.stop();
    }
  });

  it('includes an owed announcement in the first 200-job batch ahead of 501 stale walks', async () => {
    // This deliberately leaves queued walks behind; do not share their queue with other tests.
    const dbx = await freshDatabase();
    const workspaceId = await seedWorkspace(dbx.system);
    const owedId = await dbx.db.tenant(workspaceId, async (tx) => {
      await tx.insert(schema.segments).values(
        Array.from({ length: 501 }, (_, i) => ({
          name: `Backlog ${i}`,
          definition: { filter: { field: 'contact.company', op: 'eq', value: 'Acme' } },
          evaluatedAt: null,
        })),
      );
      const [owed] = await tx
        .insert(schema.segments)
        .values({
          name: 'Owed first',
          definition: {},
          evaluatedAt: new Date(),
          announceLeftAt: new Date(),
        })
        .returning();
      if (!owed) throw new Error('missing owed segment');
      return owed.id;
    });
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      env: { ...process.env, OCMGR_WORKSPACE: workspaceId },
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    try {
      const sweepId = await handles.worker.boss.send(SEGMENT_SWEEP_QUEUE, {});
      await until(async () => {
        const { rows } = await dbx.pool.query('select state from pgboss.job where id = $1', [
          sweepId,
        ]);
        return rows[0]?.state === 'completed' ? true : undefined;
      });
      const { rows } = await dbx.pool.query(
        "select data->>'segmentId' as id from pgboss.job where name = 'segment.refresh' and data->>'workspaceId' = $1",
        [workspaceId],
      );
      expect(rows).toHaveLength(SEGMENT_SWEEP_BATCH);
      expect(rows.map((r) => r.id)).toContain(owedId);
    } finally {
      await handles.worker.stop();
      await dbx.close();
    }
  });

  it('picks up what a hook deferred rather than doing inline', async () => {
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      env: { ...process.env, OCMGR_WORKSPACE: ws },
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    try {
      // A hook handed more members than it will re-check inline. It marks the
      // segment and returns; nothing about the ingest that triggered it waits.
      const deferred = await dbx.db.tenant(ws, (tx) =>
        evaluateSegmentsFor(
          tx,
          Array.from(
            { length: INLINE_MEMBER_LIMIT + 1 },
            (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          ),
        ),
      );
      expect(deferred.deferred).toEqual([segmentId]);

      await handles.worker.boss.send(SEGMENT_SWEEP_QUEUE, {});
      // The mark is the request, and the sweep is what finds it: `evaluated_at`
      // comes back without anybody holding a queue handle at the moment of the
      // write.
      const [row] = await until(async () => {
        const found = await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ evaluatedAt: schema.segments.evaluatedAt })
            .from(schema.segments)
            .where(eq(schema.segments.id, segmentId)),
        );
        return found[0]?.evaluatedAt !== null ? found : undefined;
      });
      expect(row?.evaluatedAt).toBeInstanceOf(Date);
      expect(await openMembers()).toHaveLength(1);
    } finally {
      await handles.worker.stop();
    }
  });

  it('walks what a served save deferred as soon as it commits, with no sweep', async () => {
    // Launch QA (2026-12-13): a save past the inline bound marked the segment
    // and nothing sent the job, so it waited for the hourly sweep. `serve`
    // hands its router's `segmentsDeferred` to every tool context; this is that
    // call, through a real queue, and no `segment.sweep` is sent.
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      env: { ...process.env, OCMGR_WORKSPACE: ws },
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    const router = createRelabelRouter({ db: dbx.db, connectionString: dbx.url });
    try {
      await dbx.db.tenant(ws, (tx) =>
        evaluateSegmentsFor(
          tx,
          Array.from(
            { length: INLINE_MEMBER_LIMIT + 1 },
            (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          ),
        ),
      );
      await router.segmentsDeferred(ws);
      expect(router.enqueued).toBe(1);
      const [row] = await until(async () => {
        const found = await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ evaluatedAt: schema.segments.evaluatedAt })
            .from(schema.segments)
            .where(eq(schema.segments.id, segmentId)),
        );
        return found[0]?.evaluatedAt !== null ? found : undefined;
      });
      expect(row?.evaluatedAt).toBeInstanceOf(Date);
    } finally {
      await router.close();
      await handles.worker.stop();
    }
  });

  it('sweeps every workspace, whichever one OCMGR_WORKSPACE names', async () => {
    /*
     * The sweep must cover all workspaces both with and without
     * `OCMGR_WORKSPACE`. A second workspace proves enumeration is not limited
     * to the configured one; its relative filters need evaluation too.
     */
    const second = await seedWorkspace(dbx.system);
    const other = await dbx.db.tenant(second, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: (['name', 'handle'] as const).map((field) => ({
          source: 'github' as const,
          connectionId,
          externalId: 'zoe',
          field,
          value: 'zoe',
          verified: false,
          observedAt: new Date().toISOString(),
          ingestRunId,
        })),
        activities: [],
      });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const rows = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities);
      await recomputeProfiles(
        tx,
        rows.map((r) => r.memberId),
      );
      const created = await createSegment(tx, {
        name: 'Recently active',
        definition: {
          filter: { field: 'contact.last_seen', op: 'within_last', value: { days: 7 } },
        },
      });
      // Marked stale by hand, exactly as a definition change or a deferred hook
      // would leave it: this is what the sweep is looking for.
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: null })
        .where(eq(schema.segments.id, created.id));
      return created.id;
    });
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.segments)
        .set({ evaluatedAt: null })
        .where(eq(schema.segments.id, segmentId)),
    );

    const env = { ...process.env, OCMGR_WORKSPACE: ws };
    const handles = buildWorker({
      db: dbx.db,
      connectionString: dbx.url,
      work: true,
      env,
      pollingIntervalSeconds: 0.5,
    });
    await handles.worker.start();
    try {
      await handles.worker.boss.send(SEGMENT_SWEEP_QUEUE, {});
      const walked = async (workspaceId: string, id: string) => {
        const [row] = await dbx.db.tenant(workspaceId, (tx) =>
          tx
            .select({ evaluatedAt: schema.segments.evaluatedAt })
            .from(schema.segments)
            .where(eq(schema.segments.id, id)),
        );
        return row?.evaluatedAt ?? undefined;
      };
      // Both, which is the assertion. The cross-tenant half is `ocmgr_sweeper`
      // and four columns of `segments` (migration 0049); everything after it is
      // an ordinary tenant transaction per workspace.
      expect(await until(() => walked(ws, segmentId))).toBeInstanceOf(Date);
      expect(await until(() => walked(second, other))).toBeInstanceOf(Date);
    } finally {
      await handles.worker.stop();
    }
  });
});
