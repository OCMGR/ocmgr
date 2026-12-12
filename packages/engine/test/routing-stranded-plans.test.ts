/** Actual stranded recovery semantics, plus benchmark-only pre-write SELECT plans. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { strandedDeliveries } from '../src/routing/recovery.js';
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
it.skipIf(databaseUrl() === null)(
  'preserves populated stranded recovery across independent statistics states',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const report: Record<string, unknown>[] = [];
    const now = new Date('2026-10-16T12:00:00Z');
    const tables = [
      'members',
      'identities',
      'activity_events',
      'deliveries',
      'routing_rules',
      'audit_events',
    ];
    try {
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const cases = [
        ...['healthy', 'unseen', 'identities', 'activity_events'].flatMap((state) =>
          ['pending', 'expired', 'stopped'].map((mode) => ({
            state,
            mode,
            population: benchmark ? 10000 : 160,
            size: 100,
          })),
        ),
        ...[0, 1].flatMap((size) =>
          ['pending', 'expired'].map((mode) => ({ state: 'tiny', mode, population: 5, size })),
        ),
      ];
      for (const c of cases) {
        await t.superuser.query('analyze');
        const ws = await seedWorkspace(t.system);
        const seeded = await t.db.tenant(ws, async (tx) => {
          const source = await seedConnection(tx, 'github'),
            destination = await seedConnection(tx, 'slack');
          const [rule] = await tx
            .insert(schema.routingRules)
            .values({
              name: 'stranded',
              sourceKind: 'github',
              destinationConnectionId: destination,
              destinationChannelId: 'C1',
              enabled: c.mode !== 'stopped',
            })
            .returning();
          if (!rule) throw Error('no rule');
          await tx.execute(
            sql`insert into members(id)select gen_random_uuid()from generate_series(1,${c.population})`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${source}::uuid,'github',id::text,id from members`,
          );
          await tx.execute(
            sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,payload)select ${source}::uuid,id,id::text,'comment',now(),'{}' from identities`,
          );
          const created = new Date(now.getTime() - (c.mode === 'expired' ? 48 : 2) * 3600000);
          await tx.execute(
            sql`insert into deliveries(destination_connection_id,rule_id,activity_id,status,channel_id,created_at,updated_at)select ${destination}::uuid, ${rule.id}::uuid,id,'pending','C1',${created.toISOString()}::timestamptz,${created.toISOString()}::timestamptz from activity_events order by id limit ${c.size}`,
          );
          const rows = (
            await tx.execute<{ id: string; member_id: string }>(
              sql`select d.id,i.member_id from deliveries d join activity_events a on a.id=d.activity_id join identities i on i.id=a.identity_id order by d.id`,
            )
          ).rows;
          const erased = c.size > 1 ? rows[0]?.member_id : undefined;
          if (erased)
            await tx.execute(
              sql`insert into audit_events(actor_type,action,subjects)values('system','member.redacted',jsonb_build_object('memberId',${erased}::text))`,
            );
          return { rows, erased };
        });
        for (const table of tables)
          if (
            c.state === 'healthy' ||
            c.state === 'tiny' ||
            (c.state !== 'unseen' && c.state !== table)
          )
            await t.superuser.query(`analyze ${table}`);
        const entry: Record<string, unknown> = { ...c };
        report.push(entry);
        meter.statements.length = 0;
        try {
          await db.tenant(ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            await tx.execute(sql`savepoint recovery_before`);
            meter.statements.length = 0;
            const started = performance.now();
            const offered = await strandedDeliveries(tx, now, 100);
            entry.operationMs = performance.now() - started;
            const captured = [...meter.statements];
            entry.statementCount = captured.length;
            const expectedOffered =
              c.mode === 'pending'
                ? seeded.rows.filter((r) => r.member_id !== seeded.erased).map((r) => r.id)
                : [];
            // Every fixture delivery has the same created_at, so the promised
            // oldest-first tuple order is exactly the seeded delivery-id order.
            expect(offered).toEqual(expectedOffered);
            const final = (
              await tx.execute<{ id: string; status: string; updated_at: Date | string }>(
                sql`select id,status,updated_at from deliveries`,
              )
            ).rows;
            for (const row of final) {
              expect(row.status).toBe(expectedOffered.includes(row.id) ? 'pending' : 'skipped');
              expect(new Date(row.updated_at).toISOString()).toBe(now.toISOString());
            }
            const events = (
              await tx.execute<{
                payload: { delivery_id: string; member_id: string; status: string };
              }>(sql`select payload from outbound_events where topic='routing.delivered'`)
            ).rows;
            const expectedEvents = seeded.rows.filter(
              (r) => !expectedOffered.includes(r.id) && r.member_id !== seeded.erased,
            );
            expect(events.map((e) => e.payload.delivery_id).sort()).toEqual(
              expectedEvents.map((r) => r.id).sort(),
            );
            for (const event of events) {
              expect(event.payload.status).toBe('skipped');
              expect(event.payload.member_id).toBe(
                expectedEvents.find((r) => r.id === event.payload.delivery_id)?.member_id,
              );
            }
            entry.offered = offered.length;
            entry.announced = events.length;
            entry.resultChecked = true;
            await tx.execute(sql`rollback to savepoint recovery_before`);
            const selects = captured.filter(
              (q) =>
                q.text.includes('from deliveries join routing_rules') &&
                q.text.includes('for update of deliveries skip locked'),
            );
            // Recent rows fill the first selection only at the full100 limit.
            // A smaller recent result still walks a nonempty cursor page and
            // runs the old-range SELECT, even when that SELECT returns no rows.
            // Empty cursor pages (including tiny expired0) never run it.
            const expectedSelects = c.size > 0 && (c.mode === 'expired' || c.size < 100) ? 2 : 1;
            expect(selects).toHaveLength(expectedSelects);
            expect(selects.every((q) => q.text.includes('left join lateral'))).toBe(
              c.state !== 'healthy' && c.state !== 'tiny',
            );
            const terminalWrites = captured.filter(
              (q) => q.text.startsWith('update "deliveries"') && q.values.includes('skipped'),
            );
            expect(terminalWrites).toHaveLength(
              c.size > 0 && (c.mode !== 'pending' || c.size > 1) ? 1 : 0,
            );
            entry.plans = [];
            if (benchmark)
              for (const q of selects) {
                const plan = (
                  await tx.execute(
                    sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                  )
                ).rows;
                (entry.plans as unknown[]).push({ text: q.text, values: q.values, plan });
                type Plan = {
                  'Actual Rows'?: number;
                  'Actual Loops'?: number;
                  'Rows Removed by Filter'?: number;
                  'Rows Removed by Join Filter'?: number;
                  Plans?: Plan[];
                };
                const root = (plan[0]?.['QUERY PLAN'] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
                if (!root) throw Error('missing recovery plan');
                const work = (node: Plan): number =>
                  ((node['Actual Rows'] ?? 0) +
                    (node['Rows Removed by Filter'] ?? 0) +
                    (node['Rows Removed by Join Filter'] ?? 0)) *
                    (node['Actual Loops'] ?? 0) +
                  (node.Plans ?? []).reduce((n, child) => n + work(child), 0);
                // A 100-card recovery uses at most 1,710 node-row visits;
                // tenant rescans would exceed 900k. Keep a per-card bound.
                expect(work(root)).toBeLessThan(200 + c.size * 50);
              }
            await tx.execute(sql`rollback to savepoint recovery_before`);
          });
        } catch (error) {
          entry.error = String(error);
          entry.cause = String((error as { cause?: unknown })?.cause);
        }
        writeFileSync(
          join(tmpdir(), 'commonfolk-routing-stranded-plans.json'),
          JSON.stringify(report, null, 2),
        );
      }
    } finally {
      await t.close();
    }
    expect(report.filter((r) => r.error)).toEqual([]);
  },
  180000,
);
