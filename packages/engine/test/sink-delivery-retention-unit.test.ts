import type { TenantDb, Tx } from '@ocmgr/db';
import { describe, expect, it, vi } from 'vitest';
import {
  deleteSinkDeliveries,
  pruneSinkDeliveries,
  SINK_DELIVERY_PRUNE_BATCH,
  SINK_DELIVERY_PRUNE_PASSES,
} from '../src/sinks/delivery-retention.js';

const workspace = '018f0000-0000-7000-8000-000000000001';
const candidate = {
  id: '018f0000-0000-7000-8000-000000000002',
  delivery_version: '100',
  sink_version: '90',
  successor_id: '018f0000-0000-7000-8000-000000000003',
  successor_version: '104',
};

function harness(pages: number[], counts: number[]) {
  const tenant = vi.fn(async (_workspace: string, _plan: unknown) =>
    Array.from({ length: pages.shift() ?? 0 }, () => candidate),
  );
  const sweeper = vi.fn((fn: (tx: Tx) => Promise<number>) => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockImplementationOnce(async () => ({
        rows: Array.from({ length: counts.shift() ?? 0 }, () => ({})),
      }));
    return fn({ execute } as unknown as Tx);
  });
  return { tenant, sweeper, db: { tenant, sweeper } as unknown as TenantDb };
}

describe('sink delivery retention budget', () => {
  it('stops after twenty batches even when every page is full', async () => {
    const pages = Array.from({ length: 21 }, () => SINK_DELIVERY_PRUNE_BATCH);
    const h = harness([...pages], [...pages]);
    expect(await pruneSinkDeliveries(h.db, workspace)).toBe(20000);
    expect(h.tenant).toHaveBeenCalledTimes(SINK_DELIVERY_PRUNE_PASSES);
    expect(h.sweeper).toHaveBeenCalledTimes(SINK_DELIVERY_PRUNE_PASSES);
    expect(h.tenant.mock.calls.every(([ws]) => ws === workspace)).toBe(true);
  });

  it('stops on a short page and reports actual deletes', async () => {
    const h = harness([1000, 3, 1000], [998, 2]);
    expect(await pruneSinkDeliveries(h.db, workspace)).toBe(1000);
    expect(h.sweeper).toHaveBeenCalledTimes(2);
  });

  it('stops if every planned row changed and no delete made progress', async () => {
    const h = harness([1000, 1000], [0]);
    expect(await pruneSinkDeliveries(h.db, workspace)).toBe(0);
    expect(h.sweeper).toHaveBeenCalledOnce();
  });

  it('does not open a sweeper transaction for an empty plan', async () => {
    const h = harness([0], []);
    expect(await pruneSinkDeliveries(h.db, workspace)).toBe(0);
    expect(h.sweeper).not.toHaveBeenCalled();
  });

  it('propagates a failed batch for the hourly job to log, then can resume', async () => {
    const h = harness([1000, 1000, 1], [1]);
    h.sweeper.mockImplementationOnce(async () => 1000).mockRejectedValueOnce(new Error('offline'));
    await expect(pruneSinkDeliveries(h.db, workspace)).rejects.toThrow('offline');
    expect(await pruneSinkDeliveries(h.db, workspace)).toBe(1);
  });

  it('leaves the next page for another sweep once the time budget expires', async () => {
    const h = harness([1000, 1000], [1000, 1000]);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    h.sweeper.mockImplementationOnce(async () => {
      clock.mockReturnValue(30_001);
      return 1000;
    });
    try {
      expect(await pruneSinkDeliveries(h.db, workspace)).toBe(1000);
      expect(h.tenant).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not issue an empty DELETE', async () => {
    const execute = vi.fn();
    expect(await deleteSinkDeliveries({ execute } as unknown as Tx, workspace, [])).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});
