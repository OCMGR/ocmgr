import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  workspaces: ['parent', 'child-a', 'child-b', 'other'],
  notify: vi.fn(),
  rollup: vi.fn(),
  close: vi.fn(),
  end: vi.fn(),
}));
vi.mock('@ocmgr/db', () => ({
  createUsageWriter: () => ({ rollup: mocks.rollup }),
  usageWorkspaces: async () => mocks.workspaces,
  readBillingWorkspace: async (tx: { workspaceId: string }) =>
    tx.workspaceId.startsWith('child') ? { id: 'parent', name: 'Parent' } : null,
  schema: {},
}));
vi.mock('@ocmgr/auth', () => ({
  createUsageNotifier: () => ({ notify: vi.fn(), close: mocks.close }),
  ingestUsageEvent: vi.fn(),
  validateUsageMeters: vi.fn(),
}));
vi.mock('@ocmgr/engine', () => ({ notifyUsageThresholds: mocks.notify }));
vi.mock('@ocmgr/events', () => ({ mcpTenantId: vi.fn() }));
vi.mock('../src/events.js', () => ({ eventsClientFromEnv: () => null }));
vi.mock('pg', () => ({
  default: {
    Pool: class {
      end = mocks.end;
    },
  },
}));

import { usageRollupJob } from '../src/usage.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.workspaces = ['parent', 'child-a', 'child-b', 'other'];
});
function run() {
  const log = vi.fn();
  const db = {
    tenant: async (workspaceId: string, fn: (tx: unknown) => unknown) => fn({ workspaceId }),
  } as unknown as TenantDb;
  const job = usageRollupJob({ db, connectionString: 'unused', env: { OCMGR_BILLING: 'polar' } });
  return { log, work: job.run({}, { log } as unknown as JobContext) };
}
it('logs a failed family and finishes when another family succeeds, notifying each root once', async () => {
  mocks.notify.mockImplementation(async (_db, id) => {
    if (id === 'parent') throw new Error('mail failed');
  });
  const { log, work } = run();
  await expect(work).resolves.toBeUndefined();
  expect(mocks.notify.mock.calls.map((call) => call[1])).toEqual(['parent', 'other']);
  expect(log).toHaveBeenCalledWith('usage rolled up', {
    workspaces: 4,
    failed: 0,
    notificationFailures: 1,
    notificationFamilies: 2,
  });
  expect(log).toHaveBeenCalledWith('usage notification failed for one family', {
    workspace_id: 'parent',
    error: 'mail failed',
  });
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.end).toHaveBeenCalledOnce();
});
it('fails when every family notification fails, irrespective of the number of children', async () => {
  mocks.notify.mockRejectedValue(new Error('mail failed'));
  const { work } = run();
  await expect(work).rejects.toThrow('Usage notifications failed for every family');
  expect(mocks.notify).toHaveBeenCalledTimes(2);
  expect(mocks.end).toHaveBeenCalledOnce();
});
it('does not fail an empty instance', async () => {
  mocks.workspaces = [];
  await expect(run().work).resolves.toBeUndefined();
  expect(mocks.notify).not.toHaveBeenCalled();
});
it('still fails when every workspace rollup fails', async () => {
  mocks.rollup.mockRejectedValue(new Error('rollup failed'));
  await expect(run().work).rejects.toThrow('Usage rollup failed for every workspace');
});
