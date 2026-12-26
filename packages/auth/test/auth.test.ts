/**
 * Signing in, and what a session then is.
 *
 * The path under test is the whole of it: ask for a magic link, follow the link
 * that came back, and be a person with a workspace and a role. Everything the
 * principal resolver later does with that session is decided here, so this is
 * where the two facts it depends on are pinned — that `activeOrganizationId`
 * names a workspace, and that the role beside it is one of exactly three words.
 */
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setHosting } from '../../db/test/harness.js';
import { listMemberships, memberRole, resolveSession } from '../src/session.js';
import { type AuthHarness, authHarness, databaseUrl, jar, PUBLIC_URL } from './harness.js';

const headersWith = (cookies: string[]): Headers =>
  new Headers(cookies.length === 0 ? {} : { cookie: cookies.join('; ') });

/**
 * What Postgres said, from under Drizzle's wrapper.
 *
 * A failed query surfaces as `Failed query: insert into …` with the driver's
 * message — the constraint name, which is the whole point of asserting — on
 * `cause`. Matching the outer message would pass for any failure at all.
 */
async function refusedBy(promise: Promise<unknown>, constraint: RegExp): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, 'expected the database to refuse this').not.toBeNull();
  const cause = (err as { cause?: unknown }).cause;
  const message = [
    (err as Error).message,
    cause instanceof Error ? cause.message : String(cause ?? ''),
  ].join(' | ');
  expect(message).toMatch(constraint);
}

