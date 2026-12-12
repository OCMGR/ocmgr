/**
 * One estimate probe per question per transaction on write paths that ask
 * repeatedly (ADR 0039).
 *
 * `evaluateSegmentsFor` compiles a predicate per live segment, and each
 * activity-filtered compile needs estimates for identities and activity_events.
 * Organisation refreshes similarly need member and identity estimates on
 * profile recompute. Sharing the probes avoids repeated EXPLAINs within a
 * transaction. Statement counts are deterministic on any runner.
 */
import type { SegmentFilter } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshOrganisationsFor } from '../src/organisations.js';
import { evaluateSegmentsFor } from '../src/segment-membership.js';

const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const isExplain = (q: string | SQLWrapper) => /^\s*explain\b/i.test(text(q));
const tables = ['members', 'identities', 'activity_events', 'observations'];

const activityFilters = [
  { field: 'activity.count', op: 'gte', value: 1, where: { types: ['comment'] } },
  { field: 'activity.count', op: 'gt', value: 0, where: { source: 'github' } },
  { field: 'activity.title', op: 'contains', value: 'Question' },
] as const satisfies readonly SegmentFilter[];

describe.skipIf(databaseUrl() === null)('estimate probes shared within a transaction', () => {
  let t: TestDatabase;
  let healthy: { ws: string; ids: string[] };
  let stale: { ws: string; ids: string[] };

  async function seed(size: number) {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${size})`,
      );
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${conn}::uuid,'github',id::text,id from members`);
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,ref,payload)
        select ${conn}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 day','#support',
          jsonb_build_object('title','Question '||n)
        from identities i cross join generate_series(1,2) n`);
      for (const [i, filter] of activityFilters.entries()) {
        await tx.insert(schema.segments).values({ name: `Active ${i}`, definition: { filter } });
      }
      return (
        await tx.execute<{ id: string }>(sql`select id from members order by id limit 10`)
      ).rows.map((r) => r.id);
    });
    return { ws, ids };
  }

  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      tables.map((x) => `alter table ${x} set (autovacuum_enabled=false)`).join(';'),
    );
    // Statistics describe the healthy tenant; the stale one arrives after them.
    healthy = await seed(600);
    await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    stale = await seed(600);
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it.each(['healthy', 'stale'] as const)(
    'evaluates three activity-filtered segments with at most two EXPLAINs (%s statistics)',
    async (state) => {
      const { ws, ids } = state === 'healthy' ? healthy : stale;
      await t.db
        .tenant(ws, async (tx) => {
          const calls = vi.spyOn(tx, 'execute');
          const moved = await evaluateSegmentsFor(tx, ids);
          const explains = calls.mock.calls.filter(([q]) => isExplain(q)).length;
          calls.mockRestore();
          // Results first: every sampled member has two github comments titled
          // "Question …", so all ten enter all three segments.
          expect(moved.segments).toBe(3);
          expect(moved.entered).toHaveLength(ids.length * 3);
          // One EXPLAIN per relation the activity filter asks about
          // (identities, activity_events), however many segments compile it.
          expect(explains).toBeLessThanOrEqual(2);
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
    },
  );

  it.each(['healthy', 'stale'] as const)(
    'asks an organisation refresh its tenant questions once per transaction (%s statistics)',
    async (state) => {
      const { ws, ids } = state === 'healthy' ? healthy : stale;
      await t.db
        .tenant(ws, async (tx) => {
          const first = vi.spyOn(tx, 'execute');
          await refreshOrganisationsFor(tx, ids.slice(0, 5), { evaluateSegments: false });
          const firstExplains = first.mock.calls.filter(([q]) => isExplain(q)).length;
          first.mockRestore();
          const second = vi.spyOn(tx, 'execute');
          await refreshOrganisationsFor(tx, ids.slice(5), { evaluateSegments: false });
          const secondExplains = second.mock.calls.filter(([q]) => isExplain(q)).length;
          second.mockRestore();
          expect(firstExplains).toBeGreaterThan(0);
          // The same questions in the same transaction: already answered.
          expect(secondExplains).toBe(0);
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
      // A new transaction asks again: statistics may have moved in between.
      await t.db
        .tenant(ws, async (tx) => {
          const calls = vi.spyOn(tx, 'execute');
          await refreshOrganisationsFor(tx, ids.slice(0, 5), { evaluateSegments: false });
          expect(calls.mock.calls.filter(([q]) => isExplain(q)).length).toBeGreaterThan(0);
          calls.mockRestore();
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
    },
  );
});

class Rollback extends Error {}
