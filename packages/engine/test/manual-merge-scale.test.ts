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
} from '../../db/test/harness.js';
import { mergeMembers } from '../src/merge-members.js';

describe.skipIf(databaseUrl() === null)('manual merges of large registration histories', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('honors and explicitly overrides a negative assertion beyond the scalar bind limit', async () => {
    const ws = await seedWorkspace(t.system);
    const groupId = randomUUID();
    const { registrationMember, otherMember } = await t.db.tenant(ws, async (tx) => {
      const registrationConnection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:zoom' } })
        .where(eq(schema.connections.id, registrationConnection));
      const registration = await seedIdentity(tx, registrationConnection, {
        externalId: 'root',
        id: '00000000-0000-4000-8000-000000000001',
      });
      const extra = await tx.execute<{ id: string }>(sql`
        insert into identities(id, workspace_id, connection_id, member_id, source_kind, external_id)
        select ('f0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ${ws}::uuid, ${registrationConnection}::uuid, ${registration.memberId}::uuid, 'generic', 'registration-' || n
        from generate_series(1,33000) n returning id`);
      // Existing per-registration merges form one connected member, not a
      // collection of disconnected identity rows.
      await tx.execute(sql`
        insert into links(workspace_id, a_identity_id, b_identity_id, method, confidence, created_by_type)
        select ${ws}::uuid, least(${registration.id}::uuid, i.id), greatest(${registration.id}::uuid, i.id),
          'deterministic:registration_email', 1, 'system'
        from identities i where i.member_id = ${registration.memberId}::uuid and i.id <> ${registration.id}::uuid`);
      const otherConnection = await seedConnection(tx, 'slack');
      const other = await seedIdentity(tx, otherConnection, {
        externalId: 'other',
        id: '80000000-0000-4000-8000-000000000001',
      });
      const last = extra.rows.at(-1);
      if (!last) throw new Error('missing registration fixture');
      const [a, b] = [last.id, other.id].sort() as [string, string];
      const third = await seedIdentity(tx, otherConnection, { externalId: 'unrelated' });
      const unrelated = [registration.id, third.id].sort() as [string, string];
      await tx.insert(schema.negativeAssertions).values([
        { aIdentityId: a, bIdentityId: b, groupId, authorType: 'user', reason: 'different people' },
        // The other canonical orientation, plus an assertion sharing the
        // group but involving a third member: overriding must leave it alone.
        {
          aIdentityId: registration.id,
          bIdentityId: other.id,
          groupId,
          authorType: 'user',
          reason: 'different people',
        },
        {
          aIdentityId: unrelated[0],
          bIdentityId: unrelated[1],
          groupId,
          authorType: 'user',
          reason: 'unrelated person',
        },
      ]);
      return { registrationMember: registration.memberId, otherMember: other.memberId };
    });
    const input = {
      memberId: registrationMember,
      otherMemberId: otherMember,
      reason: 'reviewed registration history',
    };
    // A database error here hides the standing assertion from the operator.
    await expect(t.db.tenant(ws, (tx) => mergeMembers(tx, input))).rejects.toMatchObject({
      name: 'MergeMembersConflictError',
      details: { negativeGroupIds: [groupId] },
    });
    const conflictState = await t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx.execute<{ holders: number; active: number }>(sql`
        select (select count(distinct member_id)::int from identities) as holders,
          (select count(*)::int from negative_assertions where revoked_at is null) as active`)
        ).rows[0],
    );
    expect(conflictState).toEqual({ holders: 3, active: 3 });
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { ...input, overrideAssertion: true }),
    );
    expect(merged.assertionsRevoked).toBe(2);
    expect(merged.alreadyMerged).toBe(false);
    const after = await t.db.tenant(ws, async (tx) => ({
      holders: (
        await tx.execute<{ n: number }>(
          sql`select count(distinct member_id)::int as n from identities`,
        )
      ).rows[0]?.n,
      mergedIdentities: (
        await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from identities where member_id = ${merged.memberId}::uuid`,
        )
      ).rows[0]?.n,
      active: (
        await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from negative_assertions where revoked_at is null`,
        )
      ).rows[0]?.n,
    }));
    expect(after).toEqual({ holders: 2, mergedIdentities: 33_002, active: 1 });
  });
});