describe.skipIf(databaseUrl() === null)('signing in with a magic link', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  /** Ask for a link, follow it, and come back with the cookies it set. */
  async function signIn(email: string): Promise<string[]> {
    const before = h.links.length;
    const asked = await h.call('/auth/sign-in/magic-link', {
      body: { email, callbackURL: '/' },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    const link = h.links[h.links.length - 1];
    expect(h.links.length, 'the mailer was handed exactly one link').toBe(before + 1);
    expect(link?.email).toBe(email);
    const followed = await h.call(link?.url as string);
    // A verify is a redirect back to the app with the session cookie on it.
    expect(followed.status).toBeGreaterThanOrEqual(300);
    expect(followed.status).toBeLessThan(400);
    const cookies = jar([], followed.cookies);
    expect(cookies.length, 'the redirect carried no session cookie').toBeGreaterThan(0);
    return cookies;
  }

  it('does not extend the server expiry on use and rejects an expired session', async () => {
    const headers = headersWith(await signIn('expiry@example.test'));
    const person = await resolveSession(h.auth, headers);
    if (!person) throw new Error('Expected a new session');
    const row = eq(schema.authSession.id, person.sessionId);
    const expiresAt = new Date(Date.now() + 60_000);
    await h.auth.db.update(schema.authSession).set({ expiresAt }).where(row);
    expect(await resolveSession(h.auth, headers)).toMatchObject({ sessionId: person.sessionId });
    const [stored] = await h.auth.db
      .select({ expiresAt: schema.authSession.expiresAt })
      .from(schema.authSession)
      .where(row);
    expect(stored?.expiresAt).toEqual(expiresAt);
    await h.auth.db
      .update(schema.authSession)
      .set({ expiresAt: new Date(0) })
      .where(row);
    expect(await resolveSession(h.auth, headers)).toBeNull();
  });

  it.each(['owner', 'member', 'removed'] as const)(
    'requires the inviter to remain an owner at acceptance: %s',
    async (state) => {
      const workspace = await h.workspace(`Invitation ${state}`);
      const email = `inviter-${state}@example.test`;
      const recipient = `recipient-${state}@example.test`;
      const inviterCookies = await signIn(email);
      const inviter = await h.joinWorkspace(email, workspace, 'owner');
      const invited = await h.call('/auth/organization/invite-member', {
        cookies: inviterCookies,
        body: { email: recipient, role: 'member', organizationId: workspace },
      });
      expect(invited.status, JSON.stringify(invited.body)).toBe(200);
      if (state === 'removed')
        await h.auth.db
          .delete(schema.authMember)
          .where(
            and(
              eq(schema.authMember.userId, inviter),
              eq(schema.authMember.organizationId, workspace),
            ),
          );
      if (state === 'member')
        await h.auth.db
          .update(schema.authMember)
          .set({ role: 'member' })
          .where(
            and(
              eq(schema.authMember.userId, inviter),
              eq(schema.authMember.organizationId, workspace),
            ),
          );
      const cookies = await signIn(recipient);
      const response = await h.call('/auth/organization/accept-invitation', {
        cookies,
        body: { invitationId: (invited.body as { id: string }).id },
      });
      expect(response.status, JSON.stringify(response.body)).toBe(state === 'owner' ? 200 : 403);
      const session = await resolveSession(h.auth, headersWith(cookies));
      expect(await memberRole(h.auth, session?.userId as string, workspace)).toBe(
        state === 'owner' ? 'member' : null,
      );
    },
  );

  it('mints a session for an address nobody has used before', async () => {
    const cookies = await signIn('ada@example.com');
    const principal = await resolveSession(h.auth, headersWith(cookies));
    expect(principal?.email).toBe('ada@example.com');
    // No membership anywhere yet, so nothing to be active in. The API turns
    // this into a 403 that names the fix rather than a 401 that says "sign in"
    // to a browser that just did.
    expect(principal?.workspaceId).toBeNull();
    expect(principal?.role).toBeNull();
  });

  it('keeps the issuer registry private even for a workspace owner', async () => {
    const cookies = await signIn('registry-owner@example.com');
    const workspace = await h.workspace('Registry owner');
    await h.joinWorkspace('registry-owner@example.com', workspace);
    expect((await h.call('/auth/admin/oauth2/resources', { cookies })).status).toBe(404);
    expect((await h.call('/auth/admin/oauth2/create-client', { cookies, body: {} })).status).toBe(
      404,
    );
    expect((await h.call('/auth/admin/oauth2/update-client', { cookies, body: {} })).status).toBe(
      404,
    );
  });

  it('is one account per address, however many times it signs in', async () => {
    await signIn('ada@example.com');
    const users = await h.auth.db
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, 'ada@example.com'));
    expect(users).toHaveLength(1);
  });

  it('lands in the workspace when there is exactly one to land in', async () => {
    const workspaceId = await h.workspace('Lands Here');
    const first = await signIn('grace@example.com');
    const before = await resolveSession(h.auth, headersWith(first));
    expect(before?.workspaceId).toBeNull();

    await h.auth.db.insert(schema.authMember).values({
      id: `m-${Date.now()}`,
      organizationId: workspaceId,
      userId: before?.userId as string,
      role: 'owner',
    });

    // The membership is read when the *session* is created, so the tab that was
    // already open keeps its answer and the next sign-in gets the workspace.
    const second = await signIn('grace@example.com');
    const after = await resolveSession(h.auth, headersWith(second));
    expect(after?.workspaceId).toBe(workspaceId);
    expect(after?.role).toBe('owner');
  });

  it('a token is single-use, and a forged one signs nobody in', async () => {
    const asked = await h.call('/auth/sign-in/magic-link', {
      body: { email: 'linus@example.com', callbackURL: '/' },
    });
    expect(asked.status).toBe(200);
    const url = h.links[h.links.length - 1]?.url as string;
    const first = await h.call(url);
    expect(jar([], first.cookies).length).toBeGreaterThan(0);
    const second = await h.call(url);
    expect(jar([], second.cookies)).toEqual([]);

    const forged = await h.call(`${PUBLIC_URL}/auth/magic-link/verify?token=not-a-token`);
    expect(jar([], forged.cookies)).toEqual([]);
  });

  it('signing out invalidates the session it signed out of', async () => {
    const cookies = await signIn('marie@example.com');
    expect(await resolveSession(h.auth, headersWith(cookies))).not.toBeNull();
    const out = await h.call('/auth/sign-out', { method: 'POST', cookies, body: {} });
    expect(out.status).toBe(200);
    // The server-side row is gone, so the cookie the browser still holds — and
    // anything that copied it — resolves to nobody.
    expect(await resolveSession(h.auth, headersWith(cookies))).toBeNull();
  });

  it('reports which sign-in methods are configured, and no secrets', async () => {
    expect(h.auth.methods).toEqual({ magicLink: true, github: false, slack: false });
  });
});

