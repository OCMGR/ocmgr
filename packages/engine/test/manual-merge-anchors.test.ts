import { link, rebuildMemberCache, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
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
import { explainMember, mergeMembers, unmergeLink } from '../src/index.js';
import { memberAnchor } from '../src/member-anchor.js';
import { legacySplitAnchor } from './legacy-split.js';

describe.skipIf(databaseUrl() === null)('manual merge anchors', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['manual', 'legacy'])(
    'links Cy to the named Bob alias after a %s merge, preserving named ids',
    async (firstMethod) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const ada = await seedIdentity(tx, connection, {
          activity: 3,
          id:
            firstMethod === 'manual'
              ? '00000000-0000-4000-8000-000000000001'
              : '00000000-0000-4000-8000-000000000011',
        });
        const bob = await seedIdentity(tx, connection, {
          id:
            firstMethod === 'manual'
              ? '00000000-0000-4000-8000-000000000002'
              : '00000000-0000-4000-8000-000000000012',
        });
        const cy = await seedIdentity(tx, connection, {
          id:
            firstMethod === 'manual'
              ? '00000000-0000-4000-8000-000000000003'
              : '00000000-0000-4000-8000-000000000013',
        });
        const first =
          firstMethod === 'manual'
            ? await mergeMembers(tx, {
                memberId: ada.memberId,
                otherMemberId: bob.memberId,
                reason: 'Ada and Bob',
                actor: userActor,
              })
            : await link(tx, ada.id, bob.id, {
                method: 'manual',
                confidence: 1,
                createdBy: userActor,
                pinned: true,
              });
        expect(first.linkId).toBeDefined();
        expect(
          (await tx.select().from(schema.identities).where(eq(schema.identities.id, bob.id)))[0]
            ?.memberId,
        ).toBe(ada.memberId);
        const second = await mergeMembers(tx, {
          memberId: cy.memberId,
          otherMemberId: bob.memberId,
          reason: 'Cy and Bob',
          actor: userActor,
        });
        const [edge] = await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, second.linkId as string));
        expect([edge?.aIdentityId, edge?.bIdentityId].sort()).toEqual([bob.id, cy.id].sort());
        expect(edge?.evidence).toMatchObject({ members: [cy.memberId, bob.memberId] });
        const explanation = await explainMember(tx, ada.memberId);
        expect(explanation.links.find((l) => l.linkId === second.linkId)).toMatchObject({
          members: [cy.memberId, bob.memberId],
        });
      });
    },
  );
  it('refuses a missing representative instead of silently choosing another account', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const ada = await seedIdentity(tx, connection);
      const bob = await seedIdentity(tx, connection);
      await tx
        .update(schema.members)
        .set({
          anchorIdentityId: '00000000-0000-4000-8000-000000000099',
        })
        .where(eq(schema.members.id, bob.memberId));
      await expect(
        mergeMembers(tx, {
          memberId: ada.memberId,
          otherMemberId: bob.memberId,
          reason: 'operator choice',
        }),
      ).rejects.toThrow('a member anchor has no account');
      expect(await tx.select().from(schema.links)).toEqual([]);
    });
  });

  it.each(['valid', 'missing', 'wrong-endpoints', 'conflicting'])(
    'validates %s retained evidence for a reconstructed alias with several accounts',
    async (evidenceKind) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        const ada = await seedIdentity(tx, c, { activity: 3 });
        const bob = await seedIdentity(tx, c);
        const second = await seedIdentity(tx, c);
        await tx
          .update(schema.identities)
          .set({ memberId: bob.memberId })
          .where(eq(schema.identities.id, second.id));
        // As with an hourly overlay: links exist, merge audits do not.
        const edge = async (a: string, b: string, representative: string) => {
          const [left, right] = [a, b].sort();
          await tx.insert(schema.links).values({
            aIdentityId: left as string,
            bIdentityId: right as string,
            method: 'manual',
            confidence: 1,
            createdByType: 'user',
            evidence:
              evidenceKind === 'missing'
                ? {}
                : {
                    members: [ada.memberId, bob.memberId],
                    representatives: [ada.id, representative],
                  },
          });
        };
        await edge(ada.id, bob.id, evidenceKind === 'wrong-endpoints' ? second.id : bob.id);
        await edge(bob.id, second.id, bob.id);
        if (evidenceKind === 'conflicting') await edge(ada.id, second.id, second.id);
        await rebuildMemberCache(tx, ws, { apply: true });
        if (evidenceKind === 'valid') {
          expect(await memberAnchor(tx, bob.memberId)).toBe(bob.id);
        } else {
          await expect(memberAnchor(tx, bob.memberId)).rejects.toThrow(
            'no recoverable account to link',
          );
        }
      });
    },
  );

  it.each(['active', 'alias'])(
    'an %s member id selects the correct accounts after an activity-driven id swap',
    async (status) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const ada = await seedIdentity(tx, connection, { activity: 3 });
        const bob = await seedIdentity(tx, connection, { activity: 2 });
        const cy = await seedIdentity(tx, connection, { activity: 2 });
        const dan = await seedIdentity(tx, connection);
        const first = await mergeMembers(tx, {
          memberId: ada.memberId,
          otherMemberId: bob.memberId,
          reason: 'Ada–Bob',
        });
        await mergeMembers(tx, {
          memberId: cy.memberId,
          otherMemberId: bob.memberId,
          reason: 'Cy–Bob',
        });
        // A legacy activity-driven split remains recoverable after upgrading.
        await legacySplitAnchor(tx, first.linkId as string);
        await unmergeLink(tx, first.linkId as string, {
          by: userActor,
          allowPinned: true,
          reason: 'Ada is separate',
        });
        const accounts = await tx.select().from(schema.identities);
        const adaNow = accounts.find((i) => i.id === ada.id)?.memberId;
        expect(adaNow).not.toBe(ada.memberId);
        expect(accounts.find((i) => i.id === bob.id)?.memberId).toBe(ada.memberId);
        if (status === 'alias') {
          // The matcher writes through link(), without asking memberAnchor to
          // refresh the active id before it becomes a merged-away alias.
          const target = await seedIdentity(tx, connection, { activity: 20 });
          await link(tx, bob.id, target.id, {
            method: 'deterministic:verified_email',
            confidence: 1,
            createdBy: { type: 'system' },
          });
        }
        const next = await mergeMembers(tx, {
          memberId: ada.memberId,
          otherMemberId: dan.memberId,
          reason: 'The current Bob–Cy member is Dan',
        });
        const [edge] = await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, next.linkId as string));
        const endpoints = [edge?.aIdentityId, edge?.bIdentityId];
        expect(endpoints).toContain(dan.id);
        expect(endpoints.some((id) => id === bob.id || id === cy.id)).toBe(true);
        expect(endpoints).not.toContain(ada.id);
        expect(
          (await tx.select().from(schema.identities).where(eq(schema.identities.id, ada.id)))[0]
            ?.memberId,
        ).toBe(adaNow);
      });
    },
  );
});
