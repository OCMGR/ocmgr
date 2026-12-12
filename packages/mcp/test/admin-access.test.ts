import { describe, expect, it, vi } from 'vitest';
import { auditedEventsClient } from '../../events/src/audit.js';
import { destinationPresentation } from '../../events/src/destinations.js';
import { decodePosition } from '../../events/src/log.js';
import type { EventsClient } from '../../events/src/outpost.js';
import type { ToolContext } from '../src/context.js';
import { disconnect_agent, list_workspace_users } from '../src/tools/access.js';

const inventory = {
  callerId: 'u1',
  users: [
    {
      userId: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'owner',
      joinedAt: '2026-11-01T00:00:00Z',
      provisioned: false,
      twoFactorEnabled: false,
      passkeys: 0,
      lastSignInMethod: null,
      isCaller: true,
    },
  ],
  invitations: [],
};
function context(adminEnabled: boolean): ToolContext {
  return {
    workspaceId: 'w1',
    actor: { type: 'user', id: 'u1' },
    adminEnabled,
    writeEnabled: true,
    run: async () => {
      throw new Error('No tenant database needed');
    },
    workspaceAccess: {
      users: async () => inventory,
      agents: async () => [],
      disconnect: vi.fn(async () => ({ revoked: 1 })),
    },
  };
}
describe('access and delivery diagnostics', () => {
  it('returns the caller and users without write access', async () => {
    const ctx = { ...context(false), writeEnabled: false };
    expect(await list_workspace_users.handler(ctx, {})).toEqual(inventory);
  });
  it('requires admin before revoking and passes only the selected user/client', async () => {
    const ctx = context(false);
    expect(() => disconnect_agent.handler(ctx, { client_id: 'c1', user_id: 'u2' })).toThrow();
    expect(ctx.workspaceAccess?.disconnect).not.toHaveBeenCalled();
    ctx.adminEnabled = true;
    expect(await disconnect_agent.handler(ctx, { client_id: 'c1', user_id: 'u2' })).toEqual({
      revoked: 1,
    });
    expect(ctx.workspaceAccess?.disconnect).toHaveBeenCalledExactlyOnceWith('c1', 'u2', undefined);
    const only = { workspace: false, gateways: ['notion'] };
    await disconnect_agent.handler(ctx, { client_id: 'c1', user_id: 'u2', only });
    expect(ctx.workspaceAccess?.disconnect).toHaveBeenLastCalledWith('c1', 'u2', only);
  });
  it('renders enterprise owner/self policy refusals as FORBIDDEN', async () => {
    const ctx = context(true);
    if (!ctx.workspaceAccess) throw new Error('Missing access fixture');
    vi.mocked(ctx.workspaceAccess.disconnect).mockRejectedValue(
      Object.assign(new Error('Only an owner may disconnect another person.'), {
        code: 'FORBIDDEN',
      }),
    );
    await expect(
      disconnect_agent.handler(ctx, { client_id: 'c1', user_id: 'u2' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('uses current destination state ahead of historical success', () => {
    const view = {
      id: 'd1',
      type: 'webhook',
      topics: ['*'],
      disabledAt: null,
      createdAt: null,
      target: 'https://example.com/hook',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: 'success' as const,
    };
    expect(destinationPresentation(view)).toMatchObject({
      name: 'example.com',
      status: 'active',
      deliveryState: 'Delivering',
    });
    expect(destinationPresentation({ ...view, disabledAt: '2026-11-01' })).toMatchObject({
      status: 'off',
      deliveryState: 'Off',
    });
    expect(destinationPresentation({ ...view, archivedAt: '2026-11-01' })).toMatchObject({
      status: 'archived',
      deliveryState: 'Archived',
    });
    expect(destinationPresentation({ ...view, lastAttemptStatus: null })).toMatchObject({
      deliveryState: 'Awaiting events',
    });
    expect(destinationPresentation({ ...view, recentFailures: 1 })).toMatchObject({
      status: 'failing',
      deliveryState: 'Failing',
    });
  });
  it('calls an invalid after value a position', () => {
    expect(() => decodePosition('bogus')).toThrow('position is not one this endpoint issued');
  });
  it('does not write another audit row when archiving an archived destination', async () => {
    const remove = vi.fn(async () => ({ success: true }));
    const client = auditedEventsClient(
      {
        destination: async () => ({ archivedAt: '2026-11-01T00:00:00Z' }),
        deleteDestination: remove,
      } as unknown as EventsClient,
      async () => {
        throw new Error('A repeated archive must not open an audit transaction');
      },
      { type: 'user', id: 'u1' },
    );
    expect(await client.deleteDestination('w1', 'd1')).toEqual({ success: true });
    expect(remove).not.toHaveBeenCalled();
  });
});
