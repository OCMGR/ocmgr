import { schema, type TenantTx } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import { insertSinkDeliveries, type PendingSinkDelivery } from '../src/sinks/queue.js';

it('inserts null members first, then UUID order, stably within each member', async () => {
  const a = '00000000-0000-0000-0000-00000000000a';
  const b = '00000000-0000-0000-0000-00000000000b';
  const organisationId = '00000000-0000-0000-0000-00000000000c';
  const memberIds = [b, undefined, a.toUpperCase(), b.toUpperCase(), undefined, a];
  const pending: readonly PendingSinkDelivery[] = Object.freeze(
    memberIds.map((memberId, index) => ({
      sinkId: '00000000-0000-0000-0000-000000000001',
      eventId: `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
      subjectKind: memberId ? ('member' as const) : ('organisation' as const),
      subjectId: memberId ?? organisationId,
      ...(memberId ? { memberId } : { organisationId }),
      action: 'upsert' as const,
    })),
  );
  type InsertRow = typeof schema.sinkDeliveries.$inferInsert;
  const values = vi.fn((rows: InsertRow[]) => ({
    onConflictDoNothing: () => ({
      // Generated sequence follows VALUES order; RETURNING need not do so.
      returning: async () =>
        rows
          .map((row, index) => ({
            id: `delivery-${row.eventId}`,
            sequence: index + 1,
            sinkId: row.sinkId,
            eventId: row.eventId,
          }))
          .reverse(),
    }),
  }));
  const insert = vi.fn(() => ({ values }));
  const tx = { insert } as unknown as TenantTx;

  const created = await insertSinkDeliveries(tx, pending);

  expect(insert).toHaveBeenCalledExactlyOnceWith(schema.sinkDeliveries);
  expect(values).toHaveBeenCalledExactlyOnceWith(
    [1, 4, 2, 5, 0, 3].map((index) => {
      const { subjectId: _subjectId, ...row } = pending[index] as PendingSinkDelivery;
      return { ...row, usageBackfill: false, requestProtocol: 0 };
    }),
  );
  expect(pending.map((row) => row.memberId)).toEqual(memberIds);
  expect(created).toEqual(
    pending.map(({ eventId, ...row }) => ({ ...row, deliveryId: `delivery-${eventId}` })),
  );
  expect(values.mock.calls[0]?.[0].every((row) => row.sequence === undefined)).toBe(true);
});

it('does not insert an empty batch', async () => {
  const insert = vi.fn();
  expect(await insertSinkDeliveries({ insert } as unknown as TenantTx, [])).toEqual([]);
  expect(insert).not.toHaveBeenCalled();
});
