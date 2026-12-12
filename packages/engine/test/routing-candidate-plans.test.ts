/** Actual routing work bounds across independently refreshed statistics. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { notErasedIdentitySql } from '../src/erasedGuard.js';
import { evaluateActivity, routingCandidate } from '../src/routing/evaluation.js';
import { unroutedActivityIds } from '../src/routing/queries.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const population = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 2000 : 600;
function rowWork(plan: Record<string, unknown>): number {
  const own =
    (Number(plan['Actual Rows'] ?? 0) +
      Number(plan['Rows Removed by Filter'] ?? 0) +
      Number(plan['Rows Removed by Join Filter'] ?? 0)) *
    Number(plan['Actual Loops'] ?? 0);
  return (
    own +
    ((plan.Plans ?? []) as Record<string, unknown>[]).reduce(
      (sum, child) => sum + rowWork(child),
      0,
    )
  );
}

it.skipIf(databaseUrl() === null)(
  'bounds actual routing and recovery while preserving erasure exclusions',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    try {
      const tables = [
        'members',
        'identities',
        'activity_events',
        'activity_tags',
        'tags',
        'member_tags',
        'deliveries',
        'audit_events',
      ];
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        return db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx, 'github');
          await tx.execute(sql`with m as(insert into members(id)select gen_random_uuid()from generate_series(1,${population})returning id)
     insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from m`);
          await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,thread_ref,payload)
     select ${c}::uuid,id,id::text||':'||g,case when g=1 then 'issue_opened'else 'comment'end,
       '2026-10-01'::timestamptz+g*interval '1 minute',id::text,'{}'::jsonb from identities cross join generate_series(1,3)g`);
          const tag = (
            await tx.execute<{ id: string }>(
              sql`insert into tags(name)values('question')returning id`,
            )
          ).rows[0]?.id;
          if (!tag) throw Error('missing tag');
          await tx.execute(
            sql`insert into activity_tags(activity_event_id,tag_id)select id,${tag}::uuid from activity_events where type='issue_opened'`,
          );
          await tx.execute(
            sql`insert into member_tags(member_id,tag_id)select id,${tag}::uuid from members`,
          );
          const destination = await seedConnection(tx, 'slack');
          const rule = (
            await tx.execute<{
              id: string;
            }>(sql`insert into routing_rules(name,source_kind,destination_connection_id,destination_channel_id)
          values('Diagnostic','github',${destination}::uuid,'C1')returning id`)
          ).rows[0]?.id;
          if (!rule) throw Error('missing rule');
          await tx.execute(sql`insert into deliveries(rule_id,activity_id,status)
          select ${rule}::uuid,id,'sent'::delivery_status from activity_events order by id offset 20`);
          const events = (
            await tx.execute<{ id: string }>(
              sql`select id from activity_events where type='comment'order by id limit 2`,
            )
          ).rows.map((r) => r.id);
          return { ws, tag, events };
        });
      };
      const healthy = await seed();
      for (const table of tables) await t.superuser.query(`analyze ${table}`);
      const unseen = await seed();
      for (const [state, f, analyse] of [
        ['healthy', healthy, []],
        ['unseen', unseen, []],
        ['identities-current', unseen, ['identities']],
        ['activity-current', unseen, ['activity_events']],
        ['assignments-current', unseen, ['activity_tags']],
        ['all-current', unseen, ['deliveries']],
      ] as const) {
        for (const table of analyse) await t.superuser.query(`analyze ${table}`);
        for (const operation of ['candidate', 'evaluate', 'unrouted']) {
          measured.statements.length = 0;
          const attempts: { text: string; values: unknown[] }[] = [];
          const start = performance.now();
          const entry: Record<string, unknown> = { state, operation };
          reports.push(entry);
          try {
            entry.result = await db.tenant(f.ws, async (original) => {
              const tx = new Proxy(original, {
                get(target, prop, receiver) {
                  if (prop === 'execute')
                    return (query: SQL) => {
                      const compiled = new PgDialect().sqlToQuery(query);
                      attempts.push({ text: compiled.sql, values: compiled.params });
                      return target.execute(query);
                    };
                  const value = Reflect.get(target, prop, receiver);
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }) as TenantTx;
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              if (operation === 'unrouted') {
                const ids = await unroutedActivityIds(tx, { limit: 100 });
                expect(ids).toHaveLength(20);
                return ids;
              }
              const id = f.events[0];
              if (!id) throw Error('missing event');
              if (operation === 'evaluate') return evaluateActivity(tx, id);
              const result = await routingCandidate(tx, id);
              expect(result?.activityTags).toEqual([f.tag]);
              expect(result?.firstOnSource).toBe(false);
              return result;
            });
          } catch (error) {
            entry.error = String(error);
            entry.cause = String((error as { cause?: unknown }).cause);
            throw error;
          }
          entry.ms = performance.now() - start;
          const captured = attempts.filter(
            (s) =>
              !s.text.trimStart().startsWith('explain') &&
              !s.text.includes('_sample') &&
              (s.text.includes('from "activity_events"') ||
                s.text.includes('from activity_events') ||
                s.text.includes('from member_tags') ||
                s.text.includes('from activity_tags')),
          );
          const plans: unknown[] = [];
          entry.plans = plans;
          if (benchmark)
            for (const read of captured) {
              const query = sql.join(
                read.text
                  .split(/\$(\d+)/)
                  .map((p, i) =>
                    i % 2 ? sql`${sql.param(read.values[Number(p) - 1])}` : sql.raw(p),
                  ),
                sql``,
              );
              try {
                const p = await db.tenant(f.ws, async (tx) => {
                  await tx.execute(sql`set local statement_timeout='5s'`);
                  return (await tx.execute(sql`explain(analyze,buffers,format json)${query}`)).rows;
                });
                plans.push({ query: read.text, plan: p });
                const root = (
                  p[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[] | undefined
                )?.[0]?.Plan;
                expect(root).toBeDefined();
                const buffers =
                  Number(root?.['Shared Hit Blocks'] ?? 0) +
                  Number(root?.['Shared Read Blocks'] ?? 0);
                expect(buffers).toBeLessThan(operation === 'unrouted' ? population * 20 : 1000);
                if (root)
                  expect(rowWork(root)).toBeLessThan(
                    operation === 'unrouted' ? population * 40 : 20000,
                  );
              } catch (error) {
                plans.push({
                  query: read.text,
                  error: String(error),
                  cause: String((error as { cause?: unknown }).cause),
                });
                throw error;
              }
            }
        }
      }
      const erased = await seed();
      const subjects = await db.tenant(erased.ws, async (tx) => {
        const rows = (
          await tx.execute<{ id: string; member_id: string; event_id: string }>(sql`
          select i.id, i.member_id, a.id as event_id from identities i
          join activity_events a on a.identity_id=i.id where a.external_id=i.id::text||':2'
          order by i.id limit 6
        `)
        ).rows;
        expect(rows).toHaveLength(6);
        const [live, direct, holder, twin, duplicate, malformed] = rows;
        if (!live || !direct || !holder || !twin || !duplicate || !malformed)
          throw Error('missing erasure subjects');
        await tx.execute(sql`insert into audit_events(action,actor_type,subjects)
          select 'member.updated','system','{}'::jsonb from generate_series(1,5000)`);
        await tx.execute(sql`insert into audit_events(action,actor_type,subjects)
          select 'member.redacted','system',jsonb_build_object('memberId',gen_random_uuid()::text)
          from generate_series(1,100)`);
        for (const subjects of [
          { memberId: direct.member_id, twinIdentityIds: [twin.id] },
          { memberId: holder.member_id, tombstoneOf: direct.member_id },
          { memberId: duplicate.member_id },
          { memberId: duplicate.member_id },
          {
            memberId: '00000000-0000-0000-0000-000000000001',
            twinIdentityIds: { malformed: malformed.id },
          },
        ])
          await tx.execute(sql`insert into audit_events(action,actor_type,subjects)
          values('member.redacted','system',${JSON.stringify(subjects)}::jsonb)`);
        return rows;
      });
      const crossTenantEvent = subjects[0]?.event_id;
      if (!crossTenantEvent) throw Error('missing live subject');
      for (const state of ['stale', 'current']) {
        if (state === 'current')
          for (const table of tables) await t.superuser.query(`analyze ${table}`);
        for (const [index, subject] of subjects.entries()) {
          const start = performance.now();
          const result = await db.tenant(erased.ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            return routingCandidate(tx, subject.event_id);
          });
          expect(result === undefined, `${state} erasure case ${index}`).toBe(
            index >= 1 && index <= 4,
          );
          reports.push({
            state: `erasure-${state}`,
            index,
            ms: performance.now() - start,
            excluded: result === undefined,
          });
        }
        for (const bounded of [false, true])
          await db.tenant(erased.ws, async (tx) => {
            const subject = subjects[0];
            if (!subject) throw Error('missing live subject');
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            const query = sql`select ${notErasedIdentitySql(sql`i.id`, bounded ? sql`i.workspace_id` : undefined)} as live
            from identities i where i.id=${subject.id}::uuid`;
            expect((await tx.execute<{ live: boolean }>(query)).rows[0]?.live).toBe(true);
            reports.push({
              state: `erasure-${state}`,
              bounded,
              plan: benchmark
                ? (await tx.execute(sql`explain(analyze,buffers,format json)${query}`)).rows
                : undefined,
            });
          });
        expect(
          await db.tenant(healthy.ws, (tx) => routingCandidate(tx, crossTenantEvent)),
        ).toBeUndefined();
      }
    } finally {
      writeFileSync(join(tmpdir(), 'ocmgr-routing-candidate-plans.json'), JSON.stringify(reports));
      await t.close();
    }
  },
  120000,
);
