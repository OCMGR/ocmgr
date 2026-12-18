import { randomBytes } from 'node:crypto';
import { type CommunityEvent, CrmAssertion, type ThreadFact } from '@ocmgr/core';
import {
  link,
  lockMatcher,
  lockMembers,
  lockWorkspace,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import { createWorker } from '@ocmgr/jobs';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordCrmAssertions } from '../src/crm.js';
import { processInbound, pushSourceData } from '../src/inbound.js';
import { type IngestInput, ingest } from '../src/ingest.js';
import { ingestTransaction } from '../src/ingest-transaction.js';
import { linkManualActor } from '../src/manual-activity.js';
import { recordNonPersonEvidence } from '../src/non-person-accounts.js';
import { pipelineJobs } from '../src/pipeline-jobs.js';
import { DERIVED_PROFILE_BATCH_SIZE, refreshDerivedProfiles } from '../src/profile-derived.js';
import { markDerivedDirty } from '../src/profile-dirty.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { BROKEN_FILTER_AT, refreshSegment } from '../src/segment-membership.js';
import { createSegment } from '../src/segments.js';
import { writeThreadFacts } from '../src/thread-facts.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function shared(tx: TenantTx) {
  await lockVault(tx, 'shared');
  await lockWorkspace(tx, 'shared');
}
const at = '2026-11-01T10:00:00.000Z';

it('coalesces pending derived work by workspace, without discarding its durable member set', () => {
  const job = pipelineJobs().derived;
  expect(job.queue?.policy).toBe('short');
  expect(job.sendOptions?.({ workspaceId: 'one' }).singletonKey).toBe('one');
});

