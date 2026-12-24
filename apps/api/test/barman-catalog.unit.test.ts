import type { TenantDb } from '@ocmgr/db';
import {
  installRegistry,
  type MetricName,
  type ObservableGauge,
  STATISTICS_SQL,
} from '@ocmgr/telemetry';
import { afterEach, expect, it, vi } from 'vitest';
import {
  BACKUP_INFO_MAX_BYTES,
  baseBackupFailing,
  parseBackupInfo,
  readBarmanCatalog,
} from '../../../packages/cli/src/barman-catalog.js';
import type { S3Target, SendOptions } from '../../../packages/cli/src/commands/backup-s3.js';
import { checkEnv, EnvSchema } from '../../../packages/cli/src/doctor/env.js';
import {
  BASE_BACKUP_SAMPLE_INTERVAL_MS,
  createTelemetrySampler,
} from '../../../packages/cli/src/telemetry-sampler.js';

const key = 'catalog-key-canary';
const secret = 'catalog-secret-canary';
const url = `https://${key}:${secret}@catalog.invalid/bucket/archive`;
const doneId = '20261208T150000';
const failedId = '20261209T150000';
const endTime = Date.parse('2026-12-08T15:28:31.123Z');
const done =
  'status=\'DONE\'\nbegin_time=2026-12-08 15:00:00+00:00\nend_time="2026-12-08 15:28:31.123456+00:00"\nbegin_wal=private';
const xml = (ids: string[], truncated = false, token = '') =>
  `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${ids.map((id) => `<CommonPrefixes><Prefix>archive/base/${id}/</Prefix></CommonPrefixes>`).join('')}${token ? `<NextContinuationToken>${token}</NextContinuationToken>` : ''}</ListBucketResult>`;
const response = (text: string, status = 200) => ({ status, headers: {}, text });

function catalogMock(
  ids = [doneId, failedId],
  bodies: Record<string, string> = { [doneId]: done, [failedId]: 'status=FAILED\nbegin_time=None' },
) {
  return vi.fn(async (_target: S3Target, options: SendOptions) => {
    if (!options.key) return response(xml(ids));
    const id = options.key.split('/').at(-2) ?? '';
    return response(bodies[id] ?? '', bodies[id] === undefined ? 404 : 200);
  });
}

afterEach(() => vi.useRealTimers());

it('parses quoted DONE, FAILED, None and missing timestamps without returning private fields', () => {
  expect(parseBackupInfo(done)).toEqual({
    status: 'DONE',
    beginTime: Date.parse('2026-12-08T15:00:00Z'),
    endTime,
  });
  expect(parseBackupInfo('status=FAILED\nbegin_time=None\nend_time=None')).toEqual({
    status: 'FAILED',
    beginTime: undefined,
    endTime: undefined,
  });
  expect(parseBackupInfo('status=DONE')).toEqual({
    status: 'DONE',
    beginTime: undefined,
    endTime: undefined,
  });
  expect(
    parseBackupInfo('status=DONE\nend_time=2026-02-30 03:00:00+00:00').endTime,
  ).toBeUndefined();
  expect(parseBackupInfo('status=DONE\nend_time=not-a-date').endTime).toBeUndefined();
  expect(() => parseBackupInfo('status=DONE\nstatus=FAILED')).toThrow('Duplicate catalog field');
  expect(() => parseBackupInfo('status=None')).toThrow();
  expect(() => parseBackupInfo(`status=DONE\n${'é'.repeat(BACKUP_INFO_MAX_BYTES / 2)}`)).toThrow(
    '64 KiB',
  );
});

it('uses newest DONE beneath a newer FAILED, with one signal and bounded GETs on the configured host', async () => {
  const request = catalogMock();
  const signal = new AbortController().signal;
  const result = await readBarmanCatalog(url, signal, request);
  expect(result).toEqual({
    endTime,
    sinceDone: [{ status: 'FAILED', beginTime: Date.parse('2026-12-09T15:00:00Z') }],
    partial: false,
  });
  expect(request.mock.calls.map(([, options]) => options.key)).toEqual([
    '',
    `archive/base/${failedId}/backup.info`,
    `archive/base/${doneId}/backup.info`,
  ]);
  expect(request.mock.calls[0]?.[1].query).toEqual({
    'list-type': '2',
    prefix: 'archive/base/',
    delimiter: '/',
    'max-keys': '1000',
  });
  for (const [target, options] of request.mock.calls) {
    expect(target.endpoint).toBe('https://catalog.invalid');
    expect(target.bucket).toBe('bucket');
    expect(options.signal).toBe(signal);
    expect(options.method).toBe('GET');
    if (options.key) expect(options.maxResponseBytes).toBe(64 * 1024);
  }
});

