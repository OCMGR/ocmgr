import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveSession } from '../src/session.js';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';

describe.skipIf(databaseUrl() === null)('demo magic links', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ demo: true });
  });
  afterAll(async () => {
    await h?.close();
  });
  async function enter(email: string) {
    const asked = await h.call('/auth/sign-in/magic-link', {
      body: {
        email,
        callbackURL: '/',
        metadata: { demoWorkspaceId: h.auth.demoWorkspaceId },
      },
    });
    expect(asked.status).toBe(200);
    const followed = await h.call(required(h.links.at(-1)).url);
    expect(followed.status).toBe(302);
    return resolveSession(h.auth, new Headers({ cookie: jar([], followed.cookies).join('; ') }));
  }
  it('creates one viewer membership and audit, and activates it even with other memberships', async () => {
    const first = await enter('demo@example.com');
    expect(first).toMatchObject({ role: 'viewer', workspaceId: h.auth.demoWorkspaceId });
    await h.joinWorkspace('demo@example.com', await h.workspace('Other'), 'member');
    const second = await enter('demo@example.com');
    expect(second).toMatchObject({
      userId: required(first).userId,
      role: 'viewer',
      workspaceId: h.auth.demoWorkspaceId,
    });
    const rows = await h.auth.db
      .select()
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.userId, required(first).userId),
          eq(schema.authMember.organizationId, required(h.auth.demoWorkspaceId)),
        ),
      );
    expect(rows).toHaveLength(1);
    const audit = await h.t.db.tenant(required(h.auth.demoWorkspaceId), (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.actorId, required(first).userId)),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'workspace_user.added',
      after: { role: 'viewer', source: 'demo' },
    });
    const replay = await h.call(required(h.links.at(-1)).url);
    expect(jar([], replay.cookies)).toEqual([]);
  });
  it('blocks viewer directories by active workspace, id and slug, preserving member and owner access', async () => {
    const workspaceId = required(h.auth.demoWorkspaceId);
    const other = await h.workspace('Private owner workspace');
    const visitors = [];
    for (const email of ['private-a@example.com', 'private-b@example.com']) {
      const session = required(await enter(email));
      const followed = await h.call('/auth/sign-in/magic-link', {
        body: { email, callbackURL: '/' },
      });
      expect(followed.status).toBe(200);
      const verified = await h.call(required(h.links.at(-1)).url);
      let cookies = jar([], verified.cookies);
      const active = await h.call('/auth/organization/set-active', {
        cookies,
        body: { organizationId: workspaceId },
      });
      cookies = jar(cookies, active.cookies);
      visitors.push({ email, userId: session.userId, cookies });
      await h.joinWorkspace(email, other, 'owner');
    }
    await h.t.system.insert(schema.authInvitation).values({
      id: randomUUID(),
      organizationId: workspaceId,
      email: 'secret-invite@example.com',
      role: 'member',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      inviterId: required(visitors[0]).userId,
    });
    const [org] = await h.auth.db
      .select()
      .from(schema.authOrganization)
      .where(eq(schema.authOrganization.id, workspaceId));
    for (const visitor of visitors) {
      for (const role of ['viewer', 'member', 'owner'] as const) {
        await h.auth.db
          .update(schema.authMember)
          .set({ role })
          .where(
            and(
              eq(schema.authMember.userId, visitor.userId),
              eq(schema.authMember.organizationId, workspaceId),
            ),
          );
        for (const route of ['list-members', 'get-full-organization', 'list-invitations']) {
          const queries = [
            '',
            `?organizationId=${workspaceId}`,
            // Better Auth falls back to the active workspace on an empty id and
            // compares ids without regard to case.
            '?organizationId=',
            `?organizationId=${workspaceId.toUpperCase()}`,
          ];
          if (route !== 'list-invitations')
            queries.push(
              `?organizationSlug=${required(org).slug}`,
              `?organizationId=${other}&organizationSlug=${required(org).slug}`,
            );
          for (const query of queries) {
            const response = await h.call(`/auth/organization/${route}${query}`, {
              cookies: visitor.cookies,
            });
            // Only a role that can invite may list who is invited.
            expect(response.status, `${role} ${route}${query}`).toBe(
              role === 'viewer' || (role === 'member' && route === 'list-invitations') ? 403 : 200,
            );
          }
          // Postgres reads these as the same uuid. Only the canonical spelling
          // is accepted, so the viewer check and the plugin read the same id.
          for (const spelling of [
            workspaceId.replaceAll('-', ''),
            `%7B${workspaceId}%7D`,
            ` ${workspaceId}`,
          ]) {
            const response = await h.call(
              `/auth/organization/${route}?organizationId=${spelling}`,
              { cookies: visitor.cookies },
            );
            expect(response.status, `${role} ${route} ${spelling}`).toBe(400);
            for (const other of visitors)
              expect(JSON.stringify(response.body)).not.toContain(other.email);
          }
        }
        const someoneElse = required(visitors.find((v) => v.userId !== visitor.userId)).userId;
        for (const spelling of [workspaceId.replaceAll('-', ''), `%7B${workspaceId}%7D`])
          expect(
            (
              await h.call(
                `/auth/organization/get-active-member-role?organizationId=${spelling}&userId=${someoneElse}`,
                { cookies: visitor.cookies },
              )
            ).status,
            `${role} member role via ${spelling}`,
          ).toBe(400);
        for (const organizationId of ['', workspaceId, workspaceId.toUpperCase()])
          for (const [userId, viewerStatus] of [
            [someoneElse, 403],
            [someoneElse.toUpperCase(), 403],
            [visitor.userId, 200],
          ] as const) {
            const response = await h.call(
              `/auth/organization/get-active-member-role?organizationId=${organizationId}&userId=${userId}`,
              { cookies: visitor.cookies },
            );
            if (role === 'viewer' || userId !== someoneElse.toUpperCase())
              expect(response.status, `${role} ${organizationId} member role of ${userId}`).toBe(
                role === 'viewer' ? viewerStatus : 200,
              );
          }
      }
      await h.auth.db
        .update(schema.authMember)
        .set({ role: 'viewer' })
        .where(
          and(
            eq(schema.authMember.userId, visitor.userId),
            eq(schema.authMember.organizationId, workspaceId),
          ),
        );
      // Being a viewer in the active workspace must not block an owned one.
      expect(
        (
          await h.call(`/auth/organization/list-members?organizationId=${other}`, {
            cookies: visitor.cookies,
          })
        ).status,
      ).toBe(200);
      const active = await h.call('/auth/organization/set-active', {
        cookies: visitor.cookies,
        body: { organizationId: other },
      });
      const cookies = jar(visitor.cookies, active.cookies);
      expect(
        (await h.call(`/auth/organization/list-members?organizationId=${workspaceId}`, { cookies }))
          .status,
      ).toBe(403);
    }
  });
  it('preserves an existing owner', async () => {
    const user = await enter('demo-owner@example.com');
    await h.auth.db
      .update(schema.authMember)
      .set({ role: 'owner' })
      .where(eq(schema.authMember.userId, required(user).userId));
    expect(await enter('demo-owner@example.com')).toMatchObject({ role: 'owner' });
  });
  it('refuses another workspace and ignores intent appended to an ordinary link', async () => {
    const other = await h.workspace('Not demo');
    const asked = await h.call('/auth/sign-in/magic-link', {
      body: { email: 'forged@example.com', metadata: { demoWorkspaceId: other } },
    });
    expect(asked.status).toBe(403);
    await h.call('/auth/sign-in/magic-link', {
      body: { email: 'ordinary@example.com', callbackURL: '/' },
    });
    const link = new URL(required(h.links.at(-1)).url);
    link.searchParams.set('demoWorkspaceId', required(h.auth.demoWorkspaceId));
    const followed = await h.call(link.toString());
    const session = await resolveSession(
      h.auth,
      new Headers({ cookie: jar([], followed.cookies).join('; ') }),
    );
    expect(session?.workspaceId).toBeNull();
  });
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Expected test fixture');
  return value;
}
