import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/index.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('new-workspace planner statistics', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('lowers the analysis threshold and the documented owner refresh fixes a stale tenant estimate', async () => {
    const tables = [
      'members',
      'identities',
      'identity_keys',
      'identity_key_counts',
      'review_items',
      'activity_events',
      'observations',
      'links',
      'sink_event_receipts',
    ];
    const { rows } = await t.superuser.query<{ reloptions: string[] }>(
      "select reloptions from pg_class where relname = any($1::text[]) and relnamespace = 'public'::regnamespace",
      [tables],
    );
    expect(rows).toHaveLength(tables.length);
    for (const row of rows)
      expect(row.reloptions).toEqual(
        expect.arrayContaining([
          'autovacuum_analyze_scale_factor=0.02',
          'autovacuum_analyze_threshold=50',
        ]),
      );
    await t.superuser.query('alter table members set (autovacuum_enabled = false)');
    const existing = await seedWorkspace(t.system);
    await t.db.tenant(existing, (tx) =>
      tx.insert(schema.members).values(Array.from({ length: 500 }, () => ({}))),
    );
    await t.superuser.query('analyze public.members');
    const fresh = await seedWorkspace(t.system);
    await t.db.tenant(fresh, (tx) =>
      tx.insert(schema.members).values(Array.from({ length: 500 }, () => ({}))),
    );
    const estimate = () =>
      t.db.tenant(fresh, async (tx) => {
        const plan = await tx.execute<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }>(
          sql`explain (format json) select id from members`,
        );
        return plan.rows[0]?.['QUERY PLAN'][0]?.Plan['Plan Rows'];
      });
    expect(await estimate()).toBe(1);
    await t.superuser.query(
      'analyze public.members, public.identities, public.identity_keys, public.identity_key_counts, public.review_items, public.activity_events, public.observations, public.links',
    );
    expect(await estimate()).toBe(500);
  });
});
