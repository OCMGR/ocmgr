import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';
import { activitySummary } from '../src/activity-summary.js';

// Run in isolation with DATABASE_PERFORMANCE_BENCHMARK=1. Time the real
// tenant read including pool/transaction overhead, without timing fixture setup.
it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1' || databaseUrl() === null)(
  'compares weekly and calendar reads on very active members',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const until = '2026-12-18T23:59:59.999999Z';
      const members = [];
      for (const events of [1000, 100000, 1000000]) {
        const member = await t.db.tenant(ws, async (tx) => {
          const github = await seedIdentity(tx, await seedConnection(tx));
          for (const source of ['slack', 'discourse'] as const) {
            const connection = await seedConnection(tx, source);
            await tx.execute(sql`insert into identities (connection_id, source_kind, external_id, member_id)
              values (${connection}::uuid, ${source}::source_kind, 'active', ${github.memberId}::uuid)`);
          }
          return github.memberId;
        });
        for (let from = 1; from <= events; from += 50000) {
          await t.db.tenant(ws, async (tx) => {
            await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
              select i.connection_id,i.id,'event-'||g,'comment','2026-12-18T12:00:00Z'::timestamptz - (g % 365) * interval '1 day'
              from (select id,connection_id,row_number() over(order by id)-1 as slot from identities where member_id=${member}::uuid) i
              join generate_series(${from}::int,${Math.min(events, from + 49999)}::int) g on g%3=i.slot`);
          });
        }
        members.push({ member, events });
      }
      await t.superuser.query('vacuum analyze activity_events');
      await t.superuser.query('analyze identities');
      for (const { member, events } of members) {
        for (const [granularity, days] of [
          ['week', 168],
          ['day', 365],
        ] as const) {
          const times = [];
          let bytes = 0;
          for (let i = 0; i < 21; i++) {
            const start = performance.now();
            const summary = await t.db.tenant(ws, (tx) =>
              activitySummary(tx, { member_id: member, until, days, granularity }),
            );
            if (i > 0) times.push(performance.now() - start);
            bytes = Buffer.byteLength(JSON.stringify(summary));
            expect(summary.sources).toHaveLength(3);
            expect(summary.sources.reduce((n, s) => n + s.total, 0)).toBe(
              Math.floor(events / 365) * days + Math.min(events % 365, days - 1),
            );
            for (const s of summary.sources) {
              expect(s.buckets).toHaveLength(granularity === 'day' ? 365 : 24);
              expect(s.buckets.reduce((a, b) => a + b, 0)).toBe(s.total);
            }
          }
          times.sort((a, b) => a - b);
          console.log({
            events,
            granularity,
            days,
            bytes,
            medianMs: ((times[9] ?? 0) + (times[10] ?? 0)) / 2,
            p95Ms: times[18],
          });
        }
      }
    } finally {
      await t.close();
    }
  },
  300000,
);
