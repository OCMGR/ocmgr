import { createDb, schema } from '@ocmgr/db';
import { listEvents } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listDeliveries } from '../src/routing/queries.js';
import { listSinkDeliveries } from '../src/sinks/queries.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

describe.skipIf(databaseUrl() === null)('event order diagnostic', () => {
  let t: TestDatabase;
  let ws: string;
  let rule: string;
  let sink: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const i = await seedIdentity(tx, c);
      rule =
        (
          await tx
            .insert(schema.routingRules)
            .values({
              name: 'order',
              sourceKind: 'github',
              destinationConnectionId: c,
              destinationChannelId: 'C1',
            })
            .returning()
        )[0]?.id ?? '';
      sink =
        (
          await tx
            .insert(schema.sinks)
            .values({ name: 'order', kind: 'warehouse', mapping: 'test', connectionId: c })
            .returning()
        )[0]?.id ?? '';
      await tx.execute(
        sql`insert into outbound_events(topic,payload,occurred_at) select 'member.updated','{}',now()-n*interval '1 second' from generate_series(1,3000) n`,
      );
      await tx.execute(
        sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at) select ${c}::uuid,${i.id}::uuid,n::text,'comment',now()-n*interval '1 second' from generate_series(1,3000) n`,
      );
      await tx.execute(
        sql`insert into deliveries(rule_id,activity_id,created_at) select ${rule}::uuid,id,occurred_at from activity_events`,
      );
      await tx.execute(
        sql`insert into sink_deliveries(sink_id,event_id,subject_kind,organisation_id,created_at) select ${sink}::uuid,gen_random_uuid(),'organisation',gen_random_uuid(),now()-n*interval '1 second' from generate_series(1,3000) n`,
      );
    });
    for (const name of [
      'outbound_events',
      'outbound_publications',
      'activity_events',
      'deliveries',
      'sink_deliveries',
      'routing_rules',
      'identities',
    ])
      await t.superuser.query(`vacuum analyze ${name}`);
  });
  afterAll(async () => await t?.close());
  it('uses bounded index reads for event, rule and sink history pages', async () => {
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const scenarios = [
      { table: 'outbound_events', run: () => db.tenant(ws, (tx) => listEvents(tx, { limit: 25 })) },
      {
        table: 'deliveries',
        run: () => db.tenant(ws, (tx) => listDeliveries(tx, { ruleId: rule, limit: 25 })),
      },
      {
        table: 'sink_deliveries',
        run: () => db.tenant(ws, (tx) => listSinkDeliveries(tx, { sinkId: sink, limit: 25 })),
      },
    ];
    for (const scenario of scenarios) {
      measured.statements.length = 0;
      const result = await scenario.run();
      const rows = 'events' in result ? result.events : result.deliveries;
      const expected = await t.db.tenant(ws, async (tx) =>
        (
          await tx.execute<{ id: string }>(
            sql`select id from ${sql.identifier(scenario.table)} order by ${sql.raw(scenario.table === 'outbound_events' ? 'occurred_at desc,id desc' : 'created_at desc,id')} limit 25`,
          )
        ).rows.map((r) => r.id),
      );
      expect(rows).toHaveLength(25);
      expect(rows.map((row) => row.id)).toEqual(expected);
      const query = [...measured.statements].reverse().find(
        (q) =>
          // Event history reads publication state through the outbound_event_read view.
          (q.text.includes(`"${scenario.table}"`) ||
            (scenario.table === 'outbound_events' && q.text.includes('"outbound_event_read"'))) &&
          /limit/i.test(q.text),
      );
      expect(query).toBeDefined();
      if (!query) throw new Error('Missing page query');
      if (!benchmark) continue;
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query('set local role ocmgr_app');
        await client.query("select set_config('app.workspace_id',$1,true)", [ws]);
        const result = await client.query(
          `explain(analyze,buffers,format json) ${query.text}`,
          query.values,
        );
        const plan = result.rows[0]['QUERY PLAN'][0].Plan;
        // A page should touch a bounded index prefix, not sort all 3,000 rows.
        // Event pages then read publication state for their own rows only:
        // one primary-key probe (about three blocks) per returned row.
        const bound = scenario.table === 'outbound_events' ? 100 + 4 * 26 : 100;
        expect(plan['Shared Hit Blocks'], scenario.table).toBeLessThan(bound);
        expect(plan['Actual Rows']).toBeGreaterThanOrEqual(25);
      } finally {
        await client.query('rollback');
        client.release();
      }
    }
  });
});
