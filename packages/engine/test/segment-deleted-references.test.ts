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
import { createTag, deleteTag, tagMember } from '../src/labels.js';
import { evaluateSegmentsFor } from '../src/segment-membership.js';
import { getSegment, listSegments } from '../src/segment-store.js';
import { addToSegment, createSegment } from '../src/segments.js';

describe.skipIf(databaseUrl() === null)('deleted saved references', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['tag', 'segment'] as const)(
    'marks a deleted %s reference broken without membership departures',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const person = await seedIdentity(tx, await seedConnection(tx));
        const ref =
          kind === 'tag'
            ? await createTag(tx, { name: 'Source' })
            : await createSegment(tx, { name: 'Source' });
        if (kind === 'tag') await tagMember(tx, { memberId: person.memberId, tag: ref.id });
        else await addToSegment(tx, { segment: ref.id, memberIds: [person.memberId] });
        const definition = {
          filter: {
            field: kind === 'tag' ? 'contact.tags' : 'contact.segments',
            op: 'any_of' as const,
            value: [ref.id],
          },
        };
        const target = await createSegment(tx, { name: 'Dependent', definition });
        const membership = () =>
          tx
            .select()
            .from(schema.segmentMemberships)
            .where(eq(schema.segmentMemberships.segmentId, target.id));
        const before = await membership();
        expect(before).toHaveLength(1);
        if (kind === 'tag') await deleteTag(tx, { tag: ref.id });
        else
          await tx
            .update(schema.segments)
            .set({ deletedAt: new Date() })
            .where(eq(schema.segments.id, ref.id));
        await evaluateSegmentsFor(tx, [person.memberId], { by: 'regression' });
        expect(await membership()).toEqual(before);
        expect((await listSegments(tx)).segments.find((s) => s.id === target.id)?.broken).toBe(
          true,
        );
        expect(
          (
            await tx.execute(
              sql`select id from outbound_events where topic = 'segment.member_left' and payload->>'segment_id' = ${target.id}`,
            )
          ).rows,
        ).toHaveLength(0);
        // The original reference remains available for diagnosis, even though it
        // cannot compile. A read never retargets it to a later reused name.
        expect((await getSegment(tx, target.id)).definition).toEqual(definition);
        // The deleted reference is shown by name, marked, not as a bare uuid.
        expect((await getSegment(tx, target.id)).referenceLabels).toMatchObject({
          [ref.id]: kind === 'tag' ? 'Source (archived)' : 'Source (deleted)',
        });
      });
    },
  );

  it.each(['tag', 'segment'] as const)(
    'refuses saving a deleted %s by id or name',
    async (kind) => {
      const ws = await seedWorkspace(t.system);
      const ref = await t.db.tenant<{ id: string }>(ws, async (tx) => {
        const ref =
          kind === 'tag'
            ? await createTag(tx, { name: 'Gone' })
            : await createSegment(tx, { name: 'Gone' });
        if (kind === 'tag') await deleteTag(tx, { tag: ref.id });
        else
          await tx
            .update(schema.segments)
            .set({ deletedAt: new Date() })
            .where(eq(schema.segments.id, ref.id));
        return ref;
      });
      for (const value of [ref.id, 'Gone']) {
        await expect(
          t.db.tenant(ws, (tx) =>
            createSegment(tx, {
              name: 'Invalid',
              definition: {
                filter: {
                  field: kind === 'tag' ? 'contact.tags' : 'contact.segments',
                  op: 'any_of' as const,
                  value: [value],
                },
              },
            }),
          ),
        ).rejects.toMatchObject({ problems: [{ path: 'definition.filter.value[0]' }] });
      }
    },
  );
});
