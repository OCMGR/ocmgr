import type { Connector } from '@ocmgr/core';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { PathOutsideImportRootError } from '../src/errors.js';
import { finishIngestRun } from '../src/runs.js';

const pause = vi.hoisted(() => ({ active: true }));
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  // Only consulted under `hosted: true`, which the pause tests alone set.
  movementPaused: async (_tx: unknown, hosted?: boolean) => hosted === true && pause.active,
}));
vi.mock('../src/oauth.js', () => ({ credentialsForConnector: async () => ({}) }));
vi.mock('../src/keys.js', () => ({ excludedDomains: async () => [] }));
vi.mock('../src/runs.js', () => ({
  startIngestRun: async () => 'run',
  finishIngestRun: vi.fn(),
  lastCompletedIngestAt: async () => undefined,
  durableRunCounts: () => ({}),
}));

const connector = {
  name: 'csv',
  setup: { inputs: [{ name: 'path', kind: 'path' }] },
  configSchema: z.object({ path: z.string() }),
  cursorSchema: z.unknown(),
  verify: vi.fn(),
  backfill: vi.fn(),
} as unknown as Connector;
const row = {
  id: 'connection',
  kind: 'csv',
  config: { path: '/etc/passwd' },
  backfillCursor: null,
};
let committedReceipt:
  | { checkpoint: Record<string, unknown>; kind: string; jobId?: string }
  | undefined;
const tx = {
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({
        limit: () =>
          Object.assign(
            Promise.resolve(
              table === schema.connections ? [row] : committedReceipt ? [committedReceipt] : [],
            ),
            {
              for: async () => [{ connection: row, healthClock: new Date().toISOString() }],
            },
          ),
      }),
    }),
  }),
} as unknown as TenantTx;
const db = {
  tenant: async (_ws: string, fn: (tx: TenantTx) => Promise<unknown>) => fn(tx),
} as TenantDb;
beforeEach(() => {
  vi.clearAllMocks();
  committedReceipt = undefined;
  pause.active = true;
});

