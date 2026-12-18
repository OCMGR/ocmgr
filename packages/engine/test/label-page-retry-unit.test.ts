import type { BackfillPage } from '@ocmgr/core';
import {
  lockWorkspace,
  MembersBusyError,
  readUsageLimit,
  schema,
  type TenantDb,
  TenantPostCommitError,
  type TenantTx,
  tryLockWorkspace,
} from '@ocmgr/db';
import { pieceConfigSchema, pieceMapping, runRecipe } from '@ocmgr/pieces-host';
import { beforeEach, expect, it, vi } from 'vitest';
import { processInbound, recordInbound } from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { lockIngestMembers } from '../src/ingest-page-locks.js';
import { ingestTransaction, SegmentDefinitionWrite } from '../src/ingest-transaction.js';
import { resolveConnectionCredentials } from '../src/oauth.js';
import { pieceJobs, pollPiece } from '../src/piece-jobs.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { runTonePass } from '../src/tone.js';

vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  lockWorkspace: vi.fn(),
  tryLockWorkspace: vi.fn(),
  readUsageLimit: vi.fn(),
}));
vi.mock('@ocmgr/pieces-host', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/pieces-host')>()),
  runRecipe: vi.fn(),
}));
vi.mock('../src/ingest.js', () => ({ ingest: vi.fn() }));
vi.mock('../src/inbound.js', async (actual) => ({
  ...(await actual<typeof import('../src/inbound.js')>()),
  recordInbound: vi.fn(),
}));
vi.mock('../src/ingest-page-locks.js', () => ({
  lockIngestMembers: vi.fn(),
}));
vi.mock('../src/oauth.js', () => ({ resolveConnectionCredentials: vi.fn() }));
vi.mock('../src/piece-store.js', async (actual) => ({
  ...(await actual<typeof import('../src/piece-store.js')>()),
  readPieceStore: vi.fn(),
  writePieceStore: vi.fn(),
}));
vi.mock('../src/keys.js', () => ({ rebuildKeys: vi.fn(), recentExcludedDomains: vi.fn() }));
vi.mock('../src/runs.js', async (actual) => ({
  ...(await actual<typeof import('../src/runs.js')>()),
  finishIngestRun: vi.fn(),
}));
vi.mock('../src/tone.js', () => ({ runTonePass: vi.fn() }));

const ws = '00000000-0000-4000-8000-000000000001';
const connectionId = '00000000-0000-4000-8000-000000000002';
const receiptId = '00000000-0000-4000-8000-000000000003';
const memberId = '00000000-0000-4000-8000-000000000004';
const rolledBackMember = '00000000-0000-4000-8000-000000000005';
const page: BackfillPage = {
  fragments: [],
  activities: [],
  labels: [{ externalId: 'known', kind: 'tag', key: 'champion' }],
  nextCursor: null,
  stats: {},
};
const applied = {
  identitiesCreated: 0,
  identitiesSeen: 0,
  observations: 0,
  observationsSkipped: 0,
  erasedDropped: 0,
  activityEvents: 0,
  activityEventsSkipped: 0,
  foreign: 0,
  labels: { tags: 0, segments: 0, customValues: 0, unknownIdentities: 0 },
  activityEventIds: [],
  createdIdentityIds: [],
  rematchIdentityIds: [],
  touchedIdentityIds: [],
  labelOnlyIdentityIds: [],
};

