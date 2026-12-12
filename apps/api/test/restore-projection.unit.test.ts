import type { TenantDb } from '@ocmgr/db';
import {
  installRegistry,
  type MetricName,
  type ObservableGauge,
  STATISTICS_SQL,
} from '@ocmgr/telemetry';
import { expect, it, vi } from 'vitest';
import { parseBackupInfo, readBarmanCatalog } from '../../../packages/cli/src/barman-catalog.js';
import type { S3Target, SendOptions } from '../../../packages/cli/src/commands/backup-s3.js';
import { EnvSchema } from '../../../packages/cli/src/doctor/env.js';
import {
  DEFAULT_WAL_REPLAY_BYTES_PER_SECOND,
  failuresSinceSuccess,
  parseLsn,
  projectedReplaySeconds,
  walBytesSince,
  walReplayRate,
} from '../../../packages/cli/src/restore-projection.js';
import {
  BASE_BACKUP_SAMPLE_INTERVAL_MS,
  createTelemetrySampler,
  STORAGE_SAMPLE_INTERVAL_MS,
} from '../../../packages/cli/src/telemetry-sampler.js';

it('parses LSNs as 64-bit byte positions and refuses anything else', () => {
  expect(parseLsn('0/0')).toBe(0n);
  expect(parseLsn('0/2000028')).toBe(0x2000028n);
  expect(parseLsn('16/B374D848')).toBe((0x16n << 32n) + 0xb374d848n);
  expect(parseLsn('FFFFFFFF/FFFFFFFF')).toBe(2n ** 64n - 1n);
  for (const bad of [undefined, null, '', 'None', '0/', '/1', '1/2/3', '0x1/2', '100000000/0', 7])
    expect(parseLsn(bad)).toBeUndefined();
});

it('counts WAL since the base and is unknown, never zero or negative, without both ends', () => {
  const base = parseLsn('A/0');
  expect(walBytesSince(parseLsn('A/1000'), base)).toBe(4096);
  // The gate's backlog: ~83 GB of WAL after the 16:43 base.
  expect(walBytesSince((0xan << 32n) + 83_000_000_000n, base)).toBe(83_000_000_000);
  expect(walBytesSince(base, base)).toBe(0);
  // A catalog from another cluster (or a restored, rewound primary) is not "no WAL".
  expect(walBytesSince(parseLsn('9/FFFFFFFF'), base)).toBeUndefined();
  expect(walBytesSince(undefined, base)).toBeUndefined();
  expect(walBytesSince(base, undefined)).toBeUndefined();
});

it('projects replay seconds from the configured rate, defaulting to the gate measurement', () => {
  // 12.7 MiB/s is the F10 measurement: 48 sixteen-MiB segments a minute.
  expect(DEFAULT_WAL_REPLAY_BYTES_PER_SECOND).toBe(Math.round(12.7 * 2 ** 20));
  expect(walReplayRate({})).toBe(DEFAULT_WAL_REPLAY_BYTES_PER_SECOND);
  expect(walReplayRate({ OCMGR_WAL_REPLAY_BYTES_PER_SECOND: '' })).toBe(
    DEFAULT_WAL_REPLAY_BYTES_PER_SECOND,
  );
  expect(walReplayRate({ OCMGR_WAL_REPLAY_BYTES_PER_SECOND: '50000000' })).toBe(50_000_000);
  for (const bad of ['0', '-1', 'fast', 'Infinity'])
    expect(walReplayRate({ OCMGR_WAL_REPLAY_BYTES_PER_SECOND: bad })).toBe(
      DEFAULT_WAL_REPLAY_BYTES_PER_SECOND,
    );
  expect(projectedReplaySeconds(0, 1)).toBe(0);
  expect(projectedReplaySeconds(50_000_000, 10_000_000)).toBe(5);
  // 83 GB at the gate's rate is about 1.7 hours of replay, over a 1 h RTO.
  const gate = projectedReplaySeconds(83_000_000_000, DEFAULT_WAL_REPLAY_BYTES_PER_SECOND);
  expect(gate).toBeGreaterThan(6000);
  expect(gate).toBeLessThan(6300);
  // The proposed 2,700 s alert is about 36 GB of WAL at the default rate.
  expect(projectedReplaySeconds(36e9, DEFAULT_WAL_REPLAY_BYTES_PER_SECOND)).toBeGreaterThan(2700);
});