it('records a failed queued run for the reloaded config and handles the path error', async () => {
  const job = backfillPageJob({
    importRoot: '/data/imports',
    connectorFor: () => connector,
    credentialsFor: () => ({}),
  });
  const enqueue = vi.fn();
  await job.run(
    { workspaceId: 'workspace', connectionId: row.id, deferrals: 0 },
    {
      db,
      jobId: 'job',
      jobName: job.name,
      now: () => new Date(),
      log: vi.fn(),
      enqueue,
    },
  );
  expect(finishIngestRun).toHaveBeenCalledWith(
    tx,
    'run',
    expect.objectContaining({
      status: 'failed',
      error: new PathOutsideImportRootError('/data/imports/workspace').message,
    }),
  );
  expect(connector.backfill).not.toHaveBeenCalled();
  expect(connector.verify).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

it('checks paths before CSV dry-run verification', async () => {
  await expect(
    runBackfill(
      db,
      'workspace',
      row.id,
      connector,
      {},
      {
        dryRun: true,
        importRoot: '/data/imports',
      },
    ),
  ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  expect(connector.verify).not.toHaveBeenCalled();
  expect(connector.backfill).not.toHaveBeenCalled();
});

it.each([false, true])(
  'preserves a committed scheduled head during a pause (already deferred: %s)',
  async (deferred) => {
    const onActivityEvents = vi.fn();
    const job = backfillPageJob({
      hosted: true,
      connectorFor: () => connector,
      credentialsFor: () => ({}),
      onActivityEvents,
    });
    // The page committed, but dispatch failed before its continuation was sent.
    // pg-boss retries the original payload, which still looks like a fresh head.
    const jobId = '00000000-0000-4000-8000-000000000001';
    committedReceipt = {
      kind: 'poll',
      jobId,
      checkpoint: { activityIds: ['activity'], identityIds: [], nextCursor: { page: 2 } },
    };
    const enqueue = vi.fn();
    await job.run(
      {
        workspaceId: 'workspace',
        connectionId: row.id,
        deferrals: 0,
        scheduled: true,
        ...(deferred ? { ownerJobId: jobId, capDeferrals: 1 } : {}),
      },
      { db, jobId, jobName: job.name, now: () => new Date(), log: vi.fn(), enqueue },
    );
    expect(enqueue).toHaveBeenCalledWith(
      job,
      expect.objectContaining({ ownerJobId: jobId, capDeferrals: deferred ? 2 : 1 }),
      expect.objectContaining({ startAfter: deferred ? 120 : 60 }),
    );
    expect(onActivityEvents).not.toHaveBeenCalled();
    expect(connector.backfill).not.toHaveBeenCalled();
  },
);

it('leaves local operator backfills unrestricted', async () => {
  await runBackfill(db, 'workspace', row.id, connector, {}, { dryRun: true, pages: 0 });
  expect(connector.verify).toHaveBeenCalledWith(expect.objectContaining({ config: row.config }));
});

it('drops a paused scheduled poll head for the sweep to resend, and defers any other page', async () => {
  const job = backfillPageJob({
    hosted: true,
    connectorFor: () => connector,
    credentialsFor: () => ({}),
  });
  const enqueue = vi.fn();
  const context = {
    db,
    jobId: '00000000-0000-4000-8000-000000000001',
    jobName: job.name,
    now: () => new Date(),
    log: vi.fn(),
    enqueue,
  };
  // The sweep reserved this source's next poll and sends a fresh head then: a
  // copy per head would be one endless chain per poll interval.
  await job.run(
    { workspaceId: 'workspace', connectionId: row.id, deferrals: 0, scheduled: true },
    context,
  );
  expect(enqueue).not.toHaveBeenCalled();
  // Earlier deferral code stamped even an untouched scheduled head
  // with ownerJobId. Those deployed chains have no receipt and must stop too.
  for (const active of [true, false]) {
    pause.active = active;
    await job.run(
      {
        workspaceId: 'workspace',
        connectionId: row.id,
        deferrals: 0,
        scheduled: true,
        ownerJobId: context.jobId,
        capDeferrals: 12,
      },
      context,
    );
    expect(enqueue).not.toHaveBeenCalled();
  }
  pause.active = true;
  // A continuation carries a cursor nothing else holds, and a page somebody
  // queued has no sweep behind it: both wait for the pause to end.
  for (const payload of [{ scheduled: true, continuation: true, cursor: { page: 2 } }, {}]) {
    enqueue.mockClear();
    await job.run(
      { workspaceId: 'workspace', connectionId: row.id, deferrals: 0, ...payload },
      context,
    );
    expect(enqueue).toHaveBeenCalledWith(
      job,
      expect.objectContaining({ capDeferrals: 1 }),
      expect.objectContaining({ startAfter: 60 }),
    );
  }
  expect(connector.backfill).not.toHaveBeenCalled();
});

it('bounds queued paths to the job workspace', async () => {
  const original = row.config.path;
  row.config.path = '/data/imports/other-workspace/contacts.csv';
  try {
    await expect(
      runBackfill(
        db,
        'workspace',
        row.id,
        connector,
        {},
        {
          dryRun: true,
          importRoot: '/data/imports',
        },
      ),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
    expect(connector.verify).not.toHaveBeenCalled();
    expect(connector.backfill).not.toHaveBeenCalled();
  } finally {
    row.config.path = original;
  }
});

it('selects backfill pages through the fair share, with an operator ceiling from the environment', () => {
  const runtime = { connectorFor: () => connector, credentialsFor: () => ({}) };
  vi.stubEnv('OCMGR_BACKFILL_MAX_SHARE', '');
  try {
    expect(backfillPageJob(runtime).work).toEqual({
      localConcurrency: 4,
      groupConcurrency: 4,
      backfillMaxShare: 0,
    });
    vi.stubEnv('OCMGR_BACKFILL_MAX_SHARE', '2');
    expect(backfillPageJob({ ...runtime, name: 'piece.backfill' }).work).toMatchObject({
      backfillMaxShare: 2,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
