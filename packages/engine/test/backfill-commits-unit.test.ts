import type { BackfillPage, Connector, ConnectorContext } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runBackfill } from '../src/backfill.js';
import { recordImportCompleted } from '../src/events-hooks.js';
import { type IngestResult, ingest } from '../src/ingest.js';
import { lockIngestMembers } from '../src/ingest-page-locks.js';
import { SegmentDefinitionWrite } from '../src/ingest-transaction.js';
import { rebuildKeys } from '../src/keys.js';
import { recordOptionalScope } from '../src/optional-scope.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { writePieceStore } from '../src/piece-store.js';
import { recomputeProfiles } from '../src/profiles.js';
import { finishIngestRun, startIngestRun } from '../src/runs.js';
import { runTonePass } from '../src/tone.js';

vi.mock('../src/backfill-batches.js', async (actual) => ({
  ...(await actual<typeof import('../src/backfill-batches.js')>()),
  BACKFILL_COMMIT_ROWS: 1,
}));
vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  lockWorkspace: vi.fn(),
}));
vi.mock('@ocmgr/vault', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/vault')>()),
  lockWorkspace: vi.fn(),
}));
vi.mock('../src/ingest.js', () => ({ ingest: vi.fn() }));
vi.mock('../src/ingest-page-locks.js', () => ({ lockIngestMembers: vi.fn(async () => new Map()) }));
vi.mock('../src/keys.js', () => ({ excludedDomains: async () => [], rebuildKeys: vi.fn() }));
vi.mock('../src/profiles.js', () => ({ recomputeProfiles: vi.fn() }));
vi.mock('../src/organisations.js', () => ({ rebuildOrganisations: vi.fn() }));
vi.mock('../src/optional-scope.js', () => ({ recordOptionalScope: vi.fn() }));
vi.mock('../src/oauth.js', () => ({ credentialsForConnector: async () => ({}) }));
vi.mock('../src/events-hooks.js', () => ({
  recordImportCompleted: vi.fn(),
  recordConnectionUnhealthy: vi.fn(),
}));
vi.mock('../src/piece-store.js', () => ({
  PieceStateConflictError: class extends Error {},
  readPieceStore: async () => ({ revision: 0, store: {} }),
  writePieceStore: vi.fn(),
}));
vi.mock('../src/runs.js', async (actual) => ({
  ...(await actual<typeof import('../src/runs.js')>()),
  startIngestRun: vi.fn(async () => 'run'),
  finishIngestRun: vi.fn(),
  lastCompletedIngestAt: async () => undefined,
}));
vi.mock('../src/tone.js', () => ({ runTonePass: vi.fn() }));

