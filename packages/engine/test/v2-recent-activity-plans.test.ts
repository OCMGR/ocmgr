/** Optional recent activities must read a bounded prefix of each account's history. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { contactPage, oneContact } from '../../../apps/api/src/v2/contacts.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const tables = ['members', 'member_profiles', 'identities', 'activity_events'];
type Plan = {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((sum, child) => sum + work(child), 0);
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
const options = {
  limit: 25,
  direction: 'asc' as const,
  cols: new Set(['recentactivities']),
  wantsRecordCount: false,
  publicUrl: 'https://example.test',
};

it.skipIf(databaseUrl() === null)(
  'returns exact recent activity pages across history, account fanout, erasure and independent statistics',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const report: unknown[] = [];
    try {
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const shapes = [
        { name: 'tiny', members: 2, accounts: 1, history: 3, tied: false },
        { name: 'deep', members: 30, accounts: 3, history: benchmark ? 1000 : 20, tied: false },
        { name: 'fanout', members: 2, accounts: 60, history: 12, tied: false },
        { name: 'ties', members: 4, accounts: 3, history: 20, tied: true },
      ];
      for (const shape of shapes)
        for (const state of shape.name === 'deep'
          ? ['healthy', 'unseen', 'identities', 'activity_events']
          : ['healthy', 'unseen']) {
          await t.superuser.query('analyze');
          const ws = await seedWorkspace(t.system);
          const fixture = await t.db.tenant(ws, async (tx) => {
            const connection = await seedConnection(tx);
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${shape.members + 2})`,
            );
            const members = (
              await tx.execute<{ id: string }>(sql`select id from members order by id`)
            ).rows.map((r) => r.id);
            const erasedMember = members.at(-1),
              emptyMember = members[0],
              twinMember = members[1];
            if (!erasedMember || !emptyMember || !twinMember)
              throw new Error('missing seeded members');
            await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select ${connection}::uuid,'github',m.id::text||':'||n,m.id from members m cross join generate_series(1,${shape.accounts}) n`);
            // One member has accounts but no activity. Every other account has history,
            // including passive events and retained null payloads, both still visible.
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,ref,payload)
          select ${connection}::uuid,i.id::text||':'||n,i.id,
          case when n%2=0 then 'created_post' else 'viewed_post' end,
          '2026-01-01'::timestamptz + (case when ${shape.tied} then 0 else n end)*interval '1 second',
          'https://example.test/'||n,case when n%2=0 then null else '{}'::jsonb end
          from identities i cross join generate_series(1,${shape.history}) n where i.member_id<>${emptyMember}::uuid`);
            const twin = (
              await tx.execute<{ id: string }>(
                sql`select id from identities where member_id=${members[1]}::uuid order by id limit 1`,
              )
            ).rows[0]?.id;
            if (!twin) throw new Error('missing seeded twin');
            await tx.execute(sql`insert into audit_events(actor_type,action,subjects)
          values('system','member.redacted',jsonb_build_object('memberId',${erasedMember}::text,'twinIdentityIds',jsonb_build_array(${twin}::text)))`);
            const rows = (
              await tx.execute<{
                member_id: string;
                identity_id: string;
                id: string;
                occurred_at: Date | string;
              }>(
                sql`select i.member_id,a.identity_id,a.id,a.occurred_at from activity_events a join identities i on i.id=a.identity_id`,
              )
            ).rows;
            const expected = new Map(
              members.filter((id) => id !== erasedMember).map((id) => [id, [] as typeof rows]),
            );
            for (const row of rows)
              if (row.identity_id !== twin) expected.get(row.member_id)?.push(row);
            for (const list of expected.values())
              list.sort(
                (a, b) =>
                  new Date(b.occurred_at).valueOf() - new Date(a.occurred_at).valueOf() ||
                  a.id.localeCompare(b.id),
              );
            return {
              members: [...expected.keys()],
              expected,
              emptyMember,
              twinMember,
            };
          });
          for (const table of tables)
            if (state === 'healthy' || (state !== 'unseen' && state !== table))
              await t.superuser.query(`analyze ${table}`);
          for (const mode of ['one', 'page', 'next', 'all', 'empty', 'single-contact'] as const) {
            const offset = mode === 'next' ? 25 : mode === 'empty' ? fixture.members.length : 0;
            const limit = mode === 'one' ? 1 : mode === 'all' ? 100 : 25;
            meter.statements.length = 0;
            const start = performance.now();
            const contacts = await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              return mode === 'single-contact'
                ? [await oneContact(tx, fixture.twinMember, options)]
                : (await contactPage(tx, { ...options, limit, offset })).contacts;
            });
            const ms = performance.now() - start;
            const expectedIds =
              mode === 'single-contact'
                ? [fixture.twinMember]
                : fixture.members.slice(offset, offset + limit);
            expect(contacts.map((c) => c?.id)).toEqual(expectedIds.map((id) => `c_${id}`));
            for (const c of contacts) {
              if (!c) throw new Error('missing contact');
              const expected = fixture.expected.get(c.id.slice(2));
              if (!expected) throw new Error('unexpected contact');
              expect(c.recentActivities?.map((a) => a.id)).toEqual(
                expected.slice(0, 5).map((a) => `a_${a.id}`),
              );
            }
            const statements = [...meter.statements];
            const recent = statements.filter(
              (q) => q.text.includes('p(member_id)') && q.text.includes('limit 5'),
            );
            expect(recent).toHaveLength(expectedIds.length ? 1 : 0);
            const plans: unknown[] = [];
            if (benchmark)
              for (const q of recent) {
                const plan = await t.db.tenant(ws, async (tx) => {
                  await tx.execute(sql`set local statement_timeout='5s'`);
                  const result = (
                    await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json) ${bind(q.text, q.values)}`,
                    )
                  ).rows[0]?.['QUERY PLAN'][0];
                  if (!result) throw new Error('missing query plan');
                  return result;
                });
                const scale = Math.max(1, expectedIds.length * shape.accounts);
                expect(work(plan.Plan)).toBeLessThan(scale * 150 + 2000);
                expect(
                  (plan.Plan['Shared Hit Blocks'] ?? 0) + (plan.Plan['Shared Read Blocks'] ?? 0),
                ).toBeLessThan(scale * 40 + 500);
                plans.push(plan);
              }
            report.push({ shape, state, mode, ms, contacts: contacts.length, statements, plans });
          }
        }
    } finally {
      writeFileSync(
        join(tmpdir(), `commonfolk-v2-recent-activity-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(report, null, 2),
      );
      await t.close();
    }
  },
  180000,
);
