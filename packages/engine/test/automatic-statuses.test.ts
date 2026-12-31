import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  addToSegment,
  createSegment,
  evaluateSegmentsFor,
  getSegmentMemberStatus,
  listMembers,
  listSegments,
  refreshSegment,
  segmentHistory,
  setSegmentMemberStatus,
  settleFilterlessSegments,
  staleSegments,
  tagMember,
  untagMember,
  updateSegment,
} from '../src/index.js';

const statuses = [
  {
    key: 'champion',
    label: 'Champion',
    tone: 'healthy' as const,
    filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
  },
  {
    key: 'active',
    label: 'Active',
    tone: 'accent' as const,
    filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
  },
];
describe.skipIf(databaseUrl() === null)('automatic segment statuses', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('starts a one-step manual edit at the status assigned on admission', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const segment = await createSegment(tx, {
        name: 'First contact',
        statuses: [
          { key: 'done', label: 'Done', tone: 'healthy' },
          {
            key: 'new',
            label: 'New',
            tone: 'accent',
            filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
          },
        ],
      });
      const target = { segment: segment.id, memberIds: [person.memberId], status: 'done' };
      const actor = { type: 'user' as const, id: 'owner' };
      expect(await setSegmentMemberStatus(tx, target, actor)).toMatchObject({ changed: 1 });
      expect(await setSegmentMemberStatus(tx, target, actor)).toMatchObject({ changed: 0 });
      const history = await segmentHistory(tx, segment.id, { direction: 'status' });
      expect(history.transitions).toHaveLength(2);
      expect(history.transitions.find((t) => t.reason?.by === 'manual')?.reason).toMatchObject({
        before: 'new',
        status: 'done',
      });
    });
  });
  it.each(['user', 'operator', 'api'] as const)(
    'first match wins; incremental/full agree; manual %s ownership wins',
    async (actorType) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const person = await seedIdentity(tx, connection);
        await tagMember(tx, { memberId: person.memberId, tag: 'champion' });
        const segment = await createSegment(tx, {
          name: 'Programme',
          actor: { type: actorType, id: 'owner' },
          definition: { source: 'github' },
          statuses,
        });
        if (actorType === 'operator')
          expect((await listSegments(tx)).segments[0]?.owner).toEqual({
            kind: 'operator',
            id: 'owner',
            name: 'owner (terminal)',
          });
        const input = { segment: segment.id, memberId: person.memberId };
        expect(await getSegmentMemberStatus(tx, input)).toMatchObject({
          status: 'champion',
          setByType: 'system',
        });
        expect(await tx.select().from(schema.segmentMembers)).toHaveLength(0);
        await untagMember(tx, { memberId: person.memberId, tag: 'champion' });
        expect(await getSegmentMemberStatus(tx, input)).toMatchObject({
          status: 'active',
          setByType: 'system',
        });
        await refreshSegment(tx, segment.id);
        expect(await getSegmentMemberStatus(tx, input)).toMatchObject({
          status: 'active',
          setByType: 'system',
        });
        // Holding even the same value changes its owner and records that decision.
        await setSegmentMemberStatus(
          tx,
          { ...input, status: 'active' },
          { type: actorType, id: 'owner' },
        );
        await tagMember(tx, { memberId: person.memberId, tag: 'champion' });
        await evaluateSegmentsFor(tx, [person.memberId]);
        await refreshSegment(tx, segment.id);
        expect(await getSegmentMemberStatus(tx, input)).toMatchObject({
          status: 'active',
          setByType: actorType,
          setById: 'owner',
        });
        const history = await segmentHistory(tx, segment.id);
        expect(
          history.transitions.filter((t) => t.direction === 'status').map((t) => t.reason?.by),
        ).toEqual(expect.arrayContaining(['manual', 'filter']));
        expect(history.transitions.find((t) => t.reason?.by === 'manual')?.reason).toMatchObject({
          actorType,
          actorId: 'owner',
        });
        expect(
          (await listMembers(tx, { segment: segment.id, include: ['status'] })).members[0],
        ).toMatchObject({ segmentStatusSetByType: actorType });
        const explicit = await createSegment(tx, { name: 'Explicit', statuses });
        await addToSegment(tx, { segment: explicit.id, memberIds: [person.memberId] });
        expect(await getSegmentMemberStatus(tx, { ...input, segment: explicit.id })).toMatchObject({
          status: 'champion',
          setByType: 'system',
        });
        await refreshSegment(tx, explicit.id);
        expect(
          (await listSegments(tx)).segments.find((s) => s.id === explicit.id)?.automatic_statuses,
        ).toBe(2);
        const tomorrow = new Date(Date.now() + 86_400_000);
        await settleFilterlessSegments(tx, { olderThan: tomorrow });
        expect(await staleSegments(tx, { olderThan: tomorrow })).toContain(explicit.id);

        // A member matching none keeps the last automatic status.
        await updateSegment(tx, {
          segment: explicit.id,
          statuses: [statuses[0] as (typeof statuses)[number]],
        });
        await untagMember(tx, { memberId: person.memberId, tag: 'champion' });
        expect(await getSegmentMemberStatus(tx, { ...input, segment: explicit.id })).toMatchObject({
          status: 'champion',
        });
        expect(
          await tx
            .select()
            .from(schema.segmentMembers)
            .where(eq(schema.segmentMembers.segmentId, explicit.id)),
        ).toHaveLength(1);
      });
    },
  );
  it('rejects own segment, indirect cycles and a later reference back through a status', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const a = await createSegment(tx, { name: 'A' });
      const condition = (name: string) => ({
        field: 'contact.segments',
        op: 'any_of',
        value: [name],
      });
      await expect(
        updateSegment(tx, {
          segment: a.id,
          statuses: [{ ...(statuses[0] as (typeof statuses)[number]), filter: condition('A') }],
        }),
      ).rejects.toThrow('statuses[0].filter');
      const b = await createSegment(tx, {
        name: 'B',
        definition: { filter: condition('A') as never },
      });
      await expect(
        updateSegment(tx, {
          segment: a.id,
          statuses: [{ ...(statuses[0] as (typeof statuses)[number]), filter: condition(b.id) }],
        }),
      ).rejects.toThrow('statuses[0].filter');
      const c = await createSegment(tx, {
        name: 'C',
        statuses: [{ ...(statuses[0] as (typeof statuses)[number]), filter: condition('A') }],
      });
      await expect(
        updateSegment(tx, { segment: a.id, definition: { filter: condition(c.id) as never } }),
      ).rejects.toThrow('cannot depend on itself');
    });
  });
});
