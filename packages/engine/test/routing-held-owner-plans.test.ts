/** Terminal UPDATE owner lookups stay bounded independently of tenant history. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { skipWaiting } from '../src/routing/reconnect-hold.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = { [key: string]: unknown; Plans?: Plan[] };
const work = (p: Plan): number =>
  (Number(p['Actual Rows'] ?? 0) +
    Number(p['Rows Removed by Filter'] ?? 0) +
    Number(p['Rows Removed by Join Filter'] ?? 0)) *
    Number(p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
it.skipIf(databaseUrl() === null)(
  'bounds held owner lookups without changing terminal events or tenant scope',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const report: Record<string, unknown>[] = [];
    const now = new Date('2026-10-16T00:00:00Z');
    const tables = ['members', 'identities', 'activity_events', 'deliveries', 'audit_events'];
    try {
      // The benchmark accumulates 100k actors beside two five-actor tenants.
      // Keep those tenants in the MCV list with a full shared ANALYZE sample;
      // otherwise sampling can move unseen estimates across the recovery cutoff.
      for (const table of tables)
        await t.superuser.query(
          `alter table ${table} set(autovacuum_enabled=false),alter column workspace_id set statistics 10000`,
        );
      for (const state of ['tiny', 'healthy', 'unseen', 'identities-only', 'activity-only']) {
        for (const size of state === 'tiny'
          ? [0, 1]
          : state === 'healthy'
            ? [0, 1, 25, 500]
            : [25, 500]) {
          const population = state === 'tiny' ? 5 : benchmark ? 10000 : 1000;
          await t.superuser.query('analyze');
          const ws = await seedWorkspace(t.system);
          const expected = await t.db.tenant(ws, async (tx) => {
            const c = await seedConnection(tx, 'github'),
              d = await seedConnection(tx, 'slack');
            const [rule] = await tx
              .insert(schema.routingRules)
              .values({
                name: 'Held',
                sourceKind: 'github',
                destinationConnectionId: d,
                destinationChannelId: 'C1',
              })
              .returning();
            if (!rule) throw Error('no rule');
            await tx.execute(
              sql`insert into members(id)select gen_random_uuid() from generate_series(1,${population})`,
            );
            await tx.execute(
              sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from members`,
            );
            await tx.execute(
              sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)select ${c}::uuid,id,id::text,'comment',now(),'{}' from identities`,
            );
            const actors = new Map(
              (
                await tx.execute<{ id: string; member_id: string }>(
                  sql`select id,member_id from identities`,
                )
              ).rows.map((r) => [r.id, r.member_id]),
            );
            const activities = (
              await tx.execute<{ id: string; identity_id: string }>(
                sql`select id,identity_id from activity_events order by id limit ${size}`,
              )
            ).rows;
            await tx.execute(
              sql`insert into deliveries(rule_id,activity_id,status,error,channel_id,created_at)select ${rule.id}::uuid,id,'pending','held','C1','2026-10-01' from activity_events order by id limit ${size}`,
            );
            const deliveries = (
              await tx.execute<{ id: string; activity_id: string }>(
                sql`select id,activity_id from deliveries`,
              )
            ).rows;
            const byActivity = new Map(activities.map((r) => [r.id, actors.get(r.identity_id)]));
            const erased = size > 1 ? byActivity.get(activities[0]?.id ?? '') : undefined;
            if (size > 1 && !erased) throw Error('no erased sentinel');
            if (erased)
              await tx.execute(
                sql`insert into audit_events(actor_type,action,subjects)values('system','member.redacted',jsonb_build_object('memberId',${erased}::text))`,
              );
            await tx.execute(
              sql`insert into audit_events(actor_type,action,subjects)select 'system','member.redacted',jsonb_build_object('memberId',gen_random_uuid(),'twinIdentityIds',jsonb_build_array(gen_random_uuid()))from generate_series(1,1000)`,
            );
            return {
              rule: rule.id,
              erased,
              rows: deliveries.map((r) => ({ ...r, memberId: byActivity.get(r.activity_id) })),
            };
          });
          if (state === 'healthy' || state === 'tiny') await t.superuser.query('analyze');
          else if (state !== 'unseen')
            for (const table of tables)
              if (table !== (state === 'identities-only' ? 'identities' : 'activity_events'))
                await t.superuser.query(`analyze ${table}`);
          const entry: Record<string, unknown> = { state, size };
          report.push(entry);
          meter.statements.length = 0;
          try {
            const start = performance.now();
            const count = await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              return skipWaiting(tx, undefined, 'expired', now);
            });
            entry.ms = performance.now() - start;
            entry.statements = meter.statements.length;
            expect(count).toBe(size);
            const captured = meter.statements.filter(
              (q) => q.text.startsWith('update "deliveries"') && q.text.includes('returning'),
            );
            expect(captured).toHaveLength(1);
            const query = captured[0];
            if (!query) throw Error('no update');
            entry.query = query;
            expect(query.text.includes('i.workspace_id = a.workspace_id')).toBe(
              !['tiny', 'healthy'].includes(state),
            );
            const events = await t.db.tenant(ws, (tx) =>
              tx
                .select()
                .from(schema.outboundEvents)
                .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
            );
            expect(events).toHaveLength(size - (expected.erased ? 1 : 0));
            expect(events.map((e) => e.payload.delivery_id).sort()).toEqual(
              expected.rows
                .filter((r) => r.memberId !== expected.erased)
                .map((r) => r.id)
                .sort(),
            );
            for (const event of events) {
              const row = expected.rows.find((r) => r.id === event.payload.delivery_id);
              expect(event.payload).toMatchObject({
                rule_id: expected.rule,
                activity_id: row?.activity_id,
                member_id: row?.memberId,
                status: 'skipped',
                channel_id: 'C1',
              });
            }
            entry.resultChecked = true;
            const plan = await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              const holder: { plan: { Plan: Plan } | undefined } = { plan: undefined };
              const rollback = new Error('rollback diagnostic update');
              try {
                await tx.transaction(async (sp) => {
                  await sp.execute(
                    sql`update deliveries set status='pending' where rule_id=${expected.rule}::uuid`,
                  );
                  holder.plan = (
                    await sp.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                      sql`explain(analyze,buffers,format json)${bind(query.text, query.values)}`,
                    )
                  ).rows[0]?.['QUERY PLAN'][0];
                  throw rollback;
                });
              } catch (e) {
                if (e !== rollback) throw e;
              }
              if (!holder.plan) throw Error('missing update plan');
              return holder.plan;
            });
            entry.plan = plan;
            entry.rowWork = work(plan.Plan);
            entry.buffers =
              Number(plan.Plan['Shared Hit Blocks'] ?? 0) +
              Number(plan.Plan['Shared Read Blocks'] ?? 0);
            if (benchmark) {
              expect(entry.rowWork).toBeLessThan(1000 + size * 20);
              expect(entry.buffers).toBeLessThan(5000 + size * 100);
            }
            const statuses = await t.db.tenant(ws, (tx) =>
              tx.select({ status: schema.deliveries.status }).from(schema.deliveries),
            );
            expect(statuses.every((r) => r.status === 'skipped')).toBe(true);
          } catch (e) {
            entry.error = e instanceof Error ? e.message : String(e);
            entry.cause =
              e instanceof Error && e.cause instanceof Error ? e.cause.message : undefined;
            if (e instanceof Error && 'query' in e && 'params' in e)
              entry.failedQuery = { text: e.query, values: e.params };
          }
          writeFileSync(
            join(tmpdir(), `commonfolk-held-owner-${benchmark ? 'benchmark' : 'default'}.json`),
            JSON.stringify(report, null, 2),
          );
        }
      }
    } finally {
      await t.close();
    }
    expect(
      report
        .filter((e) => e.error)
        .map((e) => ({ state: e.state, size: e.size, cause: e.cause, error: e.error })),
    ).toEqual([]);
  },
);
