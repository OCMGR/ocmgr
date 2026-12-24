import {
  installRegistry,
  type MetricName,
  type ObservableGauge,
  STATISTICS_SQL,
} from '@ocmgr/telemetry';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { S3Target, SendOptions } from '../../../packages/cli/src/commands/backup-s3.js';
import { parseLsn } from '../../../packages/cli/src/restore-projection.js';
import {
  createTelemetrySampler,
  type SamplerOpsDb,
} from '../../../packages/cli/src/telemetry-sampler.js';
import {
  databaseUrl,
  freshDatabase,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';

const url = 'https://catalog-key:catalog-secret@catalog.invalid/bucket/archive';
const id = '20261208T150000';

describe.skipIf(!databaseUrl())('restore and archive gauges on a real Postgres', () => {
  let t: TestDatabase;
  let client: pg.PoolClient;
  beforeAll(async () => {
    t = await freshDatabase();
    client = await t.pool.connect();
  });
  afterAll(async () => {
    client?.release();
    await t?.close();
  });

  it('reads the current LSN and archiver state with the sampler SQL', async () => {
    const position = (await client.query(STATISTICS_SQL.walPosition)).rows[0];
    expect(parseLsn(position.lsn)).toBeTypeOf('bigint');
    const archiver = (await client.query(STATISTICS_SQL.archiver)).rows[0];
    expect(typeof archiver.enabled).toBe('boolean');
    expect(position.system_id).toMatch(/^\d+$/);
  });

  it('measures WAL written since a base and reports archiving off as unknown', async () => {
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => {};
      },
    });
    const ops: SamplerOpsDb = {
      query: async <R>(text: string, values?: unknown[]) =>
        (await client.query(text, values as unknown[])) as unknown as { rows: R[] },
      transaction: async (run) => {
        await client.query('begin');
        try {
          const result = await run(ops);
          await client.query('commit');
          return result;
        } catch (error) {
          await client.query('rollback');
          throw error;
        }
      },
    };
    // Created in its own transaction: under wal_level=minimal a table created in the
    // writing transaction skips WAL, and the base must precede the writes.
    await t.pool.query('create table restore_gauge_canary (g int, pad text)');
    const { lsn: begin, system_id: systemId } = (await client.query(STATISTICS_SQL.walPosition))
      .rows[0];
    const request = vi.fn(async (_target: S3Target, options: SendOptions) => ({
      status: 200,
      headers: {},
      text: options.key
        ? `status=DONE\nsystemid=${systemId}\nend_time=2026-12-08 15:20:00+00:00\nbegin_xlog='${begin}'`
        : `<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>archive/base/${id}/</Prefix></CommonPrefixes></ListBucketResult>`,
    }));
    // About 1 MiB of WAL, written on a separate connection.
    await t.pool.query(
      `insert into restore_gauge_canary select g, repeat('x', 900) from generate_series(1, 1000) g`,
    );
    const log = vi.fn();
    const sampler = createTelemetrySampler(
      t.db,
      ops,
      [],
      log,
      () => 0,
      { OCMGR_BARMAN_CATALOG_URL: url, OCMGR_WAL_REPLAY_BYTES_PER_SECOND: '1000000' },
      { request },
    );
    const read = (name: MetricName) => gauges.get(name)?.();
    try {
      await sampler.tick();
      const bytes = Number(read('datum.db.restore.wal_bytes')?.[0]?.value);
      expect(bytes).toBeGreaterThan(900_000);
      // The WAL position is cluster-wide, so parallel writers can advance it too.
      const { rows } = await client.query(
        'select pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1)::float8 as bytes',
        [begin],
      );
      expect(bytes).toBeLessThanOrEqual(rows[0].bytes);
      expect(read('datum.db.restore.replay_projected')).toEqual([{ value: bytes / 1_000_000 }]);
      const { enabled } = (await client.query(STATISTICS_SQL.archiver)).rows[0];
      if (!enabled) {
        // The test cluster does not archive: unknown, never a reassuring zero.
        expect(read('datum.db.archive_lag')).toEqual([]);
        expect(read('datum.db.archive_failed')).toEqual([]);
        expect(read('datum.db.archive_failures_since_success')).toEqual([]);
      } else {
        expect(read('datum.db.archive_failures_since_success')?.length).toBeLessThanOrEqual(1);
      }
    } finally {
      sampler.stop();
      reset();
    }
  });
});
