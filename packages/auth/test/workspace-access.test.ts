import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consentScopes, workspaceAccess } from '../src/index.js';
import { type AuthHarness, authHarness, databaseUrl, PUBLIC_URL } from './harness.js';

describe.skipIf(databaseUrl() === null)('workspace access inventory', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('scopes users and invitations, identifies the caller, and limits member agent reads', async () => {
    const workspaceId = await h.workspace('Access A');
    const other = await h.workspace('Access B');
    const owner = randomUUID();
    const member = randomUUID();
    const former = randomUUID();
    for (const [id, role] of [
      [owner, 'owner'],
      [member, 'member'],
      [former, null],
    ] as const) {
      await h.t.system.insert(schema.authUser).values({ id, name: id, email: `${id}@example.com` });
      if (role)
        await h.t.system
          .insert(schema.authMember)
          .values({ id: randomUUID(), userId: id, organizationId: workspaceId, role });
    }
    for (const ws of [workspaceId, other]) {
      await h.t.system.insert(schema.authInvitation).values({
        id: randomUUID(),
        organizationId: ws,
        email: `${ws}@example.com`,
        role: 'member',
        status: 'pending',
        expiresAt: new Date(Date.now() + 60_000),
        inviterId: owner,
      });
    }
    const clientId = `https://client.example/${randomUUID()}`;
    await h.t.system.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    for (const userId of [owner, member, former]) {
      await h.t.system.insert(schema.oauthConsent).values({
        id: randomUUID(),
        clientId,
        userId,
        resources: [workspaceId, other].map((ws) => `${PUBLIC_URL}/mcp/${ws}`),
        scopes: ['read'],
      });
    }
    const access = workspaceAccess(h.auth, { workspaceId, viewerId: owner, admin: true });
    const users = await access.users();
    expect(users.callerId).toBe(owner);
    expect(users.users.map((u) => u.userId).sort()).toEqual([owner, member].sort());
    expect(users.users.filter((u) => u.isCaller).map((u) => u.userId)).toEqual([owner]);
    expect(users.invitations.map((i) => i.email)).toEqual([`${workspaceId}@example.com`]);
    expect((await access.agents()).map((a) => a.userId).sort()).toEqual(
      [owner, member, former].sort(),
    );
    const memberAccess = workspaceAccess(h.auth, { workspaceId, viewerId: member, admin: false });
    expect((await memberAccess.users()).users.map((u) => u.userId).sort()).toEqual(
      [owner, member].sort(),
    );
    expect((await memberAccess.users()).invitations).toEqual(users.invitations);
    expect((await memberAccess.agents()).map((a) => a.userId)).toEqual([member]);
    const ownerRead = workspaceAccess(h.auth, { workspaceId, viewerId: owner, admin: false });
    expect((await ownerRead.agents()).map((a) => a.userId)).toEqual([owner]);
    const demoted = workspaceAccess(h.auth, { workspaceId, viewerId: member, admin: true });
    expect((await demoted.agents()).map((a) => a.userId)).toEqual([member]);
    await access.disconnect(clientId, former);
    expect(
      await consentScopes(h.auth, {
        clientId,
        userId: former,
        resource: `${PUBLIC_URL}/mcp/${workspaceId}`,
      }),
    ).toBeNull();
    expect(
      await consentScopes(h.auth, {
        clientId,
        userId: former,
        resource: `${PUBLIC_URL}/mcp/${other}`,
      }),
    ).toEqual(['read']);
    expect((await access.disconnect(clientId, former)).revoked).toBe(0);
  });
});
