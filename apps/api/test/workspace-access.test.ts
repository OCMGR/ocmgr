import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('human-only workspace access writes', () => {
  let h: ApiHarness;
  let owner: string[];
  let viewer: string[];
  let member: string[];
  let ownerMemberId: string;
  let viewerMemberId: string;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    if (!h.signIn) throw new Error('Auth unavailable');
    owner = await h.signIn('owner@example.com', { role: 'owner' });
    viewer = await h.signIn('viewer@example.com', { role: 'viewer' });
    member = await h.signIn('member@example.com', { role: 'member' });
    const { rows } = await h.t.superuser.query<{ id: string; email: string }>(
      'select m.id, u.email from auth_member m join auth_user u on u.id=m.user_id where m.organization_id=$1',
      [h.workspaceId],
    );
    ownerMemberId = rows.find((row) => row.email === 'owner@example.com')?.id ?? '';
    viewerMemberId = rows.find((row) => row.email === 'viewer@example.com')?.id ?? '';
  });
  afterAll(async () => {
    await h?.close();
  });
  const change = (path: string, body: unknown, cookies = owner) =>
    h.request(path, {
      method: 'POST',
      cookies,
      token: null,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('only owners can create another workspace through the mounted auth route', async () => {
    for (const cookies of [member, viewer]) {
      const response = await change(
        '/auth/organization/create',
        { name: 'Refused', slug: 'refused' },
        cookies,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'FORBIDDEN' });
    }
    const response = await change('/auth/organization/create', {
      name: 'Sandbox',
      slug: 'sandbox',
    });
    expect(response.status).toBe(200);
    const child = (await response.json()) as { id: string };
    const { rows } = await h.t.superuser.query(
      'select role from auth_member where organization_id=$1',
      [child.id],
    );
    expect(rows).toEqual([{ role: 'owner' }]);
    // Keep this shared fixture active in its original workspace for later tests.
    await change('/auth/organization/set-active', { organizationId: h.workspaceId });
  });

  it('lets an owner invite a viewer through the session route', async () => {
    const response = await change('/auth/organization/invite-member', {
      organizationId: h.workspaceId,
      email: 'new@example.com',
      role: 'viewer',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      role: 'viewer',
      email: 'new@example.com',
      inviteUrl: expect.stringContaining('/invitations/'),
    });
  });

  it('checks the live owner role in the workspace that issued the invitation', async () => {
    const invited = await change('/auth/organization/invite-member', {
      organizationId: h.workspaceId,
      email: 'pending@example.com',
      role: 'member',
    });
    expect(invited.status).toBe(200);
    const invitationId = ((await invited.json()) as { id: string }).id;
    const cancel = (cookies: string[]) =>
      change('/auth/organization/cancel-invitation', { invitationId }, cookies);
    expect((await cancel(member)).status).toBe(403);
    expect((await cancel(viewer)).status).toBe(403);
    expect((await cancel(owner)).status).toBe(200);
  });

  it('lets an owner change to viewer through the session route and protects the last owner', async () => {
    for (const role of ['member', 'viewer']) {
      const response = await change('/auth/organization/update-member-role', {
        organizationId: h.workspaceId,
        memberId: viewerMemberId,
        role,
      });
      expect(response.status).toBe(200);
      const { rows } = await h.t.superuser.query('select role from auth_member where id=$1', [
        viewerMemberId,
      ]);
      expect(rows[0]?.role).toBe(role);
    }
    const response = await change('/auth/organization/update-member-role', {
      organizationId: h.workspaceId,
      memberId: ownerMemberId,
      role: 'viewer',
    });
    expect(response.status).toBe(400);
    const { rows } = await h.t.superuser.query('select role from auth_member where id=$1', [
      ownerMemberId,
    ]);
    expect(rows[0]?.role).toBe('owner');
  });

  it('refuses viewers, members and admin API keys on the human membership routes', async () => {
    for (const [path, body] of [
      [
        '/auth/organization/invite-member',
        { organizationId: h.workspaceId, email: 'no@example.com', role: 'owner' },
      ],
      [
        '/auth/organization/update-member-role',
        { organizationId: h.workspaceId, memberId: viewerMemberId, role: 'owner' },
      ],
      [
        '/auth/organization/remove-member',
        { organizationId: h.workspaceId, memberIdOrEmail: 'owner@example.com' },
      ],
      ['/auth/organization/create', { name: 'No', slug: 'not-a-viewer-workspace' }],
    ] as const) {
      for (const cookies of [viewer, member])
        expect((await change(path, body, cookies)).status, path).toBe(403);
      const mixed = await h.request(path, {
        method: 'POST',
        cookies: owner,
        token: h.adminToken,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(mixed.status, path).toBe(403);
      const keyed = await h.request(path, {
        method: 'POST',
        token: h.adminToken,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(keyed.status, path).toBe(401);
    }
  });

  it('has no API-key access-granting REST routes', async () => {
    for (const [path, method] of [
      ['/v1/workspace-users/invitations', 'POST'],
      ['/v1/workspace-users/role', 'PATCH'],
    ] as const) {
      const response = await h.request(path, {
        method,
        token: h.adminToken,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'new@example.com', role: 'owner' }),
      });
      expect(response.status).toBe(404);
    }
  });
});
