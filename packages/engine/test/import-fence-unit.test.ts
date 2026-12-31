import { lockWorkspace, MembersBusyError, schema, type TenantTx } from '@ocmgr/db';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, expect, it, vi } from 'vitest';
import { type CsvRowMapper, importCsvBatch } from '../src/csv-upload.js';
import { classifyError } from '../src/errors.js';
import { recordInbound } from '../src/inbound.js';
import { IdentityMembershipChanged } from '../src/ingest-member-locks.js';
import { lockIngestMembers } from '../src/ingest-page-locks.js';
import { ingestTransaction, SegmentDefinitionWrite } from '../src/ingest-transaction.js';
import { recordNonPersonEvidence } from '../src/non-person-accounts.js';
import { importSlackExportBatch } from '../src/slack-export-upload.js';

vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  lockWorkspace: vi.fn(),
}));
vi.mock('../src/inbound.js', async (actual) => ({
  ...(await actual<typeof import('../src/inbound.js')>()),
  recordInbound: vi.fn(),
}));
vi.mock('../src/ingest-page-locks.js', () => ({ lockIngestMembers: vi.fn() }));
vi.mock('../src/non-person-accounts.js', () => ({ recordNonPersonEvidence: vi.fn() }));

const id = '00000000-0000-4000-8000-000000000001';
const owner = '00000000-0000-4000-8000-000000000002';
const base = { id, batchId: 'a'.repeat(64), observedAt: '2026-01-01T00:00:00.000Z' };
const actor = { type: 'user' as const };
function transaction(kind: 'csv' | 'slack-export', extra: Record<string, unknown> = {}) {
  const connection = { id, config: { connector: kind, browserUpload: true, ...extra } };
  const query = (rows: unknown[]) => ({
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(rows),
    for: vi.fn().mockResolvedValue(rows),
    // biome-ignore lint/suspicious/noThenProperty: Drizzle queries are awaitable builders.
    then: vi.fn((resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve)),
  });
  const connectionQuery = query([connection]);
  const gateQuery = query([{ key: 'slack-export:users-complete' }]);
  const tx = {
    execute: vi.fn().mockResolvedValue({ rows: [{ setting: '0' }] }),
    workspaceId: id,
    select: vi.fn(() => ({
      from: (table: unknown) => {
        if (table === schema.connections) return connectionQuery;
        if (table === schema.pieceStore) return gateQuery;
        return query([]);
      },
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(), onConflictDoNothing: vi.fn() })),
    })),
    update: vi.fn(() => ({ set: vi.fn(() => query([])) })),
    transaction: vi.fn(async (run: (nested: unknown) => unknown) => run(tx)),
  };
  return { tx: tx as unknown as TenantTx, connectionQuery, gateQuery };
}
const slack = (tx: TenantTx) =>
  importSlackExportBatch(
    tx,
    {
      ...base,
      kind: 'users',
      usersComplete: true,
      records: [{ id: 'UHUMAN', is_bot: false }],
    },
    actor,
  );
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(lockIngestMembers).mockResolvedValue(new Map([[id, owner]]));
  vi.mocked(recordInbound).mockResolvedValue({
    inbound_event_id: id,
    duplicate: false,
  });
});

it('takes shared and locks Slack owners before connection state; defers bot reversal derivation', async () => {
  const { tx, connectionQuery } = transaction('slack-export');
  await slack(tx);
  expect(lockWorkspace).toHaveBeenCalledExactlyOnceWith(tx, 'shared', 'slack.export');
  expect(lockIngestMembers).toHaveBeenCalledWith(
    tx,
    id,
    expect.objectContaining({
      nonPersonAccounts: { bots: [], people: ['UHUMAN'], observedAt: base.observedAt },
    }),
    { noWait: true },
  );
  expect(connectionQuery.then.mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(lockIngestMembers).mock.invocationCallOrder[0] ?? 0,
  );
  expect(vi.mocked(lockIngestMembers).mock.invocationCallOrder[0]).toBeLessThan(
    connectionQuery.for.mock.invocationCallOrder[0] ?? 0,
  );
  expect(connectionQuery.for).toHaveBeenCalledWith('share');
  expect(recordNonPersonEvidence).toHaveBeenCalledWith(tx, id, expect.anything(), {
    deferDerived: true,
    lockedMembers: new Set([owner]),
    uploadUsersLocked: true,
  });
});

