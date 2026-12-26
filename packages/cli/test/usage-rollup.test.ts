import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { expect, it, vi } from 'vitest';
import { usageRollupJob } from '../src/usage.js';

const rollup = vi.fn();
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  createUsageWriter: () => ({ rollup }),
}));

function run(workspaces: string[]) {
  const log = vi.fn();
  const db = {
    sweeper: async (read: (tx: unknown) => Promise<unknown>) =>
      read({ execute: async () => ({ rows: workspaces.map((id) => ({ id })) }) }),
  } as unknown as TenantDb;
  const job = usageRollupJob({ db, connectionString: 'unused', env: {} });
  return { log, work: job.run({}, { log } as unknown as JobContext) };
}

it('succeeds on an empty instance', async () => {
  const { log, work } = run([]);
  await expect(work).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith('usage rolled up', { workspaces: 0, failed: 0 });
});

it('rolls up the remaining workspaces when one fails, and logs it', async () => {
  rollup.mockRejectedValueOnce(new Error('unavailable'));
  const { log, work } = run(['first', 'second', 'third']);
  await expect(work).resolves.toBeUndefined();
  expect(rollup.mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'third']);
  expect(log).toHaveBeenCalledWith('usage rollup failed for one workspace', {
    workspace_id: 'first',
    error: 'unavailable',
  });
  expect(log).toHaveBeenCalledWith('usage rolled up', { workspaces: 3, failed: 1 });
});

it('fails the run when every workspace fails', async () => {
  rollup.mockRejectedValueOnce(new Error('unavailable'));
  await expect(run(['only']).work).rejects.toThrow('Usage rollup failed for every workspace');
});
