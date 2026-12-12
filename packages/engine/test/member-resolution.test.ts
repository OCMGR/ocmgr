import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { MemberNotFoundError } from '../src/errors.js';
import { resolveMemberId, resolveMemberIds } from '../src/member-resolution.js';
import { mergeMembers } from '../src/merge-members.js';
import { getMember } from '../src/query.js';
import { listAudit, splitMemberIdentity, unmergeLink } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('member reference resolution', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => t?.close());

  it('resolves UUID case variants while preserving the caller keys, including merged members', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { activity: 2 });
      const b = await seedIdentity(tx, connection);
      expect(await resolveMemberId(tx, a.memberId.toUpperCase())).toBe(a.memberId);
      await linkPair(tx, a.id, b.id);
      const references = [a.memberId, a.memberId.toUpperCase(), b.memberId.toUpperCase()];
      expect(await resolveMemberIds(tx, references)).toEqual(
        new Map(references.map((reference) => [reference, a.memberId])),
      );
    });
  });

  it.each(['undo', 'split'] as const)(
    'follows the original account after %s, including legacy aliases',
    async (operation) => {
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection, { activity: 2 });
        const b = await seedIdentity(tx, connection);
        const merged = await linkPair(tx, a.id, b.id);
        // Old releases did not capture anchors on automatic links.
        await tx.update(schema.members).set({ anchorIdentityId: null });
        await tx.insert(schema.activityEvents).values(
          Array.from({ length: 5 }, (_, i) => ({
            connectionId: connection,
            identityId: b.id,
            externalId: `later-${i}`,
            type: 'issue',
            occurredAt: new Date(),
            payload: {},
          })),
        );
        if (operation === 'undo') await unmergeLink(tx, merged.linkId, { by: { type: 'user' } });
        else await splitMemberIdentity(tx, b.id, { by: { type: 'user' } });
        expect(
          (await listAudit(tx, { kind: 'splits' })).events.some(
            (event) => event.action === 'member.split',
          ),
        ).toBe(true);
        expect(
          (await listAudit(tx, { kind: 'merges' })).events.every((event) =>
            ['link.added', 'member.merged', 'members.merged'].includes(event.action),
          ),
        ).toBe(true);
        // The other side now has more activity: legacy undo must still keep A's id.
        const [account] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.id, b.id));
        expect(account?.memberId).not.toBe(a.memberId);
        expect(await resolveMemberId(tx, b.memberId)).toBe(account?.memberId);
        expect(await resolveMemberId(tx, a.memberId)).toBe(a.memberId);
        // get_member, GET /v1/members/:id and the web profile use this projection.
        expect((await getMember(tx, b.memberId)).memberId).toBe(account?.memberId);
      });
    },
  );

  it('keeps a legacy redirect until split history makes its original person ambiguous', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const [alias] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: person.memberId })
        .returning();
      if (!alias) throw new Error('missing alias');
      expect(await resolveMemberId(tx, alias.id)).toBe(person.memberId);
      await tx.insert(schema.auditEvents).values({
        action: 'member.split',
        actorType: 'system',
        subjects: { from: person.memberId, to: [] },
      });
      await expect(resolveMemberId(tx, alias.id)).rejects.toThrow('This member was split');
    });
  });

  it('still identifies a missing member using the original caller reference', async () => {
    const missing = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    await expect(t.db.tenant(ws, (tx) => resolveMemberId(tx, missing))).rejects.toEqual(
      new MemberNotFoundError(missing),
    );
  });

  it('resolves historical references through more than 32 valid merges', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      // Repeated webinar registrations retain each historical member reference.
      const connection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:zoom' } })
        .where(eq(schema.connections.id, connection));
      const accounts = [];
      for (let i = 0; i < 34; i++) {
        const account = await seedIdentity(tx, connection, {
          memberCreatedAt: new Date(Date.UTC(2020, 0, 34 - i)),
        });
        accounts.push(account);
      }
      const first = accounts[0];
      const middle = accounts[17];
      if (!first || !middle) throw new Error('missing historical merge fixture');
      let survivor = first.memberId;
      for (const account of accounts.slice(1)) {
        const merged = await mergeMembers(tx, {
          memberId: survivor,
          otherMemberId: account.memberId,
          reason: 'historical reference regression',
        });
        expect(merged.memberId).toBe(account.memberId);
        survivor = account.memberId;
      }
      expect(await resolveMemberId(tx, first.memberId)).toBe(survivor);
      const references = [
        survivor,
        middle.memberId.toUpperCase(),
        ...accounts.map(({ memberId }) => memberId),
      ];
      expect(await resolveMemberIds(tx, references)).toEqual(
        new Map(references.map((id) => [id, survivor])),
      );
    });
  });

  it('refuses a genuine cycle while allowing distinct references to share a tail', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { activity: 2 });
      const b = await seedIdentity(tx, connection);
      const c = await seedIdentity(tx, connection);
      await linkPair(tx, a.id, b.id);
      await linkPair(tx, a.id, c.id);
      expect(await resolveMemberIds(tx, [b.memberId, c.memberId, a.memberId])).toEqual(
        new Map([a, b, c].map(({ memberId }) => [memberId, a.memberId])),
      );
      // Corrupt historical state is not a valid mutation, but the reference
      // reader must still terminate when a longer cycle defeats the self-FK guard.
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: b.memberId })
        .where(eq(schema.members.id, a.memberId));
      await expect(resolveMemberId(tx, c.memberId.toUpperCase())).rejects.toThrow();
    });
  });
});
