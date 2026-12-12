import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import {
  create_segment,
  list_segments,
  segment_status,
  update_segment,
} from '../src/tools/segments.js';

describe.skipIf(databaseUrl() === null)('segment creator attribution', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  const userId = randomUUID();
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    await t.superuser.query('insert into auth_user(id,name,email) values ($1,$2,$3)', [
      userId,
      'Ada Lovelace',
      'ada@example.test',
    ]);
    await t.superuser.query(
      'insert into auth_organization(id,name,slug,created_at) values ($1::uuid,$2,$1::text,now())',
      [ws, 'Owner tests'],
    );
    await t.superuser.query(
      'insert into auth_member(id,organization_id,user_id,role) values ($1,$2,$3,$4)',
      [randomUUID(), ws, userId, 'member'],
    );
  });
  afterAll(async () => {
    await t?.close();
  });

  const context = (
    actor: NonNullable<Parameters<typeof directContext>[0]['actor']>,
    workspaceId = ws,
  ) => directContext({ db: t.db, workspaceId, writeEnabled: true, actor });

  it('captures the calling user, preserves ownership across retries/edits, and resolves names without emails', async () => {
    const ctx = context({ type: 'user', id: userId, clientId: 'oauth:test-client' });
    const created = await create_segment.handler(ctx, { name: 'User audience' });
    const owner = { kind: 'user', id: userId, name: 'Ada Lovelace' };
    expect(created.owner).toEqual(owner);
    const changed = context({ type: 'system', id: 'worker' });
    expect((await create_segment.handler(changed, { name: created.name })).owner).toEqual(owner);
    expect(
      (await update_segment.handler(changed, { segment: created.id, description: 'Edited' })).owner,
    ).toEqual(owner);
    expect((await segment_status.handler(ctx, { segment: created.id })).owner).toEqual(owner);
    const listed = await list_segments.handler(ctx, { query: 'User audience' });
    expect(list_segments.output.parse(listed).segments[0]?.owner).toEqual(owner);
    await t.superuser.query('update auth_user set name=$1 where id=$2', [
      'Ada <ada@example.test>',
      userId,
    ]);
    expect((await segment_status.handler(ctx, { segment: created.id })).owner?.name).toBe('User');
    await t.superuser.query('update auth_user set name=$1 where id=$2', ['Ada Lovelace', userId]);
    await t.superuser.query('delete from auth_member where user_id=$1', [userId]);
    expect((await segment_status.handler(ctx, { segment: created.id })).owner).toEqual({
      ...owner,
      name: 'User',
    });
  });

  it('returns tenant key labels, safe fallbacks, agent and system actors, and null for an unknown creator', async () => {
    const keyId = randomUUID();
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.apiKeys).values({
        id: keyId,
        name: 'Automation',
        prefix: 'test',
        secretHash: 'test-owner-key',
        createdByType: 'system',
      }),
    );
    const cases = [
      {
        actor: { type: 'api' as const, id: keyId },
        owner: { kind: 'api_key', id: keyId, name: 'Automation' },
      },
      {
        actor: { type: 'api' as const, id: 'mcp' },
        owner: { kind: 'agent', id: 'mcp', name: 'Agent' },
      },
      {
        actor: { type: 'system' as const, id: 'worker' },
        owner: { kind: 'system', id: 'worker', name: 'System' },
      },
      {
        actor: { type: 'import' as const, id: 'import-1' },
        owner: { kind: 'system', id: 'import-1', name: 'Import' },
      },
      { actor: { type: 'user' as const }, owner: { kind: 'system', id: 'cli', name: 'Terminal' } },
    ];
    for (const { actor, owner } of cases) {
      const ctx = context(actor);
      const created = await create_segment.handler(ctx, { name: `Actor ${owner.id}` });
      expect(created.owner).toEqual(owner);
      expect((await segment_status.handler(ctx, { segment: created.id })).owner).toEqual(owner);
    }
    await t.superuser.query('update api_keys set name=$1 where id=$2', [
      'private@example.test',
      keyId,
    ]);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update api_keys set revoked_at = now() where id = ${keyId}::uuid`);
      await tx.insert(schema.segments).values({ name: 'Unknown creator' });
    });
    const listed = await list_segments.handler(context({ type: 'system' }), {});
    expect(listed.segments.find((s) => s.name === `Actor ${keyId}`)?.owner?.name).toBe('API key');
    expect(listed.segments.find((s) => s.name === 'Unknown creator')?.owner).toBeNull();
    expect(JSON.stringify(listed)).not.toContain('private@example.test');
  });

  it('cannot resolve another tenant’s creator or read auth tables directly', async () => {
    const ctx = context({ type: 'user', id: userId });
    const created = await create_segment.handler(ctx, { name: 'Tenant boundary' });
    expect((await list_segments.handler(context({ type: 'system' }, other), {})).segments).toEqual(
      [],
    );
    await expect(
      segment_status.handler(context({ type: 'system' }, other), { segment: created.id }),
    ).rejects.toThrow();
    const names = await t.db.tenant(other, (tx) =>
      tx.execute(sql`select * from segment_owner_names(array[${created.id}::uuid])`),
    );
    expect(names.rows).toEqual([]);
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql`select name from auth_user`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });
});