it('retries Slack ownership with the ingest policy before using its own exclusive site', async () => {
  const { tx } = transaction('slack-export');
  vi.mocked(lockIngestMembers)
    .mockRejectedValueOnce(new IdentityMembershipChanged())
    .mockRejectedValueOnce(new IdentityMembershipChanged())
    .mockRejectedValueOnce(new IdentityMembershipChanged());
  await slack(tx);
  expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode, site]) => [mode, site])).toEqual([
    ['shared', 'slack.export'],
    ['shared', 'slack.export'],
    ['shared', 'slack.export'],
    ['exclusive', 'slack.export.exclusive'],
  ]);
  expect(recordInbound).toHaveBeenCalledTimes(1);
});

it('retries a Slack segment-definition write exclusive without upgrading a shared attempt', async () => {
  const { tx } = transaction('slack-export');
  vi.mocked(recordNonPersonEvidence).mockRejectedValueOnce(new SegmentDefinitionWrite());
  await slack(tx);
  expect(tx.transaction).toHaveBeenCalledTimes(2);
  expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode, site]) => [mode, site])).toEqual([
    ['shared', 'slack.export'],
    ['exclusive', 'slack.export.exclusive'],
  ]);
  expect(recordInbound).toHaveBeenCalledTimes(1);
});

const mapRows: CsvRowMapper = () => ({
  columns: [],
  fragments: [],
  activities: [],
  labels: [{ externalId: 'one', kind: 'tag', key: 'imported' }],
  stats: {},
});
const csv = (tx: TenantTx) =>
  importCsvBatch(
    tx,
    { ...base, file: 'people.csv', headers: ['name'], rows: [['Person']] },
    actor,
    mapRows,
  );
it('rechecks the stored catalogue before mapping a served CSV upload', async () => {
  const { tx } = transaction('csv', { catalogueDir: '/imports/legacy' });
  const mapper = vi.fn(mapRows);
  await expect(
    importCsvBatch(
      tx,
      { ...base, file: 'people.csv', headers: ['name'], rows: [['Person']] },
      actor,
      mapper,
      '/imports',
    ),
  ).rejects.toThrow(/import/i);
  expect(mapper).not.toHaveBeenCalled();
});

it('keeps CSV receipt intake shared even with labels; graph writes belong to inbound commit', async () => {
  const { tx, connectionQuery } = transaction('csv');
  await csv(tx);
  expect(lockWorkspace).toHaveBeenCalledExactlyOnceWith(tx, 'shared', 'csv.import');
  expect(connectionQuery.for).toHaveBeenCalledWith('share');
  expect(lockIngestMembers).not.toHaveBeenCalled();
  const stored = JSON.parse(vi.mocked(recordInbound).mock.calls[0]?.[1].raw.toString() ?? '{}');
  expect(stored.labels).toEqual(
    mapRows(
      {},
      { file: '', headers: [], rows: [] },
      { connectionId: id, ingestRunId: 'upload', observedAt: base.observedAt },
    ).labels,
  );
});

it('retries a CSV database deadlock at the exclusive site but does not retry unrelated errors', async () => {
  const { tx } = transaction('csv');
  vi.mocked(recordInbound).mockRejectedValueOnce(
    Object.assign(new Error('deadlock'), { code: '40P01' }),
  );
  await csv(tx);
  expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode, site]) => [mode, site])).toEqual([
    ['shared', 'csv.import'],
    ['exclusive', 'csv.import.exclusive'],
  ]);
  vi.mocked(recordInbound).mockRejectedValueOnce(new Error('unrelated'));
  await expect(csv(tx)).rejects.toThrow('unrelated');
  expect(recordInbound).toHaveBeenCalledTimes(3);
});

it('omits CSV preview receipt identifiers', async () => {
  const { tx } = transaction('csv');
  const result = await importCsvBatch(
    tx,
    { ...base, dry_run: true, file: 'people.csv', headers: ['name'], rows: [['Person']] },
    actor,
    mapRows,
  );
  expect(result.dryRun).toBe(true);
  expect(result).not.toHaveProperty('inbound_event_id');
  expect(lockWorkspace).toHaveBeenCalledExactlyOnceWith(tx, 'shared', 'csv.import');
});

