import {
  lockWorkspace,
  MembersBusyError,
  TenantPostCommitError,
  type TenantTx,
  tryLockWorkspace,
} from '@ocmgr/db';
import { installRegistry } from '@ocmgr/telemetry';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IdentityMembershipChanged } from '../src/ingest-member-locks.js';
import {
  IngestFenceBusyError,
  ingestTransaction,
  lockIngestGraph,
  SegmentDefinitionWrite,
} from '../src/ingest-transaction.js';
import { DERIVED_PROFILE_BATCH_SIZE } from '../src/profile-derived.js';

vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  lockWorkspace: vi.fn(),
  tryLockWorkspace: vi.fn(),
}));
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function database() {
  let active = false;
  const transactions: TenantTx[] = [];
  const tenant = vi.fn(async (_ws, run) => {
    expect(active).toBe(false);
    active = true;
    const tx = { workspaceId: 'workspace' } as TenantTx;
    transactions.push(tx);
    try {
      return await run(tx);
    } finally {
      active = false;
    }
  });
  return { tenant, transactions, active: () => active };
}

it.each([
  ['members_busy', () => new MembersBusyError(), 1],
  ['membership_changed', () => new IdentityMembershipChanged(), 3],
  ['segment_definition', () => new SegmentDefinitionWrite(), 1],
  ['deadlock', () => Object.assign(new Error('deadlock'), { code: '40P01' }), 1],
] as const)(
  'records %s once, with connector kind, after rollback',
  async (reason, failure, sharedAttempts) => {
    const db = database();
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    const log = vi.fn(() => expect(db.active()).toBe(false));
    const modes: string[] = [];
    try {
      await ingestTransaction(
        db,
        'workspace',
        async (_tx, mode) => {
          modes.push(mode);
          if (mode === 'shared') throw failure();
        },
        { exclusiveOnBusy: true, connectionKind: 'github', log },
      );
      expect(modes).toEqual([...Array(sharedAttempts).fill('shared'), 'exclusive']);
      expect(record).toHaveBeenCalledExactlyOnceWith('datum.inbound.fence_escalations', 1, {
        reason,
        'connector.kind': 'github',
      });
      expect(log).toHaveBeenCalledExactlyOnceWith('inbound: graph fence escalated', {
        level: 'debug',
        reason,
        connection_kind: 'github',
      });
    } finally {
      reset();
    }
  },
);

