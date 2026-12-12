import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { splitMemberIdentity } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('splitting large registration histories', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('records never-again assertions for every former registration without splitting the others', async () => {
    const ws = await seedWorkspace(t.system);
    const wrongId = randomUUID();
    const memberId = await t.db.tenant(ws, async (tx) => {
      const registrationConnection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:zoom' } })
        .where(eq(schema.connections.id, registrationConnection));
      const root = await seedIdentity(tx, registrationConnection, { externalId: 'root' });
      await tx.execute(sql`
        insert into identities(workspace_id, connection_id, member_id, source_kind, external_id)
        select ${ws}::uuid, ${registrationConnection}::uuid, ${root.memberId}::uuid,
          'generic', 'registration-' || n from generate_series(1,10000) n`);
      const slack = await seedConnection(tx, 'slack');
      await tx.insert(schema.identities).values({
        id: wrongId,
        connectionId: slack,
        memberId: root.memberId,
        sourceKind: 'slack',
        externalId: 'wrong-person',
      });
      await tx.execute(sql`
        insert into links(workspace_id, a_identity_id, b_identity_id, method, confidence, created_by_type)
        select ${ws}::uuid, least(${root.id}::uuid, i.id), greatest(${root.id}::uuid, i.id),
          'deterministic:registration_email', 1, 'system'
        from identities i where i.member_id = ${root.memberId}::uuid and i.id <> ${root.id}::uuid`);
      return root.memberId;
    });
    const result = await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, wrongId, {
        by: userActor,
        reason: 'Wrong person attached to the registration history',
        neverAgain: true,
        expectMemberId: memberId,
      }),
    );
    expect(result.linksRemoved).toBe(1);
    expect(result.negativeGroupId).toBeTypeOf('string');
    const after = await t.db.tenant(ws, async (tx) => ({
      isolated: (
        await tx.execute<{ n: number }>(sql`
        select count(*)::int n from identities where member_id = ${result.toMemberId}::uuid`)
      ).rows[0]?.n,
      siblings: (
        await tx.execute<{ n: number }>(sql`
        select max(n)::int n from (select count(*) n from identities group by member_id) members`)
      ).rows[0]?.n,
      activeLinks: (
        await tx.execute<{ n: number }>(sql`
        select count(*)::int n from links where removed_at is null`)
      ).rows[0]?.n,
      assertions: (
        await tx.execute<{ n: number; correct: boolean }>(sql`
        select count(*)::int n,
          bool_and((a_identity_id = ${wrongId}::uuid or b_identity_id = ${wrongId}::uuid)
            and group_id = ${result.negativeGroupId}::uuid and revoked_at is null
            and author_id = ${userActor.id} and reason = 'Wrong person attached to the registration history') correct
        from negative_assertions`)
      ).rows[0],
    }));
    expect(after).toEqual({
      isolated: 1,
      siblings: 10001,
      activeLinks: 10000,
      assertions: { n: 10001, correct: true },
    });
  });
});