it('bounds upload contention retries, writes no receipt and returns retry guidance', async () => {
  const { tx } = transaction('slack-export');
  vi.mocked(lockIngestMembers).mockRejectedValue(new MembersBusyError());
  await expect(slack(tx)).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'Members are busy; retry this upload batch.',
  });
  expect(tx.transaction).toHaveBeenCalledTimes(4);
  expect(vi.mocked(lockIngestMembers).mock.calls.map((call) => call[3])).toEqual([
    { noWait: true },
    { noWait: true },
    { noWait: true },
    { timeoutMs: 2000 },
  ]);
  expect(recordInbound).not.toHaveBeenCalled();
  expect(recordNonPersonEvidence).not.toHaveBeenCalled();
});

it('retries a busy upload and accepts its receipt once', async () => {
  const { tx } = transaction('slack-export');
  vi.mocked(lockIngestMembers).mockRejectedValueOnce(new MembersBusyError());
  await slack(tx);
  expect(tx.transaction).toHaveBeenCalledTimes(2);
  expect(recordInbound).toHaveBeenCalledTimes(1);
});

it('rejects the wrong upload connection before acquiring any member row', async () => {
  const { tx } = transaction('csv');
  await expect(slack(tx)).rejects.toMatchObject({ code: 'USAGE' });
  expect(lockIngestMembers).not.toHaveBeenCalled();
  expect(recordInbound).not.toHaveBeenCalled();
});

it('retains one prepared page through bounded retries and exclusive escalation', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  try {
    const { tx } = transaction('slack-export');
    const prepare = vi.fn(async () => ({ records: ['paid-for'] }));
    const prepared = await prepare();
    let active = false;
    const tenant = vi.fn(async (_ws, run) => {
      expect(active).toBe(false);
      active = true;
      try {
        return await run(tx);
      } finally {
        active = false;
      }
    });
    const commit = vi.fn(async (_tx, mode, attempt) => {
      expect(active).toBe(true);
      if (mode === 'shared') throw new MembersBusyError();
      expect(attempt.lastBusyAttempt).toBe(true);
      return prepared;
    });
    const pending = ingestTransaction({ tenant }, id, commit, {
      memberBusyRetries: 3,
      exclusiveOnBusy: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(false);
    expect(commit).toHaveBeenCalledTimes(1);
    // Full jitter at 0.5 is 12, 25 and 50 ms, with no fixed base added.
    await vi.advanceTimersByTimeAsync(11);
    expect(commit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(commit).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect(await pending).toBe(prepared);
    expect(prepare).toHaveBeenCalledOnce();
    expect(commit.mock.calls.map(([, mode, attempt]) => [mode, attempt.lastBusyAttempt])).toEqual([
      ['shared', false],
      ['shared', false],
      ['shared', false],
      ['shared', true],
      ['exclusive', true],
    ]);
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});

it('rejects a missing upload connection before acquiring any member row', async () => {
  const { tx } = transaction('slack-export');
  vi.mocked(tx.select).mockReturnValue({ from: () => ({ where: async () => [] }) } as never);
  await expect(slack(tx)).rejects.toThrow();
  expect(lockIngestMembers).not.toHaveBeenCalled();
  expect(recordInbound).not.toHaveBeenCalled();
});

it.each(['0', '100', '60000'])(
  'bounds the users gate and restores lock_timeout=%s',
  async (previous) => {
    const { tx } = transaction('slack-export');
    vi.mocked(tx.execute).mockResolvedValue({ rows: [{ setting: previous }] } as never);
    await slack(tx);
    const queries = vi
      .mocked(tx.execute)
      .mock.calls.map(([statement]) =>
        new PgDialect().sqlToQuery(statement as Parameters<PgDialect['sqlToQuery']>[0]),
      );
    expect(queries[1]?.params).toEqual([previous === '100' ? '100ms' : '30000ms']);
    expect(queries[2]?.params).toEqual([`${previous}ms`]);
    expect(vi.mocked(tx.execute).mock.invocationCallOrder[2]).toBeLessThan(
      vi.mocked(recordNonPersonEvidence).mock.invocationCallOrder[0] ?? 0,
    );
  },
);

it('returns the C2 busy refusal for a gate timeout without writing evidence or intake', async () => {
  const { tx, gateQuery } = transaction('slack-export');
  gateQuery.for.mockRejectedValueOnce(
    new Error('query failed', {
      cause: Object.assign(new Error('lock timeout'), { code: '55P03' }),
    }),
  );
  const error = await slack(tx).catch((error: unknown) => error);
  expect(classifyError(error)).toMatchObject({
    code: 'CONFLICT',
    message: 'Members are busy; retry this upload batch.',
    hint: expect.stringMatching(/^SLACK_EXPORT_MEMBERS_BUSY: retry the same batch/),
  });
  expect(tx.transaction).toHaveBeenCalledTimes(1);
  // Restore belongs to savepoint rollback after a failed SQL statement.
  expect(tx.execute).toHaveBeenCalledTimes(2);
  expect(recordNonPersonEvidence).not.toHaveBeenCalled();
  expect(recordInbound).not.toHaveBeenCalled();
});

it('refuses a missing gate after insertion rather than proceeding without its lock', async () => {
  const { tx, gateQuery } = transaction('slack-export');
  gateQuery.for.mockResolvedValue([]);
  await expect(slack(tx)).rejects.toThrow('Slack export users gate missing after insert');
  expect(recordNonPersonEvidence).not.toHaveBeenCalled();
  expect(recordInbound).not.toHaveBeenCalled();
});

it('does not turn an unrelated gate failure into a retryable busy refusal', async () => {
  const { tx, gateQuery } = transaction('slack-export');
  gateQuery.for.mockRejectedValueOnce(new Error('unrelated gate error'));
  await expect(slack(tx)).rejects.toThrow('unrelated gate error');
  expect(recordInbound).not.toHaveBeenCalled();
});

it.each(['ownership', 'deadlock'] as const)(
  'does not restart CSV preview retries when the exclusive attempt fails with %s',
  async (failure) => {
    const { tx } = transaction('csv');
    const error =
      failure === 'ownership'
        ? new IdentityMembershipChanged()
        : Object.assign(new Error('deadlock'), { code: '40P01' });
    const sharedAttempts = failure === 'ownership' ? 3 : 1;
    vi.mocked(recordInbound).mockRejectedValue(error);
    try {
      await expect(
        importCsvBatch(
          tx,
          { ...base, dry_run: true, file: 'people.csv', headers: ['name'], rows: [['Person']] },
          actor,
          mapRows,
        ),
      ).rejects.toBe(error);
      expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode, site]) => [mode, site])).toEqual([
        ...Array.from({ length: sharedAttempts }, () => ['shared', 'csv.import']),
        ['exclusive', 'csv.import.exclusive'],
      ]);
      expect(recordInbound).toHaveBeenCalledTimes(sharedAttempts + 1);
      // One preview savepoint surrounds the individual ingest attempts.
      expect(tx.transaction).toHaveBeenCalledTimes(sharedAttempts + 2);
    } finally {
      vi.mocked(recordInbound).mockReset();
    }
  },
);

