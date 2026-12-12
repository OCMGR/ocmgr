import type { TenantDb } from '@ocmgr/db';
import { sendMemberCard, sendOrganisationCard } from '@ocmgr/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directContext } from '../src/context.js';
import { TOOLS_BY_NAME } from '../src/tools.js';

// Capture what reaches the engine; no database and no Slack are needed.
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  sendMemberCard: vi.fn(async () => ({ memberId: 'm', channelId: 'C1', sent: true })),
  sendOrganisationCard: vi.fn(async () => ({ organisationId: 'o', channelId: 'C1', sent: true })),
}));
const workspaceId = '11111111-1111-4111-8111-111111111111';
const db = { tenant: vi.fn(async (_id, fn) => fn({})) } as unknown as TenantDb;
afterEach(() => vi.clearAllMocks());

describe('cards sent by hand link back to this instance', () => {
  const ctx = directContext({
    db,
    workspaceId,
    adminEnabled: true,
    writeEnabled: true,
    publicUrl: 'https://ocmgr.example',
  });
  const connection = '22222222-2222-4222-8222-222222222222';

  it('send_member_card passes the public URL, so the card links to the member', async () => {
    await TOOLS_BY_NAME.get('send_member_card')?.handler(ctx, {
      member_id: '33333333-3333-4333-8333-333333333333',
      connection_id: connection,
      channel_id: 'C1',
    });
    expect(vi.mocked(sendMemberCard).mock.calls[0]?.[1]).toMatchObject({
      publicUrl: 'https://ocmgr.example',
    });
  });

  it('send_organisation_card passes it too', async () => {
    await TOOLS_BY_NAME.get('send_organisation_card')?.handler(ctx, {
      id: 'domain:acme.io',
      connection_id: connection,
      channel_id: 'C1',
    });
    expect(vi.mocked(sendOrganisationCard).mock.calls[0]?.[1]).toMatchObject({
      publicUrl: 'https://ocmgr.example',
    });
  });
});
