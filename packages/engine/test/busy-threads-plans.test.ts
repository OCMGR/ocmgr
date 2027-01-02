import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PLAN_RECOVERY_UNNAMED } from '../../db/src/prepared.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { activityTotals, listActivity, listBusyThreads } from '../src/query.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 5000 : 400;
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Join Filter'?: number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Join Filter'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, p) => n + work(p), 0);

describe.skipIf(databaseUrl() === null)(
  'busy-thread ranking with healthy and stale statistics',
  () => {
    let t: TestDatabase;
    let healthy: string;
    let unseen: string;
    beforeAll(async () => {
      t = await freshDatabase();
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false); alter table identities set(autovacuum_enabled=false); alter table activity_events set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          await tx.execute(sql`with seeded as (
          insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id
        ) insert into identities(connection_id,source_kind,external_id,member_id)
          select ${connection}::uuid,'github',id::text||':'||n,id from seeded cross join generate_series(1,3)n`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,thread_ref,payload)
          select connection_id,id::text,id,case when split_part(external_id,':',2)='1' then 'issue' else 'comment' end,
            '2026-01-01'::timestamptz+split_part(external_id,':',2)::int*interval '1 hour',member_id::text,
            case when split_part(external_id,':',2)='1' then '{"title":"Root title"}'::jsonb else '{}'::jsonb end from identities`);
          await tx.execute(
            sql`update members set status='tombstone', merged_into=(select id from members order by id desc limit 1)
              where id=(select id from members order by id limit 1)`,
          );
          await tx.execute(sql`insert into activity_tone(activity_event_id,thread_ref,label,probability,confidence,provider,model,requested_model,text_hash)
            select id,thread_ref,'negative',0.9,
              case when type='issue' then 0.9 else 0.4 end,'fake','fake','fake',id::text
            from activity_events where thread_ref=(select max(id::text) from members)
              and occurred_at <> '2026-01-01T02:00:00Z'::timestamptz`);
          await tx.execute(sql`insert into thread_facts(connection_id,thread_ref,title,origin,posted_at,source,root_identity_id)
            select connection_id,thread_ref,'Root title','site',occurred_at,'tightknit',identity_id
            from activity_events where thread_ref=(select max(id::text) from members) and type='issue'`);
          await tx.execute(sql`update activity_events set payload='{}'::jsonb
            where thread_ref=(select max(id::text) from members) and type='issue'`);
        });
        return ws;
      };
      healthy = await seed();
      await t.superuser.query('analyze members; analyze identities; analyze activity_events');
      unseen = await seed();
    });
    afterAll(async () => {
      await t?.close();
    });
    it.each(['healthy', 'unseen'] as const)(
      'bounds %s ranking and keeps root, active-author and cursor semantics',
      async (label) => {
        await t.db.tenant(label === 'healthy' ? healthy : unseen, async (tx) => {
          const capture = vi.spyOn(tx, 'execute');
          const page = await listBusyThreads(tx, { limit: 10 });
          const queries = capture.mock.calls.map(([q]) => q);
          capture.mockRestore();
          expect(page.threads).toHaveLength(10);
          expect(
            page.threads.every(
              (r) => r.replies === 2 && r.participants === 1 && r.title === 'Root title',
            ),
          ).toBe(true);
          const statement = queries.find((q) => text(q).includes('with matched as'));
          if (!statement) throw Error('Missing busy-thread statement');
          // A plan reused without its parameters timed out at 30,000 members.
          expect(text(statement).endsWith(PLAN_RECOVERY_UNNAMED)).toBe(true);
          expect(text(statement).includes('m.id not in (select id from roots')).toBe(
            label === 'unseen',
          );
          expect(text(statement).includes('m.status <>')).toBe(label === 'unseen');
          expect(queries.some((q) => text(q).includes('set_config('))).toBe(false);
          if (!page.nextCursor) throw Error('Missing cursor');
          const next = await listBusyThreads(tx, { limit: 10, cursor: page.nextCursor });
          expect(new Set([...page.threads, ...next.threads].map((r) => r.threadRef)).size).toBe(20);
          // The selected window excludes the root, but its title and reply boundary still apply.
          const filtered = await listBusyThreads(tx, { limit: 10, since: '2026-01-01T02:00:00Z' });
          expect(filtered.threads.every((r) => r.replies === 2 && r.title === 'Root title')).toBe(
            true,
          );
          const activityCapture = vi.spyOn(tx, 'execute');
          const active = await listActivity(tx, { activeOnly: true, limit: 200 });
          const activityQuery = activityCapture.mock.calls
            .map(([q]) => q)
            .find((q) => text(q).includes('with activity_page as'));
          activityCapture.mockRestore();
          if (!activityQuery) throw Error('Missing activity page');
          expect(text(activityQuery).includes('i.workspace_id = a.workspace_id')).toBe(
            label === 'unseen',
          );
          if (benchmark && activityQuery && typeof activityQuery !== 'string') {
            const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${activityQuery}`,
            );
            writeFileSync(
              join(tmpdir(), `ocmgr-activity-active-${label}.json`),
              JSON.stringify(plan.rows, null, 2),
            );
            const pagePlan = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!pagePlan) throw Error('Missing activity plan');
            expect(pagePlan['Shared Hit Blocks']).toBeLessThan(20_000);
            expect(work(pagePlan)).toBeLessThan(20_000);
          }
          const ids = new Set(
            (
              await tx.execute<{ id: string }>(sql`select id from members where status='active'`)
            ).rows.map((r) => r.id),
          );
          expect(active.events.every((r) => ids.has(r.memberId))).toBe(true);
          const selected = [...ids].sort().at(-1);
          if (!selected) throw Error('Missing active member');
          const selectedCapture = vi.spyOn(tx, 'execute');
          const selectedPage = await listActivity(tx, { memberId: selected, activeOnly: true });
          const selectedStatements = selectedCapture.mock.calls.map(([q]) => q);
          const selectedQueries = selectedStatements.map(text);
          selectedCapture.mockRestore();
          expect(selectedPage.events).toHaveLength(3);
          expect(selectedPage.events.filter((e) => e.title !== undefined)).toMatchObject([
            { type: 'comment', title: 'Root title' },
            { type: 'comment', title: 'Root title' },
            { type: 'issue', title: 'Root title' },
          ]);
          expect(selectedQueries.some((q) => q.includes("m.status = 'active'"))).toBe(true);
          expect(selectedQueries.some((q) => q.includes('m.status <>'))).toBe(false);
          const eventId = active.events[0]?.id;
          if (!eventId) throw Error('Missing activity');
          const eventCapture = vi.spyOn(tx, 'execute');
          const selectedEvent = await listActivity(tx, { ids: [eventId], activeOnly: true });
          const eventStatements = eventCapture.mock.calls.map(([q]) => q);
          const eventQueries = eventStatements.map(text);
          eventCapture.mockRestore();
          expect(selectedEvent.events.map((e) => e.id)).toEqual([eventId]);
          expect(eventQueries.some((q) => q.includes("m.status = 'active'"))).toBe(true);
          expect(eventQueries.some((q) => q.includes('i.workspace_id = a.workspace_id'))).toBe(
            label === 'unseen',
          );
          if (benchmark) {
            for (const [scope, statements] of [
              ['member', selectedStatements],
              ['event', eventStatements],
            ] as const) {
              const query = statements.find((q) => text(q).includes('with activity_page as'));
              if (!query || typeof query === 'string') throw Error('Missing selected feed');
              const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${query}`,
              );
              writeFileSync(
                join(tmpdir(), `ocmgr-activity-${scope}-${label}.json`),
                JSON.stringify(plan.rows, null, 2),
              );
              const selectedPlan = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
              if (!selectedPlan) throw Error('Missing selected plan');
              expect(work(selectedPlan)).toBeLessThan(1_000);
            }
          }
          const toned = await listBusyThreads(tx, { memberId: selected });
          expect(toned.threads).toHaveLength(1);
          expect(toned.threads[0]).toMatchObject({ replies: 2, tone: 'unclear', negative: 1 });
          const totalsCapture = vi.spyOn(tx, 'execute');
          const totals = await activityTotals(tx);
          const totalsQuery = totalsCapture.mock.calls
            .map(([q]) => q)
            .find((q) => text(q).includes('count(*)::int as total'));
          totalsCapture.mockRestore();
          if (!totalsQuery) throw Error('Missing totals query');
          expect(text(totalsQuery).includes('i.workspace_id = a.workspace_id')).toBe(
            label === 'unseen',
          );
          // Totals include inactive authors unless a public filter excludes
          // them; activeOnly is an internal feed/ranking option.
          expect(totals.total).toBe(size * 3);
          if (benchmark && totalsQuery && typeof totalsQuery !== 'string') {
            const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${totalsQuery}`,
            );
            writeFileSync(
              join(tmpdir(), `ocmgr-activity-totals-${label}.json`),
              JSON.stringify(plan.rows, null, 2),
            );
            const totalPlan = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!totalPlan) throw Error('Missing activity totals plan');
            expect(totalPlan['Shared Hit Blocks']).toBeLessThan(size * 100);
            expect(work(totalPlan)).toBeLessThan(size * 200);
          }
          if (benchmark) {
            const query = queries.find((q) => text(q).includes('with matched as'));
            if (!query || typeof query === 'string') throw Error('Missing busy-thread query');
            const plan = (
              await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
                sql`explain(analyze,buffers,format json) ${query}`,
              )
            ).rows[0]?.['QUERY PLAN'][0];
            if (!plan) throw Error('Missing plan');
            writeFileSync(
              join(tmpdir(), `ocmgr-busy-threads-${label}.json`),
              JSON.stringify(plan, null, 2),
            );
            expect(plan.Plan['Shared Hit Blocks']).toBeLessThan(size * 100);
            expect(work(plan.Plan)).toBeLessThan(size * 200);
            if (label === 'healthy') {
              // At 5,000 roots this exceeds a 64kB hashed-subplan budget.
              // The healthy join must remain bounded when it spills.
              await tx.execute(sql`set local work_mem = '64kB'`);
              const lowMemory = (
                await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
                  sql`explain(analyze,buffers,format json) ${query}`,
                )
              ).rows[0]?.['QUERY PLAN'][0];
              if (!lowMemory) throw Error('Missing low-memory plan');
              writeFileSync(
                join(tmpdir(), 'ocmgr-busy-threads-healthy-low-memory.json'),
                JSON.stringify(lowMemory, null, 2),
              );
              expect(work(lowMemory.Plan)).toBeLessThan(size * 200);
            }
          }
        });
      },
    );
    it('retains healthy selective and spill-capable plans with many inactive members', async () => {
      await t.db.tenant(healthy, (tx) =>
        tx.execute(sql`update members set status = 'tombstone', merged_into=(select id from members order by id desc limit 1) where id in (
        select id from members order by id limit ${Math.floor(size * 0.8)}
      )`),
      );
      await t.superuser.query('analyze members');
      await t.db.tenant(healthy, async (tx) => {
        await tx.execute(sql`set local work_mem = '64kB'`);
        const capture = vi.spyOn(tx, 'execute');
        const page = await listBusyThreads(tx, { limit: 10 });
        const queries = capture.mock.calls.map(([q]) => q);
        capture.mockRestore();
        const query = queries.find((q) => text(q).includes('with matched as'));
        if (!query || typeof query === 'string') throw Error('Missing page query');
        expect(text(query)).toContain('join roots r on');
        expect(text(query)).toContain("m.status = 'active'");
        expect(page.threads).toHaveLength(10);
        if (benchmark) {
          const plan = (
            await tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
              sql`explain(analyze,buffers,format json) ${query}`,
            )
          ).rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw Error('Missing plan');
          writeFileSync(
            join(tmpdir(), 'ocmgr-busy-threads-inactive-low-memory.json'),
            JSON.stringify(plan, null, 2),
          );
          expect(work(plan.Plan)).toBeLessThan(size * 200);
        }
      });
    });
  },
);
