import { listSinkDeliveries, sinkRecordsForMember } from '@ocmgr/engine';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { list_sink_deliveries } from '../src/tools/sinks.js';

/*
 * An email-keyed analytics sink records the vendor user id — the member's
 * verified address — as `farId`, and an erasure keeps the addresses it owes
 * the vendor in `deletion.userIds` until an admin confirms it. Those are
 * addresses of people who may already be erased, so a read-scope caller must
 * not get them whole; the admin who decides the erasure still does.
 */
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  listSinkDeliveries: vi.fn(async () => ({
    deliveries: [
      {
        id: 'delivery-1',
        sinkId: 'sink-1',
        eventId: 'event-1',
        subjectKind: 'member',
        memberId: '00000000-0000-4000-8000-000000000002',
        action: 'redact',
        status: 'pending',
        farId: 'ada@example.com',
        lastError: 'Vendor refused ada@example.com',
        attempts: 0,
        deletion: {
          state: 'awaiting_admin_confirmation',
          userIds: ['ada@example.com'],
          vendorStatus: 'unknown',
          confirmation: { userIds: ['ada@example.com', 'lovelace@example.org'] },
        },
        createdAt: '2026-11-01T10:00:00Z',
        updatedAt: '2026-11-01T10:00:00Z',
      },
      {
        id: 'delivery-2',
        sinkId: 'sink-2',
        eventId: 'event-2',
        subjectKind: 'member',
        action: 'upsert',
        status: 'sent',
        farId: '12345',
        attempts: 1,
        createdAt: '2026-11-01T10:00:00Z',
        updatedAt: '2026-11-01T10:00:00Z',
      },
    ],
    total: 2,
  })),
  sinkRecordsForMember: vi.fn(async () => [
    { sinkId: 'sink-1', sink: 'Amplitude for ada@example.com', farId: 'ada@example.com' },
  ]),
}));

const context = (overrides: Partial<ToolContext> = {}) =>
  ({
    adminEnabled: false,
    writeEnabled: false,
    actor: { type: 'api', id: 'key-1' },
    run: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
    ...overrides,
  }) as unknown as ToolContext;
beforeEach(() => vi.clearAllMocks());

const input = list_sink_deliveries.input.parse({
  member_id: '00000000-0000-4000-8000-000000000002',
});

it.each([
  { adminEnabled: false, writeEnabled: false },
  { adminEnabled: false, writeEnabled: true },
])('masks vendor user addresses for a caller without admin: %j', async (overrides) => {
  const result = await list_sink_deliveries.handler(context(overrides), input);
  const text = JSON.stringify(result);
  expect(text).not.toContain('ada@example.com');
  expect(text).not.toContain('lovelace@example.org');
  const [erasure, upsert] = result.deliveries;
  expect(erasure?.lastError).toBe('Vendor refused a***@example.com');
  expect(result.records?.[0]?.sink).toBe('Amplitude for a***@example.com');
  expect(erasure?.farId).toBe('a***@example.com');
  expect(erasure?.deletion?.userIds).toEqual(['a***@example.com']);
  expect(erasure?.deletion?.confirmation?.userIds).toEqual([
    'a***@example.com',
    'l***@example.org',
  ]);
  // A CRM record id is not an address and is left alone.
  expect(upsert?.farId).toBe('12345');
  expect(result.records?.[0]?.farId).toBe('a***@example.com');
  expect(list_sink_deliveries.output.safeParse(result).success).toBe(true);
});

it('keeps the exact ids for an admin, who decides the erasure', async () => {
  const result = await list_sink_deliveries.handler(
    context({ adminEnabled: true, writeEnabled: true }),
    input,
  );
  expect(result.deliveries[0]?.farId).toBe('ada@example.com');
  expect(result.deliveries[0]?.deletion?.confirmation?.userIds).toEqual([
    'ada@example.com',
    'lovelace@example.org',
  ]);
  expect(result.records?.[0]?.farId).toBe('ada@example.com');
});

it('masks unfiltered pages without adding records or mutating the stored result', async () => {
  const original = await listSinkDeliveries({} as never);
  const snapshot = structuredClone(original);
  vi.mocked(listSinkDeliveries).mockResolvedValueOnce(original);
  const result = await list_sink_deliveries.handler(context(), {});
  expect(result).not.toHaveProperty('records');
  expect(sinkRecordsForMember).not.toHaveBeenCalled();
  expect(result.deliveries[0]?.farId).toBe('a***@example.com');
  expect(result.deliveries[1]).not.toHaveProperty('deletion');
  expect(original).toEqual(snapshot);
});
