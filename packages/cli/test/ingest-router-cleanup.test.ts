import type { TenantDb } from '@ocmgr/db';
import { beforeEach, expect, it, vi } from 'vitest';
import { createIngestRouter } from '../src/worker.js';

const worker = vi.hoisted(() => ({ start: vi.fn(), enqueue: vi.fn(), stop: vi.fn() }));
vi.mock('@ocmgr/jobs', async (original) => ({
  ...(await original<typeof import('@ocmgr/jobs')>()),
  createWorker: () => worker,
}));

beforeEach(() => {
  vi.resetAllMocks();
  worker.stop.mockResolvedValue(undefined);
});

it.each([false, true])(
  'closes a partially started ingest queue and stays inert (cleanup also fails: %s)',
  async (cleanupFails) => {
    worker.start.mockRejectedValue(new Error('queue creation failed after opening the pool'));
    if (cleanupFails) worker.stop.mockRejectedValue(new Error('cleanup failed'));
    const warn = vi.fn();
    const router = createIngestRouter({
      db: { tenant: async () => true } as unknown as TenantDb,
      connectionString: 'postgres://unused',
      workspaceId: '00000000-0000-4000-8000-000000000001',
      warn,
    });

    await router.onActivityEvents(['00000000-0000-4000-8000-000000000002']);
    await router.onActivityEvents(['00000000-0000-4000-8000-000000000003']);
    await router.close();

    expect(worker.start).toHaveBeenCalledOnce();
    expect(worker.stop).toHaveBeenCalledOnce();
    expect(worker.enqueue).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain('queue creation failed');
    expect(router.enqueued).toBe(0);
  },
);