function fixture(piece: boolean) {
  const mapping = pieceMapping('posthog');
  const config = pieceConfigSchema(mapping).parse({ projectId: '1' });
  const connection = {
    id: connectionId,
    kind: piece ? 'generic' : 'github',
    status: 'active',
    config: piece ? { ...config, connector: 'piece:posthog' } : { connector: 'github' },
  };
  const receipt = {
    id: receiptId,
    connectionId,
    adapter: 'connector',
    verified: true,
    status: 'received',
    replayedFrom: null,
    providerEventId: 'delivery',
    payload: {},
    headers: {},
    observedAt: new Date(),
  };
  function query(rows: unknown[]) {
    return {
      innerJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      for: vi.fn().mockReturnThis(),
      // biome-ignore lint/suspicious/noThenProperty: Drizzle queries are awaitable builders.
      then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
  }
  const updates = vi.fn((_patch: { nextPollAt: Date }) => query([]));
  const db = {
    tenant: vi.fn(async (_workspaceId, run) => {
      const tx = {
        workspaceId: ws,
        select: (fields?: { row?: unknown }) => ({
          from: (table: unknown) =>
            query(
              table === schema.connections
                ? [connection]
                : table === schema.inboundEvents
                  ? [fields?.row ? { row: receipt } : receipt]
                  : [],
            ),
        }),
        insert: () => ({ values: vi.fn() }),
        update: () => ({ set: updates }),
      } as unknown as TenantTx;
      return run(tx);
    }),
  } as unknown as TenantDb;
  vi.mocked(readPieceStore).mockResolvedValue({
    store: {},
    revision: 0,
    pollClock: '2026-01-01 00:00:00.123456+00',
    state: {
      workspaceId: ws,
      connectionId,
      revision: 0,
      enabled: config.enabled,
      config,
      nextPollAt: new Date(0),
      releaseBudgetHolds: false,
      lastError: null,
    },
  });
  vi.mocked(runRecipe).mockResolvedValue({ page, store: {}, cursor: null });
  const prepare = vi.fn(async () => ({ page }));
  const inbound = (graphMode?: 'exclusive') =>
    processInbound(
      db,
      ws,
      receiptId,
      prepare,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        deferSuccess: true,
        memberLocksNoWait: true,
        memberLockTimeoutMs: 50,
        ...(graphMode ? { graphMode } : {}),
      },
    );
  const poll = (billingMode: 'off' | 'polar' = 'off') =>
    pollPiece(db, ws, connectionId, {
      billingMode,
      connectorFor: () => undefined,
      dispatch: vi.fn(),
      mappingFor: () => mapping,
    });
  return { connection, prepare, inbound, poll, db, mapping, updates };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(tryLockWorkspace).mockResolvedValue(true);
  vi.mocked(ingest).mockResolvedValue(applied);
  vi.mocked(lockIngestMembers).mockImplementation(async () => new Map([['identity', memberId]]));
  vi.mocked(resolveConnectionCredentials).mockResolvedValue({});
  vi.mocked(readUsageLimit).mockResolvedValue(null);
});

it.each(['inbound', 'poll'] as const)('keeps existing labels shared through %s', async (path) => {
  const f = fixture(path === 'poll');
  await f[path]();
  expect(ingest).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ labels: page.labels }),
    new Set([memberId]),
  );
  expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode]) => mode)).toEqual(['shared']);
  expect(vi.mocked(lockIngestMembers).mock.calls[0]?.[2].labels).toEqual(page.labels);
});

it.each(['inbound', 'paidInbound', 'poll'] as const)(
  '%s retries label discovery with fresh locks, no NOWAIT/timeout and one provider read',
  async (path) => {
    const f = fixture(path !== 'inbound');
    vi.mocked(ingest).mockImplementationOnce(async (_tx, input, locked) => {
      expect(input.labels).toEqual(page.labels);
      locked?.add(rolledBackMember);
      throw new SegmentDefinitionWrite();
    });
    await (path === 'poll' ? f.poll() : f.inbound());
    expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode]) => mode)).toEqual(['shared']);
    expect(vi.mocked(lockIngestMembers).mock.calls[0]?.[3]).toMatchObject({ noWait: true });
    expect(tryLockWorkspace).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'exclusive',
      path === 'poll' ? 'piece.poll' : 'inbound.commit',
    );
    expect(vi.mocked(lockIngestMembers).mock.calls[1]?.[3]).toEqual({ noWait: false });
    expect(vi.mocked(ingest).mock.calls[1]?.[2]).toEqual(new Set([memberId]));
    expect(vi.mocked(ingest).mock.calls[1]?.[2]).not.toBe(vi.mocked(ingest).mock.calls[0]?.[2]);
    expect(path === 'poll' ? runRecipe : f.prepare).toHaveBeenCalledTimes(1);
    expect(path === 'poll' ? writePieceStore : runTonePass).toHaveBeenCalledTimes(1);
  },
);

it.each(['paidInbound', 'poll'] as const)(
  '%s retains the 2s final busy attempt before a definition retry',
  async (path) => {
    const f = fixture(true);
    vi.mocked(lockIngestMembers)
      .mockRejectedValueOnce(new MembersBusyError())
      .mockRejectedValueOnce(new MembersBusyError())
      .mockRejectedValueOnce(new MembersBusyError());
    vi.mocked(ingest).mockRejectedValueOnce(new SegmentDefinitionWrite());
    await (path === 'poll' ? f.poll() : f.inbound());
    expect(vi.mocked(lockIngestMembers).mock.calls.map((call) => call[3])).toEqual([
      { noWait: true, ...(path === 'paidInbound' ? { timeoutMs: 50 } : {}) },
      { noWait: true, ...(path === 'paidInbound' ? { timeoutMs: 50 } : {}) },
      { noWait: true, ...(path === 'paidInbound' ? { timeoutMs: 50 } : {}) },
      { noWait: false, timeoutMs: 2000 },
      { noWait: false },
    ]);
    expect(path === 'poll' ? runRecipe : f.prepare).toHaveBeenCalledTimes(1);
  },
);