it('validates the replay rate in doctor', () => {
  const field = EnvSchema.shape.OCMGR_WAL_REPLAY_BYTES_PER_SECOND;
  for (const value of [undefined, '13316915', '1'])
    expect(field.safeParse(value).success).toBe(true);
  for (const value of ['0', '-5', 'fast', 'Infinity', 'NaN'])
    expect(field.safeParse(value).success).toBe(false);
});

it('counts failures since the last success, and is unknown without a baseline', () => {
  const base = { enabled: true, reset: 1, start: 2 };
  // Healthy: the newest event is a success.
  let step = failuresSinceSuccess(
    { ...base, failed: 4, archivedTime: 100, failedTime: 50 },
    undefined,
  );
  expect(step.value).toBe(0);
  step = failuresSinceSuccess(
    { ...base, failed: 7, archivedTime: 100, failedTime: 160 },
    step.baseline,
  );
  expect(step.value).toBe(3);
  step = failuresSinceSuccess(
    { ...base, failed: 9, archivedTime: 100, failedTime: 220 },
    step.baseline,
  );
  expect(step.value).toBe(5);
  // Recovered: back to zero, and the baseline moves.
  step = failuresSinceSuccess(
    { ...base, failed: 9, archivedTime: 300, failedTime: 220 },
    step.baseline,
  );
  expect(step.value).toBe(0);
  step = failuresSinceSuccess(
    { ...base, failed: 10, archivedTime: 300, failedTime: 360 },
    step.baseline,
  );
  expect(step.value).toBe(1);
  // A success and a new failure between samples: the split is unknown.
  step = failuresSinceSuccess(
    { ...base, failed: 14, archivedTime: 400, failedTime: 420 },
    step.baseline,
  );
  expect(step.value).toBeUndefined();
  // Starting while failing has no baseline either.
  expect(
    failuresSinceSuccess({ ...base, failed: 3, archivedTime: 100, failedTime: 200 }, undefined)
      .value,
  ).toBeUndefined();
  // Stats reset or a primary restart invalidates the baseline.
  const healthy = failuresSinceSuccess(
    { ...base, failed: 4, archivedTime: 100, failedTime: 50 },
    undefined,
  ).baseline;
  expect(
    failuresSinceSuccess(
      { ...base, reset: 9, failed: 6, archivedTime: 100, failedTime: 200 },
      healthy,
    ).value,
  ).toBeUndefined();
  expect(
    failuresSinceSuccess(
      { ...base, start: 9, failed: 6, archivedTime: 100, failedTime: 200 },
      healthy,
    ).value,
  ).toBeUndefined();
  // A reset clears the last success and loses any failures preceding the reset.
  expect(
    failuresSinceSuccess({ ...base, failed: 6, archivedTime: null, failedTime: 200 }, undefined)
      .value,
  ).toBeUndefined();
  expect(
    failuresSinceSuccess({ ...base, failed: 0, archivedTime: null, failedTime: null }, undefined)
      .value,
  ).toBeUndefined();
  expect(
    failuresSinceSuccess(
      { ...base, reset: 9, failed: 0, archivedTime: null, failedTime: null },
      healthy,
    ),
  ).toEqual({ value: undefined, baseline: undefined });
  // Once a success is observed in the new epoch, zero is known again.
  expect(
    failuresSinceSuccess(
      { ...base, reset: 9, failed: 0, archivedTime: 300, failedTime: null },
      healthy,
    ).value,
  ).toBe(0);
  // Equal timestamps do not establish that the success followed the failure.
  expect(
    failuresSinceSuccess({ ...base, failed: 3, archivedTime: 100, failedTime: 100 }, undefined)
      .value,
  ).toBeUndefined();
  // Archiving off is unknown, not zero.
  const off = failuresSinceSuccess(
    { ...base, enabled: false, failed: 0, archivedTime: null, failedTime: null },
    healthy,
  );
  expect(off).toEqual({ value: undefined, baseline: undefined });
});