it('paginates prefixes and stops at 1,000, marking even an exact cap partial', async () => {
  const request = catalogMock([doneId], { [doneId]: done });
  request.mockImplementationOnce(async () =>
    response(xml(['20261201T120000'], true, 'next&amp;page')),
  );
  await readBarmanCatalog(url, new AbortController().signal, request);
  expect(request.mock.calls[1]?.[1].query).toMatchObject({
    'continuation-token': 'next&page',
    'max-keys': '999',
  });
  request.mockClear();
  request.mockImplementationOnce(async () =>
    response(xml(Array.from({ length: 1000 }, (_, n) => `20261208T${String(n).padStart(6, '0')}`))),
  );
  expect((await readBarmanCatalog(url, new AbortController().signal, request)).partial).toBe(true);
  expect(request.mock.calls.filter(([, options]) => !options.key)).toHaveLength(1);
});

it.each(['redirect', 'broken XML', 'missing token', 'repeated token'])(
  'rejects %s without exposing response text or credentials',
  async (kind) => {
    const request = catalogMock();
    if (kind === 'redirect')
      request.mockResolvedValue({
        ...response(url, 302),
        headers: { location: 'https://other.invalid/' },
      });
    if (kind === 'broken XML') request.mockResolvedValue(response(`<ListBucketResult>${url}`));
    if (kind === 'missing token') request.mockResolvedValue(response(xml([], true)));
    if (kind === 'repeated token') request.mockResolvedValue(response(xml([], true, 'same')));
    let error: unknown;
    try {
      await readBarmanCatalog(url, new AbortController().signal, request);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    for (const value of [key, secret, url]) expect(String(error)).not.toContain(value);
    expect(request.mock.calls.length).toBe(kind === 'repeated token' ? 2 : 1);
  },
);

it('only tries five newest IDs and marks unreadable or missing DONE records partial', async () => {
  const ids = Array.from({ length: 6 }, (_, n) => `2026120${n + 1}T150000`);
  const request = catalogMock(ids, Object.fromEntries(ids.map((id) => [id, 'status=FAILED'])));
  const result = await readBarmanCatalog(url, new AbortController().signal, request);
  expect(result.endTime).toBeUndefined();
  expect(result.partial).toBe(true);
  expect(request.mock.calls.map(([, options]) => options.key)).toEqual([
    '',
    ...ids
      .slice(1)
      .reverse()
      .map((id) => `archive/base/${id}/backup.info`),
  ]);
  for (const body of ['status=DONE', `status=DONE\n${'x'.repeat(64 * 1024)}`]) {
    const incomplete = await readBarmanCatalog(
      url,
      new AbortController().signal,
      catalogMock([doneId], { [doneId]: body }),
    );
    expect(incomplete.partial).toBe(true);
    expect(incomplete.endTime).toBeUndefined();
  }
  const unreadable = catalogMock([doneId, failedId], { [doneId]: done });
  expect(await readBarmanCatalog(url, new AbortController().signal, unreadable)).toEqual({
    sinceDone: [],
    partial: true,
    endTime,
  });
});

function harness(
  env: NodeJS.ProcessEnv = { OCMGR_BARMAN_CATALOG_URL: url },
  request = catalogMock(),
) {
  const gauges = new Map<MetricName, ObservableGauge>();
  const reset = installRegistry({
    record() {},
    observe(name, callback) {
      gauges.set(name, callback);
      return () => gauges.delete(name);
    },
  });
  let elapsed = 0;
  let wall = Date.parse('2026-12-09T18:00:00Z');
  const query = vi.fn(async (text: string) => ({
    rows: (text === STATISTICS_SQL.permission
      ? [{ readable: true }]
      : text === STATISTICS_SQL.recovery
        ? [{ recovery: false }]
        : []) as never[],
  }));
  const ops = {
    query,
    transaction: <T>(run: (tx: { query: typeof query }) => Promise<T>) => run({ query }),
  };
  const db = {
    sweeper: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ execute: async () => ({ rows: [] }) }),
  } as TenantDb;
  const log = vi.fn();
  const sampler = createTelemetrySampler(db, ops, [], log, () => elapsed, env, {
    request,
    wallNow: () => wall,
  });
  return {
    sampler,
    log,
    query,
    request,
    read: (name: MetricName) => gauges.get(name)?.(),
    snapshot: () => [...gauges.values()].flatMap((fn) => fn()),
    advance(ms: number) {
      elapsed += ms;
      wall += ms;
    },
    setWall(ms: number) {
      wall = ms;
    },
    close() {
      sampler.stop();
      reset();
    },
  };
}

