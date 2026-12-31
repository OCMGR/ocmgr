/**
 * The orders that the Access model (`models/Access.tla`) calls faulty, run
 * against the real code and a real database.
 *
 * Every request about access checks who asks, and then opens a transaction that
 * locks the workspace. Each test holds that lock, so a request has passed its
 * check, and another change commits before it does.
 */
import { randomUUID } from 'node:crypto';
import {
  type ApiScope,
  createApiKey,
  endWorkspaceMembership,
  resolveApiKey,
  schema,
  type Tx,
} from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { consentGrant, revokeConnector } from '../src/connectors.js';
import {
  commitEnterpriseGrant,
  enterpriseGrantAccess,
  enterpriseTokenGrant,
} from '../src/enterprise-grants.js';
import { mcpResource } from '../src/mcp.js';
import { memberRole } from '../src/session.js';
import { type AuthHarness, authHarness, databaseUrl, jar, PUBLIC_URL } from './harness.js';
import { emailSignIn } from './two-factor-helpers.js';

type Role = 'owner' | 'member' | 'viewer';

describe.skipIf(!databaseUrl())('access that ends while a request is in the air', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function person(workspaceId: string, name: string, role: Role | null) {
    const email = `${name}-${randomUUID()}@example.com`;
    const cookies = jar([], (await emailSignIn(h, email)).cookies);
    const [user] = await h.auth.db
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    expect.assert(user);
    if (role !== null) {
      await h.joinWorkspace(email, workspaceId, role);
      const active = await h.call('/auth/organization/set-active', {
        cookies,
        body: { organizationId: workspaceId },
      });
      expect(active.status).toBe(200);
    }
    return { userId: user.id, email, cookies };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  async function fixture() {
    const workspaceId = await h.workspace(`Orderings ${randomUUID()}`);
    const ada = await person(workspaceId, 'ada', 'owner');
    const bo = await person(workspaceId, 'bo', 'owner');
    return { workspaceId, ada, bo };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function memberId(workspaceId: string, who: Person) {
    const [row] = await h.auth.db
      .select({ id: schema.authMember.id })
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, workspaceId),
          eq(schema.authMember.userId, who.userId),
        ),
      );
    expect.assert(row);
    return row.id;
  }
  const remove = async (f: Fixture, by: Person, who: Person) =>
    h.call('/auth/organization/remove-member', {
      cookies: by.cookies,
      body: { organizationId: f.workspaceId, memberIdOrEmail: await memberId(f.workspaceId, who) },
    });
  const setRole = async (f: Fixture, by: Person, who: Person, role: Role) =>
    h.call('/auth/organization/update-member-role', {
      cookies: by.cookies,
      body: { organizationId: f.workspaceId, memberId: await memberId(f.workspaceId, who), role },
    });
  const invite = (f: Fixture, by: Person, email: string, role: Role = 'member') =>
    h.call('/auth/organization/invite-member', {
      cookies: by.cookies,
      body: { organizationId: f.workspaceId, email, role },
    });
  const accept = (who: Person, invitationId: string) =>
    h.call('/auth/organization/accept-invitation', {
      cookies: who.cookies,
      body: { invitationId },
    });
  const issue = (f: Fixture, who: Person, scope: ApiScope) =>
    h.t.db.tenant(f.workspaceId, (tx) =>
      createApiKey(tx, {
        name: `a ${scope} key`,
        scopes: [scope],
        createdBy: { type: 'user', id: who.userId },
        createdByUserId: who.userId,
      }),
    );
  const works = async (token: string) => (await resolveApiKey(h.t.db, token)).ok;

  /**
   * Run both while somebody else holds the workspace, each up to its wait for
   * the lock. PostgreSQL then gives the lock to them in the order they asked.
   */
  async function inOrder<A, B>(
    workspaceId: string,
    first: () => Promise<A>,
    second: () => Promise<B>,
  ): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const holder = await h.t.pool.connect();
    const waiting = (n: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await h.t.pool.query<{ n: number }>(`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query ilike '%auth_organization%for %'`);
          expect(rows[0]?.n).toBe(n);
        },
        { timeout: 10_000, interval: 25 },
      );
    const running: Promise<unknown>[] = [];
    let a: Promise<A> | undefined;
    let b: Promise<B> | undefined;
    try {
      await holder.query('begin');
      await holder.query('select id from auth_organization where id = $1 for update', [
        workspaceId,
      ]);
      a = first();
      running.push(a);
      await waiting(1);
      b = second();
      running.push(b);
      await waiting(2);
    } finally {
      await holder.query('rollback');
      holder.release();
      await Promise.allSettled(running);
    }
    return Promise.allSettled([a, b]) as Promise<
      [PromiseSettledResult<A>, PromiseSettledResult<B>]
    >;
  }
  const status = (result: PromiseSettledResult<{ status: number }>) =>
    result.status === 'fulfilled' ? result.value.status : result.reason;

  async function connect(who: Person, resource: string) {
    const clientId = randomUUID();
    await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    await h.auth.db.insert(schema.oauthConsent).values({
      id: randomUUID(),
      clientId,
      userId: who.userId,
      resources: [resource],
      scopes: ['read'],
    });
    await h.auth.db.insert(schema.oauthRefreshToken).values({
      id: randomUUID(),
      clientId,
      userId: who.userId,
      token: randomUUID(),
      scopes: ['read', 'offline_access'],
      resources: [resource],
      expiresAt: new Date(Date.now() + 86400000),
    });
    const live = async () => ({
      consent: (await consentGrant(h.auth, { clientId, userId: who.userId, resource })) !== null,
      refresh: (
        await h.auth.db
          .select({ revoked: schema.oauthRefreshToken.revoked })
          .from(schema.oauthRefreshToken)
          .where(eq(schema.oauthRefreshToken.clientId, clientId))
      ).some((row) => row.revoked === null),
    });
    expect(await live()).toEqual({ consent: true, refresh: true });
    return Object.assign(live, { clientId });
  }

  describe('A1: an owner who was just removed or demoted', () => {
    it.each([
      ['removes somebody', (f: Fixture, cy: Person) => remove(f, f.bo, cy), 'member'],
      [
        'makes somebody an owner',
        (f: Fixture, cy: Person) => setRole(f, f.bo, cy, 'owner'),
        'member',
      ],
    ] as const)('no longer %s', async (_name, change, still) => {
      for (const end of [
        (f: Fixture) => remove(f, f.ada, f.bo),
        (f: Fixture) => setRole(f, f.ada, f.bo, 'member'),
      ]) {
        const f = await fixture();
        const cy = await person(f.workspaceId, 'cy', 'member');
        const [ended, late] = await inOrder(
          f.workspaceId,
          () => end(f),
          () => change(f, cy),
        );
        expect(status(ended)).toBe(200);
        expect(status(late)).toBe(403);
        expect(await memberRole(h.auth, cy.userId, f.workspaceId)).toBe(still);
      }
    });

    it('no longer invites somebody or cancels an invitation', async () => {
      const f = await fixture();
      const open = await invite(f, f.ada, `open-${randomUUID()}@example.com`);
      const openId = (open.body as { id: string }).id;
      const email = `late-${randomUUID()}@example.com`;
      const [ended, late] = await inOrder(
        f.workspaceId,
        () => remove(f, f.ada, f.bo),
        () => invite(f, f.bo, email),
      );
      expect(status(ended)).toBe(200);
      expect(status(late)).toBe(403);
      const g = await fixture();
      const own = await invite(g, g.ada, `own-${randomUUID()}@example.com`);
      const [, canceled] = await inOrder(
        g.workspaceId,
        () => remove(g, g.ada, g.bo),
        () =>
          h.call('/auth/organization/cancel-invitation', {
            cookies: g.bo.cookies,
            body: { invitationId: (own.body as { id: string }).id },
          }),
      );
      expect(status(canceled)).toBe(403);
      const rows = (workspaceId: string) =>
        h.auth.db
          .select({ id: schema.authInvitation.id, status: schema.authInvitation.status })
          .from(schema.authInvitation)
          .where(eq(schema.authInvitation.organizationId, workspaceId));
      expect(await rows(f.workspaceId)).toEqual([{ id: openId, status: 'pending' }]);
      expect(await rows(g.workspaceId)).toEqual([
        { id: (own.body as { id: string }).id, status: 'pending' },
      ]);
    });

    it('no longer extends an invitation', async () => {
      const f = await fixture();
      const email = `again-${randomUUID()}@example.com`;
      expect((await invite(f, f.bo, email)).status).toBe(200);
      const expiry = async () =>
        (
          await h.auth.db
            .update(schema.authInvitation)
            .set({ status: 'pending' })
            .where(eq(schema.authInvitation.email, email))
            .returning({ expiresAt: schema.authInvitation.expiresAt })
        )[0]?.expiresAt;
      const before = await expiry();
      const [demoted, late] = await inOrder(
        f.workspaceId,
        () => setRole(f, f.ada, f.bo, 'member'),
        () =>
          h.call('/auth/organization/invite-member', {
            cookies: f.bo.cookies,
            body: { organizationId: f.workspaceId, email, role: 'member', resend: true },
          }),
      );
      expect([status(demoted), status(late)]).toEqual([200, 403]);
      expect(await expiry()).toEqual(before);
    });

    it('no longer changes the name of the workspace', async () => {
      const f = await fixture();
      const [demoted, late] = await inOrder(
        f.workspaceId,
        () => setRole(f, f.ada, f.bo, 'member'),
        () =>
          h.call('/auth/organization/update', {
            cookies: f.bo.cookies,
            body: { organizationId: f.workspaceId, data: { name: 'Late' } },
          }),
      );
      expect([status(demoted), status(late)]).toEqual([200, 403]);
      const [row] = await h.auth.db
        .select({ name: schema.authOrganization.name })
        .from(schema.authOrganization)
        .where(eq(schema.authOrganization.id, f.workspaceId));
      expect(row?.name).not.toBe('Late');
    });

    it('no longer disconnects the agent of somebody else', async () => {
      const f = await fixture();
      const agent = await connect(f.ada, mcpResource(PUBLIC_URL, f.workspaceId));
      const [demoted, late] = await inOrder(
        f.workspaceId,
        () => setRole(f, f.ada, f.bo, 'member'),
        () =>
          revokeConnector(h.auth, {
            publicUrl: PUBLIC_URL,
            workspaceId: f.workspaceId,
            clientId: agent.clientId,
            userId: f.ada.userId,
            enterpriseAccess: enterpriseGrantAccess(h.auth, h.t.db, {
              workspaceId: f.workspaceId,
              userId: f.bo.userId,
              admin: true,
            }),
          }),
      );
      expect(status(demoted)).toBe(200);
      expect(late).toMatchObject({ reason: { code: 'FORBIDDEN' } });
      expect(await agent()).toEqual({ consent: true, refresh: true });
    });

    it('two owners who remove each other: one stays an owner', async () => {
      const f = await fixture();
      const cy = await person(f.workspaceId, 'cy', 'owner');
      const [first, second] = await inOrder(
        f.workspaceId,
        () => remove(f, f.ada, f.bo),
        () => remove(f, f.bo, f.ada),
      );
      expect([status(first), status(second)]).toEqual([200, 403]);
      expect(await memberRole(h.auth, f.ada.userId, f.workspaceId)).toBe('owner');
      expect(await memberRole(h.auth, cy.userId, f.workspaceId)).toBe('owner');
    });
  });

  it('A2: an invitation is refused when its inviter was demoted a moment before', async () => {
    const f = await fixture();
    const cy = await person(f.workspaceId, 'cy', null);
    const invited = await invite(f, f.bo, cy.email, 'owner');
    expect(invited.status).toBe(200);
    const id = (invited.body as { id: string }).id;
    const [demoted, accepted] = await inOrder(
      f.workspaceId,
      () => setRole(f, f.ada, f.bo, 'member'),
      () => accept(cy, id),
    );
    expect(status(demoted)).toBe(200);
    expect(status(accepted)).toBe(403);
    expect(await memberRole(h.auth, cy.userId, f.workspaceId)).toBeNull();
    const [row] = await h.auth.db
      .select({ status: schema.authInvitation.status })
      .from(schema.authInvitation)
      .where(eq(schema.authInvitation.id, id));
    expect(row?.status).toBe('pending');
    // Bo owns the workspace again, so the same invitation works again.
    expect((await setRole(f, f.ada, f.bo, 'owner')).status).toBe(200);
    expect((await accept(cy, id)).status).toBe(200);
    expect(await memberRole(h.auth, cy.userId, f.workspaceId)).toBe('owner');
  });

  it.each(['admin', 'write', 'read'] as const)(
    'A3: an owner who was just demoted gets no %s key',
    async (scope) => {
      const f = await fixture();
      const [demoted, key] = await inOrder(
        f.workspaceId,
        () => setRole(f, f.ada, f.bo, 'member'),
        () => issue(f, f.bo, scope),
      );
      expect(status(demoted)).toBe(200);
      expect(key).toMatchObject({ reason: { name: 'ApiKeyIssuerRoleError' } });
    },
  );

  it('A4: a demotion revokes the keys that can do more than the new role', async () => {
    const f = await fixture();
    const admin = await issue(f, f.bo, 'admin');
    const write = await issue(f, f.bo, 'write');
    const read = await issue(f, f.bo, 'read');
    const adas = await issue(f, f.ada, 'admin');
    expect((await setRole(f, f.ada, f.bo, 'member')).status).toBe(200);
    expect([await works(admin.token), await works(write.token), await works(read.token)]).toEqual([
      false,
      true,
      true,
    ]);
    expect((await setRole(f, f.ada, f.bo, 'viewer')).status).toBe(200);
    expect([await works(write.token), await works(read.token)]).toEqual([false, true]);
    expect(await works(adas.token)).toBe(true);
    const audits = await h.t.db.tenant(f.workspaceId, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'api_key.revoked')),
    );
    expect(audits.map((a) => ({ actor: a.actorId, subjects: a.subjects, after: a.after }))).toEqual(
      expect.arrayContaining(
        [admin, write].map((key) => ({
          actor: f.ada.userId,
          subjects: { apiKeyId: key.id },
          after: { reason: 'issuer_role_lowered', userId: f.bo.userId },
        })),
      ),
    );
    expect(audits).toHaveLength(2);
  });

  describe('A5: an agent of somebody who left', () => {
    async function connectGateway(f: Fixture, who: Person) {
      const issuerId = randomUUID();
      const clientId = randomUUID();
      await h.auth.db
        .insert(schema.oauthClient)
        .values({ id: randomUUID(), clientId, clientDiscoveryId: 'cimd' });
      await h.auth.db.insert(schema.authTrustedIssuer).values({
        id: issuerId,
        organizationId: f.workspaceId,
        issuer: `https://${issuerId}.example.com`,
        jwksUri: `https://${issuerId}.example.com/keys`,
        acceptedAudiences: ['datum'],
        allowedGrants: ['jwt_bearer'],
        enabled: true,
      });
      const role = await memberRole(h.auth, who.userId, f.workspaceId);
      expect.assert(role);
      const grant = await commitEnterpriseGrant(
        h.auth.db,
        clientId,
        {
          workspaceId: f.workspaceId,
          userId: who.userId,
          issuerId,
          role,
          scopes: ['read'],
          subject: who.userId,
          claims: { iss: `https://${issuerId}.example.com`, sub: who.userId },
        },
        [
          {
            grant: 'jwt_bearer',
            audiences: ['datum'],
            issuerId,
            jti: randomUUID(),
            expiresAt: new Date(Date.now() + 300_000),
          },
        ],
        async (g) => g,
      );
      const live = async () =>
        (await enterpriseTokenGrant(h.auth, {
          clientId,
          userId: who.userId,
          resource: mcpResource(PUBLIC_URL, f.workspaceId),
          grantId: grant.id,
          generation: grant.generation,
        })) !== null;
      expect(await live()).toBe(true);
      return live;
    }

    it.each([
      ['is removed', (f: Fixture) => remove(f, f.ada, f.bo)],
      [
        'leaves',
        (f: Fixture) =>
          h.call('/auth/organization/leave', {
            cookies: f.bo.cookies,
            body: { organizationId: f.workspaceId },
          }),
      ],
      [
        'is removed at a terminal',
        async (f: Fixture) => {
          const input = {
            memberId: await memberId(f.workspaceId, f.bo),
            workspaceId: f.workspaceId,
            userId: f.bo.userId,
            actor: { type: 'operator' as const, id: 'terminal' },
          };
          await h.auth.db.transaction((tx) => endWorkspaceMembership(tx as unknown as Tx, input));
          return { status: 200 };
        },
      ],
    ])('stays disconnected when the person %s and comes back', async (_name, end) => {
      const f = await fixture();
      const elsewhere = await h.workspace(`Elsewhere ${randomUUID()}`);
      const here = mcpResource(PUBLIC_URL, f.workspaceId);
      const agent = await connect(f.bo, here);
      const server = await connect(f.bo, `${here}/gateway/crm`);
      const other = await connect(f.bo, mcpResource(PUBLIC_URL, elsewhere));
      const colleague = await connect(f.ada, here);
      const gateway = await connectGateway(f, f.bo);
      expect((await end(f)).status).toBe(200);
      await h.joinWorkspace(f.bo.email, f.workspaceId, 'member');
      const ended = { consent: false, refresh: false };
      expect(await agent()).toEqual(ended);
      expect(await server()).toEqual(ended);
      expect(await gateway()).toBe(false);
      expect(await other()).toEqual({ consent: true, refresh: true });
      expect(await colleague()).toEqual({ consent: true, refresh: true });
    });
  });

  it('A6: an Allow that commits after the person was removed connects nothing', async () => {
    const f = await fixture();
    const resource = mcpResource(PUBLIC_URL, f.workspaceId);
    const clientId = randomUUID();
    await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    const { adapter } = await h.auth.scimContext();
    const allow = () =>
      adapter.create({
        model: 'oauthConsent',
        data: {
          clientId,
          userId: f.bo.userId,
          scopes: ['read'],
          resources: [resource],
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    const [removed, allowed] = await inOrder(f.workspaceId, () => remove(f, f.ada, f.bo), allow);
    expect(status(removed)).toBe(200);
    expect(allowed.status).toBe('rejected');
    await h.joinWorkspace(f.bo.email, f.workspaceId, 'member');
    expect(await consentGrant(h.auth, { clientId, userId: f.bo.userId, resource })).toBeNull();
    await allow();
    expect(await consentGrant(h.auth, { clientId, userId: f.bo.userId, resource })).not.toBeNull();
  });

  /**
   * Changes that need the same rows take them in the same order: the workspace,
   * the person, the membership. The first waits for the person here, so the
   * second takes whatever it takes before that row.
   */
  async function whilePersonIsHeld<A, B>(
    who: Person,
    first: () => Promise<A>,
    second: () => Promise<B>,
  ): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const holder = await h.t.pool.connect();
    const waiting = (n: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await h.t.pool.query<{ n: number }>(`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
          expect(rows[0]?.n).toBe(n);
        },
        { timeout: 10_000, interval: 25 },
      );
    let a: Promise<A> | undefined;
    let b: Promise<B> | undefined;
    try {
      await holder.query('begin');
      await holder.query('select id from auth_user where id = $1 for update', [who.userId]);
      a = first();
      a.catch(() => {});
      await waiting(1);
      b = second();
      b.catch(() => {});
      await waiting(2);
    } finally {
      await holder.query('rollback');
      holder.release();
      await Promise.allSettled([a, b]);
    }
    return Promise.allSettled([a, b]) as Promise<
      [PromiseSettledResult<A>, PromiseSettledResult<B>]
    >;
  }

  it('a removal and a new workspace of the same person do not block each other', async () => {
    const f = await fixture();
    const [removed, created] = await whilePersonIsHeld(
      f.bo,
      () => remove(f, f.ada, f.bo),
      () =>
        h.call('/auth/organization/create', {
          cookies: f.bo.cookies,
          body: { name: 'Second', slug: `second-${randomUUID()}` },
        }),
    );
    expect([status(removed), status(created)]).toEqual([200, 403]);
  });

  it('a removal that waits for a person does not block their sign-in', async () => {
    const f = await fixture();
    // A sign-in stores a session, which refers to the person and then the workspace.
    const signIn = await h.t.pool.connect();
    let removed: ReturnType<typeof remove> | undefined;
    try {
      await signIn.query('begin');
      await signIn.query("set local lock_timeout='2s'");
      await signIn.query('select 1 from auth_user where id = $1 for key share', [f.bo.userId]);
      removed = remove(f, f.ada, f.bo);
      await vi.waitFor(async () => {
        const { rowCount } = await h.t.pool.query(`
          select 1 from pg_stat_activity where datname = current_database()
          and wait_event_type = 'Lock' and query ilike '%auth_user%for update%'`);
        expect(rowCount).toBe(1);
      });
      await signIn.query('select 1 from auth_organization where id = $1 for key share', [
        f.workspaceId,
      ]);
    } finally {
      await signIn.query('rollback');
      signIn.release();
      await Promise.allSettled([removed]);
    }
    expect((await removed)?.status).toBe(200);
  });

  it('an invitation that was cancelled a moment before is not sent again', async () => {
    const f = await fixture();
    const email = `cancelled-${randomUUID()}@example.com`;
    const { id } = (await invite(f, f.ada, email)).body as { id: string };
    const [cancelled, again] = await inOrder(
      f.workspaceId,
      () =>
        h.call('/auth/organization/cancel-invitation', {
          cookies: f.ada.cookies,
          body: { invitationId: id },
        }),
      () =>
        h.call('/auth/organization/invite-member', {
          cookies: f.bo.cookies,
          body: { organizationId: f.workspaceId, email, role: 'member', resend: true },
        }),
    );
    expect([status(cancelled), status(again)]).toEqual([200, 409]);
  });

  it('answers somebody who joined another way before they accepted their invitation', async () => {
    const f = await fixture();
    const cy = await person(f.workspaceId, 'cy', null);
    const { id } = (await invite(f, f.ada, cy.email, 'owner')).body as { id: string };
    // Their company's directory, say, was faster.
    await h.joinWorkspace(cy.email, f.workspaceId, 'member');
    expect((await accept(cy, id)).status).toBe(409);
    expect(await memberRole(h.auth, cy.userId, f.workspaceId)).toBe('member');
  });

  it('nobody comes back with an invitation from before they were removed', async () => {
    const setup = async () => {
      const f = await fixture();
      const cy = await person(f.workspaceId, 'cy', null);
      const { id } = (await invite(f, f.ada, cy.email, 'owner')).body as { id: string };
      await h.joinWorkspace(cy.email, f.workspaceId, 'member');
      return { f, cy, id };
    };
    const late = await setup();
    expect((await remove(late.f, late.f.ada, late.cy)).status).toBe(200);
    expect((await accept(late.cy, late.id)).status).toBe(400);
    expect(await memberRole(h.auth, late.cy.userId, late.f.workspaceId)).toBeNull();
    // A new invitation lets them in again.
    const { id } = (await invite(late.f, late.f.ada, late.cy.email)).body as { id: string };
    expect((await accept(late.cy, id)).status).toBe(200);

    // They press Accept while the removal is on its way.
    const { f, cy, id: sent } = await setup();
    const [removed, accepted] = await inOrder(
      f.workspaceId,
      () => remove(f, f.ada, cy),
      () => accept(cy, sent),
    );
    expect(status(removed)).toBe(200);
    expect(status(accepted)).toBe(409);
    expect(await memberRole(h.auth, cy.userId, f.workspaceId)).toBeNull();
    expect((await accept(cy, sent)).status).toBe(400);
  });
});