const now = new Date('2026-12-01T12:00:00Z');
const connectionId = 'connection';
function page(ctx: ConnectorContext): BackfillPage {
  return {
    fragments: ['a', 'b'].map((externalId) => ({
      source: 'generic',
      connectionId,
      ingestRunId: ctx.ingestRunId,
      externalId,
      field: 'name',
      value: `Person ${externalId}`,
      verified: false,
      observedAt: now.toISOString(),
    })),
    activities: [],
    labels: [
      { kind: 'tag', externalId: 'a', key: 'champion' },
      { kind: 'tag', externalId: 'b', key: 'champion' },
      { kind: 'tag', externalId: 'unknown', key: 'champion' },
    ],
    presence: [],
    crmAssertions: [],
    gamification: [],
    quizResults: [],
    attendance: [],
    events: [],
    eventRosters: [],
    threads: [],
    nonPersonAccounts: { bots: [], people: [], observedAt: now.toISOString() },
    pieceStore: { completed: true },
    nextCursor: null,
    stats: {},
    optionalScopeFailure: 'optional scope',
  };
}
function result(id: string): IngestResult {
  return {
    identitiesCreated: 1,
    identitiesSeen: 1,
    observations: 1,
    observationsSkipped: 0,
    erasedDropped: 0,
    activityEvents: 1,
    activityEventsSkipped: 0,
    foreign: 0,
    createdIdentityIds: [id],
    rematchIdentityIds: [],
    touchedIdentityIds: [id],
    activityEventIds: [`event-${id}`],
    labelOnlyIdentityIds: [],
    labels: { tags: 0, segments: 0, customValues: 0, unknownIdentities: 0 },
  };
}
function fixture() {
  const row = {
    id: connectionId,
    kind: 'generic',
    status: 'active',
    config: {},
    backfillCursor: null,
  };
  let active = false;
  const trace: string[] = [];
  const updates: { table: unknown; value: Record<string, unknown> }[] = [];
  const db = {
    tenant: async (_ws: string, fn: (tx: TenantTx) => Promise<unknown>) => {
      active = true;
      function query(rows: unknown[]) {
        return {
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          for: vi.fn().mockReturnThis(),
          returning: vi.fn().mockReturnThis(),
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are awaitable.
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
        };
      }
      const tx = {
        workspaceId: 'ws',
        select: (fields?: { connection?: unknown }) => ({
          from: (table: unknown) =>
            query(
              table === schema.connections
                ? [fields?.connection ? { connection: row, healthClock: now.toISOString() } : row]
                : [{ id: 'replayed', memberId: 'member', initialMatchedAt: null }],
            ),
        }),
        update: (table: unknown) => ({
          set: (value: Record<string, unknown>) => {
            updates.push({ table, value });
            return query([]);
          },
        }),
      } as unknown as TenantTx;
      try {
        const value = await fn(tx);
        trace.push('commit');
        return value;
      } catch (error) {
        trace.push('rollback');
        throw error;
      } finally {
        active = false;
      }
    },
  } as TenantDb;
  const c: Connector = {
    name: 'generic',
    source: 'generic',
    durableState: true,
    polling: { intervalMinutes: 1, defaultEnabled: true, walk: 'incremental' },
    setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
    configSchema: z.object({ org: z.string().optional() }),
    cursorSchema: z.unknown(),
    verify: async () => ({ ok: true, message: 'fixture', details: {} }),
    discover: async () => ({}),
    backfill: vi.fn(async (ctx) => page(ctx)),
  };
  const hook = (name: string) =>
    vi.fn(async () => {
      expect(active).toBe(false);
      trace.push(name);
    });
  const onActivityEvents = hook('activity');
  const onDerived = hook('derived');
  const onIdentities = hook('identities');
  vi.mocked(runTonePass).mockImplementation(async () => {
    expect(active).toBe(false);
    trace.push('tone');
  });
  const run = (options: Parameters<typeof runBackfill>[5] = {}, deferDerived = true) =>
    runBackfill(
      db,
      'ws',
      connectionId,
      c,
      {},
      {
        pages: 1,
        now: () => now,
        onActivityEvents,
        ...(deferDerived ? { onDerived } : {}),
        onIdentities,
        ...options,
      },
    );
  return { row, c, run, trace, updates, onActivityEvents, onDerived, onIdentities };
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ingest)
    .mockReset()
    .mockImplementation(async (_tx, input) => {
      const id = input.fragments[0]?.externalId ?? 'empty';
      input.onToneEvents?.([
        {
          eventId: `event-${id}`,
          threadRef: null,
          source: 'generic',
          type: 'post',
          isRoot: true,
          body: id,
        },
      ]);
      return result(id);
    });
});

it('records skipped Slack history on both queued and terminal runs', async () => {
  const f = fixture();
  f.c.backfill = async (ctx) => ({ ...page(ctx), stats: { historySkipped: 1 } });
  const partial = { completedIngest: true, counts: { partialRead: 1 } };
  await f.run({ queuedPageId: 'page' });
  expect(f.updates.find((u) => u.table === schema.ingestRuns)?.value).toMatchObject(partial);
  await f.run();
  expect(vi.mocked(finishIngestRun).mock.calls.at(-1)?.[2]).toMatchObject(partial);
});