describe.skipIf(databaseUrl() === null)('shared ingest derived work and source row locks', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `derived:${randomBytes(32).toString('base64')}`);
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  async function setup() {
    const ws = await seedWorkspace(h.system);
    return h.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      return { ws, connectionId, ingestRunId };
    });
  }
  function page(p: { connectionId: string; ingestRunId: string }, externalId: string): IngestInput {
    return {
      ...p,
      activities: [],
      deferDerived: true,
      fragments: [
        {
          connectionId: p.connectionId,
          ingestRunId: p.ingestRunId,
          externalId,
          source: 'generic',
          field: 'email',
          value: `${externalId}@acme.io`,
          verified: true,
          observedAt: at,
        },
      ],
    };
  }
  async function ingestProfile(tx: TenantTx, input: IngestInput) {
    const result = await ingest(tx, input);
    const ids = await tx.select({ id: schema.identities.memberId }).from(schema.identities);
    await recomputeProfiles(
      tx,
      ids.map((row) => row.id),
      { deferDerived: true },
    );
    return result;
  }
  const snapshot = (ws: string) =>
    h.db.tenant(ws, async (tx) => ({
      organisations: (
        await tx.execute(
          sql`select to_jsonb(o) - 'rebuilt_at' as value from organisations o order by key`,
        )
      ).rows,
      members: (
        await tx.execute(
          sql`select organisation_id, member_id, erasure_pending, first_seen, last_seen from organisation_members order by organisation_id, member_id`,
        )
      ).rows,
    }));

  it('pulls an already pending initial debounce forward when a productive batch continues', async () => {
    const { ws } = await setup();
    const derived = pipelineJobs().derived;
    const worker = createWorker({ db: h.db, connectionString: h.url, jobs: [], work: false });
    try {
      await worker.start();
      await worker.boss.createQueue(derived.name, derived.queue);
      const payload = { workspaceId: ws };
      const retry = await worker.enqueue(derived, payload);
      // A retry can coexist with the short queue's pending slot. Make it
      // newer so an unqualified singleton-key update would pick it instead.
      await h.pool.query(
        `update pgboss.job set state = 'retry', start_after = now() + interval '1 minute',
           created_on = now() + interval '1 second' where id = $1`,
        [retry],
      );
      const id = await worker.enqueue(derived, payload);
      const pending = async () =>
        (
          await h.pool.query(
            `select id, start_after <= now() as ready from pgboss.job
             where name = $1 and singleton_key = $2 and state = 'created'`,
            [derived.name, ws],
          )
        ).rows;
      expect(await pending()).toEqual([{ id, ready: false }]);
      await worker.enqueue(derived, payload, { startAfter: 0 });
      await worker.enqueue(derived, payload);
      expect(await pending()).toEqual([{ id, ready: true }]);
      const delayed = await h.pool.query(
        `select start_after > now() as delayed from pgboss.job where id = $1 and state = 'retry'`,
        [retry],
      );
      expect(delayed.rows).toEqual([{ delayed: true }]);
    } finally {
      await worker.stop();
    }
  });

  it('schedules productive chunks immediately, committing 25 members at a time', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) =>
      tx
        .insert(schema.members)
        .values(Array.from({ length: 26 }, () => ({ derivedDirtyAt: new Date(at) }))),
    );
    const derived = pipelineJobs().derived;
    const enqueue = vi.fn(async (..._args: unknown[]) => null);
    const ctx = {
      db: h.db,
      now: () => new Date(),
      log: vi.fn(),
      enqueue,
      jobId: 'derived',
      jobName: 'profile.derived',
    };
    await h.db.tenant(p.ws, (tx) => derived.run(tx, { workspaceId: p.ws }, ctx));
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      derived,
      { workspaceId: p.ws },
      { startAfter: 0 },
    );
    const dirty = () =>
      h.db.tenant(p.ws, (tx) =>
        tx.select().from(schema.members).where(isNotNull(schema.members.derivedDirtyAt)),
      );
    expect(await dirty()).toHaveLength(1);
    await h.db.tenant(p.ws, (tx) => derived.run(tx, { workspaceId: p.ws }, ctx));
    expect(await dirty()).toHaveLength(0);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('drains overdue work beside existing and new shared-fence holders', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, page(p, 'ada'));
      await tx.update(schema.members).set({ derivedDirtyAt: new Date('2026-01-01') });
    });
    const held = gate();
    const release = gate();
    const derivedHeld = gate();
    const releaseDerived = gate();
    const ingesting = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      held.release();
      await release.promise;
    });
    let deriving: Promise<unknown> | undefined;
    try {
      await Promise.race([held.promise, ingesting]);
      deriving = h.db.tenant(p.ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        const result = await refreshDerivedProfiles(tx);
        expect(result).toEqual({ processed: 1, remaining: false });
        derivedHeld.release();
        await releaseDerived.promise;
      });
      await Promise.race([derivedHeld.promise, deriving]);
      expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
        processed: 0,
        remaining: true,
        busy: true,
      });
      // The derived transaction is still open; a new ingest also gets in.
      await h.db.tenant(p.ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        await shared(tx);
      });
    } finally {
      release.release();
      releaseDerived.release();
      await Promise.all([ingesting, deriving]);
    }
  });

  it('skips a locked dirty member, processes its peers, and picks it up later', async () => {
    const p = await setup();
    const members = await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, {
        ...page(p, 'ada'),
        fragments: ['ada', 'bo'].flatMap((id) => page(p, id).fragments),
      });
      await tx.update(schema.members).set({ derivedDirtyAt: new Date('2026-01-01') });
      return tx.select().from(schema.members).orderBy(schema.members.id);
    });
    const hot = members[0];
    if (!hot) throw new Error('missing member');
    const held = gate();
    const release = gate();
    const writer = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await lockMembers(tx, [hot.id]);
      held.release();
      await release.promise;
    });
    try {
      await Promise.race([held.promise, writer]);
      expect(
        await h.db.tenant(p.ws, async (tx) => {
          await tx.execute(sql`set local lock_timeout = '200ms'`);
          return refreshDerivedProfiles(tx);
        }),
      ).toEqual({ processed: 1, remaining: true });
      const dirty = await h.db.tenant(p.ws, (tx) =>
        tx.select().from(schema.members).where(isNotNull(schema.members.derivedDirtyAt)),
      );
      expect(dirty.map((row) => row.id)).toEqual([hot.id]);
      expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
        processed: 0,
        remaining: true,
        busy: true,
      });
    } finally {
      release.release();
      await writer;
    }
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 1,
      remaining: false,
    });
    const before = await snapshot(p.ws);
    expect(before.members).toHaveLength(2);
    await h.db.tenant(p.ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(await snapshot(p.ws)).toEqual(before);
  });

  it.each(['update', 'no key update'] as const)(
    'finds work beyond a full page held FOR %s',
    async (mode) => {
      const p = await setup();
      const newer = await h.db.tenant(p.ws, async (tx) => {
        await tx.insert(schema.members).values(
          Array.from({ length: DERIVED_PROFILE_BATCH_SIZE }, () => ({
            derivedDirtyAt: new Date(at),
          })),
        );
        const [row] = await tx
          .insert(schema.members)
          .values({ derivedDirtyAt: new Date() })
          .returning();
        if (!row) throw new Error('Missing dirty member');
        return row.id;
      });
      await h.db.tenant(p.ws, async (holder) => {
        await holder.execute(sql`select id from members where id <> ${newer} for ${sql.raw(mode)}`);
        expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
          processed: 1,
          remaining: true,
        });
        const [row] = await holder
          .select()
          .from(schema.members)
          .where(eq(schema.members.id, newer));
        expect(row?.derivedDirtyAt).toBeNull();
      });
    },
  );

  it('runs beside an ingest lock and leaves that member dirty', async () => {
    const p = await setup();
    const id = await h.db.tenant(p.ws, async (tx) => {
      const [row] = await tx
        .insert(schema.members)
        .values({ derivedDirtyAt: new Date(at) })
        .returning();
      if (!row) throw new Error('Missing dirty member');
      return row.id;
    });
    // An ingest writer already holds this row when discovery begins.
    await h.db.tenant(p.ws, async (holder) => {
      await holder.execute(sql`select id from members where id = ${id} for no key update`);
      await h.db.tenant(p.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '2s'`);
        expect(await refreshDerivedProfiles(tx)).toEqual({
          processed: 0,
          remaining: true,
          busy: true,
        });
      });
      const [row] = await holder.select().from(schema.members).where(eq(schema.members.id, id));
      expect(row?.derivedDirtyAt).toBeInstanceOf(Date);
    });
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 1,
      remaining: false,
    });
  });

  it('keeps a member dirty when it changed after the claim', async () => {
    const p = await setup();
    const id = await h.db.tenant(p.ws, async (tx) => {
      const [row] = await tx
        .insert(schema.members)
        .values({ derivedDirtyAt: new Date(at) })
        .returning();
      if (!row) throw new Error('Missing dirty member');
      return row.id;
    });
    // A mark committed between the claim and the clear keeps derived_dirty_at
    // (coalesce), so only the row version tells the clear it is stale.
    await h.db.tenant(p.ws, async (tx) => {
      const execute = tx.execute.bind(tx);
      let marked = false;
      tx.execute = (async (query: Parameters<typeof execute>[0]) => {
        if (!marked) {
          const text = new PgDialect().sqlToQuery(
            typeof query === 'string' ? sql.raw(query) : query.getSQL(),
          ).sql;
          if (text.includes('derived_dirty_at = null')) {
            marked = true;
            await h.superuser.query(
              'update members set derived_dirty_at = coalesce(derived_dirty_at, clock_timestamp()) where id = $1',
              [id],
            );
          }
        }
        return execute(query);
      }) as typeof tx.execute;
      try {
        expect(await refreshDerivedProfiles(tx)).toEqual({
          processed: 0,
          remaining: true,
          busy: true,
        });
      } finally {
        tx.execute = execute;
      }
      expect(marked).toBe(true);
    });
    const [row] = await h.db.tenant(p.ws, (tx) =>
      tx.select().from(schema.members).where(eq(schema.members.id, id)),
    );
    expect(row?.derivedDirtyAt).toBeInstanceOf(Date);
  });

  it('two shared ingests for coworkers converge to an exclusive full rebuild', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) =>
      createSegment(tx, {
        name: 'Coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      }),
    );
    await Promise.all(
      ['ada', 'bo'].map((id) =>
        h.db.tenant(p.ws, async (tx) => {
          await shared(tx);
          // Only this delivery's member is locked and recomputed.
          const result = await ingest(tx, page(p, id));
          const rows = await tx
            .select({ id: schema.identities.memberId })
            .from(schema.identities)
            .where(
              eq(
                schema.identities.id,
                result.touchedIdentityIds[0] ?? '00000000-0000-0000-0000-000000000000',
              ),
            );
          await recomputeProfiles(
            tx,
            rows.map((row) => row.id),
            { deferDerived: true },
          );
        }),
      ),
    );
    expect(await h.db.tenant(p.ws, (tx) => tx.select().from(schema.organisations))).toHaveLength(0);
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 2,
      remaining: false,
    });
    const open = await h.db.tenant(p.ws, (tx) =>
      tx.execute(sql`select member_id from segment_memberships where left_at is null`),
    );
    expect(open.rows).toHaveLength(2);
    const before = await snapshot(p.ws);
    expect(before.organisations).toHaveLength(1);
    expect(before.members).toHaveLength(2);
    await h.db.tenant(p.ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(await snapshot(p.ws)).toEqual(before);
    expect(
      await h.db.tenant(p.ws, (tx) =>
        tx.select().from(schema.members).where(isNotNull(schema.members.derivedDirtyAt)),
      ),
    ).toHaveLength(0);
  });

  it('defers unlocked coworkers to the segment sweep without losing their transition', async () => {
    const p = await setup();
    const segment = await h.db.tenant(p.ws, (tx) =>
      createSegment(tx, {
        name: 'Coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      }),
    );
    for (const id of ['ada', 'bo']) {
      await h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        const result = await ingest(tx, page(p, id));
        const identities = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.id, result.touchedIdentityIds[0] ?? ''));
        await recomputeProfiles(
          tx,
          identities.map((row) => row.memberId),
          { deferDerived: true },
        );
      });
      expect((await h.db.tenant(p.ws, refreshDerivedProfiles)).remaining).toBe(false);
    }
    const before = await h.db.tenant(p.ws, async (tx) => ({
      segments: await tx.select().from(schema.segments),
      open: (await tx.execute(sql`select member_id from segment_memberships where left_at is null`))
        .rows,
    }));
    expect(before.segments[0]?.evaluatedAt).toBeNull();
    expect(before.open).toHaveLength(1); // Bo was locked; Ada was handed to refresh.
    await h.db.tenant(p.ws, (tx) => refreshSegment(tx, segment.id));
    await h.db.tenant(p.ws, (tx) => refreshSegment(tx, segment.id));
    const after = await h.db.tenant(p.ws, (tx) =>
      tx.execute(sql`select member_id from segment_memberships where left_at is null`),
    );
    expect(after.rows).toHaveLength(2);
    expect(new Set(after.rows.map((row) => row.member_id)).size).toBe(2);
  });

  it.each([
    ['00000000-0000-0000-0000-000000000000', true],
    ['ffffffff-ffff-ffff-ffff-ffffffffffff', false],
  ] as const)(
    'preserves only pages before the earliest affected coworker (%s)',
    async (cursor, preserve) => {
      const p = await setup();
      const segment = await h.db.tenant(p.ws, (tx) =>
        createSegment(tx, {
          name: 'Coworkers',
          definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
        }),
      );
      await h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        await ingestProfile(tx, page(p, 'ada'));
        await ingestProfile(tx, page(p, 'bo'));
      });
      await h.db.tenant(p.ws, refreshDerivedProfiles);
      const queued = new Date(at);
      await h.db.tenant(p.ws, async (tx) => {
        const [one] = await tx.select().from(schema.members).limit(1);
        if (!one) throw new Error('Missing member');
        await tx
          .update(schema.members)
          .set({ derivedDirtyAt: queued })
          .where(eq(schema.members.id, one.id));
        await tx
          .update(schema.segments)
          .set({
            evaluatedAt: null,
            refreshCursor: cursor,
            refreshPagesDone: 2,
            refreshQueuedAt: queued,
          })
          .where(eq(schema.segments.id, segment.id));
      });
      expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
        processed: 1,
        remaining: false,
      });
      const [row] = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.segments));
      expect(row).toMatchObject({
        refreshCursor: preserve ? cursor : null,
        refreshPagesDone: preserve ? 2 : 0,
        refreshQueuedAt: queued,
      });
    },
  );

  it('marks a newly broken filter on a derived pass and releases healthy filters for refresh', async () => {
    const p = await setup();
    const [healthy, broken] = await h.db.tenant(p.ws, async (tx) => {
      const segment = await createSegment(tx, {
        name: 'Coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 1 } },
      });
      return [segment, await createSegment(tx, { name: 'Legacy', definition: {} })] as const;
    });
    await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, page(p, 'ada'));
    });
    await h.db.tenant(p.ws, (tx) =>
      tx
        .update(schema.segments)
        .set({
          definition: { filter: { field: 'contact.custom.gone', op: 'is', value: 'x' } },
        })
        .where(eq(schema.segments.id, broken.id)),
    );
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 1,
      remaining: false,
    });
    const rows = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.segments));
    expect(rows.find((s) => s.id === broken.id)?.evaluatedAt).toEqual(BROKEN_FILTER_AT);
    expect(rows.find((s) => s.id === healthy.id)?.refreshQueuedAt).toBeInstanceOf(Date);
  });

  it('resolves a merge since ingest and drops an erased member from dirty work', async () => {
    const p = await setup();
    const accounts = await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, {
        ...page(p, 'ada'),
        fragments: ['ada', 'bo', 'erased'].flatMap((id) => page(p, id).fragments),
      });
      return tx.select().from(schema.identities).orderBy(schema.identities.externalId);
    });
    const [a, b, erased] = accounts;
    if (!a || !b || !erased) throw new Error('missing fixture identities');
    await h.db.tenant(p.ws, (tx) =>
      link(tx, a.id, b.id, { confidence: 1, method: 'manual', createdBy: { type: 'system' } }),
    );
    await redactMember(h.db, p.ws, {
      memberId: erased.memberId,
      reason: 'derived work erasure test',
    });
    // Erasure cleanup may recompute inline; retain a pending marker as a queued
    // pre-erasure delivery would, without restoring any personal data.
    await h.db.tenant(p.ws, (tx) => markDerivedDirty(tx, [erased.memberId]));
    await h.db.tenant(p.ws, refreshDerivedProfiles);
    const state = await h.db.tenant(p.ws, async (tx) => ({
      memberships: await tx.select().from(schema.organisationMembers),
      live: await tx.select().from(schema.identities).where(eq(schema.identities.id, a.id)),
      dirty: await tx.select().from(schema.members).where(isNotNull(schema.members.derivedDirtyAt)),
    }));
    expect(state.memberships.map((row) => row.memberId)).toEqual([state.live[0]?.memberId]);
    expect(state.dirty).toHaveLength(0);
  });

  it('follows a merge committed just before claiming the dirty member and derives its survivor once', async () => {
    const p = await setup();
    const [a, b] = await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, {
        ...page(p, 'ada'),
        fragments: ['ada', 'bo'].flatMap((id) => page(p, id).fragments),
      });
      return tx.select().from(schema.identities).orderBy(schema.identities.externalId);
    });
    if (!a || !b) throw new Error('missing identities');
    await h.db.tenant(p.ws, refreshDerivedProfiles);
    // Ada is deterministically the survivor; only Bo is dirty at discovery.
    await h.superuser.query('update members set created_at = $1 where id = $2', [
      new Date('2020-01-01'),
      a.memberId,
    ]);
    await h.db.tenant(p.ws, (tx) => markDerivedDirty(tx, [b.memberId]));
    const discovered = gate();
    const merged = gate();
    const deriving = h.db.tenant(p.ws, (tx) => {
      const paused = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'select') return Reflect.get(target, key, receiver);
          return (...args: Parameters<typeof tx.select>) => {
            const query = target.select(...args);
            // Drizzle's builder mutates/returns itself through from/where/orderBy.
            const from = query.from.bind(query);
            query.from = ((...fromArgs: Parameters<typeof from>) => {
              const builder = from(...fromArgs);
              const lock = builder.for.bind(builder);
              builder.for = ((...lockArgs: Parameters<typeof lock>) => {
                if (lockArgs[0] !== 'key share') return lock(...lockArgs);
                return (async () => {
                  discovered.release();
                  await merged.promise;
                  return lock(...lockArgs);
                })() as unknown as ReturnType<typeof lock>;
              }) as typeof builder.for;
              return builder;
            }) as typeof query.from;
            return query;
          };
        },
      });
      return refreshDerivedProfiles(paused);
    });
    try {
      await Promise.race([discovered.promise, deriving]);
      await h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        await lockMatcher(tx);
        await lockMembers(tx, [a.memberId, b.memberId], 'update');
        await link(tx, a.id, b.id, {
          confidence: 1,
          method: 'deterministic:email',
          createdBy: { type: 'system' },
          memberRowsLocked: true,
        });
      });
    } finally {
      merged.release();
      await deriving;
    }
    expect(await deriving).toEqual({ processed: 1, remaining: false });
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 0,
      remaining: false,
    });
    const state = await snapshot(p.ws);
    expect(state.members).toHaveLength(1);
    expect(state.members[0]).toMatchObject({ member_id: a.memberId });
    await h.db.tenant(p.ws, refreshDerivedProfiles);
    expect(await snapshot(p.ws)).toEqual(state);
    await h.db.tenant(p.ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(await snapshot(p.ws)).toEqual(state);
  });

  it('rebuilds a merged profile beside ingest, and steps aside while its member row is held', async () => {
    const p = await setup();
    const [a, b] = await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, {
        ...page(p, 'ada'),
        fragments: ['ada', 'bo'].flatMap((id) => page(p, id).fragments),
      });
      return tx.select().from(schema.identities).orderBy(schema.identities.externalId);
    });
    if (!a || !b) throw new Error('missing fixture identities');
    await h.db.tenant(p.ws, (tx) =>
      link(tx, a.id, b.id, { confidence: 1, method: 'manual', createdBy: { type: 'system' } }),
    );
    const [live] = await h.db.tenant(p.ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.id, a.id)),
    );
    if (!live) throw new Error('missing merged member');
    const state = () =>
      h.db.tenant(p.ws, async (tx) => {
        const [profile] = await tx
          .select({ version: schema.memberProfiles.version, attrs: schema.memberProfiles.attrs })
          .from(schema.memberProfiles)
          .where(eq(schema.memberProfiles.memberId, live.memberId));
        const [member] = await tx
          .select({ dirty: schema.members.derivedDirtyAt })
          .from(schema.members)
          .where(eq(schema.members.id, live.memberId));
        return { version: profile?.version ?? 0, attrs: profile?.attrs, dirty: member?.dirty };
      });
    await h.db.tenant(p.ws, (tx) => tx.update(schema.members).set({ derivedDirtyAt: null }));
    const before = await state();
    const { recompute, derived } = pipelineJobs();
    const enqueue = vi.fn(async () => 'job');
    const ctx = {
      now: () => new Date(),
      enqueue,
      log: () => {},
      db: h.db,
    } as unknown as Parameters<typeof recompute.run>[2];
    const payload = { workspaceId: p.ws, memberIds: [live.memberId] };
    const run = (data: typeof payload & { deferredSince?: string } = payload) =>
      h.db.tenant(p.ws, async (tx) => {
        // Anything this job waits for, it must not wait for long here.
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await recompute.run(tx, data, ctx);
      });

    // A delivery holds the shared fence: the rebuild commits beside it.
    const ingesting = gate();
    let held = false;
    const delivery = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      held = true;
      await ingesting.promise;
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      await run();
    } finally {
      ingesting.release();
      await delivery;
    }
    const rebuilt = await state();
    expect(rebuilt.version).toBe(before.version + 1);
    expect(JSON.stringify(rebuilt.attrs)).toContain('bo@acme.io');
    expect(rebuilt.dirty).toBeInstanceOf(Date);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(derived, { workspaceId: p.ws });

    // Another writer holds the member row: nothing is written, and the job
    // comes back with its first deferral recorded.
    enqueue.mockClear();
    const rowHeld = gate();
    let locked = false;
    const writer = h.db.tenant(p.ws, async (tx) => {
      await tx.execute(sql`select id from members where id = ${live.memberId}::uuid for update`);
      locked = true;
      await rowHeld.promise;
    });
    let waiting: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(locked).toBe(true));
      await run();
      expect((await state()).version).toBe(rebuilt.version);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(
        recompute,
        { ...payload, deferredSince: expect.any(String) },
        { startAfter: expect.any(Number) },
      );
      // After a minute of deferral it waits for the row instead. The date is
      // older than that bound whenever the test runs (no wall-clock read).
      enqueue.mockClear();
      waiting = h.db.tenant(p.ws, (tx) =>
        recompute.run(tx, { ...payload, deferredSince: '2026-01-01T00:00:00.000Z' }, ctx),
      );
      await vi.waitFor(
        async () => {
          const waits = await h.superuser.query(
            "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%from \"members\"%'",
          );
          expect(waits.rowCount).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
      expect((await state()).version).toBe(rebuilt.version);
    } finally {
      rowHeld.release();
      await Promise.allSettled([writer, ...(waiting ? [waiting] : [])]);
    }
    await waiting;
    // An unchanged record is not rewritten; the derived send says it ran.
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(derived, { workspaceId: p.ws });
  });

  it('keeps deferred work through scoped and historical rebuilds', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingestProfile(tx, page(p, 'ada'));
    });
    await h.db.tenant(p.ws, async (tx) => {
      const [member] = await tx.select().from(schema.members);
      if (!member) throw new Error('missing fixture member');
      await recomputeProfiles(tx, [member.id]);
      await recomputeProfiles(tx, 'all', { historical: true });
    });
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 1,
      remaining: false,
    });
  });

  it('limits each shared derived run and full rebuild clears outstanding flags', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await tx.insert(schema.members).values(
        Array.from({ length: DERIVED_PROFILE_BATCH_SIZE + 1 }, () => ({
          derivedDirtyAt: new Date(),
        })),
      );
    });
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: DERIVED_PROFILE_BATCH_SIZE,
      remaining: true,
    });
    await h.db.tenant(p.ws, (tx) => recomputeProfiles(tx, 'all'));
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 0,
      remaining: false,
    });
  });

  it('commits 25-member chunks and recovers a rolled-back chunk without losing dirty work', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) =>
      tx
        .insert(schema.members)
        .values(Array.from({ length: 51 }, () => ({ derivedDirtyAt: new Date() }))),
    );
    const dirtyCount = () =>
      h.db.tenant(
        p.ws,
        async (tx) =>
          (
            await tx
              .select({ id: schema.members.id })
              .from(schema.members)
              .where(isNotNull(schema.members.derivedDirtyAt))
          ).length,
      );
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 25,
      remaining: true,
    });
    expect(await dirtyCount()).toBe(26);
    // The prior chunk is durable, while this chunk's flags and writes roll back together.
    await expect(
      h.db.tenant(p.ws, async (tx) => {
        expect(await refreshDerivedProfiles(tx)).toEqual({ processed: 25, remaining: true });
        throw new Error('lost attempt');
      }),
    ).rejects.toThrow('lost attempt');
    expect(await dirtyCount()).toBe(26);
    // An exclusive writer can acquire between chunks: the prior transaction released its fence.
    await h.db.tenant(p.ws, async (tx) => {
      await tx.execute(sql`set local lock_timeout = '1s'`);
      await lockWorkspace(tx, 'exclusive');
    });
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 25,
      remaining: true,
    });
    expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
      processed: 1,
      remaining: false,
    });
  });

  it('overdue catch-up keeps the same batch bound across transactions', async () => {
    const p = await setup();
    // Older than the staleness bound whenever the test runs (no wall-clock read).
    const stale = new Date('2026-01-01T00:00:00Z');
    await h.db.tenant(p.ws, async (tx) => {
      await tx
        .insert(schema.members)
        .values(
          Array.from({ length: DERIVED_PROFILE_BATCH_SIZE * 3 }, () => ({ derivedDirtyAt: stale })),
        );
    });
    for (let batch = 0; batch < 3; batch++)
      expect(await h.db.tenant(p.ws, refreshDerivedProfiles)).toEqual({
        processed: DERIVED_PROFILE_BATCH_SIZE,
        remaining: batch < 2,
      });
  });

  /** Hold after the first write; the second holds shared too and waits on a row. */
  async function race(
    ws: string,
    firstWrite: (tx: TenantTx) => Promise<unknown>,
    secondWrite: (tx: TenantTx) => Promise<unknown>,
  ) {
    const held = gate(),
      release = gate();
    let pid = 0;
    const first = h.db.tenant(ws, async (tx) => {
      await shared(tx);
      await firstWrite(tx);
      held.release();
      await release.promise;
    });
    let second: Promise<unknown> | undefined;
    try {
      await Promise.race([held.promise, first]);
      second = h.db.tenant(ws, async (tx) => {
        await shared(tx);
        pid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        await secondWrite(tx);
      });
      await vi.waitFor(
        async () => {
          expect(pid).not.toBe(0);
          const waiting = await h.superuser.query(
            'select locktype from pg_locks where pid=$1 and not granted',
            [pid],
          );
          expect(waiting.rows.length).toBeGreaterThan(0);
          expect(waiting.rows.some((row) => row.locktype === 'advisory')).toBe(false);
        },
        { timeout: 5000, interval: 20 },
      );
    } finally {
      release.release();
      await Promise.all([first, second]);
    }
  }

  it('serializes partial event metadata and cancellation without losing either', async () => {
    const p = await setup();
    const event: CommunityEvent = {
      externalId: 'event',
      threadRef: 'event',
      title: 'Latest title',
      startsAt: at,
      endsAt: null,
      timezone: null,
      venue: 'online',
      platform: null,
      url: null,
      status: 'scheduled',
    };
    const write = (value: CommunityEvent) => (tx: TenantTx) =>
      ingest(tx, { ...p, fragments: [], activities: [], events: [value], deferDerived: true });
    await race(
      p.ws,
      write(event),
      write({ ...event, title: 'Stale fallback', status: 'cancelled', metadataCurrent: false }),
    );
    const rows = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.communityEvents));
    expect(rows[0]).toMatchObject({ title: 'Latest title', status: 'cancelled' });
  });

  it('serializes thread facts and preserves the first answer and known root', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) => seedIdentity(tx, p.connectionId, { externalId: 'root' }));
    const fact: ThreadFact = {
      threadRef: 'thread',
      title: 'First',
      url: null,
      answeredAt: at,
      answerCount: 1,
      origin: 'site',
      postedAt: at,
      rootExternalId: 'root',
      source: 'tightknit',
    };
    await race(
      p.ws,
      (tx) => writeThreadFacts(tx, p.connectionId, [fact]),
      (tx) =>
        writeThreadFacts(tx, p.connectionId, [
          {
            ...fact,
            title: 'Second',
            answerCount: 2,
            answeredAt: '2026-11-02T10:00:00Z',
            rootExternalId: null,
          },
        ]),
    );
    const rows = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.threadFacts));
    expect(rows[0]).toMatchObject({
      title: 'Second',
      answerCount: 2,
      rootExternalId: 'root',
      answeredAt: new Date(at),
    });
  });

  it('serializes bot evidence and reversal while retaining human classification decisions', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await tx.insert(schema.nonPersonAccounts).values({
        connectionId: p.connectionId,
        externalId: 'bot',
        evidence: 'bot',
        evidenceAt: new Date(at),
        classifiedAt: new Date(at),
        clearedAt: new Date(at),
        clearedBy: 'person',
      });
    });
    await race(
      p.ws,
      (tx) =>
        recordNonPersonEvidence(
          tx,
          p.connectionId,
          { bots: ['bot'], people: [], observedAt: at },
          { deferDerived: true },
        ),
      (tx) =>
        recordNonPersonEvidence(
          tx,
          p.connectionId,
          { bots: [], people: ['bot', 'always-human'], observedAt: at },
          { deferDerived: true },
        ),
    );
    const rows = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.nonPersonAccounts));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      evidence: 'person',
      clearedBy: 'person',
      clearedAt: new Date(at),
    });
  });

  it('serializes CRM company snapshots before checking their source revision', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot' } })
        .where(eq(schema.connections.id, p.connectionId)),
    );
    const current = CrmAssertion.parse({
      source: 'hubspot',
      objectType: 'company',
      externalId: '9',
      sourceUpdatedAt: '2026-11-02T10:00:00Z',
      fetchedAt: '2026-11-03T10:00:00Z',
      properties: { employees: '50' },
      propertySources: {},
      companyIds: [],
    });
    await race(
      p.ws,
      (tx) => recordCrmAssertions(tx, p.connectionId, [current]),
      (tx) =>
        recordCrmAssertions(tx, p.connectionId, [
          {
            ...current,
            sourceUpdatedAt: at,
            fetchedAt: '2026-11-04T10:00:00Z',
            properties: { employees: '20' },
          },
        ]),
    );
    const rows = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.crmAssertions));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data?.properties).toEqual({ employees: '50' });
  });

  it('reuses one manual carrier under concurrent shared writers', async () => {
    const p = await setup();
    const seeded = await h.db.tenant(p.ws, async (tx) => {
      const identity = await seedIdentity(tx, p.connectionId);
      const manual = await seedConnection(tx, 'generic');
      return { memberId: identity.memberId, manual };
    });
    const payload = {
      member_id: seeded.memberId,
      id: 'manual-event',
      title: 'Contributed',
      type: 'contribution',
      occurred_at: at,
    };
    await race(
      p.ws,
      (tx) => linkManualActor(tx, payload, seeded.manual),
      (tx) => linkManualActor(tx, payload, seeded.manual),
    );
    const carriers = await h.db.tenant(p.ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, seeded.manual)),
    );
    expect(carriers).toHaveLength(1);
    expect(carriers[0]?.memberId).toBe(seeded.memberId);
  });

  it('retries new label definitions exclusive and retains deferred derived work', async () => {
    const p = await setup();
    const modes: string[] = [];
    await ingestTransaction(h.db, p.ws, async (tx, mode) => {
      modes.push(mode);
      await lockVault(tx, 'shared');
      await lockWorkspace(tx, mode);
      await ingestProfile(tx, {
        ...page(p, 'ada'),
        labels: [
          { kind: 'tag', externalId: 'ada', key: 'champion' },
          { kind: 'segment', externalId: 'ada', key: 'Imported' },
          { kind: 'custom', externalId: 'ada', key: 'plan', value: 'pro', valueType: 'string' },
        ],
      });
      expect(await tx.select().from(schema.memberTags)).toHaveLength(1);
      expect(await tx.select().from(schema.memberCustomValues)).toHaveLength(1);
      expect(await tx.select().from(schema.segmentMembers)).toHaveLength(1);
    });
    expect(modes).toEqual(['shared', 'exclusive']);
    expect((await h.db.tenant(p.ws, refreshDerivedProfiles)).remaining).toBe(false);
  });

  it('retries a page that must defer a segment refresh without duplicating its writes', async () => {
    const p = await setup();
    const receipt = await h.db.tenant(p.ws, async (tx) => {
      const segment = await createSegment(tx, {
        name: 'Coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      await tx
        .update(schema.segments)
        .set({ announceLeftAt: new Date(at) })
        .where(eq(schema.segments.id, segment.id));
      return pushSourceData(tx, {
        id: p.connectionId,
        payload: { users: [{ id: 'ada', email: 'ada@acme.io' }] },
      });
    });
    await processInbound(h.db, p.ws, receipt.inbound_event_id);
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
      expect(await tx.select().from(schema.members)).toHaveLength(1);
      const [segment] = await tx.select().from(schema.segments);
      expect(segment?.evaluatedAt).toBeNull();
      expect(segment?.refreshQueuedAt).toBeInstanceOf(Date);
      const [delivery] = await tx.select().from(schema.inboundEvents);
      expect(delivery?.status).toBe('processed');
    });
  });

  it('two unrelated inbound commits both insert identities under a shared fence with a live segment', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await createSegment(tx, {
        name: 'Coworkers',
        definition: { filter: { field: 'organisation.member_count', op: 'gte', value: 2 } },
      });
      await tx
        .update(schema.connections)
        .set({ lastEventAt: new Date(at) })
        .where(eq(schema.connections.id, p.connectionId));
    });
    const receipts = await Promise.all(
      ['ada', 'bo'].map((id) =>
        h.db.tenant(p.ws, (tx) =>
          pushSourceData(tx, {
            id: p.connectionId,
            payload: {
              users: [{ id, email: `${id}@acme.io` }],
              activities: [{ id: `joined:${id}`, userId: id, type: 'joined', occurredAt: at }],
            },
          }),
        ),
      ),
    );
    const release = gate(),
      entered = gate();
    let holders = 0;
    const observed: TenantDb = {
      ...h.db,
      tenant: (ws, run) =>
        h.db.tenant(ws, async (tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = (async (...args: Parameters<typeof execute>) => {
            const result = await execute(...args);
            const query = args[0];
            const text = new PgDialect().sqlToQuery(
              typeof query === 'string' ? sql.raw(query) : query.getSQL(),
            ).sql;
            if (text.includes('insert into identities (connection_id')) {
              const locks = await execute<{ mode: string }>(
                sql`select mode from pg_locks where pid = pg_backend_pid() and locktype = 'advisory' and classid = 20260906 and granted`,
              );
              expect(locks.rows.map((row) => row.mode)).toEqual(['ShareLock']);
              holders++;
              if (holders === 2) entered.release();
              await release.promise;
            }
            return result;
          }) as typeof tx.execute;
          return run(tx);
        }),
    };
    const work = receipts.map((row) => processInbound(observed, p.ws, row.inbound_event_id));
    try {
      await vi.waitFor(() => expect(holders).toBe(2), { timeout: 5000, interval: 20 });
      await entered.promise;
    } finally {
      release.release();
      await Promise.all(work);
    }
  });
});
