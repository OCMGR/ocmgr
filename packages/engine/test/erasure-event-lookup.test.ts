import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { insertPublicationFixtures } from '../../events/test/publication-fixture.js';
import { rewriteActivityEventRefs } from '../src/redact.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

it.skipIf(databaseUrl() === null)(
  'uses the activity lookup under redactor RLS and clears it on erasure',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const id = randomUUID();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into outbound_events (topic, payload)
        select 'activity.created', jsonb_build_object('activity_id', gen_random_uuid()::text, 'ref', 'old')
        from generate_series(1, 10000)`);
        await insertPublicationFixtures(tx, [
          { topic: 'activity.created', payload: { activity_id: id, ref: 'old' }, attempts: 1 },
        ]);
      });
      await t.superuser.query('analyze outbound_events');
      await t.db.redactor(ws, async (tx) => {
        const execute = vi.spyOn(tx, 'execute');
        await rewriteActivityEventRefs(tx, [{ id, ref: 'erased:surrogate' }]);
        const query = execute.mock.calls[0]?.[0];
        execute.mockRestore();
        if (!query || typeof query === 'string') throw new Error('missing rewrite');
        // Post-rewrite replay proves index selection; it does not measure matched-update work.
        if (benchmark) {
          const plan = await tx.execute(sql`explain (analyze, format json) ${query}`);
          expect(JSON.stringify(plan.rows)).toContain('outbound_events_activity_idx');
        }
        const changed = await tx.execute<{ payload: { ref: string } }>(sql`
        select payload from outbound_events where activity_id = ${id}`);
        expect(changed.rows).toEqual([{ payload: { activity_id: id, ref: 'erased:surrogate' } }]);
        expect(
          (
            await tx.execute(
              sql`select p.delivery_body_changed from outbound_publications p
              join outbound_events e on (e.workspace_id = p.workspace_id and e.id = p.id)
              where e.activity_id = ${id}`,
            )
          ).rows,
        ).toEqual([{ delivery_body_changed: true }]);
        await tx.execute(sql`update outbound_events set payload = '{}'::jsonb,
        redacted_at = now() where activity_id = ${id}`);
        expect(
          (await tx.execute(sql`select id from outbound_events where activity_id = ${id}`)).rows,
        ).toEqual([]);
      });
    } finally {
      await t.close();
    }
  },
  120_000,
);
