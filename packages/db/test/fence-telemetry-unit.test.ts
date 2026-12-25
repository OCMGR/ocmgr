import { installRegistry } from '@ocmgr/telemetry';
import { expect, it, vi } from 'vitest';
import { fenceAcquired, fenceSavepoint, fenceTransaction } from '../src/fence-telemetry.js';
import type { TenantTx } from '../src/tenant.js';
import { lockMatcher, lockWorkspace, tryLockWorkspace } from '../src/workspace-lock.js';

it.each([false, true])(
  'records one wait and hold per fence through transaction end (rollback=%s)',
  async (rollback) => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const record = vi.fn();
    const stop = installRegistry({ record, observe: () => () => {} });
    try {
      const run = fenceTransaction(async () => {
        now = 100;
        fenceAcquired('vault', 'shared', 'inbound.commit', 0);
        now = 200;
        fenceAcquired('graph', 'shared', 'inbound.commit', 100);
        fenceAcquired('graph', 'shared', 'other', 199); // composed/nested handle
        expect(record.mock.calls.filter(([name]) => name.includes('hold'))).toHaveLength(0);
        now = 1200; // COMMIT/ROLLBACK completion belongs inside the wrapper
        if (rollback) throw new Error('rollback');
      });
      if (rollback) await expect(run).rejects.toThrow('rollback');
      else await run;
      expect(record.mock.calls).toEqual([
        [
          'datum.db.fence.wait.duration',
          0.1,
          { fence: 'vault', mode: 'shared', site: 'inbound.commit' },
        ],
        [
          'datum.db.fence.wait.duration',
          0.1,
          { fence: 'graph', mode: 'shared', site: 'inbound.commit' },
        ],
        [
          'datum.db.fence.hold.duration',
          1.1,
          { fence: 'vault', mode: 'shared', site: 'inbound.commit' },
        ],
        [
          'datum.db.fence.hold.duration',
          1,
          { fence: 'graph', mode: 'shared', site: 'inbound.commit' },
        ],
      ]);
    } finally {
      stop();
      clock.mockRestore();
    }
  },
);

it('does not retain fence measurements with telemetry disabled', async () => {
  await fenceTransaction(async () => fenceAcquired('matcher', 'exclusive', 'match.batch', 0));
  const record = vi.fn();
  const stop = installRegistry({ record, observe: () => () => {} });
  try {
    expect(record).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('instruments real matcher and graph helper acquisitions with the effective labels', async () => {
  const record = vi.fn();
  const stop = installRegistry({ record, observe: () => () => {} });
  const tx = {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    execute: vi.fn(async () => ({
      rows: [{ held: 'shared:00000000-0000-4000-8000-000000000001' }],
    })),
  } as unknown as TenantTx;
  try {
    await fenceTransaction(async () => {
      await lockMatcher(tx);
      await lockMatcher(tx);
    });
    const waits = record.mock.calls.filter(([name]) => name === 'datum.db.fence.wait.duration');
    const holds = record.mock.calls.filter(([name]) => name === 'datum.db.fence.hold.duration');
    expect(waits.map(([, , labels]) => labels)).toEqual([
      { fence: 'graph', mode: 'shared', site: 'match.batch' },
      { fence: 'matcher', mode: 'exclusive', site: 'match.batch' },
    ]);
    expect(holds.map(([, , labels]) => labels)).toEqual(waits.map(([, , labels]) => labels));
  } finally {
    stop();
  }
});

it('records a cancelled acquisition wait without inventing a hold', async () => {
  const record = vi.fn();
  const stop = installRegistry({ record, observe: () => () => {} });
  const tx = {
    workspaceId: 'workspace',
    execute: vi.fn(async () => {
      throw new Error('cancelled');
    }),
  } as unknown as TenantTx;
  try {
    await expect(
      fenceTransaction(() => lockWorkspace(tx, 'shared', 'inbound.commit')),
    ).rejects.toThrow('cancelled');
    expect(record.mock.calls).toHaveLength(1);
    expect(record.mock.calls[0]).toEqual([
      'datum.db.fence.wait.duration',
      expect.any(Number),
      { fence: 'graph', mode: 'shared', site: 'inbound.commit' },
    ]);
  } finally {
    stop();
  }
});

it('counts a busy try without a wait or hold, then instruments a later success', async () => {
  const record = vi.fn();
  const stop = installRegistry({ record, observe: () => () => {} });
  const tx = {
    workspaceId: 'ws',
    execute: vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ held: null }] })
      .mockResolvedValueOnce({ rows: [{ held: null }] })
      .mockResolvedValue({ rows: [{ held: 'exclusive:ws' }] }),
  } as unknown as TenantTx;
  try {
    await fenceTransaction(async () => {
      expect(await tryLockWorkspace(tx, 'exclusive', 'profile.derived')).toBe(false);
      expect(await tryLockWorkspace(tx, 'shared', 'routing.evaluate')).toBe(false);
      expect(record.mock.calls).toEqual([
        [
          'datum.db.fence.try.busy',
          1,
          { fence: 'graph', mode: 'exclusive', site: 'profile.derived' },
        ],
        [
          'datum.db.fence.try.busy',
          1,
          { fence: 'graph', mode: 'shared', site: 'routing.evaluate' },
        ],
      ]);
      expect(await tryLockWorkspace(tx, 'exclusive', 'profile.derived')).toBe(true);
      await lockWorkspace(tx, 'shared');
    });
    expect(record.mock.calls.map(([name]) => name)).toEqual([
      'datum.db.fence.try.busy',
      'datum.db.fence.try.busy',
      'datum.db.fence.wait.duration',
      'datum.db.fence.hold.duration',
    ]);
  } finally {
    stop();
  }
});