it('keeps age growing through failures, honors fifteen minutes, and never leaks credentials', async () => {
  const h = harness();
  try {
    await h.sampler.tick();
    const first = Number(h.read('datum.db.base_backup.age')?.[0]?.value);
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    expect(h.request).toHaveBeenCalledTimes(3);
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS - 1);
    await h.sampler.tick();
    expect(h.request).toHaveBeenCalledTimes(3);
    expect(Number(h.read('datum.db.base_backup.age')?.[0]?.value)).toBeCloseTo(first + 899.999);
    h.request.mockRejectedValue(new Error(`${key} ${secret} ${url}`));
    h.advance(1);
    await h.sampler.tick();
    expect(h.request).toHaveBeenCalledTimes(4);
    expect(Number(h.read('datum.db.base_backup.age')?.[0]?.value)).toBe(first + 900);
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    h.advance(60_000);
    await h.sampler.tick();
    expect(Number(h.read('datum.db.base_backup.age')?.[0]?.value)).toBe(first + 960);
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    for (const value of [key, secret, url])
      expect(JSON.stringify([h.snapshot(), h.log.mock.calls])).not.toContain(value);
    expect(h.log.mock.calls).toEqual([['telemetry: baseBackup sampler failed; sample incomplete']]);
    h.request.mockImplementation(
      catalogMock([failedId], { [failedId]: 'status=DONE\nend_time=2026-12-09 18:15:00+00:00' }),
    );
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
  } finally {
    h.close();
  }
});

it.each([
  ['None', 0],
  ['2026-12-09 12:00:00+00:00', 1],
])(
  'uses begin_time %s before the ID and gives young attempts two hours',
  async (begin, expected) => {
    const h = harness(
      undefined,
      catalogMock(undefined, { [doneId]: done, [failedId]: `status=STARTED\nbegin_time=${begin}` }),
    );
    h.setWall(Date.parse('2026-12-09T16:00:00Z'));
    try {
      await h.sampler.tick();
      expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: expected }]);
      expect(h.read('datum.db.base_backup.age')).toEqual([
        { value: (Date.parse('2026-12-09T16:00:00Z') - endTime) / 1000 },
      ]);
    } finally {
      h.close();
    }
  },
);

it('decides failure from every entry newer than the newest DONE base', () => {
  const now = Date.parse('2026-12-09T16:00:00Z');
  const young = now - 30 * 60_000;
  const old = now - 2 * 60 * 60_000 - 1;
  expect(baseBackupFailing([], now)).toBe(false);
  // One young attempt alone is a base still being taken.
  for (const status of ['STARTED', 'EMPTY', 'WAITING_FOR_WALS', 'SYNCING'])
    expect(baseBackupFailing([{ status, beginTime: young }], now)).toBe(false);
  expect(baseBackupFailing([{ status: 'STARTED' }], now)).toBe(false);
  expect(baseBackupFailing([{ status: 'STARTED', beginTime: now - 2 * 60 * 60_000 }], now)).toBe(
    false,
  );
  expect(baseBackupFailing([{ status: 'STARTED', beginTime: old }], now)).toBe(true);
  // A terminal non-DONE entry fails however young, newest or not.
  expect(baseBackupFailing([{ status: 'FAILED', beginTime: young }], now)).toBe(true);
  expect(baseBackupFailing([{ status: 'FAILED' }], now)).toBe(true);
  expect(
    baseBackupFailing(
      [
        { status: 'STARTED', beginTime: young },
        { status: 'FAILED', beginTime: now - 60 * 60_000 },
      ],
      now,
    ),
  ).toBe(true);
  // An abandoned attempt beneath a newer one fails once it is two hours old.
  expect(
    baseBackupFailing(
      [
        { status: 'STARTED', beginTime: young },
        { status: 'STARTED', beginTime: now - 90 * 60_000 },
      ],
      now,
    ),
  ).toBe(false);
  expect(
    baseBackupFailing(
      [
        { status: 'STARTED', beginTime: young },
        { status: 'STARTED', beginTime: old },
      ],
      now,
    ),
  ).toBe(true);
});

