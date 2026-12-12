import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';

describe.skipIf(databaseUrl() === null)('verified social email and invitations', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ github: true, slack: true });
  });
  afterAll(async () => {
    await h?.close();
  });

  it.each(['github', 'slack'] as const)(
    'requires verified email for new %s users',
    async (provider) => {
      for (const verified of [false, true]) {
        const id = randomUUID();
        const email = `${id}@example.com`;
        const start = await h.call('/auth/sign-in/social', {
          body: { provider, callbackURL: '/' },
        });
        expect(start.status).toBe(200);
        const state = new URL((start.body as { url: string }).url).searchParams.get(
          'state',
        ) as string;
        const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('access_token') || url.includes('openid.connect.token'))
            return Response.json({ access_token: 'fixture', token_type: 'bearer' });
          if (url.endsWith('/user/emails'))
            return Response.json([{ email, verified, primary: true }]);
          return Response.json({
            id,
            sub: id,
            'https://slack.com/user_id': id,
            'https://slack.com/team_id': 'team',
            name: 'Person',
            email,
            email_verified: verified,
          });
        });
        try {
          const result = await h.call(
            `/auth/callback/${provider}?${new URLSearchParams({ code: 'fixture', state })}`,
            { cookies: jar([], start.cookies) },
          );
          const users = await h.auth.db
            .select()
            .from(schema.authUser)
            .where(eq(schema.authUser.email, email));
          expect(users).toHaveLength(verified ? 1 : 0);
          if (!verified)
            expect(result.cookies.some((cookie) => /session_token=[^;]/.test(cookie))).toBe(false);
          else expect(result.location).not.toContain('error=');
        } finally {
          network.mockRestore();
        }
      }
    },
  );

  // SSO stores provider addresses unverified (trustEmailVerified: false), and SSO
  // users must still be able to accept an invitation to another workspace.
  it('accepts an invitation for a signed-in user whose stored email is unverified', async () => {
    const workspaceId = await h.workspace('Verified invitations');
    const owner = randomUUID();
    await h.auth.db.insert(schema.authUser).values({
      id: owner,
      name: 'Owner',
      email: 'verified-owner@example.com',
      emailVerified: true,
    });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), userId: owner, organizationId: workspaceId, role: 'owner' });
    const email = 'invited-person@example.com';
    await h.call('/auth/sign-in/magic-link', { body: { email, callbackURL: '/' } });
    const link = h.links.at(-1);
    expect.assert(link);
    const followed = await h.call(link.url);
    const cookies = jar([], followed.cookies);
    const [user] = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    expect.assert(user);
    await h.auth.db
      .update(schema.authUser)
      .set({ emailVerified: false })
      .where(eq(schema.authUser.id, user.id));
    const invitationId = randomUUID();
    await h.auth.db.insert(schema.authInvitation).values({
      id: invitationId,
      organizationId: workspaceId,
      email,
      inviterId: owner,
      role: 'member',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const accepted = await h.call('/auth/organization/accept-invitation', {
      cookies,
      body: { invitationId },
    });
    expect(accepted.status).toBe(200);
  });
});