it.each(['shared', 'exclusive'] as const)('attributes %s sink delivery fences', async (mode) => {
  const record = vi.fn();
  const stop = installRegistry({ record, observe: () => () => {} });
  const tx = {
    workspaceId: 'ws',
    execute: vi.fn(async () => ({ rows: [{ held: `${mode}:ws` }] })),
  } as unknown as TenantTx;
  try {
    await fenceTransaction(() => lockWorkspace(tx, mode, 'sink.deliver'));
    expect(record.mock.calls.map(([, , labels]) => labels)).toEqual([
      { fence: 'graph', mode, site: 'sink.deliver' },
      { fence: 'graph', mode, site: 'sink.deliver' },
    ]);
  } finally {
    stop();
  }
});

it('ends rolled-back savepoint holds and attributes an exclusive retry through outer commit', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const record = vi.fn();
  const stop = installRegistry({ record, observe: () => () => {} });
  try {
    await fenceTransaction(async () => {
      fenceAcquired('vault', 'shared', 'csv.import', 0);
      await expect(
        fenceSavepoint(async () => {
          now = 100;
          fenceAcquired('graph', 'shared', 'csv.import', 0);
          now = 300;
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      await fenceSavepoint(async () => {
        now = 500;
        fenceAcquired('graph', 'exclusive', 'csv.import.exclusive', 300);
        now = 600;
      });
      expect(record.mock.calls.filter(([name]) => name.includes('hold'))).toEqual([
        [
          'datum.db.fence.hold.duration',
          0.2,
          { fence: 'graph', mode: 'shared', site: 'csv.import' },
        ],
      ]);
      now = 1500;
    });
    expect(record.mock.calls.filter(([name]) => name.includes('hold'))).toEqual([
      ['datum.db.fence.hold.duration', 0.2, { fence: 'graph', mode: 'shared', site: 'csv.import' }],
      ['datum.db.fence.hold.duration', 1.5, { fence: 'vault', mode: 'shared', site: 'csv.import' }],
      [
        'datum.db.fence.hold.duration',
        1,
        { fence: 'graph', mode: 'exclusive', site: 'csv.import.exclusive' },
      ],
    ]);
  } finally {
    stop();
    clock.mockRestore();
  }
});

it('folds queue attribution into the existing setup statement for tenant and system roles', async () => {
  const { withJobQueue } = await import('@ocmgr/telemetry');
  const { setRole } = await import('../src/plan-recovery.js');
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const execute = vi.fn();
  const tx = { execute } as unknown as TenantTx;
  const reset = installRegistry({ record() {}, observe: () => () => {} });
  try {
    for (const role of ['ocmgr_app', 'ocmgr_sweeper', 'ocmgr_key_resolver']) {
      execute.mockClear();
      await withJobQueue('events.publish_drain', () => setRole(tx, role, '5s'));
      expect(execute).toHaveBeenCalledOnce();
      const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(query.sql).toContain("select set_config('role'");
      expect(query.params).toContain('application_name');
      expect(query.params).toContain('ocmgr-jobs:events.publish_drain');
      expect(query.sql).toContain('true)');
    }
  } finally {
    reset();
  }
});
