/**
 * `merge_members` with `dry_run`: what the real call would do,
 * or why it would be refused, before anybody presses Merge — and nothing
 * written either way. The web's "Merge with…" asks this when the dialog opens,
 * so a standing "not the same" (who, when, why) is on screen before the
 * override is.
 */
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  type SeededIdentity,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { MergeMembersConflictError, mergeMembers, redactMember } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('merge_members dry run (F-members-19)', () => {
  let t: TestDatabase;
  let ws: string;
  let connection: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      connection = await seedConnection(tx, 'slack');
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  const seed = (n = 1): Promise<SeededIdentity[]> =>
    t.db.tenant(ws, async (tx) => {
      const out: SeededIdentity[] = [];
      for (let i = 0; i < n; i++) out.push(await seedIdentity(tx, connection));
      return out;
    });

  /** Everything a merge, a revocation or an anchor could touch. */
  const snapshot = () =>
    t.db.tenant(ws, async (tx) => {
      const rows = await tx.execute<Record<string, string | number>>(sql`
        select
          (select count(*)::int from links) as links,
          (select count(*)::int from audit_events) as audits,
          (select count(*)::int from outbound_events) as events,
          (select count(*)::int from negative_assertions where revoked_at is null) as standing,
          (select md5(coalesce(string_agg(id::text || ':' || member_id::text, ',' order by id), ''))
             from identities) as holders,
          (select md5(coalesce(string_agg(id::text || ':' || status || ':' ||
             coalesce(merged_into::text, '') || ':' || coalesce(anchor_identity_id::text, ''),
             ',' order by id), '')) from members) as members
      `);
      return rows.rows[0];
    });

  const assertApart = (a: SeededIdentity, b: SeededIdentity, reason: string | null, at: Date) =>
    t.db.tenant(ws, async (tx) => {
      const [x, y] = [a.id, b.id].sort();
      const groupId = crypto.randomUUID();
      await tx.insert(schema.negativeAssertions).values({
        aIdentityId: x as string,
        bIdentityId: y as string,
        authorType: 'user',
        authorId: 'grace@example.com',
        groupId,
        reason,
        createdAt: at,
      });
      return groupId;
    });

  it('reports a standing "not the same" with who, when and why, and writes nothing', async () => {
    const [a, b] = (await seed(2)) as [SeededIdentity, SeededIdentity];
    const older = await assertApart(a, b, null, new Date('2026-10-01T10:00:00Z'));
    const before = await snapshot();
    const result = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'they are one',
        dryRun: true,
        actor: userActor,
      }),
    );
    expect(result).toMatchObject({
      dryRun: true,
      alreadyMerged: false,
      auditIds: [],
      merged: [a.memberId, b.memberId],
      preview: {
        wouldMerge: false,
        refusal: { reason: 'not_same' },
        notSame: [
          {
            groupId: older,
            byType: 'user',
            byId: 'grace@example.com',
            at: '2026-10-01T10:00:00.000Z',
          },
        ],
        accounts: { before: [1, 1], after: 2, matcherCap: 8 },
      },
    });
    expect(result.preview?.refusal?.message).toMatch(/said on 1 Oct 2026 .*not the same person/);
    expect(result.preview?.refusal?.hint).toMatch(/override_assertion/);
    expect(result.linkId).toBeUndefined();
    expect(await snapshot(), 'nothing written').toEqual(before);

    // The real call must enforce the same refusal.
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId, actor: userActor }),
      ),
    ).rejects.toBeInstanceOf(MergeMembersConflictError);
  });

  it('with override_assertion, says the merge would go ahead and what it would revoke, writing nothing', async () => {
    const [a, b] = (await seed(2)) as [SeededIdentity, SeededIdentity];
    await assertApart(a, b, 'Two different Adas', new Date('2026-11-01T09:00:00Z'));
    const before = await snapshot();
    const result = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        overrideAssertion: true,
        dryRun: true,
        actor: userActor,
      }),
    );
    expect(result).toMatchObject({
      dryRun: true,
      assertionsRevoked: 1,
      preview: { wouldMerge: true, notSame: [{ reason: 'Two different Adas' }] },
    });
    expect(result.preview?.refusal).toBeUndefined();
    expect([a.memberId, b.memberId]).toContain(result.memberId);
    expect(await snapshot(), 'nothing revoked, nothing linked').toEqual(before);
  });

  it('says a clean pair would merge, names the survivor the real call keeps, and writes nothing', async () => {
    const [a, b] = (await seed(2)) as [SeededIdentity, SeededIdentity];
    const before = await snapshot();
    const preview = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        dryRun: true,
        actor: userActor,
      }),
    );
    expect(preview.preview).toEqual({
      wouldMerge: true,
      notSame: [],
      accounts: { before: [1, 1], after: 2, matcherCap: 8 },
    });
    expect(await snapshot()).toEqual(before);
    const real = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId, actor: userActor }),
    );
    expect(real.memberId).toBe(preview.memberId);
    expect(real.preview).toBeUndefined();

    // Already one member: the real call would write nothing and pin nothing.
    const again = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        dryRun: true,
        actor: userActor,
      }),
    );
    expect(again).toMatchObject({ alreadyMerged: true, preview: { wouldMerge: false } });
    expect(again.preview?.refusal).toBeUndefined();
  });

  it('reports the matcher cap without refusing: explicit merges are not capped', async () => {
    const people = await seed(9);
    const first = people[0] as SeededIdentity;
    await t.db.tenant(ws, async (tx) => {
      for (const p of people.slice(1, 5))
        await mergeMembers(tx, {
          memberId: first.memberId,
          otherMemberId: p.memberId,
          actor: userActor,
        });
      for (const p of people.slice(6))
        await mergeMembers(tx, {
          memberId: (people[5] as SeededIdentity).memberId,
          otherMemberId: p.memberId,
          actor: userActor,
        });
    });
    const before = await snapshot();
    const result = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: first.memberId,
        otherMemberId: (people[5] as SeededIdentity).memberId,
        dryRun: true,
        actor: userActor,
      }),
    );
    expect(result.preview).toMatchObject({
      wouldMerge: true,
      accounts: { before: [5, 4], after: 9, matcherCap: 8 },
    });
    expect(result.preview?.refusal).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });

  it('reports an erased member as the refusal, and writes nothing', async () => {
    const [a, b] = (await seed(2)) as [SeededIdentity, SeededIdentity];
    await redactMember(t.db, ws, { memberId: b.memberId, reason: 'erasure request' });
    const before = await snapshot();
    const result = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        dryRun: true,
        actor: userActor,
      }),
    );
    expect(result).toMatchObject({
      dryRun: true,
      preview: { wouldMerge: false, refusal: { reason: 'erased' } },
    });
    expect(result.preview?.refusal?.message).toMatch(/erased/);
    expect(await snapshot()).toEqual(before);
  });

  it('reports an active member with no accounts as a refusal and writes nothing', async () => {
    const [a] = (await seed(1)) as [SeededIdentity];
    const empty = await t.db.tenant(ws, async (tx) => {
      const [member] = await tx
        .insert(schema.members)
        .values({})
        .returning({ id: schema.members.id });
      if (!member) throw new Error('Missing fixture member');
      return member.id;
    });
    const input = { memberId: a.memberId, otherMemberId: empty, actor: userActor };
    const before = await snapshot();
    expect(
      await t.db.tenant(ws, (tx) => mergeMembers(tx, { ...input, dryRun: true })),
    ).toMatchObject({
      merged: [a.memberId, empty],
      preview: { wouldMerge: false, refusal: { reason: 'no_accounts' } },
    });
    await expect(t.db.tenant(ws, (tx) => mergeMembers(tx, input))).rejects.toThrow(/no accounts/);
    expect(await snapshot()).toEqual(before);
  });

  it('keeps NOT_FOUND and the same-member mistake as errors, not refusals', async () => {
    const [a] = (await seed(1)) as [SeededIdentity];
    const before = await snapshot();
    for (const dryRun of [false, true]) {
      await expect(
        t.db.tenant(ws, (tx) =>
          mergeMembers(tx, {
            memberId: a.memberId,
            otherMemberId: a.memberId.toUpperCase(),
            dryRun,
            actor: userActor,
          }),
        ),
      ).rejects.toThrow(/same member/);
    }
    expect(await snapshot()).toEqual(before);
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: a.memberId,
          otherMemberId: a.memberId,
          dryRun: true,
          actor: userActor,
        }),
      ),
    ).rejects.toThrow(/same member/);
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: a.memberId,
          otherMemberId: crypto.randomUUID(),
          dryRun: true,
          actor: userActor,
        }),
      ),
    ).rejects.toThrow();
  });
});
