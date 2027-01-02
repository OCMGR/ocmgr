/**
 * The cross-tenant half of `segment.sweep`, against a real database
 * (ADR 0025, migration 0049).
 *
 * `segmentRuntime` is two reads and the seam between them is the whole design:
 * `ocmgr_sweeper` may see four columns of `segments` across every workspace and
 * never `definition`, so it can answer *which workspaces* have a segment nobody
 * has walked this hour and nothing finer. Which of that workspace's segments
 * are actually due — the `definition <> '{}'` half — is `staleSegments` inside
 * an ordinary tenant transaction.
 *
 * That split has one consequence worth a test of its own: **the wide read
 * cannot tell a segment that is due from one that never will be.** An
 * explicit-only segment has no filter, so `staleSegments` never returns it and
 * nothing ever re-stamps its `evaluated_at` — while to the sweeper it looks
 * exactly like a segment nobody has walked in an hour, for ever. A window of
 * workspaces ordered by id, filled with workspaces like that, is a sweep that
 * runs to completion each hour and enqueues nothing for anybody behind them:
 * which the enumeration must prevent by paging past those workspaces.
 */
import { schema } from '@ocmgr/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createSegment,
  refreshSegment,
  segmentRuntime,
  settleFilterlessSegments,
  singleWorkspaceSegmentRuntime,
  staleSegments,
  workspacesWithStaleSegments,
} from '../src/index.js';

import { DEFERRED_FILTER_AT, prioritizedSegmentWorkspaces } from '../src/segment-membership.js';

import { schedulerClock } from './scheduler-clock.js';

const RECENT = {
  filter: { field: 'contact.last_seen', op: 'within_last', value: { days: 7 } },
} as const;

