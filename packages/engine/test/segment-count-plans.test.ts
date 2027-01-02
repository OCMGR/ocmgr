/** Page counters preserve movement semantics without rescanning every segment's history. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { listSegments } from '../src/segment-store.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 5000 : 100;
const now = new Date('2026-10-15T12:00:00Z');
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
it.skipIf(databaseUrl() === null)(
  'counts selected segments across healthy and unseen statistics, closed history and movement boundaries',
  async () => {
    const t = await freshDatabase();
    const reports: unknown[] = [];
    try {
      await t.superuser.query(
        ['segments', 'segment_members', 'segment_memberships']
          .map((table) => `alter table ${table} set(autovacuum_enabled=false)`)
          .join(';'),
      );
      const seed = async (count = size, history = true) => {
        const ws = await seedWorkspace(t.system);
        return t.db.tenant(ws, async (tx) => {
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${count})`,
          );
          const segmentRows = (
            await tx.execute<{ id: string; name: string }>(
              sql`insert into segments(name,pinned,evaluated_at) select 'Fixture '||lpad(g::text,2,'0'),g=1,case when g=1 then '2026-10-14'::timestamptz else null end from generate_series(1,25)g returning id,name`,
            )
          ).rows;
          const first = segmentRows.find((s) => s.name === 'Fixture 01');
          if (!first) throw Error('Missing segment');
          await tx.execute(
            sql`insert into segment_members(segment_id,member_id)select ${first.id}::uuid,id from members`,
          );
          await tx.execute(
            sql`insert into segment_memberships(segment_id,member_id,kind,entered_at) select segment_id,member_id,'explicit','2026-10-14' from segment_members`,
          );
          const [staff] = (await tx.execute<{ id: string }>(sql`select id from members limit 1`))
            .rows;
          if (!staff) throw Error('Missing staff');
          const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
          if (!tag) throw Error('Missing team tag');
          await tx.insert(schema.memberTags).values({ tagId: tag.id, memberId: staff.id });
          const specials = await tx.insert(schema.members).values([{}, {}, {}]).returning();
          const [promoted, departed, boundary] = specials;
          if (!promoted || !departed || !boundary) throw Error('Missing semantic controls');
          await tx
            .insert(schema.segmentMembers)
            .values({ segmentId: first.id, memberId: promoted.id });
          await tx.execute(sql`insert into segment_memberships(segment_id,member_id,kind,entered_at,left_at,left_reason) values
      (${first.id}::uuid,${promoted.id}::uuid,'filter','2026-09-01','2026-10-13','{"by":"promoted-to-explicit"}'::jsonb),
      (${first.id}::uuid,${promoted.id}::uuid,'explicit','2026-10-13',null,null),
      (${first.id}::uuid,${departed.id}::uuid,'filter','2026-09-01','2026-10-08 12:00:00Z','{"by":"filter"}'::jsonb),
      (${first.id}::uuid,${boundary.id}::uuid,'filter','2026-10-08 12:00:00Z',null,null)`);
          const [unrelated, deleted] = await tx
            .insert(schema.segments)
            .values([{ name: 'Unrelated history' }, { name: 'Fixture deleted', deletedAt: now }])
            .returning();
          if (!unrelated || !deleted) throw Error('Missing segments');
          if (history)
            await tx.execute(sql`insert into segment_memberships(segment_id,member_id,entered_at,left_at)
      select s,sm.member_id,'2020-01-01'::timestamptz+n*interval '1 day','2020-01-01'::timestamptz+(n+1)*interval '1 day'
      from segment_members sm cross join generate_series(1,10)n cross join(values(${first.id}::uuid),(${unrelated.id}::uuid))v(s)`);
          await tx
            .insert(schema.segmentMembers)
            .values({ segmentId: deleted.id, memberId: boundary.id });
          await tx
            .insert(schema.segmentMemberships)
            .values({ segmentId: deleted.id, memberId: boundary.id });
          return { ws, first: first.id, size: count };
        });
      };
      const healthy = await seed();
      await t.superuser.query('analyze');
      const unseen = await seed();
      const measured = measurePool(t.pool);
      const db = createDb(measured.pool);
      let explicitStale = unseen;
      const cases: [string, () => Promise<typeof healthy>, boolean][] = [
        ['healthy', async () => healthy, false],
        ['unseen', async () => unseen, true],
        [
          'memberships stale',
          async () => {
            await t.superuser.query('analyze segment_members');
            return unseen;
          },
          true,
        ],
        [
          'explicit stale',
          async () => {
            await t.superuser.query('analyze');
            explicitStale = await seed();
            await t.superuser.query('analyze segment_memberships');
            return explicitStale;
          },
          true,
        ],
        [
          'reanalyzed',
          async () => {
            await t.superuser.query('analyze');
            return explicitStale;
          },
          false,
        ],
        ['tiny', async () => seed(1, false), false],
      ];
      for (const [state, prepare, scalar] of cases) {
        const f = await prepare();
        for (const limit of [25, 1]) {
          measured.statements.length = 0;
          const start = performance.now();
          const result = await db.tenant(f.ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            return listSegments(tx, { query: 'Fixture', limit, now });
          });
          expect(result.total).toBe(25);
          expect(result.segments).toHaveLength(limit);
          expect(result.segments[0]).toMatchObject({
            id: f.first,
            evaluatedAt: '2026-10-14T00:00:00.000Z',
            explicitCount: f.size,
            memberCount: f.size + 1,
            enteredLast7d: f.size,
            leftLast7d: 1,
          });
          for (const empty of result.segments.slice(1))
            expect(empty).toMatchObject({
              explicitCount: 0,
              memberCount: 0,
              enteredLast7d: 0,
              leftLast7d: 0,
            });
          const query = measured.statements.find(
            (s) => s.text.includes('as explicit_count') && s.text.includes('as entered_7d'),
          );
          if (!query) throw Error('Missing counters');
          expect(query.text.includes('picked as materialized')).toBe(!scalar);
          expect(
            measured.statements.some(
              (s) =>
                s.text.includes("set_config('jit','off'") ||
                s.text.includes("set_config('enable_nestloop'"),
            ),
          ).toBe(false);
          const actualMs = performance.now() - start;
          if (benchmark) {
            const rows = await t.db.tenant(f.ws, async (tx) => {
              await tx.execute(sql`set local statement_timeout='5s'`);
              return (
                await tx.execute(
                  sql`explain(analyze,buffers,format json) ${bind(query.text, query.values)}`,
                )
              ).rows;
            });
            const p = (rows[0]?.['QUERY PLAN'] as { Plan: Plan }[] | undefined)?.[0];
            if (!p) throw Error('Missing plan');
            const scans = nodes(p.Plan).filter(
              (n) =>
                n['Relation Name'] === 'segment_members' ||
                n['Relation Name'] === 'segment_memberships',
            );
            const scanned = scans.reduce(
              (n, p) =>
                n + (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops'],
              0,
            );
            reports.push({ state, limit, actualMs, scanned, plan: rows });
            // Each selected membership set is read a bounded number of times, not once per displayed segment.
            if (state !== 'tiny') expect(scanned).toBeLessThan(size * 20);
          }
        }
        await t.db.tenant(f.ws, async (tx) => {
          const page = await listSegments(tx, { query: 'Fixture', limit: 10, now });
          if (!page.nextCursor) throw Error('Missing cursor');
          const next = await listSegments(tx, {
            query: 'Fixture',
            limit: 10,
            cursor: page.nextCursor,
            now,
          });
          expect(next.total).toBe(25);
          expect(next.segments).toHaveLength(10);
          expect(next.segments[0]?.name).toBe('Fixture 11');
          expect(
            next.segments.every(
              (s) =>
                s.memberCount === 0 &&
                s.explicitCount === 0 &&
                s.enteredLast7d === 0 &&
                s.leftLast7d === 0,
            ),
          ).toBe(true);
          const pinned = await listSegments(tx, { pinned: true, now });
          expect(pinned.total).toBe(1);
          expect(pinned.segments[0]?.id).toBe(f.first);
          const emptyStart = performance.now();
          const empty = await listSegments(tx, { query: 'absent', now });
          expect(empty).toMatchObject({ segments: [], total: 0 });
          expect(empty.nextCursor).toBeUndefined();
          reports.push({ state, emptyMs: performance.now() - emptyStart });
        });
      }
      const emptyWs = await seedWorkspace(t.system);
      const start = performance.now();
      const empty = await db.tenant(emptyWs, (tx) => listSegments(tx, { now }));
      expect(empty).toMatchObject({ segments: [], total: 0 });
      reports.push({ state: 'empty tenant', actualMs: performance.now() - start });
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-segment-count-final.json'),
        JSON.stringify(reports, null, 2),
      );
      await t.close();
    }
  },
  60000,
);
