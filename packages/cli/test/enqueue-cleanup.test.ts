import type { TenantDb } from '@ocmgr/db';
import { beforeEach, expect, it, vi } from 'vitest';
import { submitInbound } from '../src/worker.js';

const state = vi.hoisted(() => ({ start: vi.fn(), enqueue: vi.fn(), stop: vi.fn() }));
vi.mock('@ocmgr/jobs', async (original) => ({
  ...(await original<typeof import('@ocmgr/jobs')>()),
  workerIsLive: async () => true,
  createWorker: () => state,
}));
beforeEach(() => {
  vi.resetAllMocks();
  state.start.mockResolvedValue(undefined);
  state.enqueue.mockResolvedValue('job-id');
  state.stop.mockResolvedValue(undefined);
});

it.each(['payload', 'missing', 'lookup error'])(
  'preserves an enqueue error when the worker also fails to stop (%s)',
  async (lookup) => {
    const failure = new Error('enqueue failed');
    const tenant = vi.fn(async () => {
      if (lookup === 'lookup error') throw new Error('lookup failed');
      return lookup === 'payload' ? [{ workspaceId: 'w', id: 'i', groupId: 'group' }] : [];
    });
    const warn = vi.fn();
    state.enqueue.mockRejectedValue(failure);
    state.stop.mockRejectedValue(new Error('stop failed'));
    await expect(
      submitInbound({
        db: { tenant } as unknown as TenantDb,
        connectionString: 'postgres://unused',
        ops: {} as never,
        workspaceId: 'w',
        id: 'i',
        warn,
      }),
    ).rejects.toBe(failure);
    expect(tenant).toHaveBeenCalledOnce();
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ingest.inbound' }),
      { workspaceId: 'w', id: 'i' },
      lookup === 'payload' ? { group: { id: 'group' } } : {},
    );
    expect(warn).toHaveBeenCalledTimes(lookup === 'lookup error' ? 1 : 0);
    expect(state.stop).toHaveBeenCalledOnce();
  },
);

it('enqueues without a group when the payload lookup returns no row', async () => {
  await submitInbound({
    db: { tenant: async () => [] } as unknown as TenantDb,
    connectionString: 'postgres://unused',
    ops: {} as never,
    workspaceId: 'w',
    id: 'i',
  });
  expect(state.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'ingest.inbound' }),
    {
      workspaceId: 'w',
      id: 'i',
    },
    {},
  );
  expect(state.stop).toHaveBeenCalledOnce();
});
