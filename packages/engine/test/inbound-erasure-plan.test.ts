/**
 * Erasure's replay-family lookup is an index range, not a table scan.
 * It runs under the graph lock once per attributed delivery; a
 * `starts_with(provider_event_id, base || …)` predicate would scan every
 * workspace's log under this collation. EXPLAIN as the redactor, under row
 * security, over a seeded log with fresh statistics.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { replaySiblings } from '../src/inbound.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};
const nodes = (p: PlanNode): PlanNode[] => [p, ...(p.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('replay family lookup plan', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    // Mostly originals, some replays, as a transport log is.
    await t.superuser.query(
      `insert into inbound_events (workspace_id, connection_id, provider_event_id, verified, payload)
       select $1::uuid, $2::uuid,
              case when n % 20 = 0 then 'evt-' || (n / 20) || '#replay-' || gen_random_uuid() || '-1'
                   else 'evt-' || n end,
              true, '{}'::jsonb
       from generate_series(1, 40000) n`,
      [ws, connectionId],
    );
    await t.superuser.query('analyze inbound_events');
  });
  afterAll(async () => {
    await t?.close();
  });

  it('reads a family by a range on the replay index', async () => {
    await t.db.redactor(ws, async (tx) => {
      const query = replaySiblings(tx, connectionId, 'evt-77');
      const actual = (await tx.execute<{ id: string }>(query)).rows.map((r) => r.id);
      const expected = (
        await tx.execute<{ id: string }>(
          sql`select id from inbound_events where connection_id=${connectionId}::uuid and split_part(provider_event_id,'#replay-',1)='evt-77' and provider_event_id like '%#replay-%'`,
        )
      ).rows.map((r) => r.id);
      expect(actual).toHaveLength(1);
      expect(actual.sort()).toEqual(expected.sort());
      if (!benchmark) return;
      const rows = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
        sql`explain (format json) ${query}`,
      );
      const root = rows.rows[0]?.['QUERY PLAN'][0]?.Plan;
      if (root === undefined) throw new Error('no plan');
      const plan = nodes(root);
      expect(plan.filter((n) => n['Node Type'] === 'Seq Scan')).toEqual([]);
      expect(plan.some((n) => n['Index Name'] === 'inbound_events_replay_base_idx')).toBe(true);
    });
  });
});