describe.skipIf(databaseUrl() === null)('workspaces are organisations', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function signIn(email: string): Promise<string[]> {
    await h.call('/auth/sign-in/magic-link', { body: { email, callbackURL: '/' } });
    const followed = await h.call(h.links[h.links.length - 1]?.url as string);
    return jar([], followed.cookies);
  }

  /**
   * Signed in *and* already in a workspace, which is what this route is for.
   *
   * A workspace is a tenant, and the route that mints one is closed to accounts
   * that belong to none — see the test below, and
   * `allowUserToCreateOrganization` in `config.ts`. So the fixture for "an
   * existing owner creates their second workspace" has to include the first.
   */
  async function signInAsOwner(email: string): Promise<string[]> {
    const cookies = await signIn(email);
    const workspaceId = await h.workspace(`first-${email}`);
    await h.joinWorkspace(email, workspaceId, 'owner');
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: workspaceId },
    });
    expect(active.status).toBe(200);
    return jar(cookies, active.cookies);
  }

  /**
   * An account is not a tenant.
   *
   * Anybody who can receive mail can be an account here — that is what a magic
   * link is — so if this route were open, a stranger could give themselves a
   * workspace, an owner's role in it and somewhere to write, on any instance
   * reachable from the internet. An account with no membership reaches nothing
   * instead: the principal resolver answers 403, and the way in is an
   * invitation or `ocmgr admin user create`.
   */
  it('an account that belongs to no workspace cannot mint one', async () => {
    const cookies = await signIn('stranger@example.com');
    const before = h.createdWorkspaces.length;
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'Squatter', slug: `squatter-${Date.now().toString(36)}` },
    });
    expect(created.status).toBe(403);
    expect(h.createdWorkspaces.length).toBe(before);
  });

  it.each(['member', 'viewer'] as const)('%s cannot create a workspace', async (role) => {
    let cookies = await signIn(`${role}-create@example.com`);
    const workspaceId = await h.workspace(`${role}-first`);
    await h.joinWorkspace(`${role}-create@example.com`, workspaceId, role);
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: workspaceId },
    });
    cookies = jar(cookies, active.cookies);
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'No', slug: `${role}-refused` },
    });
    expect(created.status).toBe(403);
    expect(created.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('an owner without an active organisation cannot create', async () => {
    const cookies = await signIn('inactive-owner@example.com');
    await h.joinWorkspace(
      'inactive-owner@example.com',
      await h.workspace('inactive-first'),
      'owner',
    );
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'No', slug: 'inactive-refused' },
    });
    expect(created.status).toBe(403);
    expect(created.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('ownership elsewhere does not authorize creation from a member workspace', async () => {
    let cookies = await signInAsOwner('elsewhere@example.com');
    const workspaceId = await h.workspace('elsewhere-member');
    await h.joinWorkspace('elsewhere@example.com', workspaceId, 'member');
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: workspaceId },
    });
    cookies = jar(cookies, active.cookies);
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'No', slug: 'elsewhere-refused' },
    });
    expect(created.status).toBe(403);
    expect(created.body).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('creating one through Better Auth creates the workspace it is', async () => {
    const cookies = await signInAsOwner('owner@example.com');
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: {
        name: 'Acme Community',
        slug: `acme-${Date.now().toString(36)}`,
        logo: '/logo.png',
        metadata: { theme: 'green' },
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body).toMatchObject({
      logo: '/logo.png',
      metadata: { theme: 'green' },
      members: [{ role: 'owner' }],
    });
    const organisationId = (created.body as { id: string }).id;

    /*
     * The id is the workspace's, which is what the whole mapping rests on.
     * Read as the superuser rather than through `t.system`: `workspaces` forces
     * RLS on its own `id`, so the owner with no `app.workspace_id` set sees
     * nothing — which is the isolation working, and would read here as "the
     * workspace was never created".
     */
    const workspace = await h.t.superuser.query<{ name: string }>(
      'select name from workspaces where id = $1',
      [organisationId],
    );
    expect(workspace.rows[0]?.name).toBe('Acme Community');
    expect(h.createdWorkspaces.at(-1)?.id).toBe(organisationId);

    const settings = await h.t.superuser.query(
      'select workspace_id from workspace_settings where workspace_id = $1',
      [organisationId],
    );
    expect(settings.rows).toHaveLength(1);
  });

  it('makes the creator an owner, and lists the workspace for them', async () => {
    const cookies = await signInAsOwner('founder@example.com');
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'Founder Co', slug: `founder-${Date.now().toString(36)}` },
    });
    const workspaceId = (created.body as { id: string }).id;
    const session = await resolveSession(h.auth, headersWith(cookies));
    expect(await memberRole(h.auth, session?.userId as string, workspaceId)).toBe('owner');
    const memberships = await listMemberships(h.auth, session?.userId as string);
    expect(memberships.map((m) => m.workspaceId)).toContain(workspaceId);
  });

  /*
   * Better Auth's `/organization/delete` is on by default, and the stock owner
   * role may call it. It would cascade every membership and invitation away
   * and leave the workspace — its graph, its keys, its subscription — with
   * nobody who can sign in to it. Nothing in OCMGR deletes a workspace.
   */
  it('cannot be deleted through Better Auth, even by its owner', async () => {
    const cookies = await signInAsOwner('keeper@example.com');
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'Keeper Co', slug: `keeper-${Date.now().toString(36)}` },
    });
    const workspaceId = (created.body as { id: string }).id;
    const session = await resolveSession(h.auth, headersWith(cookies));
    expect(await memberRole(h.auth, session?.userId as string, workspaceId)).toBe('owner');

    const deleted = await h.call('/auth/organization/delete', {
      cookies,
      body: { organizationId: workspaceId },
    });
    expect(deleted.status).not.toBe(200);
    expect(await memberRole(h.auth, session?.userId as string, workspaceId)).toBe('owner');
  });

  it('cannot exist without the workspace it names', async () => {
    // The foreign key, from the other side: an organisation id that is not a
    // workspace id is refused by the database, not by a convention.
    await refusedBy(
      h.auth.db.insert(schema.authOrganization).values({
        id: '00000000-0000-4000-8000-000000000000',
        name: 'Nowhere',
        slug: `nowhere-${Date.now().toString(36)}`,
      }),
      /auth_organization_id_workspaces_id_fk|foreign key/i,
    );
  });
});

