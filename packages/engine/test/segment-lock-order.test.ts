import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import * as eventLog from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { resolveReviewItem } from '../src/review-decide.js';
import {
  closeMemberships,
  evaluateSegmentsFor,
  openExplicitMemberships,
  refreshSegment,
} from '../src/segment-membership.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function outcome(result: PromiseSettledResult<unknown>): string {
  if (result.status === 'fulfilled') return 'ok';
  const error = result.reason as { code?: string; cause?: { code?: string }; message?: string };
  return error.code ?? error.cause?.code ?? error.message ?? 'unknown failure';
}

describe.skipIf(databaseUrl() === null)('graph fence and segment lock order', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['refresh', 'incremental'] as const)(
    '%s and merge both commit after closing an expired filter row',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const p = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection, { memberCreatedAt: new Date('2020-01-01') });
        const b = await seedIdentity(tx, connection, { memberCreatedAt: new Date('2021-01-01') });
        const [segment] = await tx
          .insert(schema.segments)
          .values({
            name: 'Recently seen',
            definition: {
              filter: { field: 'contact.last_seen', op: 'within_last', value: { days: 1 } },
            },
          })
          .returning();
        if (!segment) throw new Error('no segment');
        await tx
          .insert(schema.segmentMemberships)
          .values({ segmentId: segment.id, memberId: b.memberId, kind: 'filter' });
        const [item] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: a.id < b.id ? a.id : b.id,
            bIdentityId: a.id < b.id ? b.id : a.id,
            score: 0.8,
            logit: 1,
            breakdown: {},
            evidence: [],
            activityValue: 1,
            status: 'open',
          })
          .returning();
        if (!item) throw new Error('no review');
        expect(segment.announceLeftAt).toBeNull();
        return { a, b, segment: segment.id, review: item.id };
      });
      const closed = gate();
      const resume = gate();
      let refreshing: TenantTx | undefined;
      const record = eventLog.recordEvents;
      // Only pause after real membership writes and real event inserts. No query,
      // lock or mutation is mocked: pg_blocking_pids proves the merge is waiting.
      const spy = vi.spyOn(eventLog, 'recordEvents').mockImplementation(async (tx, inputs) => {
        const result = await record(tx, inputs);
        if (tx === refreshing && inputs.some((e) => e.topic === 'segment.member_left')) {
          closed.release();
          await resume.promise;
        }
        return result;
      });
      const label = `merge-lock-${randomUUID()}`;
      const refresh = t.db.tenant(ws, async (tx) => {
        refreshing = tx;
        if (mode === 'incremental') await evaluateSegmentsFor(tx, [p.b.memberId]);
        return refreshSegment(tx, p.segment);
      });
      let merge: Promise<unknown> | undefined;
      try {
        await Promise.race([
          closed.promise,
          refresh.then(() => {
            throw new Error('refresh did not close a row');
          }),
        ]);
        merge = t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`select set_config('application_name', ${label}, true)`);
          return resolveReviewItem(tx, { reviewItemId: p.review, decision: 'merge' });
        });
        await vi.waitFor(
          async () => {
            const result = await t.superuser.query<{ blocked: boolean }>(
              'select cardinality(pg_blocking_pids(pid)) > 0 as blocked from pg_stat_activity where application_name = $1',
              [label],
            );
            expect(result.rows.some((r) => r.blocked)).toBe(true);
          },
          { timeout: 10000, interval: 20 },
        );
        resume.release();
        expect((await Promise.allSettled([refresh, merge])).map(outcome)).toEqual(['ok', 'ok']);
        await t.db.tenant(ws, async (tx) => {
          const history = await tx.select().from(schema.segmentMemberships);
          expect(history).toHaveLength(1);
          expect(history[0]?.leftAt).toBeInstanceOf(Date);
        });
      } finally {
        resume.release();
        await Promise.allSettled([refresh, ...(merge ? [merge] : [])]);
        spy.mockRestore();
      }
    },
  );

  it.each(['close', 'promote'] as const)(
    'direct %s followed by a lower-id refresh uses the same lock order',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const p = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const person = await seedIdentity(tx, connection);
        const ids = [randomUUID(), randomUUID()].sort();
        for (const id of [...ids].reverse()) {
          await tx.insert(schema.segments).values({
            id,
            name: id,
            definition: {
              filter: { field: 'contact.last_seen', op: 'within_last', value: { days: 1 } },
            },
          });
          await tx
            .insert(schema.segmentMemberships)
            .values({ segmentId: id, memberId: person.memberId, kind: 'filter' });
        }
        return { low: ids[0] as string, high: ids[1] as string, memberId: person.memberId };
      });
      const changed = gate();
      const resume = gate();
      const label = `multi-segment-${randomUUID()}`;
      const first = t.db.tenant(ws, async (tx) => {
        if (mode === 'close') await closeMemberships(tx, p.high, [p.memberId], new Date());
        else await openExplicitMemberships(tx, p.high, [p.memberId], new Date());
        changed.release();
        await resume.promise;
        await refreshSegment(tx, p.low);
      });
      let second: Promise<unknown> | undefined;
      try {
        await Promise.race([
          changed.promise,
          first.then(() => {
            throw new Error('no mutation');
          }),
        ]);
        second = t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`select set_config('application_name', ${label}, true)`);
          await refreshSegment(tx, p.low);
          await refreshSegment(tx, p.high);
        });
        await vi.waitFor(
          async () => {
            const result = await t.superuser.query<{ blocked: boolean }>(
              'select cardinality(pg_blocking_pids(pid)) > 0 as blocked from pg_stat_activity where application_name = $1',
              [label],
            );
            expect(result.rows.some((r) => r.blocked)).toBe(true);
          },
          { timeout: 10000, interval: 20 },
        );
        resume.release();
        expect((await Promise.allSettled([first, second])).map(outcome)).toEqual(['ok', 'ok']);
      } finally {
        resume.release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    },
  );
});
