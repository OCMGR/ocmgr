import { randomUUID } from 'node:crypto';
import { RequestRefusedError } from '@ocmgr/core';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBillingWriter, planAccess, readPlan } from '../src/billing.js';
import {
  createAdditionalWorkspace,
  createSystemDb,
  ENVIRONMENT_CREDENTIALS_LOCK,
  schema,
} from '../src/system.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('additional workspace creation', () => {
  let t: TestDatabase;
  let parent: string;
  const owner = randomUUID();
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspaceWithOrganisation(t.system, 'Parent');
    await t.system
      .insert(schema.authUser)
      .values({ id: owner, name: 'Owner', email: 'owner@example.com' });
    await t.system
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: parent, userId: owner, role: 'owner' });
  });
  afterAll(async () => {
    await t?.close();
  });
  const create = (name: string, fromWorkspaceId = parent, env: NodeJS.ProcessEnv = {}) =>
    createAdditionalWorkspace(
      t.system,
      { origin: 'served', name, creatorUserId: owner, fromWorkspaceId, addOwnerMember: true },
      undefined,
      env,
    );
  const count = async () =>
    Number((await t.superuser.query('select count(*) from workspaces')).rows[0].count);

  it('creates the organisation and owner, and keeps the family flat even with billing off', async () => {
    const child = await create('Child');
    const grandchild = await create('Grandchild', child.id);
    expect(child.billingWorkspaceId).toBe(parent);
    expect(grandchild.billingWorkspaceId).toBe(parent);
    expect(await t.db.tenant(child.id, (tx) => tx.select().from(schema.auditEvents))).toEqual([
      expect.objectContaining({
        action: 'workspace.created',
        actorType: 'user',
        actorId: owner,
        subjects: { workspaceId: grandchild.id },
        after: expect.objectContaining({ id: grandchild.id, name: 'Grandchild' }),
      }),
    ]);
    expect(await t.db.tenant(parent, (tx) => tx.select().from(schema.auditEvents))).toEqual([
      expect.objectContaining({
        action: 'workspace.created',
        actorType: 'user',
        actorId: owner,
        subjects: { workspaceId: child.id },
      }),
    ]);
    const rows = await t.system
      .select()
      .from(schema.authMember)
      .where(eq(schema.authMember.organizationId, grandchild.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: owner, role: 'owner' });
    const settings = await t.db.tenant(
      grandchild.id,
      async (tx) => (await tx.select().from(schema.workspaceSettings))[0],
    );
    expect(settings?.billingWorkspaceId).toBe(parent);
    expect(settings?.planStatus).toBe('none');
  });

  it('copies every plan column from the root without Polar identities or ordinary settings', async () => {
    const endsAt = new Date('2099-01-01T00:00:00Z');
    const syncedAt = new Date('2026-12-01T00:00:00Z');
    await createBillingWriter(t.pool).writePlan(parent, {
      tier: 'pro',
      status: 'active',
      includedEvents: 12345,
      endsAt,
      syncedAt,
      customerId: 'cus_parent',
      subscriptionId: 'sub_parent',
    });
    await t.db.tenant(parent, (tx) =>
      tx.update(schema.workspaceSettings).set({ replySlaHours: 23, teamDomains: ['example.com'] }),
    );
    const child = await create('Paid child', parent, { OCMGR_BILLING: 'polar' });
    const settings = await t.db.tenant(
      child.id,
      async (tx) => (await tx.select().from(schema.workspaceSettings))[0],
    );
    expect(settings).toMatchObject({
      billingWorkspaceId: parent,
      planTier: 'pro',
      planStatus: 'active',
      planIncludedEvents: 12345,
      planEndsAt: endsAt,
      planSyncedAt: syncedAt,
      polarCustomerId: null,
      polarSubscriptionId: null,
      replySlaHours: 4,
      teamDomains: [],
    });
    expect(planAccess(await t.db.tenant(child.id, readPlan))).toMatchObject({
      writes: true,
      state: 'open',
    });
    // The root is authoritative even if the immediate parent's mirror is stale.
    await createBillingWriter(t.pool).writePlan(child.id, { status: 'none', tier: 'none' });
    const grandchild = await create('Paid grandchild', child.id, { OCMGR_BILLING: 'polar' });
    expect(planAccess(await t.db.tenant(grandchild.id, readPlan))).toMatchObject({
      writes: true,
      state: 'open',
    });
    const selfHosted = await create('Unbilled child');
    expect(selfHosted.billingWorkspaceId).toBe(parent);
    expect(await t.db.tenant(selfHosted.id, readPlan)).toMatchObject({
      status: 'none',
      tier: 'none',
      includedEvents: null,
    });
  });

  it.each(['member', 'viewer'] as const)('refuses a %s in the shared path', async (role) => {
    const user = randomUUID();
    await t.system
      .insert(schema.authUser)
      .values({ id: user, name: role, email: `${role}@example.com` });
    await t.system
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: parent, userId: user, role });
    const before = await count();
    await expect(
      createAdditionalWorkspace(t.system, {
        origin: 'served',
        name: role,
        creatorUserId: user,
        fromWorkspaceId: parent,
        addOwnerMember: true,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await count()).toBe(before);
  });

  it('allows M-1 and refuses at M, including terminal roots', async () => {
    const max = (await count()) + 1;
    const env = { OCMGR_MAX_WORKSPACES: String(max) };
    const root = await createAdditionalWorkspace(
      t.system,
      {
        origin: 'terminal',
        name: 'Terminal root',
        addOwnerMember: false,
        actor: { type: 'operator', id: 'local-test' },
      },
      undefined,
      env,
    );
    expect(root.billingWorkspaceId).toBeNull();
    expect(await t.db.tenant(root.id, (tx) => tx.select().from(schema.auditEvents))).toEqual([
      expect.objectContaining({
        action: 'workspace.created',
        actorType: 'operator',
        actorId: 'local-test',
        subjects: { workspaceId: root.id },
        after: expect.objectContaining({ name: 'Terminal root' }),
      }),
    ]);
    await expect(create('Over limit', parent, env)).rejects.toMatchObject({
      code: 'CONFLICT',
      hint: expect.stringContaining(`OCMGR_MAX_WORKSPACES is ${max}`),
    });
    await expect(
      createAdditionalWorkspace(
        t.system,
        { origin: 'terminal', name: 'Over root', addOwnerMember: false },
        undefined,
        env,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await count()).toBe(max);
  });

  it('serializes two contenders for the last slot', async () => {
    const max = (await count()) + 1;
    const outcomes = await Promise.allSettled(
      ['Race A', 'Race B'].map((name) =>
        create(name, parent, { OCMGR_MAX_WORKSPACES: String(max) }),
      ),
    );
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const refused = outcomes.find((result) => result.status === 'rejected');
    expect(refused?.status === 'rejected' && refused.reason).toMatchObject({ code: 'CONFLICT' });
    expect(await count()).toBe(max);
  });

  it('refuses another workspace while instance-wide connector credentials are enabled', async () => {
    const before = await count();
    await expect(
      create('Environment credential tenant', parent, { OCMGR_ENV_CREDENTIALS: '1' }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('restricts this instance to one workspace'),
      hint: expect.stringContaining('store connector credentials on each connection'),
    });
    expect(await count()).toBe(before);
  });

  it('refuses another workspace while a served process holds environment credentials', async () => {
    const holder = await t.pool.connect();
    try {
      await holder.query(
        'select pg_advisory_lock_shared($1, $2)',
        [...ENVIRONMENT_CREDENTIALS_LOCK],
      );
      await expect(create('Cross-process tenant', parent, {})).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringContaining('served process has OCMGR_ENV_CREDENTIALS=1'),
      });
    } finally {
      await holder.query(
        'select pg_advisory_unlock_shared($1, $2)',
        [...ENVIRONMENT_CREDENTIALS_LOCK],
      );
      holder.release();
    }
  });

  it('allows the first workspace while a served process holds environment credentials', async () => {
    const empty = await freshDatabase();
    const holder = await empty.pool.connect();
    try {
      await holder.query(
        'select pg_advisory_lock_shared($1, $2)',
        [...ENVIRONMENT_CREDENTIALS_LOCK],
      );
      await expect(
        createAdditionalWorkspace(
          empty.system,
          { origin: 'terminal', name: 'First workspace', addOwnerMember: false },
          undefined,
          {},
        ),
      ).resolves.toMatchObject({ name: 'First workspace' });
    } finally {
      await holder.query(
        'select pg_advisory_unlock_shared($1, $2)',
        [...ENVIRONMENT_CREDENTIALS_LOCK],
      );
      holder.release();
      await empty.close();
    }
  });

  it('commits the Better Auth owner with the workspace and initializes under the app role', async () => {
    const child = await createAdditionalWorkspace(
      t.system,
      {
        origin: 'served',
        name: 'Hook child',
        creatorUserId: owner,
        fromWorkspaceId: parent,
        addOwnerMember: true,
      },
      async (db, id) => {
        await db.tenant(id, async (tx) => {
          const role = await tx.execute(sql`select current_user as role`);
          expect(role.rows[0]?.role).toBe('ocmgr_app');
          expect((await tx.execute(sql`show statement_timeout`)).rows[0]?.statement_timeout).toBe(
            '1min',
          );
          await tx.update(schema.workspaceSettings).set({ replySlaHours: 9 });
        });
      },
      {},
    );
    expect(
      await t.system
        .select()
        .from(schema.authMember)
        .where(eq(schema.authMember.organizationId, child.id)),
    ).toEqual([expect.objectContaining({ userId: owner, role: 'owner' })]);
    const settings = await t.db.tenant(
      child.id,
      async (tx) => (await tx.select().from(schema.workspaceSettings))[0],
    );
    expect(settings?.replySlaHours).toBe(9);
  });

  it('rolls back every row if initialization fails', async () => {
    const before = await count();
    const audits = await t.superuser.query('select id from audit_events');
    await expect(
      createAdditionalWorkspace(
        t.system,
        {
          origin: 'served',
          name: 'Rollback',
          creatorUserId: owner,
          fromWorkspaceId: parent,
          addOwnerMember: true,
        },
        async () => {
          throw new Error('initializer failed');
        },
        {},
      ),
    ).rejects.toThrow('initializer failed');
    expect(await count()).toBe(before);
    expect((await t.superuser.query('select id from audit_events')).rows).toEqual(audits.rows);
    expect(
      await t.system
        .select()
        .from(schema.authOrganization)
        .where(eq(schema.authOrganization.slug, 'rollback')),
    ).toEqual([]);
  });

  it('maps a slug collision to a typed CONFLICT', async () => {
    await create('Collision');
    const failure = await create('Collision').catch((error) => error);
    expect(failure).toBeInstanceOf(RequestRefusedError);
    expect(failure).toMatchObject({
      code: 'CONFLICT',
      message: 'a workspace with the slug "collision" already exists',
      hint: expect.stringContaining('--slug'),
    });
  });

  it('the app cannot choose a billing parent on INSERT either', async () => {
    const root = await seedWorkspaceWithOrganisation(t.system, 'Insert boundary');
    await t.superuser.query('delete from workspace_settings where workspace_id=$1', [root]);
    await expect(
      t.db.tenant(root, (tx) =>
        tx.execute(
          sql`insert into workspace_settings (workspace_id, billing_workspace_id) values (${root}, ${parent})`,
        ),
      ),
    ).rejects.toThrow();
    await t.db.tenant(root, (tx) =>
      tx.execute(sql`insert into workspace_settings (workspace_id) values (${root})`),
    );
  });
  it('still refuses malformed creation caps as CONFIG', async () => {
    await expect(
      create('Bad config', parent, { OCMGR_MAX_WORKSPACES: 'abc' }),
    ).rejects.toMatchObject({ code: 'CONFIG' });
  });
  it('can wait beyond the auth pool timeout, and resets its LOCAL timeout afterward', async () => {
    const applicationName = `workspace-timeout-${randomUUID()}`;
    const authPool = new pg.Pool({
      connectionString: t.url,
      max: 1,
      options: '-c role=ocmgr_auth -c statement_timeout=100',
      application_name: applicationName,
    });
    const holder = await t.pool.connect();
    let work: Promise<unknown> | undefined;
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock(1868787058, 1)');
      work = createAdditionalWorkspace(
        createSystemDb(authPool),
        {
          origin: 'served',
          name: 'Waited for lock',
          creatorUserId: owner,
          fromWorkspaceId: parent,
          addOwnerMember: true,
        },
        undefined,
        {},
      );
      // Attach a rejection handler immediately; assertions below still inspect
      // the original promise if a regression lets the pool timeout expire.
      void work.catch(() => {});
      // Observe the wait instead of assuming the connection has started.
      await expect
        .poll(
          async () =>
            (
              await t.superuser.query(
                "select count(*)::int as n from pg_stat_activity where application_name=$1 and wait_event='advisory'",
                [applicationName],
              )
            ).rows[0].n,
        )
        .toBe(1);
      await t.superuser.query('select pg_sleep(0.2)');
      await holder.query('rollback');
      await expect(work).resolves.toMatchObject({ billingWorkspaceId: parent });
      expect((await authPool.query('show statement_timeout')).rows[0].statement_timeout).toBe(
        '100ms',
      );
    } finally {
      await holder.query('rollback');
      holder.release();
      await work?.catch(() => {});
      await authPool.end();
    }
  });
});