it('fires on hourly FAILED bases behind a young retry, and clears when a base completes', async () => {
  // Cell g3: every hourly base FAILED, then a new attempt started. The newest
  // entry was always young, so the newest-entry rule never fired.
  const ids = [
    '20261209T001100',
    '20261209T005000',
    '20261209T013000',
    '20261209T014500',
    '20261209T015500',
  ];
  const bodies: Record<string, string> = Object.fromEntries(
    ids.slice(0, -1).map((id) => [id, 'status=FAILED\nbegin_time=None']),
  );
  bodies[ids[4] as string] = 'status=STARTED\nbegin_time=2026-12-09 01:55:00+00:00';
  const request = catalogMock([doneId, ...ids], { [doneId]: done, ...bodies });
  const h = harness(undefined, request);
  h.setWall(Date.parse('2026-12-09T02:00:00Z'));
  try {
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
    // Five FAILED/STARTED entries hide the DONE base: the signal still fires.
    expect(h.read('datum.db.base_backup.age')).toBeUndefined();
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    // A failed catalog read keeps the last answer rather than clearing it.
    request.mockRejectedValue(new Error('Unavailable'));
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
    request.mockImplementation(
      catalogMock([doneId, ...ids], {
        [doneId]: done,
        ...bodies,
        [ids[4] as string]: 'status=DONE\nend_time=2026-12-09 02:10:00+00:00',
      }),
    );
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
    expect(h.read('datum.db.base_backup.age')).toEqual([{ value: 20 * 60 }]);
  } finally {
    h.close();
  }
});

it('keeps a standing failure when a partial read loses the FAILED entry but finds the DONE one', async () => {
  const request = catalogMock();
  const h = harness(undefined, request);
  try {
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
    // The FAILED entry's backup.info read fails; the DONE entry below it reads fine.
    request.mockImplementation(catalogMock(undefined, { [doneId]: done }));
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
    // A readable young retry is no more evidence of recovery than an empty list.
    const retry = '20261209T182000';
    request.mockImplementation(
      catalogMock([doneId, failedId, retry], { [doneId]: done, [retry]: 'status=STARTED' }),
    );
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
    request.mockImplementation(
      catalogMock([doneId, failedId, retry], {
        [retry]: 'status=DONE\nend_time=2026-12-09 18:35:00+00:00',
      }),
    );
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    await h.sampler.tick();
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
  } finally {
    h.close();
  }
});

it('does not fire for one young attempt above the newest DONE base', async () => {
  const h = harness(
    undefined,
    catalogMock(undefined, {
      [doneId]: done,
      [failedId]: 'status=STARTED\nbegin_time=2026-12-09 15:00:00+00:00',
    }),
  );
  h.setWall(Date.parse('2026-12-09T15:30:00Z'));
  try {
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
    h.advance(2 * 60 * 60_000);
    // The gauge is decided per tick; the next one finds the same attempt stale.
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 1 }]);
  } finally {
    h.close();
  }
});

it.each([{}, { OCMGR_METRICS_DB_GAUGES: 'off', OCMGR_BARMAN_CATALOG_URL: url }])(
  'omits catalog reads and series when disabled: %j',
  async (env) => {
    const h = harness(env);
    try {
      await h.sampler.tick();
      expect(h.request).not.toHaveBeenCalled();
      expect(h.read('datum.db.base_backup.age')).toBeUndefined();
      expect(h.read('datum.db.base_backup.failed')).toBeUndefined();
      expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    } finally {
      h.close();
    }
  },
);

