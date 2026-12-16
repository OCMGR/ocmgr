import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ledgerRetentionCandidates } from '../src/retention.js';
import { bulkHeldEvents } from './held-bench-helpers.js';

const performance = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('ledger retention plans', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const count = performance ? 1_000_000 : 20_000;
    await t.superuser.query(
      `insert into outbound_events (workspace_id, topic, payload, created_at)
      select $1, 'member.updated', '{}', now() - interval '100 days' + n * interval '1 millisecond'
      from generate_series(1, $2::int) n`,
      [ws, count],
    );
    await t.superuser.query('update outbound_publications set published_at = created_at');
    // The ordinary fixture's eligible window is a small tenant slice, not
    // the entire ledger. Keep this fixed for the million-row benchmark.
    const other = await seedWorkspace(t.system);
    await bulkHeldEvents(t, other, 200_000, 200);
    await t.superuser.query('vacuum (analyze) outbound_events');
    for (const table of ['outbound_publications', 'event_commits'])
      await t.superuser.query(`analyze ${table}`);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('returns the oldest 1,000 eligible rows under the restricted role', async () => {
    // Production selects candidates with the tenant GUC set (pruneLedgerBatch).
    const rows = await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
      return tx.execute<{ id: string }>(ledgerRetentionCandidates(ws));
    });
    const expected = await t.superuser.query<{ id: string }>(
      `select id from outbound_events
      where workspace_id = $1 order by created_at, id limit 1000`,
      [ws],
    );
    expect(rows.rows.map((r) => r.id)).toEqual(expected.rows.map((r) => r.id));
  });

  it('seeks the covering successor without a ledger sequential scan under sweeper RLS', async () => {
    const result = await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
      return tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
        sql`explain (format json) ${ledgerRetentionCandidates(ws)}`,
      );
    });
    const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
    const diagnostic = JSON.stringify(result.rows);
    expect(plan, diagnostic).toBeDefined();
    const all = nodes(plan as Plan);
    expect(
      all.some((n) => n['Index Name'] === 'outbound_events_sink_walk_cover_idx'),
      diagnostic,
    ).toBe(true);
    expect(
      all.filter((n) => n['Relation Name'] === 'outbound_events' && n['Node Type'] === 'Seq Scan'),
      diagnostic,
    ).toEqual([]);
  });
});
