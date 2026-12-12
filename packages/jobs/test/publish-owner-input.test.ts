import type { PgBoss } from 'pg-boss';
import { expect, it, vi } from 'vitest';
import { type OpsDb, retryDeadLetters } from '../src/ops.js';

it.each([undefined, 'original-child'])(
  'retains adoption identity and retry offset on redrive (%s)',
  async (childOwnerJobId) => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ present: true }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'dead-id',
            source_name: 'events.publish',
            source_id: 'child-id',
            data: {
              workspaceId: 'workspace',
              eventId: 'event',
              ownerJobId: 'batch-id',
              adoptOwner: true,
              retryOffset: 1,
              ...(childOwnerJobId ? { childOwnerJobId } : {}),
            },
            singleton_key: 'event',
            group_id: null,
            group_tier: null,
            priority: 0,
          },
        ],
      });
    const send = vi.fn(async () => 'new-child');
    const cancel = vi.fn(async () => {});
    await retryDeadLetters({ query } as unknown as OpsDb, { send, cancel } as unknown as PgBoss);
    expect(send).toHaveBeenCalledWith(
      'events.publish',
      expect.objectContaining({
        ownerJobId: 'batch-id',
        adoptOwner: true,
        childOwnerJobId: childOwnerJobId ?? 'child-id',
      }),
      expect.objectContaining({ singletonKey: 'event', retryLimit: 7, retryDelay: 20 }),
    );
  },
);