it("reads begin_xlog from backup.info as the base's start LSN", () => {
  expect(parseBackupInfo("status=DONE\nbegin_xlog='16/B4000028'").beginLsn).toBe(
    (0x16n << 32n) + 0xb4000028n,
  );
  expect(parseBackupInfo('status=DONE\nbegin_xlog=None').beginLsn).toBeUndefined();
  expect(() => parseBackupInfo('status=DONE\nbegin_xlog=0/1\nbegin_xlog=0/2')).toThrow(
    'Duplicate catalog field',
  );
});

const url = 'https://catalog-key:catalog-secret@catalog.invalid/bucket/archive';
const doneId = '20261208T150000';
const response = (text: string, status = 200) => ({ status, headers: {}, text });
function catalog(info: string) {
  return vi.fn(async (_target: S3Target, options: SendOptions) => {
    if (!options.key)
      return response(
        `<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>archive/base/${doneId}/</Prefix></CommonPrefixes></ListBucketResult>`,
      );
    return response(info);
  });
}

function harness(env: NodeJS.ProcessEnv, info: string) {
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, callback) {
      gauges.set(name, callback);
      return () => {};
    },
  });
  const state = {
    lsn: '16/B4000028' as string | null,
    systemId: '7718341052326942146',
    recovery: false,
    refused: new Set<string>(),
    missing: new Set<string>(),
    archive: {
      enabled: true,
      lag: 30 as number | null,
      failed: 2,
      archived_time: 1_000 as number | null,
      failed_time: 500 as number | null,
      reset_time: 1,
      start_time: 2,
    },
  };
  const query = vi.fn(async (text: string) => {
    if (state.refused.has(text)) throw new Error('statistics unavailable');
    if (state.missing.has(text)) return { rows: [] };
    let rows: unknown[] = [];
    if (text === STATISTICS_SQL.permission) rows = [{ readable: true }];
    else if (text === STATISTICS_SQL.recovery) rows = [{ recovery: state.recovery }];
    else if (text === STATISTICS_SQL.walPosition)
      rows = [{ lsn: state.recovery ? null : state.lsn, system_id: state.systemId }];
    else if (text === STATISTICS_SQL.archiver)
      rows = [{ ...state.archive, recovery: state.recovery }];
    return { rows: rows as never[] };
  });
  const ops = {
    query,
    transaction: <T>(run: (tx: { query: typeof query }) => Promise<T>) => run({ query }),
  };
  const db = {
    sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ execute: async () => ({ rows: [] }) }),
  } as TenantDb;
  let clock = 0;
  const request = catalog(info);
  const sampler = createTelemetrySampler(db, ops, [], vi.fn(), () => clock, env, {
    request,
    wallNow: () => Date.parse('2026-12-08T16:00:00Z') + clock,
  });
  return {
    sampler,
    state,
    query,
    request,
    read: (name: MetricName) => gauges.get(name)?.(),
    advance(ms: number) {
      clock += ms;
    },
    close() {
      sampler.stop();
      reset();
    },
  };
}

const doneInfo =
  "status=DONE\nsystemid=7718341052326942146\nbegin_time=2026-12-08 15:00:00+00:00\nend_time=2026-12-08 15:20:00+00:00\nbegin_xlog='16/B4000028'";

