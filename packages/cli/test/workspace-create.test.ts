import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = join(import.meta.dirname, '../dist/bin.js');
describe.skipIf(databaseUrl() === null)('workspace create terminal parity', () => {
  let t: TestDatabase;
  let parent: string;
  const owner = randomUUID();
  beforeAll(async () => {
    t = await freshDatabase();
    parent = await seedWorkspaceWithOrganisation(t.system, 'CLI parent');
    for (const [id, email, role] of [
      [owner, 'owner@example.test', 'owner'],
      [randomUUID(), 'member@example.test', 'member'],
      [randomUUID(), 'viewer@example.test', 'viewer'],
    ] as const) {
      await t.system.insert(schema.authUser).values({ id, name: role, email });
      await t.system
        .insert(schema.authMember)
        .values({ id: randomUUID(), organizationId: parent, userId: id, role });
    }
  });
  afterAll(async () => {
    await t?.close();
  });
  const cli = (args: string[], cap?: string) => {
    const result = spawnSync(process.execPath, [BIN, 'workspace', 'create', ...args, '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: t.url,
        OCMGR_WORKSPACE: undefined,
        OCMGR_BILLING: 'off',
        OCMGR_MAX_WORKSPACES: cap,
      },
    });
    if (result.status === 0) return { status: 0, body: JSON.parse(result.stdout) };
    return {
      status: result.status,
      body: JSON.parse(result.stderr.trim().split('\n').at(-1) ?? '{}'),
    };
  };
  const members = (id: string) =>
    t.system.select().from(schema.authMember).where(eq(schema.authMember.organizationId, id));
  const count = async () =>
    Number((await t.superuser.query('select count(*) from workspaces')).rows[0].count);

  it('creates a root without a parent or owner, retaining the old flags', async () => {
    const result = cli([
      '--name',
      'CLI root',
      '--slug',
      'explicit-root',
      '--actor',
      'workspace-review',
    ]);
    expect(result.status).toBe(0);
    expect(result.body).toMatchObject({
      name: 'CLI root',
      slug: 'explicit-root',
      billingWorkspaceId: null,
      hint: expect.stringContaining('No owner member was added'),
    });
    expect(await members(result.body.id)).toEqual([]);
    expect(
      await t.db.tenant(result.body.id, (tx) => tx.select().from(schema.auditEvents)),
    ).toContainEqual(
      expect.objectContaining({
        action: 'workspace.created',
        actorType: 'operator',
        actorId: 'workspace-review',
        subjects: { workspaceId: result.body.id },
      }),
    );
  });
  it('adds an existing owner-email to a root without requiring prior ownership', async () => {
    const result = cli(['--name', 'Owned root', '--owner-email', 'member@example.test']);
    expect(result.status).toBe(0);
    expect(result.body.billingWorkspaceId).toBeNull();
    expect(await members(result.body.id)).toMatchObject([{ role: 'owner' }]);
  });
  it('creates from a workspace id with an owner and flattens a child selected by slug', async () => {
    const child = cli([
      '--name',
      'Owned child',
      '--from',
      parent,
      '--owner-email',
      'owner@example.test',
    ]);
    expect(child.status).toBe(0);
    expect(child.body.billingWorkspaceId).toBe(parent);
    expect(await members(child.body.id)).toMatchObject([{ userId: owner, role: 'owner' }]);
    const grandchild = cli([
      '--name',
      'Owned grandchild',
      '--from',
      child.body.slug,
      '--owner-email',
      'owner@example.test',
    ]);
    expect(grandchild.status).toBe(0);
    expect(grandchild.body.billingWorkspaceId).toBe(parent);
  });
  it('allows an operator to use --from without an owner, with an explicit output hint', async () => {
    const result = cli(['--name', 'Operator child', '--from', parent]);
    expect(result.status).toBe(0);
    expect(result.body).toMatchObject({
      billingWorkspaceId: parent,
      hint: expect.stringContaining('No owner member was added'),
    });
    expect(await members(result.body.id)).toEqual([]);
  });
  it.each(['member', 'viewer'])('refuses --from with a %s owner-email', (role) => {
    expect(
      cli(['--name', `${role} denied`, '--from', parent, '--owner-email', `${role}@example.test`]),
    ).toMatchObject({ status: 2, body: { error: { code: 'FORBIDDEN' } } });
  });
  it('reports an unknown owner or source as NOT_FOUND', () => {
    for (const flags of [
      ['--owner-email', 'missing@example.test'],
      ['--from', 'missing-workspace'],
    ])
      expect(cli(['--name', 'Missing', ...flags]).body).toMatchObject({
        error: { code: 'NOT_FOUND' },
      });
  });
  it('runs dry-run checks and rolls back workspace, settings, organisation and membership', async () => {
    const before = await count();
    const result = cli([
      '--name',
      'Preview workspace',
      '--from',
      parent,
      '--owner-email',
      'owner@example.test',
      '--dry-run',
    ]);
    expect(result.status).toBe(0);
    expect(result.body).toMatchObject({ dryRun: true, billingWorkspaceId: parent });
    expect(await count()).toBe(before);
    expect(await members(result.body.id)).toEqual([]);
    expect(
      await t.system
        .select()
        .from(schema.authOrganization)
        .where(eq(schema.authOrganization.id, result.body.id)),
    ).toEqual([]);
    expect(
      (
        await t.superuser.query(
          'select workspace_id from workspace_settings where workspace_id = $1',
          [result.body.id],
        )
      ).rows,
    ).toEqual([]);
    expect(
      cli([
        '--name',
        'Preview denied',
        '--from',
        parent,
        '--owner-email',
        'member@example.test',
        '--dry-run',
      ]).body,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
  it('obeys the instance cap for both roots and children, including previews', async () => {
    const max = (await count()) + 1;
    expect(cli(['--name', 'Final slot'], String(max)).status).toBe(0);
    for (const flags of [[], ['--from', parent], ['--dry-run']]) {
      expect(cli(['--name', 'No slot', ...flags], String(max))).toMatchObject({
        status: 6,
        body: {
          error: {
            code: 'CONFLICT',
            hint: expect.stringContaining(`OCMGR_MAX_WORKSPACES is ${max}`),
          },
        },
      });
    }
  });
});