it('runs bounded locks, keys, profiles and post-commit hooks for every batch; finalizes only once', async () => {
  const f = fixture();
  const report = await f.run({ queuedPageId: 'page' });
  expect(ingest).toHaveBeenCalledTimes(2);
  expect(startIngestRun).toHaveBeenCalledTimes(1);
  expect(vi.mocked(ingest).mock.calls.map(([, input]) => input.ingestRunId)).toEqual([
    'run',
    'run',
  ]);
  expect(
    vi.mocked(lockIngestMembers).mock.calls.map(([, , input]) => input.fragments.length),
  ).toEqual([1, 1]);
  expect(vi.mocked(rebuildKeys).mock.calls.map(([, ids]) => ids)).toEqual([['a'], ['b']]);
  expect(recomputeProfiles).toHaveBeenCalledTimes(2);
  expect(lockVault).toHaveBeenCalledTimes(2);
  expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode]) => mode)).toEqual(['shared', 'shared']);
  const [first, last] = vi.mocked(ingest).mock.calls.map(([, input]) => input);
  for (const key of [
    'labels',
    'presence',
    'crmAssertions',
    'gamification',
    'quizResults',
    'attendance',
    'events',
    'eventRosters',
    'nonPersonAccounts',
    'threads',
  ]) {
    expect(first).not.toHaveProperty(key);
    expect(last).toHaveProperty(key);
  }
  expect(last?.previousPageIdentityIds).toEqual(['a']);
  expect(writePieceStore).toHaveBeenCalledTimes(1);
  expect(recordOptionalScope).toHaveBeenCalledTimes(1);
  expect(recordImportCompleted).toHaveBeenCalledTimes(1);
  expect(rebuildOrganisations).not.toHaveBeenCalled();
  expect(f.updates.filter((u) => u.table === schema.connections)).toHaveLength(1);
  expect(f.updates.filter((u) => u.table === schema.pieceStates)).toHaveLength(1);
  const receipt = f.updates.find((u) => u.table === schema.ingestRuns)?.value;
  expect(receipt).toMatchObject({
    queuedPageId: 'page',
    counts: { identitiesCreated: 2, observations: 2, activityEvents: 2 },
    pageCheckpoint: { identityIds: ['a', 'b'], activityIds: ['event-a', 'event-b'] },
  });
  expect(report).toMatchObject({
    pages: 1,
    identitiesCreated: 2,
    observations: 2,
    activityEvents: 2,
  });
  expect(f.trace.slice(-10)).toEqual([
    'commit',
    'tone',
    'activity',
    'derived',
    'identities',
    'commit',
    'tone',
    'activity',
    'derived',
    'identities',
  ]);
  expect(f.onIdentities.mock.calls).toEqual([[['a', 'replayed']], [['b', 'replayed']]]);
});

it('does not leak retry counts, tone events or final bookkeeping from a failed sub-batch', async () => {
  const f = fixture();
  let calls = 0;
  vi.mocked(ingest).mockImplementation(async (_tx, input) => {
    if (++calls === 2) {
      input.onToneEvents?.([
        {
          eventId: 'rolled-back',
          threadRef: null,
          source: 'generic',
          type: 'post',
          isRoot: true,
          body: 'discard me',
        },
      ]);
      throw new SegmentDefinitionWrite();
    }
    return result(input.fragments[0]?.externalId ?? '');
  });
  const report = await f.run({ queuedPageId: 'page' });
  expect(report.identitiesCreated).toBe(2);
  expect(vi.mocked(lockWorkspace).mock.calls.map(([, mode]) => mode)).toEqual([
    'shared',
    'shared',
    'exclusive',
  ]);
  expect(f.onIdentities).toHaveBeenCalledTimes(2);
  expect(vi.mocked(runTonePass).mock.calls.map(([, , events]) => events)).toEqual([[], []]);
  expect(writePieceStore).toHaveBeenCalledTimes(1);
});

it.each(['dry-run', 'synchronous', 'github-evidence'] as const)(
  'keeps %s unsplit',
  async (mode) => {
    const f = fixture();
    if (mode === 'github-evidence') {
      Object.assign(f.row.config, { org: 'Example' });
      Object.assign(f.c, {
        name: 'github',
        backfill: async (ctx: ConnectorContext) => ({
          ...page(ctx),
          pieceStore: { 'github:membershipEvidenceOrg': 'example' },
        }),
      });
    }
    await f.run(mode === 'dry-run' ? { dryRun: true } : {}, mode !== 'synchronous');
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingest).mock.calls[0]?.[1].fragments).toHaveLength(2);
    expect(vi.mocked(lockWorkspace).mock.calls[0]?.[1]).toBe(
      mode === 'dry-run' ? 'shared' : 'exclusive',
    );
    if (mode === 'dry-run') {
      expect(f.onIdentities).not.toHaveBeenCalled();
      expect(f.trace).toContain('rollback');
    }
    if (mode === 'github-evidence') expect(rebuildOrganisations).toHaveBeenCalledTimes(1);
  },
);
