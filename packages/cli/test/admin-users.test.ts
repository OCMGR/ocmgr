import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resetUserTwoFactor } from '@ocmgr/auth';
import { createApiKey, resolveApiKey, schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  AdminEmail,
  AdminRole,
  type AuthHandle,
  apiKeyCreatorEmails,
  changeWorkspaceUser,
  createAdminUser,
  openAuth,
} from '../src/system/auth.js';

it('validates operator email and role inputs before writes, including previews', () => {
  expect(AdminEmail.parse(' Owner@Example.com ')).toBe('owner@example.com');
  expect(() => AdminEmail.parse('not-an-email')).toThrow();
  expect(() => AdminRole.parse('admin')).toThrow();
});

describe.skipIf(databaseUrl() === null)('operator workspace access', () => {
  let t: TestDatabase;
  let auth: AuthHandle;
  let ws: string;
  let other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspaceWithOrganisation(t.system, 'Access');
    other = await seedWorkspaceWithOrganisation(t.system, 'Other');
    auth = openAuth({ secret: 'a'.repeat(48), publicUrl: 'https://ocmgr.test' }, t.url);
    await createAdminUser(t.pool, auth, { workspaceId: ws, email: 'owner@example.com' });
  });
  afterAll(async () => {
    await auth?.close();
    await t?.close();
  });

  it('audits bootstrap and preserves the role of an existing member on retry', async () => {
    const rows = await t.superuser.query(
      "select actor_id, after from audit_events where action = 'workspace_user.added'",
    );
    expect(rows.rows).toEqual([
      { actor_id: 'terminal', after: { email: 'owner@example.com', role: 'owner' } },
    ]);
    await createAdminUser(t.pool, auth, { workspaceId: ws, email: 'member@example.com' });
    await changeWorkspaceUser(t.pool, ws, {
      action: 'role',
      email: 'member@example.com',
      role: 'member',
    });
    const retry = await createAdminUser(t.pool, auth, {
      workspaceId: ws,
      email: 'member@example.com',
    });
    expect(retry).toMatchObject({ joined: false, role: 'member' });
  });

  it('leaves the membership and History alone when the role is unchanged', async () => {
    const email = 'owner@example.com';
    const state = async () =>
      (
        await t.superuser.query(
          `select m.xmin, (select count(*) from audit_events where workspace_id=$1
           and action='workspace_user.role_changed' and subjects->>'userId'=m.user_id) as changes
         from auth_member m join auth_user u on u.id=m.user_id
         where m.organization_id=$1 and u.email=$2`,
          [ws, email],
        )
      ).rows;
    const before = await state();
    expect(
      await changeWorkspaceUser(t.pool, ws, { action: 'role', email, role: 'owner' }),
    ).toMatchObject({
      action: 'role',
      email,
      previousRole: 'owner',
      role: 'owner',
      removed: false,
      dryRun: false,
    });
    expect(await state()).toEqual(before);
  });

  it('creates a viewer at the terminal and preserves existing roles on retry', async () => {
    expect(
      await createAdminUser(t.pool, auth, {
        workspaceId: ws,
        email: 'viewer@example.com',
        role: 'viewer',
      }),
    ).toMatchObject({ joined: true, role: 'viewer' });
    expect(
      await createAdminUser(t.pool, auth, { workspaceId: ws, email: 'viewer@example.com' }),
    ).toMatchObject({ joined: false, role: 'viewer' });
    await changeWorkspaceUser(t.pool, ws, {
      action: 'role',
      email: 'viewer@example.com',
      role: 'member',
    });
    await changeWorkspaceUser(t.pool, ws, {
      action: 'role',
      email: 'viewer@example.com',
      role: 'viewer',
    });
  });

  it('previews and resets factors from the terminal with audit and session revocation', async () => {
    const email = 'terminal-factor@example.com';
    await createAdminUser(t.pool, auth, { workspaceId: ws, email, role: 'member' });
    const {
      rows: [person],
    } = await t.superuser.query('select id from auth_user where email=$1', [email]);
    const id = person.id as string;
    await t.superuser.query('update auth_user set two_factor_enabled=true where id=$1', [id]);
    await t.superuser.query(
      'insert into auth_two_factor(id,user_id,secret,backup_codes) values($1,$2,$3,$4)',
      [randomUUID(), id, 'encrypted-test-secret', 'encrypted-test-codes'],
    );
    await t.superuser.query(
      "insert into auth_session(id,user_id,token,auth_method,expires_at) values($1,$2,$3,'magic_link',now()+interval '1 day')",
      [randomUUID(), id, randomUUID()],
    );
    await t.superuser.query(
      "insert into auth_passkey(id,user_id,public_key,credential_id,counter,device_type,backed_up) values($1,$2,'public-test-key',$3,0,'singleDevice',false)",
      [randomUUID(), id, randomUUID()],
    );
    expect(
      await changeWorkspaceUser(t.pool, ws, { action: 'reset-two-factor', email }, true),
    ).toMatchObject({ passkeysRemoved: 1 });
    expect(
      (await t.superuser.query('select id from auth_passkey where user_id=$1', [id])).rows,
    ).toHaveLength(1);
    expect(
      (await t.superuser.query('select two_factor_enabled from auth_user where id=$1', [id]))
        .rows[0].two_factor_enabled,
    ).toBe(true);
    expect(
      await changeWorkspaceUser(t.pool, ws, { action: 'reset-two-factor', email }),
    ).toMatchObject({ passkeysRemoved: 1 });
    expect(
      (await t.superuser.query('select id from auth_passkey where user_id=$1', [id])).rows,
    ).toEqual([]);
    expect(
      (await t.superuser.query('select two_factor_enabled from auth_user where id=$1', [id]))
        .rows[0].two_factor_enabled,
    ).toBe(false);
    expect(
      (await t.superuser.query('select id from auth_two_factor where user_id=$1', [id])).rows,
    ).toEqual([]);
    expect(
      (await t.superuser.query('select id from auth_session where user_id=$1', [id])).rows,
    ).toEqual([]);
    expect(
      (
        await t.superuser.query(
          "select actor_id, subjects, after from audit_events where action='workspace_user.two_factor_reset'",
          [],
        )
      ).rows,
    ).toEqual([{ actor_id: 'terminal', subjects: { userId: id }, after: { passkeysRemoved: 1 } }]);
  });

  it('keeps terminal account creation available under Require SSO without a bypass token', async () => {
    const organizationId = await seedWorkspaceWithOrganisation(t.system, 'Required');
    await auth.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId,
      domain: 'required.test',
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await auth.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: 'required-provider',
      organizationId,
      domain: 'required.test',
      issuer: 'https://idp.example.com',
      domainVerified: true,
      enabled: true,
      requireSso: true,
    });
    const member = await createAdminUser(t.pool, auth, {
      workspaceId: organizationId,
      email: 'member@required.test',
      role: 'member',
    });
    expect(member).toMatchObject({
      created: true,
      joined: true,
      role: 'member',
      signInUrl: 'https://ocmgr.test/auth/sso/start?providerId=required-provider',
    });
    const owner = await createAdminUser(t.pool, auth, {
      workspaceId: organizationId,
      email: 'owner@required.test',
    });
    expect(owner.role).toBe('owner');
    expect(owner.signInUrl).toContain('/auth/magic-link/verify?token=');
  });

  it('resolves a browser key creator without server sign-in configuration', async () => {
    const { rows } = await t.superuser.query(
      "select id from auth_user where email='owner@example.com'",
    );
    const id = rows[0].id as string;
    expect(await apiKeyCreatorEmails(t.pool, [id])).toEqual(new Map([[id, 'owner@example.com']]));
    expect(await apiKeyCreatorEmails(t.pool, [])).toEqual(new Map());
  });

  it('previews without invitations or audit rows, then creates and cancels a scoped invitation', async () => {
    const count = async () =>
      (await t.superuser.query('select count(*)::int as n from audit_events')).rows[0].n;
    const before = await count();
    await changeWorkspaceUser(
      t.pool,
      ws,
      { action: 'invite', email: 'new@example.com', role: 'member' },
      true,
    );
    expect(await count()).toBe(before);
    expect((await t.superuser.query('select * from auth_invitation')).rows).toHaveLength(0);
    const invite = await changeWorkspaceUser(t.pool, ws, {
      action: 'invite',
      email: 'new@example.com',
      role: 'member',
    });
    if (invite.action !== 'invite') throw new Error('Expected invitation');
    expect(Date.parse(invite.expiresAt) - Date.now()).toBeGreaterThan(47 * 3600_000);
    await expect(
      changeWorkspaceUser(t.pool, ws, {
        action: 'invite',
        email: 'new@example.com',
        role: 'owner',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      changeWorkspaceUser(t.pool, other, {
        action: 'cancel-invite',
        invitationId: invite.invitationId,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await changeWorkspaceUser(
      t.pool,
      ws,
      { action: 'cancel-invite', invitationId: invite.invitationId },
      true,
    );
    expect((await t.superuser.query('select status from auth_invitation')).rows[0].status).toBe(
      'pending',
    );
    await changeWorkspaceUser(t.pool, ws, {
      action: 'cancel-invite',
      invitationId: invite.invitationId,
    });
    expect((await t.superuser.query('select status from auth_invitation')).rows[0].status).toBe(
      'canceled',
    );
    expect(await count()).toBe(before + 2);
  });

  it('refuses unknown users/workspaces and the last owner, including previews', async () => {
    for (const dryRun of [true, false]) {
      await expect(
        changeWorkspaceUser(t.pool, ws, { action: 'remove', email: 'owner@example.com' }, dryRun),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        changeWorkspaceUser(
          t.pool,
          ws,
          { action: 'role', email: 'owner@example.com', role: 'member' },
          dryRun,
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        changeWorkspaceUser(t.pool, ws, { action: 'remove', email: 'missing@example.com' }, dryRun),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        changeWorkspaceUser(
          t.pool,
          randomUUID(),
          { action: 'remove', email: 'owner@example.com' },
          dryRun,
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('serializes competing owner demotions and retains one owner', async () => {
    await createAdminUser(t.pool, auth, { workspaceId: ws, email: 'second@example.com' });
    const changes = await Promise.allSettled(
      ['owner@example.com', 'second@example.com'].map((email) =>
        changeWorkspaceUser(t.pool, ws, { action: 'role', email, role: 'member' }),
      ),
    );
    expect(changes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(changes.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(
      (
        await t.superuser.query(
          "select count(*)::int as n from auth_member where organization_id=$1 and role='owner'",
          [ws],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it('removes only membership and records the former role', async () => {
    const [member] = (
      await t.superuser.query("select id from auth_user where email='member@example.com'")
    ).rows as { id: string }[];
    expect.assert(member);
    await createAdminUser(t.pool, auth, { workspaceId: other, email: 'member@example.com' });
    const mint = (workspaceId: string, userId: string | null) =>
      t.db.tenant(workspaceId, (tx) =>
        createApiKey(tx, {
          name: 'k',
          scopes: ['write'],
          createdBy: { type: 'operator' },
          createdByUserId: userId,
        }),
      );
    const role = (to: 'owner' | 'member') =>
      changeWorkspaceUser(t.pool, ws, { action: 'role', email: 'member@example.com', role: to });
    await role('owner');
    const keys = {
      member: await mint(ws, member.id),
      terminal: await mint(ws, null),
      elsewhere: await mint(other, member.id),
    };
    await role('member');
    const resolves = async (token: string) => (await resolveApiKey(t.db, token)).ok;
    for (const key of Object.values(keys)) expect(await resolves(key.token)).toBe(true);
    await changeWorkspaceUser(t.pool, ws, { action: 'remove', email: 'member@example.com' });
    // The key the person issued here goes with their membership; the terminal's
    // and their own key in another workspace stay.
    expect(await resolves(keys.member.token)).toBe(false);
    expect(await resolves(keys.terminal.token)).toBe(true);
    expect(await resolves(keys.elsewhere.token)).toBe(true);
    expect(
      (
        await t.superuser.query(
          "select actor_type, subjects, after from audit_events where action='api_key.revoked'",
        )
      ).rows,
    ).toEqual([
      {
        actor_type: 'operator',
        subjects: { apiKeyId: keys.member.id },
        after: { reason: 'issuer_left_workspace', userId: member.id },
      },
    ]);
    expect(
      (await t.superuser.query("select id from auth_user where email='member@example.com'")).rows,
    ).toHaveLength(1);
    const audit = await t.superuser.query(
      "select actor_id, before, after from audit_events where action='workspace_user.removed'",
    );
    expect(audit.rows).toEqual([
      {
        actor_id: 'terminal',
        before: { email: 'member@example.com', role: 'member' },
        after: null,
      },
    ]);
  });
  it('a lower role revokes the keys that can do more, and a preview does not', async () => {
    const email = 'lowered@example.com';
    await createAdminUser(t.pool, auth, { workspaceId: ws, email });
    const [user] = (await t.superuser.query('select id from auth_user where email=$1', [email]))
      .rows as { id: string }[];
    expect.assert(user);
    const mint = (scope: 'read' | 'admin') =>
      t.db.tenant(ws, (tx) =>
        createApiKey(tx, {
          name: scope,
          scopes: [scope],
          createdBy: { type: 'user', id: user.id },
          createdByUserId: user.id,
        }),
      );
    const admin = await mint('admin');
    const read = await mint('read');
    const working = async () => [
      (await resolveApiKey(t.db, admin.token)).ok,
      (await resolveApiKey(t.db, read.token)).ok,
    ];
    const lower = { action: 'role', email, role: 'member' } as const;
    await changeWorkspaceUser(t.pool, ws, lower, true);
    expect(await working()).toEqual([true, true]);
    await changeWorkspaceUser(t.pool, ws, lower);
    expect(await working()).toEqual([false, true]);
    const { rows } = await t.superuser.query(
      "select actor_type, after from audit_events where action='api_key.revoked' and subjects->>'apiKeyId'=$1",
      [admin.id],
    );
    expect(rows).toEqual([
      { actor_type: 'operator', after: { reason: 'issuer_role_lowered', userId: user.id } },
    ]);
  });

  it('a reset at a terminal and one in the browser do not block each other', async () => {
    const email = 'both-resets@example.com';
    const owner = 'resetting-owner@example.com';
    for (const each of [email, owner])
      await createAdminUser(t.pool, auth, { workspaceId: ws, email: each });
    const id = async (address: string) =>
      (await t.superuser.query('select id from auth_user where email=$1', [address])).rows[0].id;
    const [userId, ownerId] = [await id(email), await id(owner)];
    const holder = await t.superuser.connect();
    const waiting = (n: number) =>
      vi.waitFor(async () => {
        const { rowCount } = await t.superuser.query(
          "select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
        );
        expect(rowCount).toBe(n);
      });
    const resets: Promise<unknown>[] = [];
    try {
      await holder.query('begin');
      await holder.query('select 1 from auth_user where id=$1 for update', [userId]);
      resets.push(resetUserTwoFactor(t.db, { workspaceId: ws, ownerId, userId }));
      await waiting(1);
      resets.push(changeWorkspaceUser(t.pool, ws, { action: 'reset-two-factor', email }));
      await waiting(2);
    } finally {
      await holder.query('rollback');
      holder.release();
      await Promise.allSettled(resets);
    }
    expect(await Promise.all(resets)).toMatchObject([{ reset: true }, { reset: true }]);
  });

  it.each([
    ['a role change', 'a sign-in of the same person'],
    ['an invitation', 'a two-factor reset of its sender'],
  ])('%s at a terminal does not block %s', async (change) => {
    const inviting = change === 'an invitation';
    const suffix = randomUUID();
    const email = `person-${suffix}@example.com`;
    const alone = await seedWorkspaceWithOrganisation(t.system, `Alone ${suffix}`);
    await createAdminUser(t.pool, auth, { workspaceId: alone, email });
    const userId = (await t.superuser.query('select id from auth_user where email=$1', [email]))
      .rows[0].id;
    const browser = await t.superuser.connect();
    let changed: Promise<unknown> | undefined;
    try {
      await browser.query('begin');
      await browser.query("set local lock_timeout='2s'");
      await browser.query(
        `select 1 from auth_user where id=$1 for ${inviting ? 'update' : 'key share'}`,
        [userId],
      );
      changed = changeWorkspaceUser(
        t.pool,
        alone,
        inviting
          ? { action: 'invite', email: `new-${suffix}@example.com`, role: 'member' }
          : { action: 'role', email, role: 'owner' },
      );
      await vi.waitFor(async () => {
        const { rowCount } = await t.superuser.query(
          "select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
        );
        expect(rowCount).toBe(1);
      });
      if (inviting)
        await browser.query('select 1 from auth_member where user_id=$1 for share', [userId]);
      else
        await browser.query('select 1 from auth_organization where id=$1 for key share', [alone]);
    } finally {
      await browser.query('rollback');
      browser.release();
      await Promise.allSettled([changed]);
    }
    await expect(changed).resolves.toBeDefined();
  });

  it('runs restored operator invite, role, cancel-invite and remove commands with viewer roles', async () => {
    const call = (...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [join(import.meta.dirname, '../dist/bin.js'), 'admin', 'user', ...args, '--json'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            DATABASE_URL: t.url,
            OCMGR_WORKSPACE: ws,
            OCMGR_AUTH_SECRET: 'a'.repeat(48),
            OCMGR_PUBLIC_URL: 'https://ocmgr.test',
            SMTP_URL: '',
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const invite = call('invite', '--email', 'cli-viewer@example.com', '--role', 'viewer');
    expect(invite).toMatchObject({ action: 'invite', role: 'viewer', emailed: false });
    expect(invite.inviteUrl).toContain(`/invitations/${invite.invitationId}`);
    call('cancel-invite', invite.invitationId);
    expect(
      (
        await t.superuser.query('select status from auth_invitation where id=$1', [
          invite.invitationId,
        ])
      ).rows[0].status,
    ).toBe('canceled');
    call('role', '--email', 'viewer@example.com', '--role', 'member');
    expect(call('role', '--email', 'viewer@example.com', '--role', 'viewer')).toMatchObject({
      role: 'viewer',
    });
    expect(call('reset-two-factor', '--email', 'viewer@example.com')).toMatchObject({
      action: 'reset-two-factor',
      reset: true,
    });
    call('remove', '--email', 'viewer@example.com', '--dry-run');
    expect(
      (
        await t.superuser.query(
          "select role from auth_member m join auth_user u on u.id=m.user_id where u.email='viewer@example.com' and m.organization_id=$1",
          [ws],
        )
      ).rows,
    ).toEqual([{ role: 'viewer' }]);
  });
});