it.each([false, true])('validates CSV input before savepoints (dry_run=%s)', async (dry_run) => {
  const { tx } = transaction('csv');
  const input = { ...base, dry_run, file: 'people.csv', headers: ['name'], rows: [['Person']] };
  const invalidBatches: [typeof input, string][] = [
    [{ ...input, rows: [] }, ''],
    [{ ...input, rows: Array.from({ length: 8 }, () => ['x'.repeat(100_000)]) }, '768 KiB'],
    [{ ...input, observedAt: new Date(Date.now() + 600_000).toISOString() }, 'in the future'],
  ];
  for (const [invalid, message] of invalidBatches) {
    await expect(importCsvBatch(tx, invalid, actor, mapRows)).rejects.toThrow(message);
  }
  expect(tx.transaction).not.toHaveBeenCalled();
  expect(lockWorkspace).not.toHaveBeenCalled();
  expect(tx.select).not.toHaveBeenCalled();
});

it('refuses Slack messages without a channel before savepoints or locks', async () => {
  const { tx } = transaction('slack-export');
  await expect(
    importSlackExportBatch(
      tx,
      { ...base, kind: 'messages', records: [{ user: 'UHUMAN', ts: '1767225600.000001' }] },
      actor,
    ),
  ).rejects.toThrow('A public channel id and name are required.');
  expect(tx.transaction).not.toHaveBeenCalled();
  expect(lockWorkspace).not.toHaveBeenCalled();
  expect(tx.select).not.toHaveBeenCalled();
});
