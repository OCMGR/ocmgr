/** Explain the actual preparation SELECT as the cross-workspace sweeper. */
import type { TenantDb } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { prepareEventsDelivery } from '../src/availability.js';
import type { EventsClient } from '../src/outpost.js';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: PlanNode[];
};

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'delivery preparation scan bounds',
  () => {
    it.each(['after', 'before'] as const)(
      'does bounded discovery with 100,000 failed-only rows %s the boundary',
      async (side) => {
        const t = await freshDatabase();
        try {
          const ws = await seedWorkspace(t.system);
          const boundary = '2026-01-01T00:00:00.000Z';
          const recorded = side === 'after' ? '2026-02-01' : '2025-12-01';
          await t.superuser.query(
            `insert into workspace_settings (workspace_id, events_delivery_since)
           values ($1, $2) on conflict (workspace_id) do update
           set events_delivery_since = excluded.events_delivery_since`,
            [ws, boundary],
          );
          await t.superuser.query(
            `insert into outbound_events (workspace_id, topic, payload, occurred_at, created_at)
           select $1::uuid, 'member.created', '{}'::jsonb, $2::timestamptz, $2::timestamptz
           from generate_series(1, 100000)`,
            [ws, recorded],
          );
          await t.superuser.query(
            `update outbound_publications set attempts = 9, last_error = 'permanent failure',
             publish_stopped_at = now() where workspace_id = $1`,
            [ws],
          );
          // Remove dead pending entries from fixture construction and give the
          // planner real statistics; never disable sequential scans to force it.
          await t.superuser.query('vacuum analyze outbound_publications');
          await t.superuser.query('analyze workspaces');
          await t.superuser.query('analyze workspace_settings');
          const tenant = vi.spyOn(t.db, 'tenant');
          const plans: PlanNode[] = [];
          const db: TenantDb = {
            ...t.db,
            sweeper: (fn) =>
              t.db.sweeper(async (tx) => {
                const role = await tx.execute<{ role: string }>(sql`select current_user as role`);
                expect(role.rows[0]?.role).toBe('ocmgr_sweeper');
                const query = fn(tx);
                // Registration returns a Promise; discovery returns its Drizzle
                // builder. Explain that exact SELECT before executing it normally.
                if ('getSQL' in query && typeof query.getSQL === 'function') {
                  const statement: SQL = query.getSQL();
                  const explained = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
                    sql`explain (analyze, buffers, format json) ${statement}`,
                  );
                  const root = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
                  if (!root) throw new Error('missing discovery plan');
                  plans.push(root);
                }
                return query;
              }),
          };
          const client = { health: async () => ({ ok: true }) } as unknown as EventsClient;
          expect(await prepareEventsDelivery(db, client)).toBe(false);
          expect(tenant).not.toHaveBeenCalled();
          expect(plans).toHaveLength(1);
          const root = plans[0];
          if (!root) throw new Error('missing discovery plan');
          const scans = nodes(root).filter((n) => n['Relation Name'] === 'outbound_publications');
          expect(scans).toHaveLength(1);
          expect(scans[0]?.['Index Name']).toBe('outbound_publications_delivery_pending_idx');
          expect(scans[0]?.['Index Cond']).toContain('workspace_id');
          expect(scans[0]?.['Index Cond']).toContain('created_at <');
          expect(
            scans.reduce(
              (sum, n) =>
                sum +
                (n['Actual Rows'] +
                  (n['Rows Removed by Filter'] ?? 0) +
                  (n['Rows Removed by Index Recheck'] ?? 0)) *
                  n['Actual Loops'],
              0,
            ),
          ).toBeLessThan(10);
          expect(root['Shared Hit Blocks'] + root['Shared Read Blocks']).toBeLessThan(100);
        } finally {
          await t.close();
        }
      },
    );
  },
);
