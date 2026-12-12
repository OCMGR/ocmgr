import { previewMemberErasure } from '@ocmgr/engine';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { redact_member } from '../src/tools/erasure.js';
import { resolve_hubspot_conflict } from '../src/tools/sinks.js';

vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  previewMemberErasure: vi.fn(async () => ({
    memberId: '00000000-0000-4000-8000-000000000001',
    ownIdentities: 1,
    twinIdentities: 0,
    tombstonedMembers: 0,
    historicalMembers: 1,
    alreadyErased: false,
    scopeVersion: 'a'.repeat(64),
  })),
}));
const memberId = '00000000-0000-4000-8000-000000000001';
const auditId = '00000000-0000-4000-8000-000000000002';
function context(overrides: Partial<ToolContext> = {}) {
  return {
    adminEnabled: true,
    writeEnabled: true,
    run: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
    memberRedact: vi.fn(async () => ({
      memberId,
      identities: 1,
      observations: 2,
      activityEvents: 3,
      auditId,
      redactedAt: '2026-11-01T10:00:00Z',
    })),
    ...overrides,
  } as unknown as ToolContext;
}
beforeEach(() => vi.clearAllMocks());
it('defaults to a non-destructive preview and never calls the redactor', async () => {
  const ctx = context();
  const result = await redact_member.handler(
    ctx,
    redact_member.input.parse({ member_id: memberId }),
  );
  expect(result).toMatchObject({ status: 'preview', memberId, preview: { ownIdentities: 1 } });
  expect(ctx.memberRedact).not.toHaveBeenCalled();
  expect(redact_member.output.safeParse(result).success).toBe(true);
});
it.each([{ adminEnabled: false }, { writeEnabled: false }])(
  'refuses unavailable authority before preview or erasure: %j',
  async (overrides) => {
    const ctx = context(overrides);
    await expect(
      redact_member.handler(ctx, {
        member_id: memberId,
        confirm: true,
        scope_version: 'a'.repeat(64),
        reason: 'request1',
      }),
    ).rejects.toThrow(/requires admin/);
    expect(ctx.run).not.toHaveBeenCalled();
    expect(ctx.memberRedact).not.toHaveBeenCalled();
  },
);
it.each([{ reason: 'request1' }, { scope_version: 'a'.repeat(64) }])(
  'requires both scope version and a reason: %j',
  async (extra) => {
    const ctx = context();
    await expect(
      redact_member.handler(ctx, { member_id: memberId, confirm: true, ...extra }),
    ).rejects.toThrow(/requires the preview/);
    expect(ctx.memberRedact).not.toHaveBeenCalled();
  },
);
it('uses the dedicated redactor capability for only the confirmed member and scope', async () => {
  const ctx = context();
  const result = await redact_member.handler(ctx, {
    member_id: memberId,
    confirm: true,
    scope_version: 'a'.repeat(64),
    reason: 'request1',
  });
  expect(ctx.memberRedact).toHaveBeenCalledWith({
    memberId,
    expectedScopeVersion: 'a'.repeat(64),
    reason: 'request1',
  });
  expect(ctx.run).not.toHaveBeenCalled();
  expect(previewMemberErasure).not.toHaveBeenCalled();
  expect(redact_member.output.parse(result)).toEqual({
    status: 'erased',
    memberId,
    erasure: {
      identities: 1,
      observations: 2,
      activityEvents: 3,
      auditId,
      redactedAt: '2026-11-01T10:00:00Z',
    },
  });
});
it('advertises permanent erasure and rejects invalid confirmation inputs', () => {
  expect(redact_member.annotations.destructiveHint).toBe(true);
  expect(redact_member.adminOnly).toBe(true);
  expect(
    redact_member.input.safeParse({
      member_id: memberId,
      confirm: true,
      reason: ' ',
      scope_version: 'bad',
    }).success,
  ).toBe(false);
});

it('advertises provider email clearing as destructive external access', () => {
  expect(resolve_hubspot_conflict.annotations).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: false,
  });
  expect(resolve_hubspot_conflict.adminOnly).toBe(true);
  expect(resolve_hubspot_conflict.write).toBe(true);
});
