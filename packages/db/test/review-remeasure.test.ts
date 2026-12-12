/**
 * Independent re-measurement (see packages/engine/test/review-remeasure.test.ts)
 * of transaction setup round trips and receipt replay WAL.
 * Opt-in: DATABASE_PERFORMANCE_BENCHMARK=1.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createDb, type Tx } from '../src/tenant.js';
import { createUsageWriter } from '../src/usage.js';
import { databaseUrl, freshDatabase, seedWorkspace } from './harness.js';

const label = process.env.REVIEW_LABEL ?? 'run';
const results: Record<string, unknown> = {};
const save = () =>
  writeFileSync(
    join(tmpdir(), `ocmgr-review-remeasure-db-${label}.json`),
    JSON.stringify(results, null, 2),
  );

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'review re-measurement (db)',
  () => {
    it('client round trips for one SELECT in each scoped transaction', async () => {
      const t = await freshDatabase();
      try {
        const ws = await seedWorkspace(t.system);
        const pool = new pg.Pool({ connectionString: t.url, max: 1 });
        const client = await pool.connect();
        const query = vi.spyOn(client, 'query');
        client.release();
        const db = createDb(pool);
        const inspect = async (tx: Tx) => (await tx.execute(sql`select 1`)).rows;
        try {
          for (const scope of [
            'tenant',
            'redactor',
            'analyst',
            'sweeper',
            'keyResolution',
          ] as const) {
            query.mockClear();
            if (scope === 'sweeper' || scope === 'keyResolution') await db[scope](inspect);
            else await db[scope](ws, inspect);
            results[`round-trips-${scope}`] = query.mock.calls.length;
          }
        } finally {
          query.mockRestore();
          await pool.end();
        }
        save();
      } finally {
        await t.close();
      }
    }, 300_000);

    it('replaying 500 existing destination successes among 50,000 receipts', async () => {
      const t = await freshDatabase();
      try {
        const ws = await seedWorkspace(t.system);
        const sentAt = new Date('2026-09-20T12:00:00Z');
        await t.db.tenant(ws, async (tx) => {
          await tx.execute(sql`insert into outbound_events(topic,payload)
            select 'member.updated','{}'::jsonb from generate_series(1,50000)`);
        });
        await t.superuser.query(
          `insert into destination_usage_receipts(workspace_id,event_id,destination_id,sent_at)
           select workspace_id,id,'dest-1',$1::timestamptz from outbound_events where workspace_id=$2::uuid`,
          [sentAt.toISOString(), ws],
        );
        await t.superuser.query('vacuum analyze destination_usage_receipts');
        await t.superuser.query('checkpoint');
        const replay = (
          await t.superuser.query<{ id: string }>(
            'select event_id as id from destination_usage_receipts where workspace_id=$1::uuid order by event_id limit 500',
            [ws],
          )
        ).rows.map((r) => ({ eventId: r.id, destinationId: 'dest-1', sentAt }));
        const writer = createUsageWriter(t.pool);
        const runs: { walBytes: number; ms: number; updatedVersions: number }[] = [];
        for (let n = 0; n < 3; n++) {
          const before = (
            await t.superuser.query<{ lsn: string }>('select pg_current_wal_insert_lsn()::text lsn')
          ).rows[0]?.lsn;
          const xid = (
            await t.superuser.query<{ x: string }>('select (txid_current() % 4294967296)::text x')
          ).rows[0]?.x;
          const start = performance.now();
          await writer.recordDestinationSuccesses(ws, replay);
          const ms = performance.now() - start;
          const wal = (
            await t.superuser.query<{ bytes: string }>(
              'select pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1::pg_lsn)::text bytes',
              [before],
            )
          ).rows[0]?.bytes;
          const touched = (
            await t.superuser.query<{ n: string }>(
              `select count(*)::text n from destination_usage_receipts
               where workspace_id=$1::uuid and xmin::text::bigint > $2::bigint`,
              [ws, xid],
            )
          ).rows[0]?.n;
          runs.push({ walBytes: Number(wal), ms, updatedVersions: Number(touched) });
        }
        const [count] = (
          await t.superuser.query<{ n: number }>(
            'select count(*)::int n from destination_usage_receipts',
          )
        ).rows;
        expect(count?.n).toBe(50000);
        results['receipt-replay-500'] = {
          walBytes: runs.map((r) => r.walBytes),
          ms: runs.map((r) => Math.round(r.ms * 10) / 10),
          updatedVersions: runs.map((r) => r.updatedVersions),
        };
        save();
      } finally {
        await t.close();
      }
    }, 600_000);
  },
);