it('honors inbound graphMode even when labels are present', async () => {
  const f = fixture(false);
  await f.inbound('exclusive');
  expect(tryLockWorkspace).toHaveBeenCalledWith(expect.anything(), 'exclusive', 'inbound.commit');
  expect(vi.mocked(lockIngestMembers).mock.calls[0]?.[3]).toEqual({ noWait: false });
});

it.each(['paidInbound', 'poll'] as const)(
  '%s escalates exhausted busy retries and handles label definitions in that exclusive attempt',
  async (path) => {
    const f = fixture(true);
    for (let n = 0; n < 4; n++)
      vi.mocked(lockIngestMembers).mockRejectedValueOnce(new MembersBusyError());
    await (path === 'poll' ? f.poll() : f.inbound());
    expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode]) => mode)).toEqual([
      'shared',
      'shared',
      'shared',
      'shared',
    ]);
    expect(vi.mocked(lockIngestMembers).mock.lastCall?.[3]).toEqual({ noWait: false });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingest).mock.lastCall?.[1].labels).toEqual(page.labels);
    expect(path === 'poll' ? runRecipe : f.prepare).toHaveBeenCalledTimes(1);
  },
);

it('retains labels with the deferred PostHog page when the usage cap holds back its identities', async () => {
  const f = fixture(true);
  const deferred = {
    ...page,
    fragments: [
      {
        connectionId,
        ingestRunId: receiptId,
        source: 'generic' as const,
        externalId: 'known',
        field: 'name' as const,
        value: 'Ada',
        verified: false,
        observedAt: new Date().toISOString(),
      },
    ],
  };
  vi.mocked(runRecipe).mockResolvedValue({ page: deferred, store: {}, cursor: null });
  vi.mocked(readUsageLimit).mockResolvedValue({ state: 'capped' } as NonNullable<
    Awaited<ReturnType<typeof readUsageLimit>>
  >);
  await f.poll('polar');
  const raw = vi.mocked(recordInbound).mock.lastCall?.[1].raw;
  expect(raw).toBeDefined();
  expect(JSON.parse(raw?.toString() ?? '{}')).toEqual({
    fragments: deferred.fragments,
    activities: [],
    labels: page.labels,
  });
  expect(vi.mocked(ingest).mock.lastCall?.[1]).toMatchObject({
    fragments: [],
    activities: [],
    labels: [],
  });
});

it.each(['inbound', 'poll'] as const)(
  '%s discards tone state from a rolled-back page when the exclusive retry sees a pause',
  async (path) => {
    const f = fixture(path === 'poll');
    vi.mocked(ingest).mockImplementationOnce(async (_tx, input) => {
      input.onToneEvents?.([
        {
          eventId: receiptId,
          threadRef: 'thread',
          source: 'discourse',
          type: 'post',
          isRoot: true,
          body: 'Transient words from the abandoned attempt',
        },
      ]);
      f.connection.status = 'paused';
      throw new SegmentDefinitionWrite();
    });
    expect(await f[path]()).toBeNull();
    expect(runTonePass).toHaveBeenCalledWith(expect.anything(), ws, [], expect.anything());
    expect(writePieceStore).not.toHaveBeenCalled();
  },
);

it('does not retry a committed ingest when post-commit work deadlocks', async () => {
  const error = new TenantPostCommitError(
    Object.assign(new Error('health deadlock'), { code: '40P01' }),
  );
  const tenant = vi.fn().mockRejectedValue(error);
  const commit = vi.fn();
  await expect(ingestTransaction({ tenant }, ws, commit)).rejects.toBe(error);
  expect(tenant).toHaveBeenCalledTimes(1);
});

it('completes a fence-busy piece poll with a new deadline and unchanged source health', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(true);
    vi.mocked(ingest).mockRejectedValueOnce(new SegmentDefinitionWrite());
    vi.mocked(tryLockWorkspace).mockResolvedValue(false);
    const dispatch = vi.fn();
    const ctx = {
      db: f.db,
      now: () => new Date(),
      log: vi.fn(),
      enqueue: vi.fn(),
      jobId: 'poll',
      jobName: 'piece.poll',
    };
    const work = pieceJobs({
      connectorFor: () => undefined,
      mappingFor: () => f.mapping,
      dispatch,
    }).poll.run({ workspaceId: ws, connectionId }, ctx);
    await Promise.all([expect(work).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(10_000)]);
    expect(f.updates).toHaveBeenLastCalledWith({ nextPollAt: expect.any(Date) });
    const patch = f.updates.mock.lastCall?.[0];
    if (!patch) throw new Error('missing poll deferral');
    const delay = patch.nextPollAt.getTime() - Date.now();
    expect(delay).toBeGreaterThanOrEqual(1000);
    expect(delay).toBeLessThanOrEqual(5000);
    expect(ctx.log).toHaveBeenCalledWith('piece: poll deferred', expect.anything());
    expect(dispatch).not.toHaveBeenCalled();
    expect(writePieceStore).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
