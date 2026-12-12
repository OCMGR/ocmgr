/**
 * Opt-in: DATABASE_PERFORMANCE_BENCHMARK=1 vitest run test/event-rsvps-performance.test.ts
 *
 * `analytics.event_rsvps` takes each account's latest answer per event over all of a
 * workspace's Circle RSVPs, and a security-barrier view does not get the caller's
 * event filter pushed into it. Both scorecards read it through `run_query`, which
 * refuses a plan over its cost ceiling and a statement over five seconds, so those
 * are the bounds that matter: a recipe that trips them stops working for that tenant.
 */
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ANALYTICS_COST_CEILING, runQuery } from '../src/analytics.js';

// At 20,000 members and 260,000 activity rows, the weekly recipe must stay
// under run_query's planner cost ceiling of 100,000.
const MEMBERS = 20_000;
const EVENTS = 200;
const RSVPS_PER_MEMBER = 3;
const OTHER_ACTIVITY_PER_MEMBER = 10;

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'event RSVP state at community size',
  () => {
    let t: TestDatabase;
    let ws: string;
    const recipe = (name: string) =>
      readFileSync(
        new URL(
          `../../../deploy/claude-plugin/skills/community-metrics/sql/${name}.sql`,
          import.meta.url,
        ),
        'utf8',
      );
    beforeAll(async () => {
      t = await freshDatabase();
      ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'circle');
        const run = await seedIngestRun(tx, c);
        await tx.execute(sql`with m as (
            insert into members(id) select gen_random_uuid() from generate_series(1, ${MEMBERS}) returning id
          ) insert into identities(connection_id, source_kind, external_id, member_id)
          select ${c}::uuid, 'circle', id::text, id from m`);
        await tx.execute(sql`insert into community_events(connection_id, external_id, thread_ref, title, starts_at, venue, status)
          select ${c}::uuid, 'e' || n, 'circle:event:' || n, 'Event', timestamptz '2026-09-01 10:00+00' + n * interval '1 hour', 'online', 'scheduled'
          from generate_series(1, ${EVENTS}) n`);
        await tx.execute(sql`insert into activity_events(identity_id, connection_id, ingest_run_id, external_id, type, occurred_at, thread_ref, payload)
          select i.id, ${c}::uuid, ${run}::uuid, 'r' || i.external_id || ':' || n, 'event_rsvp',
            timestamptz '2026-08-01 10:00+00', 'circle:event:' || (1 + (abs(hashtext(i.external_id)) + n) % ${EVENTS}),
            jsonb_build_object('rsvpStatus', case when n % 3 = 0 then 'no' else 'yes' end)
          from identities i cross join generate_series(1, ${RSVPS_PER_MEMBER}) n`);
        await tx.execute(sql`insert into activity_events(identity_id, connection_id, ingest_run_id, external_id, type, occurred_at)
          select i.id, ${c}::uuid, ${run}::uuid, 'c' || i.external_id || ':' || n, 'comment', timestamptz '2026-08-01 10:00+00'
          from identities i cross join generate_series(1, ${OTHER_ACTIVITY_PER_MEMBER}) n`);
        await tx.execute(sql`insert into event_rsvp_observations(connection_id, identity_id, ingest_run_id, thread_ref, rsvp_status, basis, observed_at)
          select ${c}::uuid, i.id, ${run}::uuid, 'circle:event:' || (1 + abs(hashtext(i.external_id)) % ${EVENTS}), 'withdrawn', 'circle_roster_absent', clock_timestamp()
          from identities i limit ${Math.floor(MEMBERS / 10)}`);
      });
      for (const table of ['activity_events', 'identities', 'members', 'event_rsvp_observations'])
        await t.superuser.query(`analyze ${table}`);
    }, 600_000);
    afterAll(async () => {
      await t?.close();
    });

    it('reads the view itself for a fraction of the query budget', async () => {
      const plan = await t.db.analyst(ws, (tx) =>
        tx.execute<{ 'QUERY PLAN': { Plan: { 'Total Cost': number } }[] }>(
          sql.raw('explain (format json) select * from analytics.event_rsvps'),
        ),
      );
      expect(plan.rows[0]?.['QUERY PLAN'][0]?.Plan['Total Cost']).toBeLessThan(
        ANALYTICS_COST_CEILING / 4,
      );
      const started = performance.now();
      const rows = await runQuery(t.db, ws, {
        sql: 'select count(*)::int as n from analytics.event_rsvps where is_registered',
      });
      expect(rows.rows[0]?.n).toBeGreaterThan(0);
      expect(performance.now() - started).toBeLessThan(2000);
    }, 60_000);

    it.each([
      ['event-scorecard', { 1: '2026-08-31', 2: '2026-09-14' }],
      ['weekly-scorecard', { 1: '2026-08-31', 2: 'No cohort' }],
    ])(
      '%s stays inside the query budget',
      async (name, params) => {
        const started = performance.now();
        const result = await runQuery(t.db, ws, { sql: recipe(name), params });
        expect(result.rows.length).toBeGreaterThan(0);
        expect(performance.now() - started).toBeLessThan(5000);
      },
      60_000,
    );
  },
);
