import { closeHeldSinkErasure } from '@ocmgr/engine';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { close_sink_erasure } from '../src/tools/sinks.js';

vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  closeHeldSinkErasure: vi.fn(async (_tx: unknown, id: string) => ({
    status: 'closed',
    delivery: {
      id,
      sinkId: 'sink-1',
      eventId: 'event-1',
      subjectKind: 'member',
      action: 'redact',
      status: 'skipped',
      attempts: 0,
      createdAt: '2026-11-01T10:00:00Z',
      updatedAt: '2026-11-01T10:00:00Z',
    },
    warning: 'Closing does not erase anything.',
  })),
}));
const deliveryId = '00000000-0000-4000-8000-000000000001';
const context = (overrides: Partial<ToolContext> = {}) =>
  ({
    adminEnabled: true,
    writeEnabled: true,
    actor: { type: 'user', id: 'owner' },
    run: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
    ...overrides,
  }) as unknown as ToolContext;
beforeEach(() => vi.clearAllMocks());

it('is admin, destructive and idempotent, and previews by default', async () => {
  expect(close_sink_erasure.adminOnly).toBe(true);
  expect(close_sink_erasure.annotations).toMatchObject({
    destructiveHint: true,
    idempotentHint: true,
  });
  const input = close_sink_erasure.input.parse({ delivery_id: deliveryId });
  expect(input.confirm).toBe(false);
  const result = await close_sink_erasure.handler(context(), input);
  expect(closeHeldSinkErasure).toHaveBeenCalledWith(
    {},
    deliveryId,
    expect.objectContaining({ confirm: false, actor: { type: 'user', id: 'owner' } }),
  );
  expect(close_sink_erasure.output.safeParse(result).success).toBe(true);
});

it('passes the confirmation and reason through', async () => {
  await close_sink_erasure.handler(
    context(),
    close_sink_erasure.input.parse({ delivery_id: deliveryId, confirm: true, reason: ' T-1 ' }),
  );
  expect(closeHeldSinkErasure).toHaveBeenCalledWith(
    {},
    deliveryId,
    expect.objectContaining({ confirm: true, reason: 'T-1' }),
  );
});

it.each([{ adminEnabled: false }])('refuses without admin authority: %j', async (overrides) => {
  const ctx = context(overrides);
  await expect(
    Promise.resolve().then(() =>
      close_sink_erasure.handler(
        ctx,
        close_sink_erasure.input.parse({
          delivery_id: deliveryId,
          action: 'confirm_vendor_deletion',
          confirm: true,
          reason: 'T-1',
        }),
      ),
    ),
  ).rejects.toThrow();
  expect(closeHeldSinkErasure).not.toHaveBeenCalled();
});

it('passes explicit vendor-deletion action and reason to the same admin path', async () => {
  await close_sink_erasure.handler(
    context(),
    close_sink_erasure.input.parse({
      delivery_id: deliveryId,
      action: 'confirm_vendor_deletion',
      confirm: true,
      reason: ' T-2 ',
    }),
  );
  expect(closeHeldSinkErasure).toHaveBeenCalledWith(
    {},
    deliveryId,
    expect.objectContaining({ action: 'confirm_vendor_deletion', confirm: true, reason: 'T-2' }),
  );
});