describe.skipIf(databaseUrl() === null)('the sweep across workspaces', () => {
  /** The runtime's enumeration, which a process with no `OCMGR_WORKSPACE` uses. */
  const stale = async (limit: number) => {
    const runtime = segmentRuntime(t.db);
    if (runtime.stale === undefined) throw new Error('the wide runtime has no stale()');
    return runtime.stale(limit);
  };

  let t: TestDatabase;
  /** Every workspace, sorted the way Postgres sorts them: by id. */
  let workspaces: string[];
  /** The one segment in the whole database that is actually due. */
  let due: { workspaceId: string; segmentId: string };

  beforeAll(async () => {
    t = await freshDatabase();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(await seedWorkspace(t.system));
    workspaces = [...ids].sort();
    const last = workspaces[workspaces.length - 1] as string;

    for (const workspaceId of workspaces) {
      await t.db.tenant(workspaceId, async (tx) => {
        // A segment somebody adds people to by hand. `createSegment` stamps it,
        // and then nothing ever stamps it again: `staleSegments` skips a `{}`
        // definition on purpose, so an hour later it is stale for ever.
        await createSegment(tx, { name: 'By hand' });
        await tx.execute(
          sql`update ${schema.segments} set evaluated_at = now() - interval '2 hours'`,
        );
      });
    }
    const segment = await t.db.tenant(last, async (tx) => {
      const created = await createSegment(tx, { name: 'Recently active', definition: RECENT });
      // Marked stale by hand, exactly as a definition change or a deferred hook
      // would leave it. This is what the sweep is looking for.
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: null })
        .where(eq(schema.segments.id, created.id));
      return created.id;
    });
    due = { workspaceId: last, segmentId: segment };
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  it('finds every workspace with a segment nobody has walked', async () => {
    const found = await t.db.sweeper((tx) => workspacesWithStaleSegments(tx, {}));
    expect([...found].sort()).toEqual(workspaces);
  });

  it('pages past workspaces it has already asked about', async () => {
    const first = await t.db.sweeper((tx) => workspacesWithStaleSegments(tx, { limit: 2 }));
    expect(first).toEqual(workspaces.slice(0, 2));
    const next = await t.db.sweeper((tx) =>
      workspacesWithStaleSegments(tx, { limit: 2, after: first[1] as string }),
    );
    expect(next).toEqual(workspaces.slice(2, 4));
  });

  /**
   * The due segment is in the workspace that sorts *last*, and the three ahead
   * of it hold nothing but an explicit-only segment — which is stale to the
   * sweeper for ever and is never due. A single page of workspaces would spend
   * its whole window on them and enqueue nothing, every hour, with nothing in
   * any log to say so.
   */
  it('enqueues a due segment that sorts behind workspaces with nothing due', async () => {
    expect(await stale(2)).toEqual([due]);
  });

  it('stops asking about a workspace whose only segments can never be due', async () => {
    // The tenant half settles them: an explicit-only segment has no community
    // to walk, so "walked" is trivially true and saying so is what keeps the
    // enumeration proportional to the work there is.
    await stale(200);
    const found = await t.db.sweeper((tx) => workspacesWithStaleSegments(tx, {}));
    // Only the workspace whose filter segment is genuinely due, and it stays
    // until something actually walks it.
    expect(found).toEqual([due.workspaceId]);
  });

  it('never asks the wide read for a definition', async () => {
    // The grant is Postgres's rule rather than this query's, and this is what
    // says so out loud: the column the tenant half needs is the column the
    // cross-tenant half may not have (migration 0049).
    const refused = await t.db
      .sweeper((tx) => tx.execute(sql`select definition from ${schema.segments} limit 1`))
      .then(
        () => null,
        (error: unknown) => `${(error as { cause?: unknown }).cause ?? error}`,
      );
    expect(refused).toMatch(/permission denied/i);
  });

  /**
   * A clearing above the inline bound closes its rows and stamps `evaluated_at`
   * — the evaluation happened; what is owed is the announcement, and
   * `announce_left_at` is where that is written down. Both `staleSegments` and
   * the wide read must match it so departures need not wait for something else
   * to go stale. Migration 0054 grants the column for this clause and nothing
   * wider.
   */
  it('finds a workspace whose segment owes only an announcement', async () => {
    const workspaceId = workspaces[0] as string;
    const owed = await t.db.tenant(workspaceId, async (tx) => {
      const created = await createSegment(tx, { name: 'Cleared', definition: RECENT });
      // Exactly what the deferred-clearing branch leaves behind: no filter, a
      // fresh `evaluated_at`, and the mark.
      await tx
        .update(schema.segments)
        .set({ definition: {}, evaluatedAt: new Date(), announceLeftAt: new Date() })
        .where(eq(schema.segments.id, created.id));
      return created.id;
    });
    const found = await t.db.sweeper((tx) => workspacesWithStaleSegments(tx, {}));
    expect([...found].sort()).toEqual([...new Set([workspaceId, due.workspaceId])].sort());
    // And the tenant half agrees, which is what the sweep goes on to ask.
    expect(await t.db.tenant(workspaceId, (tx) => staleSegments(tx))).toContain(owed);
    await t.db.tenant(workspaceId, (tx) =>
      tx
        .update(schema.segments)
        .set({ announceLeftAt: null, deletedAt: new Date() })
        .where(eq(schema.segments.id, owed)),
    );
  });

  it('selects last sweep completion at the next hour across all three selectors', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const tick = new Date('2026-09-13T08:07:00Z');
    const completed = new Date('2026-09-13T07:07:02Z');
    const recent = new Date('2026-09-13T08:07:00Z');
    const scheduledDb = await schedulerClock(t, () => tick);
    try {
      await scheduledDb.tenant(workspaceId, async (tx) => {
        const [filter, manual, fresh] = await tx
          .insert(schema.segments)
          .values([
            { name: 'Last sweep', definition: RECENT, evaluatedAt: completed },
            { name: 'Last explicit sweep', definition: {}, evaluatedAt: completed },
            { name: 'Too recent', definition: RECENT, evaluatedAt: recent },
          ])
          .returning();
        if (!filter || !manual || !fresh) throw new Error('missing seeded segment');
        expect(await staleSegments(tx)).toEqual([filter.id]);
        expect(await settleFilterlessSegments(tx, { now: tick })).toBe(1);
        const rows = await tx.select().from(schema.segments);
        expect(rows.find((r) => r.id === manual.id)?.evaluatedAt).toEqual(tick);
        expect(rows.find((r) => r.id === fresh.id)?.evaluatedAt).toEqual(recent);
      });
      expect(await scheduledDb.sweeper((tx) => workspacesWithStaleSegments(tx))).toContain(
        workspaceId,
      );
    } finally {
      await scheduledDb.tenant(workspaceId, (tx) =>
        tx.update(schema.segments).set({ deletedAt: tick }),
      );
    }
  });

  it.each(['hosted', 'single'] as const)(
    'uses scheduler time with a slow worker in the %s runtime',
    async (kind) => {
      const workspaceId = await seedWorkspace(t.system);
      const tick = new Date('2026-10-18T13:07:10Z');
      const scheduledDb = await schedulerClock(t, () => tick);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-18T13:06:10Z'));
      try {
        const [segment] = await scheduledDb.tenant(workspaceId, (tx) =>
          tx
            .insert(schema.segments)
            .values({
              name: 'Clock skew',
              definition: RECENT,
              evaluatedAt: new Date('2026-10-18T12:15:00Z'),
            })
            .returning(),
        );
        if (!segment) throw new Error('missing skew segment');
        const runtime =
          kind === 'hosted'
            ? segmentRuntime(scheduledDb)
            : singleWorkspaceSegmentRuntime(scheduledDb, workspaceId);
        expect(await runtime.stale?.(200)).toContainEqual({ workspaceId, segmentId: segment.id });
        // Standalone selectors must use that same database clock by default.
        expect(await scheduledDb.sweeper((tx) => workspacesWithStaleSegments(tx))).toContain(
          workspaceId,
        );
        expect(await scheduledDb.sweeper((tx) => prioritizedSegmentWorkspaces(tx))).toContainEqual(
          expect.objectContaining({ workspaceId }),
        );
      } finally {
        vi.useRealTimers();
        await t.db.tenant(workspaceId, (tx) => tx.update(schema.segments).set({ deletedAt: tick }));
      }
    },
  );

  it('stamps refreshes and filterless settlement with scheduler time despite a fast worker', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const tick = new Date('2026-10-18T13:07:10Z');
    const scheduledDb = await schedulerClock(t, () => tick);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-18T15:07:10Z'));
    try {
      await scheduledDb.tenant(workspaceId, async (tx) => {
        const segment = await createSegment(tx, { name: 'Database timestamp', definition: RECENT });
        expect((await refreshSegment(tx, segment.id)).evaluatedAt).toBe(tick.toISOString());
        await tx
          .insert(schema.segments)
          .values({ name: 'Manual clock', definition: {}, evaluatedAt: null });
      });
      await segmentRuntime(scheduledDb).stale?.(200);
      const rows = await scheduledDb.tenant(workspaceId, (tx) => tx.select().from(schema.segments));
      expect(rows.map((row) => row.evaluatedAt)).toEqual([tick, tick]);
    } finally {
      vi.useRealTimers();
      await t.db.tenant(workspaceId, (tx) => tx.update(schema.segments).set({ deletedAt: tick }));
    }
  });

  it('selects a 12:30 evaluation at the 13:07 sweep in both runtimes', async () => {
    const workspaceId = await seedWorkspace(t.system);
    let tick = new Date('2026-10-18T13:07:00Z');
    const scheduledDb = await schedulerClock(t, () => tick);
    try {
      const segment = await scheduledDb.tenant(workspaceId, async (tx) => {
        const created = await createSegment(tx, { name: 'Between sweeps', definition: RECENT });
        await refreshSegment(tx, created.id, { now: new Date('2026-10-18T12:30:00Z') });
        return created;
      });
      const payload = { workspaceId, segmentId: segment.id };
      expect(await segmentRuntime(scheduledDb).stale?.(200)).toContainEqual(payload);
      const single = singleWorkspaceSegmentRuntime(scheduledDb, workspaceId);
      expect(await single.stale?.(200)).toEqual([payload]);
      expect(await scheduledDb.sweeper((tx) => workspacesWithStaleSegments(tx))).toContain(
        workspaceId,
      );
      await scheduledDb.tenant(workspaceId, (tx) =>
        refreshSegment(tx, segment.id, { now: new Date('2026-10-18T13:08:00Z') }),
      );
      tick = new Date('2026-10-18T14:06:59Z');
      expect(await single.stale?.(200)).toEqual([]);
      tick = new Date('2026-10-18T14:07:00Z');
      expect(await single.stale?.(200)).toEqual([payload]);
      expect(await segmentRuntime(scheduledDb).stale?.(200)).toContainEqual(payload);
    } finally {
      await scheduledDb.tenant(workspaceId, (tx) =>
        tx.update(schema.segments).set({ deletedAt: tick }),
      );
    }
  });

  it('puts owed clearing announcements ahead of a full 500-segment page', async () => {
    const workspaceId = await seedWorkspace(t.system);
    await t.db.tenant(workspaceId, async (tx) => {
      const backlog = await tx
        .insert(schema.segments)
        .values(
          Array.from({ length: 501 }, (_, i) => ({
            name: `Backlog ${i}`,
            definition: RECENT,
            evaluatedAt: null,
          })),
        )
        .returning({ id: schema.segments.id });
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
      const page = await staleSegments(tx);
      expect(page).toHaveLength(500);
      expect(page).toEqual([
        owed.id,
        ...backlog
          .map((r) => r.id)
          .sort()
          .slice(0, 499),
      ]);
      await tx.update(schema.segments).set({ deletedAt: new Date() });
    });
  });

  it.each(['stale', 'pending'] as const)(
    'does not starve a later workspace with %s work on consecutive hourly sweeps',
    async (kind) => {
      const isolated = await freshDatabase();
      let schedulerNow = new Date('2026-09-13T12:07:00Z');
      const scheduledDb = await schedulerClock(isolated, () => schedulerNow);
      try {
        const ids = [
          await seedWorkspace(isolated.system),
          await seedWorkspace(isolated.system),
        ].sort();
        const early = ids[0] as string;
        const later = ids[1] as string;
        const initial = new Date('2026-09-13T10:08:00Z');
        await scheduledDb.tenant(early, async (tx) => {
          // A filterless row must not permanently pin a mixed tenant's priority.
          await tx
            .insert(schema.segments)
            .values({ name: 'Manual', definition: {}, evaluatedAt: null });
          await tx.insert(schema.segments).values(
            Array.from({ length: 200 }, (_, i) => ({
              name: `Early ${i}`,
              definition: RECENT,
              evaluatedAt: initial,
            })),
          );
        });
        const lateId = await scheduledDb.tenant(later, async (tx) => {
          const [row] = await tx
            .insert(schema.segments)
            .values({
              name: 'Later',
              definition: RECENT,
              evaluatedAt: new Date('2026-09-13T10:09:00Z'),
            })
            .returning();
          if (!row) throw new Error('missing later segment');
          return row.id;
        });
        const sweep = async (hour: number) => {
          schedulerNow = new Date(`2026-09-13T${hour}:07:00Z`);
          // Recreate the runtime as well: fairness must survive a process restart.
          const runtime = segmentRuntime(scheduledDb);
          if (!runtime.stale) throw new Error('missing hosted runtime');
          return runtime.stale(200);
        };
        const finish = async (
          batch: { workspaceId: string; segmentId: string }[],
          hour: number,
        ) => {
          for (const workspaceId of ids) {
            await scheduledDb.tenant(workspaceId, async (tx) => {
              for (const row of batch.filter((r) => r.workspaceId === workspaceId)) {
                await refreshSegment(tx, row.segmentId, {
                  now: new Date(`2026-09-13T${hour}:08:00Z`),
                });
              }
            });
          }
        };
        const first = await sweep(12);
        expect(first).toHaveLength(200);
        expect(first.every((r) => r.workspaceId === early)).toBe(true);
        await finish(first, 12);
        if (kind === 'pending') {
          await scheduledDb.tenant(later, (tx) =>
            tx
              .update(schema.segments)
              .set({
                definition: {},
                evaluatedAt: new Date('2026-09-13T12:59:00Z'),
                announceLeftAt: new Date('2026-09-13T12:59:00Z'),
              })
              .where(eq(schema.segments.id, lateId)),
          );
        }
        const second = await sweep(13);
        // All lower-UUID segments are due again at the next scheduled tick.
        expect(await scheduledDb.tenant(early, (tx) => staleSegments(tx))).toHaveLength(200);
        expect(second).toHaveLength(200);
        expect(second[0]).toEqual({ workspaceId: later, segmentId: lateId });
        await finish(second, 13);
        const third = await sweep(14);
        expect(third).toHaveLength(200);
        expect(third[0]?.workspaceId).toBe(early);
        await finish(third, 14);
        if (kind === 'stale') {
          // It may miss one full batch on equal timestamps, but cannot miss every hour.
          expect(await sweep(15)).toContainEqual({ workspaceId: later, segmentId: lateId });
        } else {
          const [row] = await scheduledDb.tenant(later, (tx) => tx.select().from(schema.segments));
          expect(row?.announceLeftAt).toBeNull();
        }
      } finally {
        await isolated.close();
      }
    },
  );

  it('continues priority pages after settling rows without selecting a moved workspace twice', async () => {
    const isolated = await freshDatabase();
    try {
      const workspaces: string[] = [];
      for (let i = 0; i < 201; i += 1) workspaces.push(await seedWorkspace(isolated.system));
      workspaces.sort();
      const expected: { workspaceId: string; segmentId: string }[] = [];
      for (const [index, workspaceId] of workspaces.entries()) {
        await isolated.db.tenant(workspaceId, async (tx) => {
          if (index < 200)
            await tx.insert(schema.segments).values({
              name: 'Manual',
              definition: {},
              evaluatedAt: null,
            });
          if (index === 0 || index === 200) {
            const [row] = await tx
              .insert(schema.segments)
              .values({
                name: 'Due',
                definition: RECENT,
                evaluatedAt: new Date('2020-01-01T00:00:00Z'),
              })
              .returning();
            if (!row) throw new Error('missing due segment');
            expected.push({ workspaceId, segmentId: row.id });
          }
        });
      }
      const runtime = segmentRuntime(isolated.db);
      if (!runtime.stale) throw new Error('missing hosted runtime');
      expect(await runtime.stale(2)).toEqual(expected);
    } finally {
      await isolated.close();
    }
  });

  it('holds scheduler time across hosted pages and tenant selectors', async () => {
    const isolated = await freshDatabase();
    const tick = new Date('2026-10-18T13:07:10Z');
    let schedulerNow = tick;
    const scheduledDb = await schedulerClock(isolated, () => schedulerNow);
    try {
      const workspaces: string[] = [];
      for (let i = 0; i < 201; i += 1) workspaces.push(await seedWorkspace(isolated.system));
      workspaces.sort();
      const expected: { workspaceId: string; segmentId: string }[] = [];
      for (const [index, workspaceId] of workspaces.entries()) {
        await scheduledDb.tenant(workspaceId, async (tx) => {
          await tx
            .insert(schema.segments)
            .values({ name: 'Manual clock', definition: {}, evaluatedAt: null });
          if (index === 0 || index === 200) {
            const [row] = await tx
              .insert(schema.segments)
              .values({
                name: 'Due',
                definition: RECENT,
                evaluatedAt: new Date('2026-10-18T12:15:00Z'),
              })
              .returning();
            if (!row) throw new Error('missing due segment');
            expected.push({ workspaceId, segmentId: row.id });
            await tx.insert(schema.segments).values({
              name: 'Next tick',
              definition: RECENT,
              evaluatedAt: new Date('2026-10-18T13:08:00Z'),
            });
          }
        });
      }
      const sweepDb: typeof scheduledDb = {
        ...scheduledDb,
        tenant: async (workspaceId, run) => {
          const result = await scheduledDb.tenant(workspaceId, run);
          // The next tenant and next page cross a tick while this sweep runs.
          schedulerNow = new Date('2026-10-18T14:07:10Z');
          return result;
        },
      };
      expect(await segmentRuntime(sweepDb).stale?.(200)).toEqual(expected);
      const last = workspaces.at(-1);
      if (!last) throw new Error('missing last workspace');
      const [manual] = await scheduledDb.tenant(last, (tx) =>
        tx.select().from(schema.segments).where(eq(schema.segments.name, 'Manual clock')),
      );
      expect(manual?.evaluatedAt).toEqual(tick);
    } finally {
      await isolated.close();
    }
  });

  it('keyset-pages pending, null, deferred and older walks using only sweeper grants', async () => {
    const isolated = await freshDatabase();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) ids.push(await seedWorkspace(isolated.system));
      ids.sort();
      for (const [index, workspaceId] of ids.entries()) {
        await isolated.db.tenant(workspaceId, (tx) =>
          tx.insert(schema.segments).values({
            name: 'Priority',
            definition: RECENT,
            evaluatedAt:
              index === 2
                ? null
                : index === 5
                  ? DEFERRED_FILTER_AT
                  : new Date('2020-01-01T00:00:00Z'),
            refreshQueuedAt: index === 5 ? new Date() : null,
            // Pending outranks even an unevaluated workspace. Among owed work,
            // use the clearing's age, not the (unrelated) evaluation timestamp.
            announceLeftAt:
              index === 3 || index === 4 ? new Date(`2020-01-0${6 - index}T00:00:00Z`) : null,
          }),
        );
      }
      let after: Awaited<ReturnType<typeof prioritizedSegmentWorkspaces>>[number] | undefined;
      const found: string[] = [];
      for (let i = 0; i <= ids.length; i += 1) {
        const page = await isolated.db.sweeper((tx) =>
          prioritizedSegmentWorkspaces(tx, {
            limit: 1,
            ...(after === undefined ? {} : { after }),
          }),
        );
        if (page.length === 0) break;
        after = page[0];
        if (!after) throw new Error('missing priority cursor');
        found.push(after.workspaceId);
      }
      expect(found).toEqual([ids[4], ids[3], ids[2], ids[5], ids[0], ids[1]]);
    } finally {
      await isolated.close();
    }
  });

  it('leaves a deleted segment out of it', async () => {
    const workspaceId = workspaces[0] as string;
    await t.db.tenant(workspaceId, async (tx) => {
      const created = await createSegment(tx, { name: 'Gone', definition: RECENT });
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: null, deletedAt: new Date() })
        .where(inArray(schema.segments.id, [created.id]));
    });
    const found = await t.db.sweeper((tx) => workspacesWithStaleSegments(tx, {}));
    expect(found).toEqual([due.workspaceId]);
  });
});
