import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordedRole } from '../src/plan-recovery.js';
import { readFamilyUsage, readWorkspaceFacts } from '../src/workspace-family.js';
import {
  databaseUrl,
  freshDatabase,
  seedChildWorkspace,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('workspace families', () => {
  let t: TestDatabase;
  let parent: string, child: string, other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspace(t.system, 'parent', 'Parent');
    child = await seedChildWorkspace(t, parent, 'Child');
    other = await seedWorkspace(t.system, 'unrelated', 'Unrelated');
  });
  afterAll(async () => {
    await t?.close();
  });
  it('counts every workspace only when the instance limits them', async () => {
    expect(await t.db.tenant(child, (tx) => readWorkspaceFacts(tx, {}))).toEqual({
      workspaceLimit: null,
    });
    expect(
      await t.db.tenant(parent, (tx) => readWorkspaceFacts(tx, { OCMGR_MAX_WORKSPACES: '9' })),
    ).toEqual({ workspaceLimit: { used: 3, max: 9 } });
  });
  it('returns only the caller’s family without changing role or tenant', async () => {
    await t.db.tenant(child, async (tx) => {
      const result = await readFamilyUsage(tx);
      expect(result.workspaces.map((w) => w.id)).toEqual([parent, child]);
      expect(result.workspaces.some((w) => w.id === other)).toBe(false);
      expect((await tx.execute<{ id: string }>(sql`select id from workspaces`)).rows).toEqual([
        { id: child },
      ]);
      await expect(readFamilyUsage(tx, new Date(Number.NaN))).rejects.toThrow();
      expect(recordedRole(tx)).toBe('ocmgr_app');
      expect(
        (await tx.execute<{ role: string }>(sql`select current_setting('role') as role`)).rows[0]
          ?.role,
      ).toBe('ocmgr_app');
    });
    expect((await t.db.tenant(other, readFamilyUsage)).workspaces.map((w) => w.id)).toEqual([
      other,
    ]);
    // Scope is the database GUC, never a free workspace-id argument or JS property.
    expect(
      await t.db.tenant(child, async (tx) => {
        Object.assign(tx, { workspaceId: other });
        return (await readFamilyUsage(tx)).workspaces.map((w) => w.id);
      }),
    ).toEqual([parent, child]);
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
      ).toEqual({ workspaceLimit: null });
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
});