it('publishes WAL since the newest DONE base and its projected replay', async () => {
  const h = harness(
    { OCMGR_BARMAN_CATALOG_URL: url, OCMGR_WAL_REPLAY_BYTES_PER_SECOND: '1048576' },
    doneInfo,
  );
  try {
    await h.sampler.tick();
    expect(h.read('datum.db.restore.wal_bytes')).toEqual([{ value: 0 }]);
    expect(h.read('datum.db.restore.replay_projected')).toEqual([{ value: 0 }]);
    expect(h.read('datum.db.archive_failures_since_success')).toEqual([{ value: 0 }]);

    h.state.lsn = '16/B6000028'; // 32 MiB later
    h.state.archive.failed = 5;
    h.state.archive.failed_time = 2_000;
    h.advance(STORAGE_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.db.restore.wal_bytes')).toEqual([{ value: 32 * 2 ** 20 }]);
    expect(h.read('datum.db.restore.replay_projected')).toEqual([{ value: 32 }]);
    expect(h.read('datum.db.archive_failures_since_success')).toEqual([{ value: 3 }]);

    // A primary in recovery has no current LSN to project from.
    h.state.recovery = true;
    h.advance(STORAGE_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.db.restore.wal_bytes')).toEqual([]);
    expect(h.read('datum.db.restore.replay_projected')).toEqual([]);
    expect(h.read('datum.db.archive_failures_since_success')).toEqual([]);

    // Archiving switched off: RPO gauges are unknown, not zero.
    h.state.recovery = false;
    h.state.archive.enabled = false;
    h.advance(STORAGE_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.db.archive_failures_since_success')).toEqual([]);
    expect(h.read('datum.db.archive_lag')).toEqual([]);
    expect(h.read('datum.db.restore.wal_bytes')).toEqual([{ value: 32 * 2 ** 20 }]);
    expect(h.query.mock.calls.filter(([text]) => text === STATISTICS_SQL.walPosition)).toHaveLength(
      4,
    );
  } finally {
    h.close();
  }
});

it('leaves restore gauges absent with no catalog, no begin LSN or DB gauges off', async () => {
  for (const [env, info] of [
    [{}, doneInfo],
    [{ OCMGR_BARMAN_CATALOG_URL: url }, 'status=DONE\nend_time=2026-12-08 15:20:00+00:00'],
    [{ OCMGR_BARMAN_CATALOG_URL: url, OCMGR_METRICS_DB_GAUGES: 'off' }, doneInfo],
  ] as const) {
    const h = harness(env, info);
    try {
      await h.sampler.tick();
      expect([[], undefined]).toContainEqual(h.read('datum.db.restore.wal_bytes'));
      expect([[], undefined]).toContainEqual(h.read('datum.db.restore.replay_projected'));
      if (!env.OCMGR_BARMAN_CATALOG_URL || env.OCMGR_METRICS_DB_GAUGES === 'off')
        expect(
          h.query.mock.calls.filter(([text]) => text === STATISTICS_SQL.walPosition),
        ).toHaveLength(0);
    } finally {
      h.close();
    }
  }
});

const restoreMetrics = ['datum.db.restore.wal_bytes', 'datum.db.restore.replay_projected'] as const;
const newMetrics = [...restoreMetrics, 'datum.db.archive_failures_since_success'] as const;

it.each(['refused', 'missing'] as const)(
  'drops previous restore and failure values when statistics are %s',
  async (failure) => {
    const h = harness({ OCMGR_BARMAN_CATALOG_URL: url }, doneInfo);
    try {
      await h.sampler.tick();
      for (const name of newMetrics) expect(h.read(name)).toEqual([{ value: 0 }]);
      h.state[failure].add(STATISTICS_SQL.walPosition);
      h.state[failure].add(STATISTICS_SQL.archiver);
      h.advance(STORAGE_SAMPLE_INTERVAL_MS);
      await h.sampler.tick();
      for (const name of newMetrics) expect(h.read(name)).toEqual([]);
      h.state[failure].clear();
      h.advance(STORAGE_SAMPLE_INTERVAL_MS);
      await h.sampler.tick();
      for (const name of newMetrics) expect(h.read(name)).toEqual([{ value: 0 }]);
    } finally {
      h.close();
    }
  },
);

it('requires a matching database system identifier before projecting replay', async () => {
  for (const info of [doneInfo, doneInfo.replace(/systemid=.*\n/, '')]) {
    const h = harness({ OCMGR_BARMAN_CATALOG_URL: url }, info);
    try {
      // Adjacent 64-bit identifiers would compare equal as JavaScript numbers.
      h.state.systemId = '7718341052326942147';
      h.state.lsn = '16/B5000028';
      await h.sampler.tick();
      for (const name of restoreMetrics) expect(h.read(name) ?? []).toEqual([]);
      expect(h.read('datum.db.base_backup.age')).toHaveLength(1);
    } finally {
      h.close();
    }
  }
});

it('keeps a fresh projection when catalog and storage refreshes fall on different ticks', async () => {
  const h = harness({ OCMGR_BARMAN_CATALOG_URL: url }, doneInfo);
  try {
    await h.sampler.tick();
    h.state.lsn = '16/B6000028';
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS - 60_000);
    await h.sampler.tick();
    h.advance(60_000);
    await h.sampler.tick();
    expect(h.read('datum.db.restore.wal_bytes')).toEqual([{ value: 32 * 2 ** 20 }]);

    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS - 60_000);
    await h.sampler.tick();
    h.request.mockImplementation(catalog(doneInfo.replace('16/B4000028', '16/B5000028')));
    h.advance(60_000);
    await h.sampler.tick();
    expect(h.read('datum.db.restore.wal_bytes')).toEqual([{ value: 16 * 2 ** 20 }]);
  } finally {
    h.close();
  }
});

it('expires restore and failure values on collection if sampling stalls', async () => {
  const h = harness({ OCMGR_BARMAN_CATALOG_URL: url }, doneInfo);
  try {
    await h.sampler.tick();
    h.advance(2 * STORAGE_SAMPLE_INTERVAL_MS - 1);
    for (const name of newMetrics) expect(h.read(name)).toEqual([{ value: 0 }]);
    h.advance(1);
    for (const name of newMetrics) expect(h.read(name)).toEqual([]);
  } finally {
    h.close();
  }
});

const prefixes = (ids: string[]) =>
  `<ListBucketResult><IsTruncated>false</IsTruncated>${ids.map((id) => `<CommonPrefixes><Prefix>archive/base/${id}/</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`;

it.each(['denied', 'empty', 'incomplete', 'missing LSN', 'unreadable newer backup'])(
  'invalidates a previously confirmed restore base after a %s catalogue refresh',
  async (failure) => {
    const h = harness({ OCMGR_BARMAN_CATALOG_URL: url }, doneInfo);
    try {
      await h.sampler.tick();
      for (const name of restoreMetrics) expect(h.read(name)).toEqual([{ value: 0 }]);
      h.request.mockImplementation(async (_target, options) => {
        if (failure === 'denied') return response('AccessDenied', 403);
        if (!options.key)
          return response(prefixes(failure === 'empty' ? [] : [doneId, '20261209T150000']));
        if (options.key.includes(doneId)) return response(doneInfo);
        if (failure === 'incomplete') return response('status=DONE\nbegin_xlog=16/B5000028');
        if (failure === 'missing LSN')
          return response('status=DONE\nend_time=2026-12-09 15:20:00+00:00');
        return response('AccessDenied', 403);
      });
      h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
      await h.sampler.tick();
      for (const name of restoreMetrics) expect(h.read(name)).toEqual([]);
      // A later WAL read must not reuse the old base either.
      h.advance(STORAGE_SAMPLE_INTERVAL_MS);
      await h.sampler.tick();
      for (const name of restoreMetrics) expect(h.read(name)).toEqual([]);
      h.request.mockImplementation(catalog(doneInfo));
      h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
      await h.sampler.tick();
      for (const name of restoreMetrics) expect(h.read(name)).toEqual([{ value: 0 }]);
    } finally {
      h.close();
    }
  },
);

it('uses the newest DONE begin_xlog beneath a failed backup, never an older base LSN', async () => {
  const ids = ['20261207T150000', doneId, '20261209T150000'];
  const bodies = new Map([
    [ids[0], doneInfo.replace('16/B4000028', '16/A4000028')],
    [doneId, doneInfo],
    [ids[2], 'status=FAILED'],
  ]);
  const request = vi.fn(async (_target: S3Target, options: SendOptions) =>
    response(options.key ? (bodies.get(options.key.split('/').at(-2)) ?? '') : prefixes(ids)),
  );
  const read = () => readBarmanCatalog(url, new AbortController().signal, request);
  expect((await read()).beginLsn).toBe(parseLsn('16/B4000028'));
  bodies.set(doneId, doneInfo.replace("begin_xlog='16/B4000028'", 'begin_xlog=None'));
  expect((await read()).beginLsn).toBeUndefined();
});

it('bounds the WAL and archiver reads with the statistics statement timeout', async () => {
  const h = harness({ OCMGR_BARMAN_CATALOG_URL: url }, doneInfo);
  try {
    await h.sampler.tick();
    const calls = h.query.mock.calls.map(([text]) => text);
    for (const sql of [STATISTICS_SQL.walPosition, STATISTICS_SQL.archiver])
      expect(calls[calls.indexOf(sql) - 1]).toBe("set local statement_timeout = '2s'");
    expect(STATISTICS_SQL.archiver).toContain('pg_is_in_recovery() as recovery');
  } finally {
    h.close();
  }
});
