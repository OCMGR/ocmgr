/**
 * A person's API keys end with their membership (ocmgr-internal #41).
 *
 * Every path that ends a membership revokes the keys that person issued in
 * that workspace, in the same transaction: SCIM deactivation and deletion,
 * an owner removing a member, and a member leaving. A key minted at a
 * terminal (no issuer), another member's key, and the same person's key in
 * another workspace all keep working. Their open invitation to that workspace
 * is cancelled as well.
 */
import { randomUUID } from 'node:crypto';
import {
  ApiKeyIssuerMembershipError,
  type ApiScope,
  createApiKey,
  endWorkspaceMembership,
  resolveApiKey,
  schema,
  type Tx,
} from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { scimAccess } from '../src/scim.js';
import { type AuthHarness, authHarness, databaseUrl, jar, PUBLIC_URL } from './harness.js';
import { emailSignIn } from './two-factor-helpers.js';

const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

describe.skipIf(!databaseUrl())('a departing person’s API keys', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function mint(workspaceId: string, userId: string | null, scope: ApiScope = 'admin') {
    const key = await h.t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, {
        name: userId ? `issued by ${userId}` : 'terminal',
        scopes: [scope],
        createdBy: userId ? { type: 'user', id: userId } : { type: 'operator' },
        createdByUserId: userId,
      }),
    );
    return key;
  }
  const resolves = async (token: string) => (await resolveApiKey(h.t.db, token)).ok;

  /**
   * A workspace with a verified SSO domain (so SCIM can run), its owner, a
   * person who is a member of it and of a second workspace, and one key of each
   * kind the issue names.
   */
  async function fixture() {
    const suffix = randomUUID();
    const domain = `${suffix}.test`;
    const workspaceId = await h.workspace(`Keys ${suffix}`);
    const otherWorkspaceId = await h.workspace(`Elsewhere ${suffix}`);
    const ownerId = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: ownerId, email: `owner@${domain}`, name: 'Owner', emailVerified: true });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), userId: ownerId, organizationId: workspaceId, role: 'owner' });
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: workspaceId,
      domain,
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: suffix,
      organizationId: workspaceId,
      userId: ownerId,
      domain,
      domainVerified: true,
      issuer: 'https://idp.example.test',
      enabled: true,
    });
    const email = `person@${domain}`;
    const personId = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: personId, email, name: 'Person', emailVerified: true });
    for (const organizationId of [workspaceId, otherWorkspaceId])
      await h.auth.db
        .insert(schema.authMember)
        .values({ id: randomUUID(), userId: personId, organizationId, role: 'owner' });
    const keys = {
      person: await mint(workspaceId, personId),
      personRead: await mint(workspaceId, personId, 'read'),
      personWrite: await mint(workspaceId, personId, 'write'),
      terminal: await mint(workspaceId, null),
      owner: await mint(workspaceId, ownerId),
      elsewhere: await mint(otherWorkspaceId, personId),
    };
    for (const key of Object.values(keys)) expect(await resolves(key.token)).toBe(true);
    // Invited, and then they joined another way.
    const invite = async (organizationId: string, to: string) => {
      const id = randomUUID();
      await h.auth.db.insert(schema.authInvitation).values({
        id,
        organizationId,
        email: to,
        role: 'owner',
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: ownerId,
      });
      return id;
    };
    const invitations = {
      person: await invite(workspaceId, email),
      somebody: await invite(workspaceId, `somebody@${domain}`),
      elsewhere: await invite(otherWorkspaceId, email),
    };
    return { invitations, workspaceId, otherWorkspaceId, domain, ownerId, personId, email, keys };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function expectRevoked(f: Fixture, actor: { type: string; id: string | null }) {
    for (const key of [f.keys.person, f.keys.personRead, f.keys.personWrite])
      expect(await resolveApiKey(h.t.db, key.token)).toEqual({ ok: false, reason: 'revoked' });
    expect(await resolves(f.keys.terminal.token)).toBe(true);
    expect(await resolves(f.keys.owner.token)).toBe(true);
    expect(await resolves(f.keys.elsewhere.token)).toBe(true);
    const audits = await h.t.db.tenant(f.workspaceId, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'api_key.revoked')),
    );
    expect(audits).toHaveLength(3);
    expect(audits.map((audit) => audit.subjects)).toEqual(
      expect.arrayContaining(
        [f.keys.person, f.keys.personRead, f.keys.personWrite].map((key) => ({ apiKeyId: key.id })),
      ),
    );
    for (const audit of audits)
      expect(audit).toMatchObject({
        workspaceId: f.workspaceId,
        actorType: actor.type,
        actorId: actor.id,
        after: { reason: 'issuer_left_workspace', userId: f.personId },
      });
    const invitations = await h.auth.db
      .select({ id: schema.authInvitation.id, status: schema.authInvitation.status })
      .from(schema.authInvitation)
      .where(inArray(schema.authInvitation.id, Object.values(f.invitations)));
    expect(Object.fromEntries(invitations.map((row) => [row.id, row.status]))).toEqual({
      [f.invitations.person]: 'canceled',
      [f.invitations.somebody]: 'pending',
      [f.invitations.elsewhere]: 'pending',
    });
    const canceled = await h.t.db.tenant(f.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'workspace_user.invitation_canceled')),
    );
    expect(canceled).toMatchObject([
      { actorType: actor.type, subjects: { invitationId: f.invitations.person } },
    ]);
    expect(JSON.stringify(audits)).not.toContain(
      f.keys.person.token.slice(f.keys.person.prefix.length),
    );
  }

  async function scim(f: Fixture) {
    const credential = await scimAccess(h.auth, {
      workspaceId: f.workspaceId,
      userId: f.ownerId,
    }).create();
    const request = async (path: string, method: string, body?: unknown) => {
      const response = await h.auth.handler(
        new Request(`${PUBLIC_URL}/auth/scim/v2${path}`, {
          method,
          headers: {
            authorization: `Bearer ${credential.token}`,
            'content-type': 'application/scim+json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return {
        status: response.status,
        body: (await response.json().catch(() => null)) as { id?: string } | null,
      };
    };
    // Linking the existing account keeps its membership; demote it so the
    // workspace's real owner is not the last one SCIM would refuse to remove.
    await h.auth.db
      .update(schema.authMember)
      .set({ role: 'member' })
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, f.personId),
        ),
      );
    const created = await request('/Users', 'POST', {
      schemas: [USER],
      userName: f.email,
      displayName: 'Person',
      emails: [{ value: f.email, primary: true }],
      active: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect.assert(created.body?.id);
    const { connectionId } = await scimAccess(h.auth, {
      workspaceId: f.workspaceId,
      userId: f.ownerId,
    }).status();
    return { id: created.body.id, connectionId, request };
  }

  async function signIn(f: Fixture, email: string) {
    const signedIn = await emailSignIn(h, email);
    const cookies = jar([], signedIn.cookies);
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: f.workspaceId },
    });
    expect(active.status).toBe(200);
    return cookies;
  }

  it('the directory cancels the invitation of somebody it has turned off', async () => {
    const f = await fixture();
    const directory = await scim(f);
    const cookies = await signIn(f, `owner@${f.domain}`);
    const organizationId = f.workspaceId;
    const change = async (path: string, value: unknown) => {
      const response = await directory.request(`/Users/${directory.id}`, 'PATCH', {
        schemas: [PATCH],
        Operations: [{ op: 'replace', path, value }],
      });
      expect(response.status).toBe(200);
    };
    const invite = async () => {
      const sent = await h.call('/auth/organization/invite-member', {
        cookies,
        body: { organizationId, email: f.email, role: 'member' },
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      return (sent.body as { id: string }).id;
    };
    const status = async (id: string) =>
      (
        await h.auth.db
          .select({ status: schema.authInvitation.status })
          .from(schema.authInvitation)
          .where(eq(schema.authInvitation.id, id))
      )[0]?.status;

    const removed = await h.call('/auth/organization/remove-member', {
      cookies,
      body: { organizationId, memberIdOrEmail: f.email },
    });
    expect(removed.status).toBe(200);
    const before = await invite();
    await change('active', false);
    expect(await status(before)).toBe('canceled');
    // It wins over a later invitation too, as it does over a membership.
    const after = await invite();
    await change('displayName', 'New name');
    expect(await status(after)).toBe('canceled');
    expect(await status(f.invitations.somebody)).toBe('pending');
    expect(await status(f.invitations.elsewhere)).toBe('pending');

    const history = await h.t.db.tenant(f.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'workspace_user.invitation_canceled'),
            eq(schema.auditEvents.actorType, 'scim'),
          ),
        ),
    );
    expect(history.map((entry) => entry.subjects)).toEqual(
      expect.arrayContaining([{ invitationId: before }, { invitationId: after }]),
    );
    expect(history).toHaveLength(2);
    for (const entry of history)
      expect(entry).toMatchObject({
        actorId: directory.connectionId,
        after: { status: 'canceled', reason: 'invitee_turned_off_in_directory' },
      });
  });

  it('SCIM deactivation revokes the person’s keys in that workspace only', async () => {
    const f = await fixture();
    const directory = await scim(f);
    expect(await resolves(f.keys.person.token)).toBe(true);
    const response = await directory.request(`/Users/${directory.id}`, 'PATCH', {
      schemas: [PATCH],
      Operations: [{ op: 'replace', path: 'active', value: false }],
    });
    expect(response.status).toBe(200);
    await expectRevoked(f, { type: 'scim', id: directory.connectionId });
  });

  it('SCIM deletion revokes the person’s keys in that workspace only', async () => {
    const f = await fixture();
    const directory = await scim(f);
    expect(await resolves(f.keys.person.token)).toBe(true);
    expect((await directory.request(`/Users/${directory.id}`, 'DELETE')).status).toBe(204);
    await expectRevoked(f, { type: 'scim', id: directory.connectionId });
  });

  it('an owner removing a member revokes that member’s keys in that workspace only', async () => {
    const f = await fixture();
    const cookies = await signIn(f, `owner@${f.domain}`);
    const removed = await h.call('/auth/organization/remove-member', {
      cookies,
      body: { organizationId: f.workspaceId, memberIdOrEmail: f.email },
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    await expectRevoked(f, { type: 'user', id: f.ownerId });
  });

  it('leaving a workspace revokes the leaver’s keys in that workspace only', async () => {
    const f = await fixture();
    const cookies = await signIn(f, f.email);
    const left = await h.call('/auth/organization/leave', {
      cookies,
      body: { organizationId: f.workspaceId },
    });
    expect(left.status, JSON.stringify(left.body)).toBe(200);
    await expectRevoked(f, { type: 'user', id: f.personId });
  });

  it('puts every membership change made in the app in History', async () => {
    const f = await fixture();
    // The tests above look at the invitation that ends with the membership.
    await h.auth.db
      .delete(schema.authInvitation)
      .where(eq(schema.authInvitation.id, f.invitations.person));
    const owner = await signIn(f, `owner@${f.domain}`);
    const organizationId = f.workspaceId;
    const post = async (path: string, body: object, cookies = owner) => {
      const response = await h.call(`/auth/organization/${path}`, { cookies, body });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body as { id: string };
    };
    const [person] = await h.auth.db
      .select({ id: schema.authMember.id })
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, organizationId),
          eq(schema.authMember.userId, f.personId),
        ),
      );
    expect.assert(person);
    const role = (to: string) =>
      post('update-member-role', { organizationId, memberId: person.id, role: to });
    await role('viewer');
    await role('viewer'); // Nothing changed, so nothing to record.
    await post('remove-member', { organizationId, memberIdOrEmail: f.email });
    const canceled = await post('invite-member', {
      organizationId,
      email: `cancel@${f.domain}`,
      role: 'member',
    });
    await post('cancel-invitation', { invitationId: canceled.id });
    const invited = await post('invite-member', { organizationId, email: f.email, role: 'member' });
    const personCookies = jar([], (await emailSignIn(h, f.email)).cookies);
    await post('accept-invitation', { invitationId: invited.id }, personCookies);

    const rows = await h.t.db.tenant(organizationId, (tx) =>
      tx.select().from(schema.auditEvents).orderBy(schema.auditEvents.createdAt),
    );
    const history = rows
      .filter((row) => row.action.startsWith('workspace_user.'))
      .map(({ action, actorType, actorId, subjects, before, after }) => ({
        action: action.slice('workspace_user.'.length),
        actor: [actorType, actorId],
        subjects,
        before,
        after,
      }));
    const byOwner = ['user', f.ownerId];
    const userId = { userId: f.personId };
    const email = `p•••@${f.domain}`;
    expect(history).toEqual([
      {
        action: 'role_changed',
        actor: byOwner,
        subjects: userId,
        before: { email, role: 'owner' },
        after: { email, role: 'viewer' },
      },
      {
        action: 'removed',
        actor: byOwner,
        subjects: userId,
        before: { email, role: 'viewer' },
        after: null,
      },
      {
        action: 'invited',
        actor: byOwner,
        subjects: { invitationId: canceled.id },
        before: null,
        after: expect.objectContaining({ email: `c•••@${f.domain}`, role: 'member' }),
      },
      {
        action: 'invitation_canceled',
        actor: byOwner,
        subjects: { invitationId: canceled.id },
        before: { status: 'pending' },
        after: { status: 'canceled' },
      },
      {
        action: 'invited',
        actor: byOwner,
        subjects: { invitationId: invited.id },
        before: null,
        after: expect.objectContaining({ email, role: 'member', inviterId: f.ownerId }),
      },
      {
        action: 'added',
        actor: ['user', f.personId],
        subjects: userId,
        before: null,
        after: { email, role: 'member', source: 'invitation' },
      },
    ]);
  });

  async function ending(f: Fixture) {
    const [member] = await h.auth.db
      .select({ id: schema.authMember.id })
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, f.personId),
        ),
      );
    expect.assert(member);
    return {
      memberId: member.id,
      workspaceId: f.workspaceId,
      userId: f.personId,
      actor: { type: 'system' as const },
    };
  }

  async function waitForBlocked(pid: number) {
    await vi.waitFor(
      async () => {
        const waiting = await h.t.superuser.query(
          'select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))',
          [pid],
        );
        expect(waiting.rowCount).toBe(1);
      },
      { timeout: 5000 },
    );
  }

  async function invitation(status: string) {
    const f = await fixture();
    const id = randomUUID();
    await h.auth.db.insert(schema.authInvitation).values({
      id,
      organizationId: f.workspaceId,
      email: `invite@${f.domain}`,
      inviterId: f.ownerId,
      expiresAt: new Date(Date.now() + 60_000),
      status,
      role: 'member',
    });
    const { adapter } = await h.auth.scimContext();
    const cancel = () =>
      adapter.incrementOne({
        model: 'invitation',
        where: [{ field: 'id', value: id }],
        increment: {},
        set: { status: 'canceled' },
      });
    const history = () =>
      h.t.db.tenant(f.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'workspace_user.invitation_canceled')),
      );
    return { id, cancel, history };
  }

  it('records one cancellation when two callers cancel together', async () => {
    const { id, cancel, history } = await invitation('pending');
    let results: Promise<unknown[]> | undefined;
    await h.t.system.transaction(async (tx) => {
      // Allow both reads, but hold both at the workspace lock until they compete.
      await tx.execute(
        sql`select id from auth_organization
            where id = (select organization_id from auth_invitation where id = ${id}) for update`,
      );
      results = Promise.all([cancel(), cancel()]);
      await vi.waitFor(
        async () => {
          const waiting = await h.t.superuser.query(
            `select 1 from pg_stat_activity where datname = current_database()
             and wait_event_type = 'Lock' and query like '%auth_organization%for%update%'`,
          );
          expect(waiting.rowCount).toBe(2);
        },
        { timeout: 5000 },
      );
    });
    expect(await results).toMatchObject([
      { id, status: 'canceled' },
      { id, status: 'canceled' },
    ]);
    expect(await history()).toHaveLength(1);
  });

  it.each(['accepted', 'rejected'])(
    'refuses to cancel an invitation already %s',
    async (status) => {
      const { id, cancel, history } = await invitation(status);
      await expect(cancel()).rejects.toMatchObject({ statusCode: 409 });
      const [row] = await h.auth.db
        .select()
        .from(schema.authInvitation)
        .where(eq(schema.authInvitation.id, id));
      expect(row?.status).toBe(status);
      expect(await history()).toEqual([]);
    },
  );

  it('records the role at removal after waiting for a role change', async () => {
    const f = await fixture();
    const { memberId } = await ending(f);
    const { adapter } = await h.auth.scimContext();
    let removal: Promise<void> | undefined;
    await h.t.system.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(
        sql`select pg_backend_pid() pid from auth_organization where id = ${f.workspaceId} for update`,
      );
      await tx
        .update(schema.authMember)
        .set({ role: 'viewer' })
        .where(eq(schema.authMember.id, memberId));
      removal = adapter.delete({ model: 'member', where: [{ field: 'id', value: memberId }] });
      expect.assert(rows[0]);
      await waitForBlocked(rows[0].pid);
    });
    await removal;
    const rows = await h.t.db.tenant(f.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'workspace_user.removed')),
    );
    expect(rows).toMatchObject([{ before: { role: 'viewer' } }]);
  });

  it('uses the production pool role shape and restores the auth role after commit', async () => {
    const f = await fixture();
    const input = await ending(f);
    const client = await h.pool.connect();
    try {
      const { rows } = await client.query(`select current_user as role,
        r.rolsuper, r.rolbypassrls,
        pg_has_role(session_user, 'ocmgr_app', 'SET') as app,
        pg_has_role(session_user, 'ocmgr_auth', 'SET') as auth
        from pg_roles r where rolname = session_user`);
      expect(rows).toEqual([
        { role: 'ocmgr_auth', rolsuper: false, rolbypassrls: false, app: true, auth: true },
      ]);
    } finally {
      client.release();
    }
    await h.auth.db.transaction(async (tx) => {
      await endWorkspaceMembership(tx as unknown as Tx, input);
      const result = await tx.execute(sql`select current_user as role`);
      expect(result.rows).toEqual([{ role: 'ocmgr_auth' }]);
    });
    await expectRevoked(f, { type: 'system', id: null });
    expect((await h.pool.query('select current_user as role')).rows).toEqual([
      { role: 'ocmgr_auth' },
    ]);
  });

  it('attributes a non-endpoint adapter removal to system', async () => {
    const f = await fixture();
    const input = await ending(f);
    await (await h.auth.scimContext()).adapter.delete({
      model: 'member',
      where: [{ field: 'id', value: input.memberId }],
    });
    await expectRevoked(f, { type: 'system', id: null });
  });

  it('rolls back keys and audit with membership, and retries without duplicate audit', async () => {
    const f = await fixture();
    const input = await ending(f);
    await expect(
      h.auth.db.transaction(async (tx) => {
        await endWorkspaceMembership(tx as unknown as Tx, input);
        throw new Error('abort membership ending');
      }),
    ).rejects.toThrow('abort membership ending');
    expect(await resolves(f.keys.person.token)).toBe(true);
    expect(await ending(f)).toEqual(input);
    expect(
      await h.t.db.tenant(f.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'api_key.revoked')),
      ),
    ).toHaveLength(0);
    const remove = () =>
      h.auth.db.transaction((tx) => endWorkspaceMembership(tx as unknown as Tx, input));
    expect(await remove()).toEqual({
      ended: true,
      role: 'owner',
      apiKeysRevoked: 3,
      agentConnectionsEnded: 0,
    });
    expect(await remove()).toEqual({ ended: false, apiKeysRevoked: 0, agentConnectionsEnded: 0 });
    await expectRevoked(f, { type: 'system', id: null });
  });

  it('holds issuance membership locks until commit, then removal revokes the new key', async () => {
    const f = await fixture();
    const input = await ending(f);
    const key = await h.t.db.tenant(f.workspaceId, async (tx) => {
      const minted = await createApiKey(tx, {
        name: 'in flight',
        scopes: ['read'],
        createdBy: { type: 'user', id: f.personId },
        createdByUserId: f.personId,
      });
      // A separate auth transaction must wait for the issuer's transaction.
      await expect(
        h.auth.db.transaction(async (removal) => {
          await removal.execute(sql`set local lock_timeout = '100ms'`);
          await endWorkspaceMembership(removal as unknown as Tx, input);
        }),
      ).rejects.toMatchObject({ cause: { code: '55P03' } });
      return minted;
    });
    await h.auth.db.transaction((tx) => endWorkspaceMembership(tx as unknown as Tx, input));
    expect(await resolveApiKey(h.t.db, key.token)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('blocks issuance behind a removal and refuses a stale session after it commits', async () => {
    const f = await fixture();
    const input = await ending(f);
    await h.auth.db.transaction(async (tx) => {
      await endWorkspaceMembership(tx as unknown as Tx, input);
      await expect(
        h.t.db.tenant(f.workspaceId, async (issuance) => {
          await issuance.execute(sql`set local lock_timeout = '100ms'`);
          await createApiKey(issuance, {
            name: 'stale session',
            scopes: ['admin'],
            createdBy: { type: 'user', id: f.personId },
            createdByUserId: f.personId,
          });
        }),
      ).rejects.toMatchObject({ cause: { code: '55P03' } });
    });
    await expect(mint(f.workspaceId, f.personId)).rejects.toBeInstanceOf(
      ApiKeyIssuerMembershipError,
    );
    await expectRevoked(f, { type: 'system', id: null });
  });

  it('a refused removal revokes nothing', async () => {
    const f = await fixture();
    // The owner removing themselves while another owner exists is allowed, so
    // make the person the only owner and have them try to leave.
    await h.auth.db
      .delete(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, f.ownerId),
        ),
      );
    const cookies = await signIn(f, f.email);
    const left = await h.call('/auth/organization/leave', {
      cookies,
      body: { organizationId: f.workspaceId },
    });
    expect(left.status).toBe(400);
    expect(await resolves(f.keys.person.token)).toBe(true);
  });
});