it.each([{ ids: [] }, { ids: [failedId] }])(
  'has no age before finding DONE: $ids',
  async ({ ids }) => {
    const h = harness(undefined, catalogMock(ids));
    try {
      await h.sampler.tick();
      expect(h.read('datum.db.base_backup.age')).toBeUndefined();
      expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    } finally {
      h.close();
    }
  },
);

it.each(['empty catalog', 'initial read failure'])(
  'keeps age absent through %s until a DONE backup registers',
  async (failure) => {
    const request = catalogMock([]);
    if (failure === 'initial read failure') request.mockRejectedValue(new Error('Unavailable'));
    const h = harness(undefined, request);
    try {
      await h.sampler.tick();
      // No catalog entry is not a recorded failed attempt. The alert must use
      // independent worker inventory to detect this missing success series.
      expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
      expect(h.read('datum.db.base_backup.age')).toBeUndefined();
      expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
      h.advance(8 * 60 * 60_000);
      await h.sampler.tick();
      expect(h.read('datum.db.base_backup.age')).toBeUndefined();
      expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);

      request.mockImplementation(
        catalogMock([failedId], { [failedId]: 'status=DONE\nend_time=2026-12-10 02:00:00+00:00' }),
      );
      h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
      await h.sampler.tick();
      expect(h.read('datum.db.base_backup.age')).toEqual([{ value: 15 * 60 }]);
      expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
      expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
    } finally {
      h.close();
    }
  },
);

it('keeps the last DONE aging past the schedule when an early failure never registers', async () => {
  const h = harness(undefined, catalogMock([doneId], { [doneId]: done }));
  h.setWall(endTime + 8 * 60 * 60_000);
  try {
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.age')).toEqual([{ value: 28_800 }]);
    h.advance(BASE_BACKUP_SAMPLE_INTERVAL_MS);
    // Prometheus still scrapes a live worker while its sampler is stalled.
    expect(h.read('datum.db.base_backup.age')).toEqual([{ value: 29_700 }]);
    await h.sampler.tick();
    expect(h.read('datum.db.base_backup.age')).toEqual([{ value: 29_700 }]);
    expect(h.read('datum.db.base_backup.failed')).toEqual([{ value: 0 }]);
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 0 }]);
  } finally {
    h.close();
  }
});

it('aborts the entire catalog read after ten seconds, including time spent listing', async () => {
  vi.useFakeTimers();
  const request = catalogMock([doneId]);
  request.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    return response(xml([doneId]));
  });
  request.mockImplementationOnce(
    async (_target, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error(url)), { once: true });
      }),
  );
  const h = harness(undefined, request);
  try {
    const tick = h.sampler.tick();
    await vi.advanceTimersByTimeAsync(9999);
    expect(h.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await tick;
    expect(h.read('datum.telemetry.sampler.partial')).toEqual([{ value: 1 }]);
    expect(h.query).toHaveBeenCalled();
    expect(request.mock.calls[0]?.[1].signal).toBe(request.mock.calls[1]?.[1].signal);
    expect(request.mock.calls[1]?.[1].signal?.aborted).toBe(true);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(url);
  } finally {
    h.close();
  }
});

it('validates optional catalog URLs in doctor and keeps invalid values out of its report', () => {
  for (const value of [undefined, url, 'https://key:secret@catalog.invalid/bucket'])
    expect(EnvSchema.shape.OCMGR_BARMAN_CATALOG_URL.safeParse(value).success).toBe(true);
  for (const value of [
    url.replace('https:', 'http:'),
    `https://${key}@catalog.invalid/bucket`,
    `https://${key}:${secret}@catalog.invalid/`,
    `${url}?secret=${secret}`,
    `https://${key}:%ZZ@catalog.invalid/bucket`,
    `${key}:${secret}`,
  ]) {
    expect(EnvSchema.shape.OCMGR_BARMAN_CATALOG_URL.safeParse(value).success).toBe(false);
    const report = checkEnv({ OCMGR_BARMAN_CATALOG_URL: value });
    expect(report.ok).toBe(false);
    for (const privateValue of [key, secret, value])
      expect(JSON.stringify(report)).not.toContain(privateValue);
  }
});