describe.skipIf(databaseUrl() === null)('workspace cap over Better Auth HTTP', () => {
  it('refuses legacy creation on a read-only hosted instance without using a slot', async () => {
    const h = await authHarness({ workspaceEnv: { OCMGR_HOSTED: '1' } });
    try {
      const email = 'locked-owner@example.com';
      await h.call('/auth/sign-in/magic-link', { body: { email, callbackURL: '/' } });
      const cookies = jar([], (await h.call(h.links.at(-1)?.url as string)).cookies);
      const parent = await h.workspace('Locked parent');
      await h.joinWorkspace(email, parent, 'owner');
      const active = await h.call('/auth/organization/set-active', {
        cookies,
        body: { organizationId: parent },
      });
      await setHosting(h.t, { status: 'canceled', readOnlyAt: new Date(0) });
      const denied = await h.call('/auth/organization/create', {
        cookies: jar(cookies, active.cookies),
        body: { name: 'Child', slug: 'locked-child' },
      });
      expect(denied.status).toBe(402);
      expect(denied.body).toMatchObject({ code: 'PAYMENT_REQUIRED' });
      expect(h.createdWorkspaces).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('allows M-1 and returns 409 CONFLICT with the operator hint at M', async () => {
    const h = await authHarness({ workspaceEnv: { OCMGR_MAX_WORKSPACES: '3' } });
    try {
      await h.call('/auth/sign-in/magic-link', {
        body: { email: 'cap-owner@example.com', callbackURL: '/' },
      });
      let cookies = jar([], (await h.call(h.links.at(-1)?.url as string)).cookies);
      const parent = await h.workspace('Cap parent');
      // Counts an unrelated workspace too, not merely this user's memberships.
      await h.workspace('Someone else');
      const creator = await h.joinWorkspace('cap-owner@example.com', parent, 'owner');
      const active = await h.call('/auth/organization/set-active', {
        cookies,
        body: { organizationId: parent },
      });
      cookies = jar(cookies, active.cookies);
      const accepted = await h.call('/auth/organization/create', {
        cookies,
        body: { name: 'Last slot', slug: 'last-slot' },
      });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      const id = (accepted.body as { id: string }).id;
      expect(await memberRole(h.auth, creator, id)).toBe('owner');
      const memberships = await h.t.superuser.query(
        'select id from auth_member where organization_id=$1',
        [id],
      );
      expect(memberships.rows).toHaveLength(1);
      cookies = jar(cookies, accepted.cookies);
      const refused = await h.call('/auth/organization/create', {
        cookies,
        body: { name: 'Over', slug: 'over-cap' },
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body).toMatchObject({
        code: 'CONFLICT',
        hint: expect.stringContaining('OCMGR_MAX_WORKSPACES is 3'),
      });
      const count = await h.t.superuser.query('select count(*)::int as count from workspaces');
      expect(count.rows[0]?.count).toBe(3);
    } finally {
      await h.close();
    }
  });
});

describe.skipIf(databaseUrl() === null)('there are three supported workspace roles', () => {
  let h: AuthHarness;
  let cookies: string[];
  let workspaceId: string;
  const logged: string[] = [];
  beforeAll(async () => {
    h = await authHarness({ log: (message) => logged.push(message) });
    await h.call('/auth/sign-in/magic-link', {
      body: { email: 'boss@example.com', callbackURL: '/' },
    });
    cookies = jar([], (await h.call(h.links[0]?.url as string)).cookies);
    // Their first workspace, which is what lets them create a second: the
    // organisation route is closed to accounts that belong to none.
    const first = await h.workspace('two-roles-first');
    await h.joinWorkspace('boss@example.com', first, 'owner');
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: first },
    });
    cookies = jar(cookies, active.cookies);
    const created = await h.call('/auth/organization/create', {
      cookies,
      body: { name: 'Two Roles', slug: `two-roles-${Date.now().toString(36)}` },
    });
    workspaceId = (created.body as { id: string }).id;
  });
  afterAll(async () => {
    await h?.close();
  });

  it('invites a member, owner and viewer', async () => {
    for (const role of ['member', 'owner', 'viewer']) {
      const invited = await h.call('/auth/organization/invite-member', {
        cookies,
        body: { email: `${role}@example.com`, role, organizationId: workspaceId },
      });
      expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    }
  });

  /**
   * Without SMTP an invitation reaches nobody, so the owner who sent
   * it gets the link in that response. Only there: not in the list every owner
   * reads, and not in the server log.
   */
  it('hands the inviting owner a link it could not email, and nobody else', async () => {
    const invited = await h.call('/auth/organization/invite-member', {
      cookies,
      body: { email: 'unmailed@example.com', role: 'member', organizationId: workspaceId },
    });
    expect(invited.status, JSON.stringify(invited.body)).toBe(200);
    const body = invited.body as { id: string; inviteUrl?: string; expiresAt: string };
    expect(body.inviteUrl).toBe(`${PUBLIC_URL}/invitations/${body.id}`);
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());

    const listed = await h.call(
      `/auth/organization/list-invitations?organizationId=${workspaceId}`,
      { cookies },
    );
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain('inviteUrl');
    expect(logged.join('\n')).not.toContain(body.id);
    expect(logged.join('\n')).toMatch(/unmailed@example\.com was not emailed/);
  });

  /**
   * `admin` is one of Better Auth's own defaults, and its invitation route
   * validates against those *plus* whatever we configure — so a configured `roles`
   * map does not exclude it. The hook does, and this is the test that says so.
   */
  it('refuses `admin`, which Better Auth would otherwise accept', async () => {
    const invited = await h.call('/auth/organization/invite-member', {
      cookies,
      body: { email: 'admin@example.com', role: 'admin', organizationId: workspaceId },
    });
    expect(invited.status).toBe(400);
    expect(JSON.stringify(invited.body)).toMatch(/owner, member/);
    const rows = await h.auth.db
      .select({ id: schema.authInvitation.id })
      .from(schema.authInvitation)
      .where(
        and(
          eq(schema.authInvitation.organizationId, workspaceId),
          eq(schema.authInvitation.email, 'admin@example.com'),
        ),
      );
    expect(rows, 'the invitation must not have been written').toEqual([]);
  });

  it('refuses a role nobody has ever heard of', async () => {
    const invited = await h.call('/auth/organization/invite-member', {
      cookies,
      body: { email: 'wat@example.com', role: 'superuser', organizationId: workspaceId },
    });
    expect(invited.status).toBe(400);
  });

  it('the database refuses one too, whatever the application thinks', async () => {
    const session = await resolveSession(h.auth, headersWith(cookies));
    await refusedBy(
      h.auth.db.insert(schema.authMember).values({
        id: `bad-${Date.now()}`,
        organizationId: workspaceId,
        userId: session?.userId as string,
        role: 'admin',
      }),
      /auth_member_role_known/i,
    );
  });
});