it('backs off outside fresh transactions and never queues an exclusive lock', async () => {
  const db = database();
  vi.mocked(tryLockWorkspace)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
  const work = ingestTransaction(db, 'workspace', async (tx, mode) => {
    await lockIngestGraph(tx, mode, 'inbound.commit');
    if (mode === 'shared') throw new SegmentDefinitionWrite();
    return 'committed';
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(db.active()).toBe(false);
  expect(db.tenant).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(50);
  expect(db.active()).toBe(false);
  expect(db.tenant).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(100);
  expect(await work).toBe('committed');
  expect(new Set(db.transactions).size).toBe(4);
  expect(lockWorkspace).toHaveBeenCalledExactlyOnceWith(
    db.transactions[0],
    'shared',
    'inbound.commit',
  );
  expect(tryLockWorkspace).toHaveBeenCalledTimes(3);
});

it('exhausts the ten-second budget, including transaction time, without a blocking fallback', async () => {
  const db = database();
  vi.mocked(tryLockWorkspace).mockResolvedValue(false);
  const work = ingestTransaction(
    db,
    'workspace',
    (tx, mode) => lockIngestGraph(tx, mode, 'inbound.commit'),
    { graphMode: 'exclusive', connectionKind: 'slack' },
  );
  const rejected = expect(work).rejects.toBeInstanceOf(IngestFenceBusyError);
  await vi.advanceTimersByTimeAsync(10_000);
  await rejected;
  expect(db.active()).toBe(false);
  expect(lockWorkspace).not.toHaveBeenCalled();
  const calls = db.tenant.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(db.tenant).toHaveBeenCalledTimes(calls);
});

it('does not retry post-commit failures or merged single attempts', async () => {
  for (const [error, options] of [
    [new TenantPostCommitError(new SegmentDefinitionWrite()), {}],
    [new SegmentDefinitionWrite(), { singleAttempt: true }],
  ] as const) {
    const db = database();
    await expect(
      ingestTransaction(
        db,
        'workspace',
        async () => {
          throw error;
        },
        options,
      ),
    ).rejects.toBe(error);
    expect(db.tenant).toHaveBeenCalledTimes(1);
  }
});

it('bounds a derived transaction to 25 dirty roots', () => {
  expect(DERIVED_PROFILE_BATCH_SIZE).toBe(25);
});

it('stops an expired job attempt during fence backoff without starting another transaction', async () => {
  const db = database();
  const controller = new AbortController();
  vi.mocked(tryLockWorkspace).mockResolvedValue(false);
  const work = ingestTransaction(
    db,
    'workspace',
    (tx, mode) => lockIngestGraph(tx, mode, 'inbound.commit'),
    { graphMode: 'exclusive', signal: controller.signal },
  );
  const rejected = expect(work).rejects.toBeInstanceOf(IngestFenceBusyError);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await vi.advanceTimersByTimeAsync(50);
  await rejected;
  expect(db.tenant).toHaveBeenCalledTimes(1);
});

it('refuses to commit if the attempt expires while its callback is running', async () => {
  const db = database();
  const controller = new AbortController();
  await expect(
    ingestTransaction(
      db,
      'workspace',
      async () => {
        controller.abort();
        return 'stale';
      },
      { signal: controller.signal },
    ),
  ).rejects.toBeInstanceOf(IngestFenceBusyError);
  expect(db.tenant).toHaveBeenCalledTimes(1);
});

it('charges transaction time to the exclusive budget and records an initial busy escalation once', async () => {
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.mocked(tryLockWorkspace).mockImplementation(async () => {
    clock += 10_001;
    return false;
  });
  const db = database();
  const record = vi.fn();
  const reset = installRegistry({ record, observe: () => () => {} });
  try {
    await expect(
      ingestTransaction(
        db,
        'workspace',
        (tx, mode) => lockIngestGraph(tx, mode, 'inbound.commit'),
        { graphMode: 'exclusive', connectionKind: 'generic' },
      ),
    ).rejects.toBeInstanceOf(IngestFenceBusyError);
    expect(db.tenant).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledExactlyOnceWith('datum.inbound.fence_escalations', 1, {
      reason: 'members_busy',
      'connector.kind': 'generic',
    });
    expect(lockWorkspace).not.toHaveBeenCalled();
  } finally {
    reset();
  }
});

it('uses a one-second exclusive budget when the inbound job supplies it', async () => {
  const db = database();
  vi.mocked(tryLockWorkspace).mockResolvedValue(false);
  const work = ingestTransaction(
    db,
    'workspace',
    (tx, mode) => lockIngestGraph(tx, mode, 'inbound.commit'),
    { graphMode: 'exclusive', exclusiveFenceBudgetMs: 1000 },
  );
  const rejected = expect(work).rejects.toBeInstanceOf(IngestFenceBusyError);
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  expect(db.active()).toBe(false);
  expect(lockWorkspace).not.toHaveBeenCalled();
});

it.each([false, true])(
  'bounds the starvation lock and restores the old timeout only on success (timeout=%s)',
  async (timeout) => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const tx = {
      workspaceId: 'workspace',
      execute: vi.fn(async (query) => {
        queries.push(new PgDialect().sqlToQuery(query));
        return { rows: [{ timeout: '7s' }] };
      }),
    } as unknown as TenantTx;
    if (timeout)
      vi.mocked(lockWorkspace).mockRejectedValue(
        new Error('wrapped', { cause: Object.assign(new Error('busy'), { code: '55P03' }) }),
      );
    const tenant = vi.fn(async (_ws, run) => run(tx));
    const work = ingestTransaction(
      { tenant },
      'workspace',
      (tx, mode) => lockIngestGraph(tx, mode, 'inbound.commit', true),
      { graphMode: 'exclusive' },
    );
    if (timeout) await expect(work).rejects.toBeInstanceOf(IngestFenceBusyError);
    else await work;
    expect(tenant).toHaveBeenCalledTimes(1);
    expect(lockWorkspace).toHaveBeenCalledExactlyOnceWith(tx, 'exclusive', 'inbound.commit');
    expect(tryLockWorkspace).not.toHaveBeenCalled();
    expect(queries[1]?.sql).toBe("set local lock_timeout = '1s'");
    if (timeout) expect(queries).toHaveLength(2);
    else expect(queries[2]?.params).toEqual(['7s']);
  },
);
