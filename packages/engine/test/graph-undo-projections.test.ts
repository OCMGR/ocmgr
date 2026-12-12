import { randomUUID } from 'node:crypto';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  aliasOrganisation,
  bulkUnmerge,
  createSegment,
  mergeMembers,
  recomputeProfiles,
  splitMemberIdentity,
  undoGroup,
  unmergeLink,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('graph undo derived state', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function seed(tx: TenantTx, branches = 1, centreActivity = 3) {
    const connectionId = await seedConnection(tx);
    const runId = await seedIngestRun(tx, connectionId);
    const centre = await seedIdentity(tx, connectionId, { activity: centreActivity });
    const others = [];
    const links = [];
    for (let n = 0; n < branches; n++) {
      const other = await seedIdentity(tx, connectionId, { activity: 1 });
      others.push(other);
      await tx.insert(schema.observations).values({
        identityId: other.id,
        ingestRunId: runId,
        field: 'email',
        value: `person${n}@branch${n}.dev`,
        valueNorm: `person${n}@branch${n}.dev`,
        verified: true,
        observedAt: new Date(),
      });
      links.push((await link(tx, centre.id, other.id, linkMeta())).linkId);
    }
    const [current] = await tx
      .select()
      .from(schema.identities)
      .where(eq(schema.identities.id, centre.id));
    const memberId = current?.memberId as string;
    const segment = await createSegment(tx, {
      name: 'Branch zero',
      definition: { filter: { field: 'contact.email_domain', op: 'is', value: 'branch0.dev' } },
    });
    await recomputeProfiles(tx, [memberId]);
    return { centre, others, links, memberId, connectionId, segmentId: segment.id };
  }

  async function assertProjections(tx: TenantTx, seeded: Awaited<ReturnType<typeof seed>>) {
    const identities = await tx.select().from(schema.identities);
    const profiles = await tx.select().from(schema.memberProfiles);
    const members = [...new Set(identities.map((i) => i.memberId))];
    expect(profiles.filter((p) => members.includes(p.memberId))).toHaveLength(members.length);
    const orgMembers = await tx
      .select({ key: schema.organisations.key, memberId: schema.organisationMembers.memberId })
      .from(schema.organisationMembers)
      .innerJoin(
        schema.organisations,
        eq(schema.organisations.id, schema.organisationMembers.organisationId),
      );
    for (const other of seeded.others) {
      const memberId = identities.find((i) => i.id === other.id)?.memberId;
      const email = `person${seeded.others.indexOf(other)}@branch${seeded.others.indexOf(other)}.dev`;
      expect(profiles.find((p) => p.memberId === memberId)?.attrs.email).toContain(email);
      expect(
        orgMembers.filter((m) => m.key === `domain:branch${seeded.others.indexOf(other)}.dev`),
      ).toEqual([{ key: `domain:branch${seeded.others.indexOf(other)}.dev`, memberId }]);
    }
    const centreMember = identities.find((i) => i.id === seeded.centre.id)?.memberId;
    const firstMember = identities.find((i) => i.id === seeded.others[0]?.id)?.memberId;
    if (centreMember !== firstMember) {
      expect(profiles.find((p) => p.memberId === centreMember)?.attrs.email ?? []).toEqual([]);
    }
    const memberships = await tx
      .select()
      .from(schema.segmentMemberships)
      .where(
        and(
          eq(schema.segmentMemberships.segmentId, seeded.segmentId),
          isNull(schema.segmentMemberships.leftAt),
        ),
      );
    expect(memberships.map((m) => m.memberId)).toEqual([firstMember]);
  }

  it.each([1, 2])(
    'announces all %i split branches when the selected account keeps the original id',
    async (branches) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const seeded = await seed(tx, branches);
        const result = await splitMemberIdentity(tx, seeded.centre.id, { by: userActor });
        expect(result.toMemberId).toBe(seeded.memberId);
        const members = await tx
          .select()
          .from(schema.members)
          .where(eq(schema.members.status, 'active'));
        const events = await tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'member.split'));
        expect(events).toHaveLength(1);
        expect(events[0]?.payload.new_member_ids).toEqual(
          expect.arrayContaining(members.filter((m) => m.id !== seeded.memberId).map((m) => m.id)),
        );
        expect(events[0]?.payload.identity_ids).toEqual(
          seeded.others.map((identity) => identity.id).sort(),
        );
        expect(result.members.sort()).toEqual(members.map((m) => m.id).sort());
        await assertProjections(tx, seeded);
        const before = await tx.select().from(schema.memberProfiles);
        await splitMemberIdentity(tx, seeded.centre.id, { by: userActor });
        expect(await tx.select().from(schema.memberProfiles)).toEqual(before);
        expect(
          await tx
            .select()
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'member.split')),
        ).toHaveLength(1);
      });
    },
  );

  it('announces every branch when the selected articulation account moves to a new id', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const seeded = await seed(tx, 2, 0);
      const result = await splitMemberIdentity(tx, seeded.centre.id, { by: userActor });
      expect(result.toMemberId).not.toBe(seeded.memberId);
      const [event] = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.split'));
      expect(event?.payload.new_member_ids).toHaveLength(2);
      const moved = await tx.select().from(schema.identities);
      expect(event?.payload.identity_ids).toEqual(
        moved
          .filter((identity) => identity.memberId !== seeded.memberId)
          .map((identity) => identity.id)
          .sort(),
      );
      expect(result.members).toHaveLength(3);
      await assertProjections(tx, seeded);
    });
  });

  it('refreshes profiles, organisations and segment membership after undoing one link', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const seeded = await seed(tx);
      const first = await unmergeLink(tx, seeded.links[0] as string, { by: userActor });
      expect(first.removed).toBe(true);
      await assertProjections(tx, seeded);
      const events = await tx.select().from(schema.outboundEvents);
      expect(events.filter((event) => event.topic === 'member.split')).toHaveLength(1);
      expect(events.find((event) => event.topic === 'member.split')?.payload.identity_ids).toEqual([
        seeded.others[0]?.id,
      ]);
      const audit = await tx.select().from(schema.auditEvents);
      const before = await tx.select().from(schema.memberProfiles);
      const again = await unmergeLink(tx, seeded.links[0] as string, { by: userActor });
      expect(again.removed).toBe(false);
      expect(again.auditIds).toEqual([]);
      expect(await tx.select().from(schema.memberProfiles)).toEqual(before);
      expect(await tx.select().from(schema.auditEvents)).toEqual(audit);
      expect(await tx.select().from(schema.outboundEvents)).toEqual(events);
    });
  });

  it('refreshes bulk undo, its reversal and reversal of that reversal', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const seeded = await seed(tx);
      const result = await bulkUnmerge(tx, {
        filter: { connectionId: seeded.connectionId },
        by: userActor,
        reason: 'Wrong merge',
      });
      await assertProjections(tx, seeded);
      const restored = await undoGroup(tx, result.groupId as string, { by: userActor });
      await assertProjections(tx, seeded);
      await undoGroup(tx, restored.groupId, { by: userActor });
      await assertProjections(tx, seeded);
    });
  });

  it.each(['link', 'bulk', 'group'] as const)(
    '%s undo includes moved branch accounts that are not removed-edge endpoints',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const seeded = await seed(tx);
        const branch = seeded.others[0];
        if (!branch) throw new Error('Missing branch fixture');
        const leaf = await seedIdentity(tx, seeded.connectionId, { activity: 1 });
        await link(tx, branch.id, leaf.id, linkMeta({ confidence: 1 }));
        const bulk = () =>
          bulkUnmerge(tx, {
            filter: { connectionId: seeded.connectionId, maxConfidence: 0.99 },
            by: userActor,
            reason: 'Wrong branch attachment',
          });
        let act: () => Promise<unknown>;
        if (kind === 'link') {
          act = () => unmergeLink(tx, seeded.links[0] as string, { by: userActor });
        } else if (kind === 'bulk') act = bulk;
        else {
          const removed = await bulk();
          const restored = await undoGroup(tx, removed.groupId as string, { by: userActor });
          act = () => undoGroup(tx, restored.groupId, { by: userActor });
        }
        const prior = new Set((await tx.select().from(schema.outboundEvents)).map((row) => row.id));
        await act();
        const splits = (await tx.select().from(schema.outboundEvents)).filter(
          (row) => row.topic === 'member.split' && !prior.has(row.id),
        );
        expect(splits).toHaveLength(1);
        expect(splits[0]?.payload.member_id).toBe(seeded.memberId);
        expect(splits[0]?.payload.identity_ids).toEqual([branch.id, leaf.id].sort());
        const [moved] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.id, leaf.id));
        expect(splits[0]?.payload.new_member_ids).toEqual([moved?.memberId]);
        const beforeRetry = await tx.select().from(schema.outboundEvents);
        await act();
        expect(await tx.select().from(schema.outboundEvents)).toEqual(beforeRetry);
      });
    },
  );

  it('groups multiple undo removals by the original source rather than an intermediate component', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const seeded = await seed(tx);
      const branch = seeded.others[0];
      if (!branch) throw new Error('Missing branch fixture');
      const c = await seedIdentity(tx, seeded.connectionId, { activity: 1 });
      const d = await seedIdentity(tx, seeded.connectionId, { activity: 1 });
      const groupId = randomUUID();
      // Remove B-C before C-D: C-D first becomes its own intermediate member.
      await link(tx, branch.id, c.id, linkMeta({ groupId, now: new Date(Date.now() - 1000) }));
      await link(tx, c.id, d.id, linkMeta({ groupId, now: new Date() }));
      const prior = new Set((await tx.select().from(schema.outboundEvents)).map((row) => row.id));
      await undoGroup(tx, groupId, { by: userActor });
      const splits = (await tx.select().from(schema.outboundEvents)).filter(
        (row) => row.topic === 'member.split' && !prior.has(row.id),
      );
      expect(splits).toHaveLength(1);
      expect(splits[0]?.payload.member_id).toBe(seeded.memberId);
      expect(splits[0]?.payload.identity_ids).toEqual([c.id, d.id].sort());
      const moved = (await tx.select().from(schema.identities)).filter((row) =>
        [c.id, d.id].includes(row.id),
      );
      expect(splits[0]?.payload.new_member_ids).toEqual(moved.map((row) => row.memberId).sort());
      const beforeRetry = await tx.select().from(schema.outboundEvents);
      await undoGroup(tx, groupId, { by: userActor });
      expect(await tx.select().from(schema.outboundEvents)).toEqual(beforeRetry);
    });
  });

  it('recounts aliased organisations once when two existing members are manually merged', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const seeded = await seed(tx);
      await unmergeLink(tx, seeded.links[0] as string, { by: userActor, allowRelink: true });
      const runId = await seedIngestRun(tx, seeded.connectionId);
      await tx.insert(schema.observations).values({
        identityId: seeded.centre.id,
        ingestRunId: runId,
        field: 'email',
        value: 'centre@canonical.dev',
        valueNorm: 'centre@canonical.dev',
        verified: true,
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, 'all');
      await aliasOrganisation(tx, {
        canonical: 'domain:canonical.dev',
        alias: 'domain:branch0.dev',
        actor: userActor,
      });
      const [company] = await tx
        .select()
        .from(schema.organisations)
        .where(eq(schema.organisations.key, 'domain:canonical.dev'));
      expect(company?.memberCount).toBe(2);
      const [other] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, seeded.others[0]?.id as string));
      const beforeEvents = new Set(
        (await tx.select().from(schema.outboundEvents)).map((event) => event.id),
      );
      const merged = await mergeMembers(tx, {
        memberId: seeded.memberId,
        otherMemberId: other?.memberId as string,
        reason: 'Same person',
        actor: userActor,
      });
      expect(await tx.select().from(schema.organisationMembers)).toMatchObject([
        { organisationId: company?.id, memberId: merged.memberId },
      ]);
      const [after] = await tx
        .select()
        .from(schema.organisations)
        .where(eq(schema.organisations.id, company?.id as string));
      expect(after?.memberCount).toBe(1);
      const changed = (await tx.select().from(schema.outboundEvents)).filter(
        (event) => !beforeEvents.has(event.id) && event.topic.startsWith('organisation.'),
      );
      expect(
        changed.map((event) => ({
          topic: event.topic,
          id: event.payload.organisation_id,
          members: event.payload.members,
        })),
      ).toEqual([{ topic: 'organisation.updated', id: company?.id, members: 1 }]);
    });
  });

  it('cleans organisation memberships from every ancestor of a queued merge survivor', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connectionId);
      const a = await seedIdentity(tx, connectionId, { activity: 1 });
      const b = await seedIdentity(tx, connectionId);
      const c = await seedIdentity(tx, connectionId, { activity: 3 });
      for (const identity of [a, b, c]) {
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: runId,
          field: 'email',
          value: `${identity.id}@same.dev`,
          valueNorm: `${identity.id}@same.dev`,
          verified: true,
          observedAt: new Date(),
        });
      }
      await recomputeProfiles(tx, 'all');
      await link(tx, a.id, b.id, linkMeta());
      await link(tx, a.id, c.id, linkMeta());
      await recomputeProfiles(tx, [c.memberId]);
      expect(await tx.select().from(schema.organisationMembers)).toMatchObject([
        { memberId: c.memberId },
      ]);
      expect((await tx.select().from(schema.organisations))[0]?.memberCount).toBe(1);
    });
  });
});
