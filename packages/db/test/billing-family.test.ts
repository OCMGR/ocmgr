import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBillingWriter, readPlan } from '../src/billing.js';
import {
  readBillingFamily,
  readBillingWorkspace,
  readWorkspaceFacts,
} from '../src/billing-family.js';
import { recordedRole } from '../src/plan-recovery.js';
import { readUsageLimit } from '../src/usage.js';
import {
  databaseUrl,
  freshDatabase,
  seedBillingChild,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('billing families', () => {
  let t: TestDatabase;
  let parent: string, child: string, other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspace(t.system, 'parent', 'Parent');
    child = await seedBillingChild(t, parent, 'Child');
    other = await seedWorkspace(t.system, 'unrelated', 'Unrelated');
  });
  afterAll(async () => {
    await t?.close();
  });
  it('mirrors every plan column atomically, without copying Polar identities', async () => {
    const writer = createBillingWriter(t.pool, { mode: 'polar' });
    const patch = {
      status: 'active' as const,
      tier: 'pro' as const,
      includedEvents: 300,
      endsAt: new Date('2099-01-01Z'),
      syncedAt: new Date('2026-12-04Z'),
      customerId: 'cus_root',
      subscriptionId: 'sub_root',
    };
    expect(
      await writer.applyPolarEvent({
        workspaceId: parent,
        eventId: 'family-plan',
        type: 'subscription.updated',
        patch,
      }),
    ).toEqual({ applied: true });
    expect(await t.db.tenant(child, readPlan)).toEqual({
      status: patch.status,
      tier: patch.tier,
      includedEvents: patch.includedEvents,
      endsAt: patch.endsAt,
      customerId: null,
      subscriptionId: null,
    });
    expect(
      (
        await t.superuser.query(
          'select plan_synced_at from workspace_settings where workspace_id=$1',
          [child],
        )
      ).rows[0].plan_synced_at,
    ).toEqual(patch.syncedAt);
    await writer.writePlan(parent, { status: 'canceled', syncedAt: new Date('2026-12-03Z') });
    expect((await t.db.tenant(child, readPlan)).status).toBe('active');
    expect((await t.db.tenant(other, readPlan)).status).toBe('none');
  });
  it('ignores and logs child external ids before writing a ledger or plan', async () => {
    const log = vi.fn();
    const writer = createBillingWriter(t.pool, { mode: 'polar', log });
    const before = await t.db.tenant(child, readPlan);
    expect(await writer.writePlan(child, { status: 'canceled', customerId: 'bad' })).toBe(false);
    expect(
      await writer.applyPolarEvent({
        workspaceId: child,
        eventId: 'child-bad',
        type: 'customer.updated',
        patch: { customerId: 'bad' },
      }),
    ).toEqual({ applied: false, ignoredChild: true });
    expect(await t.db.tenant(child, readPlan)).toEqual(before);
    expect(
      (await t.superuser.query('select * from polar_events where workspace_id=$1', [child])).rows,
    ).toEqual([]);
    expect(log).toHaveBeenCalledTimes(2);
  });
  it('heals a new child without another webhook and does not mirror with billing off', async () => {
    const late = await seedBillingChild(t, parent, 'Late');
    const off = createBillingWriter(t.pool, { mode: 'off' });
    await off.writePlan(parent, { includedEvents: 400 });
    await off.mirrorFamilies();
    expect((await t.db.tenant(late, readPlan)).status).toBe('none');
    expect((await t.db.tenant(child, readPlan)).includedEvents).toBe(300);
    await createBillingWriter(t.pool, { mode: 'polar' }).mirrorFamilies();
    expect(await t.db.tenant(late, readPlan)).toMatchObject({
      status: 'active',
      includedEvents: 400,
      customerId: null,
      subscriptionId: null,
    });
  });
  it('rolls back the parent and ledger if a child mirror fails', async () => {
    const before = await t.db.tenant(parent, readPlan);
    await t.superuser.query(
      "alter table workspace_settings add constraint fixture_child_plan check (billing_workspace_id is null or plan_status <> 'past_due')",
    );
    try {
      await expect(
        createBillingWriter(t.pool, { mode: 'polar' }).applyPolarEvent({
          workspaceId: parent,
          eventId: 'failed-family-mirror',
          type: 'subscription.updated',
          patch: { status: 'past_due' },
        }),
      ).rejects.toThrow();
      expect(await t.db.tenant(parent, readPlan)).toEqual(before);
      expect(
        (
          await t.superuser.query(
            "select * from polar_events where event_id='failed-family-mirror'",
          )
        ).rows,
      ).toEqual([]);
      expect((await t.db.tenant(child, readPlan)).status).toBe('active');
    } finally {
      await t.superuser.query('alter table workspace_settings drop constraint fixture_child_plan');
    }
  });
  it('returns facts with billing off and counts every workspace only when capped', async () => {
    expect(await t.db.tenant(child, (tx) => readWorkspaceFacts(tx, {}))).toEqual({
      billingWorkspace: { id: parent, name: 'Parent' },
      workspaceLimit: null,
    });
    expect(
      await t.db.tenant(parent, (tx) => readWorkspaceFacts(tx, { OCMGR_MAX_WORKSPACES: '9' })),
    ).toEqual({ billingWorkspace: null, workspaceLimit: { used: 4, max: 9 } });
  });
  it('returns only the caller’s family without changing role or tenant', async () => {
    await t.db.tenant(child, async (tx) => {
      const result = await readBillingFamily(tx);
      expect(result.family.workspaces.map((w) => w.id)).toEqual([
        parent,
        child,
        expect.any(String),
      ]);
      expect(result.family.workspaces.some((w) => w.id === other)).toBe(false);
      expect((await tx.execute<{ id: string }>(sql`select id from workspaces`)).rows).toEqual([
        { id: child },
      ]);
      await expect(readBillingFamily(tx, new Date(Number.NaN))).rejects.toThrow();
      expect(recordedRole(tx)).toBe('ocmgr_app');
      expect(
        (await tx.execute<{ role: string }>(sql`select current_setting('role') as role`)).rows[0]
          ?.role,
      ).toBe('ocmgr_app');
    });
    expect(
      (await t.db.tenant(other, readBillingFamily)).family.workspaces.map((w) => w.id),
    ).toEqual([other]);
    // Scope is the database GUC, never a free workspace-id argument or JS property.
    expect(
      await t.db.tenant(child, async (tx) => {
        Object.assign(tx, { workspaceId: other });
        return readBillingWorkspace(tx);
      }),
    ).toEqual({ id: parent, name: 'Parent' });
  });
  it('keeps a standalone polar cap check to one query, and a family to two', async () => {
    for (const [id, queries] of [
      [other, 1],
      [child, 2],
    ] as const) {
      await t.db.tenant(id, async (tx) => {
        const spy = vi.spyOn(pg.Client.prototype, 'query');
        try {
          await readUsageLimit(tx, 'polar');
          expect(spy).toHaveBeenCalledTimes(queries);
        } finally {
          spy.mockRestore();
        }
      });
    }
  });
  it.each(['0', '-2', 'abc', '1.5'])(
    'keeps settings readable with invalid cap %s',
    async (value) => {
      expect(
        await t.db.tenant(child, (tx) =>
          readWorkspaceFacts(tx, {
            OCMGR_MAX_WORKSPACES: value,
          }),
        ),
      ).toEqual({ billingWorkspace: { id: parent, name: 'Parent' }, workspaceLimit: null });
    },
  );
  it('exposes only fixed owner functions, with no public or auth execution or private view access', async () => {
    const { rows } = await t.superuser.query(`
      select p.proname, p.prosecdef, p.proconfig, p.proowner = c.relowner as owner,
        has_function_privilege('ocmgr_app', p.oid, 'EXECUTE') as app,
        has_function_privilege('ocmgr_auth', p.oid, 'EXECUTE') as auth,
        has_function_privilege('ocmgr_sweeper', p.oid, 'EXECUTE') as sweeper,
        exists(select 1 from aclexplode(p.proacl) a where a.grantee = 0) as public
      from pg_proc p cross join pg_class c
      where p.proname in ('billing_family_members', 'billing_family_usage')
        and c.oid = 'public.workspace_settings'::regclass order by p.proname`);
    expect(rows).toEqual(
      ['billing_family_members', 'billing_family_usage'].map((proname) => ({
        proname,
        prosecdef: true,
        proconfig: ['search_path=pg_catalog'],
        owner: true,
        app: true,
        auth: false,
        sweeper: false,
        public: false,
      })),
    );
    for (const view of ['members', 'usage']) {
      expect(
        (
          await t.superuser.query(
            `select
        has_schema_privilege('ocmgr_app', 'billing_private', 'USAGE') as schema,
        has_table_privilege('ocmgr_app', $1, 'SELECT') as view`,
            [`billing_private.${view}`],
          )
        ).rows,
      ).toEqual([{ schema: false, view: false }]);
    }
    // Even the owner gets no family when there is no calling tenant.
    expect((await t.pool.query('select * from public.billing_family_members()')).rows).toEqual([]);
    await expect(
      t.db.tenant(child, (tx) =>
        tx.execute(sql`
      select * from public.billing_family_members(${other}::uuid)
    `),
      ),
    ).rejects.toMatchObject({ cause: { code: '42883' } });
    await expect(
      t.db.tenant(child, (tx) =>
        tx.execute(sql`
      select * from billing_private.usage
    `),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });
  it('pauses a workspace 30 days after its plan ended, never one with no plan', async () => {
    const lapse = await seedWorkspace(t.system, 'lapse', 'Lapse');
    const lapseChild = await seedBillingChild(t, lapse, 'Lapse child');
    const now = new Date('2026-12-06T12:00:00Z');
    const day = 86_400_000;
    const set = async (status: string, endsAt: Date | null) => {
      for (const id of [lapse, lapseChild])
        await t.superuser.query(
          'update workspace_settings set plan_status = $1, plan_ends_at = $2 where workspace_id = $3',
          [status, endsAt, id],
        );
    };
    const read = (id: string) => t.db.tenant(id, (tx) => readUsageLimit(tx, 'polar', now));
    await set('canceled', new Date(now.getTime() - 29 * day));
    expect(await read(lapse)).toMatchObject({ state: 'open', pausedBy: null });
    await set('canceled', new Date(now.getTime() - 31 * day));
    expect(await read(lapse)).toMatchObject({ state: 'capped', pausedBy: 'plan_lapsed' });
    expect(await read(lapseChild)).toMatchObject({ state: 'capped', pausedBy: 'plan_lapsed' });
    await set('past_due', new Date(now.getTime() - 31 * day));
    expect(await read(lapse)).toMatchObject({ state: 'capped', pausedBy: 'plan_lapsed' });
    await set('active', new Date(now.getTime() + 20 * day));
    expect(await read(lapse)).toMatchObject({ state: 'open', pausedBy: null });
    await set('none', null);
    expect(await read(lapse)).toMatchObject({ state: 'open', pausedBy: null });
    expect(await t.db.tenant(lapse, (tx) => readUsageLimit(tx, 'off', now))).toBeNull();
  });
});
