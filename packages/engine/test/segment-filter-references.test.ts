import type { SegmentDefinition } from '@ocmgr/core';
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
import { archiveCustomField } from '../src/custom-field-archive.js';
import {
  createTag,
  setCustomField,
  tagMember,
  updateCustomField,
  updateTag,
} from '../src/labels.js';
import { segmentFields } from '../src/segment-filter.js';
import { evaluateSegmentsFor, refreshSegment } from '../src/segment-membership.js';
import { getSegment, listSegments } from '../src/segment-store.js';
import {
  addToSegment,
  createSegment,
  segmentMemberIds,
  segmentStatus,
  updateSegment,
} from '../src/segments.js';

describe.skipIf(databaseUrl() === null)('saved filter ids', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('pins custom field names and keys in definitions and automatic statuses, including legacy saves', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const original = await setCustomField(tx, {
        memberId: a.memberId,
        field: 'cohort',
        name: 'Programme',
        value: 'yes',
      });
      const condition = (name: string) => ({
        field: `contact.custom.${name}`,
        op: 'is' as const,
        value: 'yes',
      });
      const byName = { filter: condition('Programme') };
      const saved = await createSegment(tx, {
        name: 'Speakers',
        definition: byName,
        statuses: [
          { key: 'active', label: 'Active', tone: 'healthy', filter: condition('cohort') },
        ],
      });
      const pinned = condition(original.fieldId);
      expect(saved.definition.filter).toEqual(pinned);
      expect(saved.statuses[0]?.filter).toEqual(pinned);
      // Simulate a row saved before custom references were pinned.
      await tx
        .update(schema.segments)
        .set({ definition: byName })
        .where(eq(schema.segments.id, saved.id));
      await updateCustomField(tx, { field: 'cohort', name: 'Current name' }, userActor);
      await setCustomField(tx, {
        memberId: b.memberId,
        field: 'other',
        name: 'Programme',
        value: 'yes',
      });
      // Simulate an older status which still refers to the key when a
      // competing display name first appears.
      await tx
        .update(schema.segments)
        .set({
          statuses: [
            { key: 'active', label: 'Active', tone: 'healthy', filter: condition('cohort') },
          ],
        })
        .where(eq(schema.segments.id, saved.id));
      await setCustomField(tx, {
        memberId: b.memberId,
        field: 'rival',
        name: 'cohort',
        value: 'yes',
      });
      await refreshSegment(tx, saved.id);
      expect(await segmentMemberIds(tx, saved.id)).toEqual([a.memberId]);
      const view = await segmentStatus(tx, saved.id);
      expect(view.memberCount).toBe(1);
      expect(view.referenceLabels[pinned.field]).toBe('Current name');
      expect(view.sentence).toContain('Current name');
      expect(view.statuses[0]?.filter).toEqual(pinned);
    });
  });

  it('distinguishes names shared by two fields before and after archiving one', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const first = await setCustomField(tx, {
        memberId: a.memberId,
        field: 'one',
        name: 'Event',
        value: 'example',
      });
      const second = await setCustomField(tx, {
        memberId: b.memberId,
        field: 'two',
        name: 'Event',
        value: 'example',
      });
      const choices = async () => (await segmentFields(tx)).filter((f) => f.label === 'Event');
      const fields = await choices();
      expect(fields.map((f) => f.id)).toEqual(
        [first, second].map((f) => `contact.custom.${f.fieldId}`),
      );
      const ids = [];
      for (const f of fields) {
        const segment = await createSegment(tx, { name: f.id, definition: { filter: f.example } });
        ids.push(segment.id);
      }
      await archiveCustomField(tx, { field: first.fieldId }, userActor);
      expect((await choices()).map((f) => f.id)).toEqual([fields[1]?.id]);
      expect(await segmentMemberIds(tx, ids[0] ?? '')).toEqual([a.memberId]);
      expect(await segmentMemberIds(tx, ids[1] ?? '')).toEqual([b.memberId]);
    });
  });

  it('keeps membership, status and events unchanged through segment and tag renames, with current names on reads', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const tag = await createTag(tx, { name: 'Champion' });
      await tagMember(tx, { memberId: person.memberId, tag: tag.id });
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.test',
          kind: 'email_domain',
          name: 'Example',
          domain: 'example.test',
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: person.memberId });
      await tx.insert(schema.organisationTags).values({ organisationId: org.id, tagId: tag.id });
      const source = await createSegment(tx, { name: 'Source' });
      await addToSegment(tx, { segment: source.id, memberIds: [person.memberId] });
      const definition: SegmentDefinition = {
        filter: {
          all: [
            { field: 'contact.tags', op: 'any_of', value: ['Champion'] },
            { field: 'organisation.tags', op: 'any_of', value: ['Champion'] },
            { field: 'contact.segments', op: 'any_of', value: ['Source'] },
          ],
        },
      };
      const saved = await createSegment(tx, {
        name: 'Target',
        definition,
        statuses: [
          {
            key: 'qualified',
            label: 'Qualified',
            tone: 'healthy',
            filter: { field: 'contact.tags', op: 'any_of', value: ['Champion'] },
          },
        ],
      });
      const raw = async () =>
        (await tx.select().from(schema.segments).where(eq(schema.segments.id, saved.id)))[0];
      expect((await raw())?.definition).toEqual({
        filter: {
          all: [
            { field: 'contact.tags', op: 'any_of', value: [tag.id] },
            { field: 'organisation.tags', op: 'any_of', value: [tag.id] },
            { field: 'contact.segments', op: 'any_of', value: [source.id] },
          ],
        },
      });
      const before = await tx
        .select()
        .from(schema.segmentMemberships)
        .where(eq(schema.segmentMemberships.segmentId, saved.id));
      const eventsBefore = (
        await tx.execute(
          sql`select id from outbound_events where topic in ('segment.member_entered', 'segment.member_left')`,
        )
      ).rows;
      await updateTag(tx, { tag: tag.id, name: 'Advocate' });
      await updateSegment(tx, { segment: source.id, name: 'Source renamed' });
      await evaluateSegmentsFor(tx, [person.memberId], { by: 'regression' });
      const after = await tx
        .select()
        .from(schema.segmentMemberships)
        .where(eq(schema.segmentMemberships.segmentId, saved.id));
      expect(after).toEqual(before);
      expect(
        (
          await tx.execute(
            sql`select id from outbound_events where topic in ('segment.member_entered', 'segment.member_left')`,
          )
        ).rows,
      ).toEqual(eventsBefore);
      const expected = {
        filter: {
          all: [
            { field: 'contact.tags', op: 'any_of', value: [tag.id] },
            { field: 'organisation.tags', op: 'any_of', value: [tag.id] },
            { field: 'contact.segments', op: 'any_of', value: [source.id] },
          ],
        },
      };
      expect((await getSegment(tx, saved.id)).referenceLabels).toEqual({
        [tag.id]: 'Advocate',
        [source.id]: 'Source renamed',
      });
      expect((await getSegment(tx, saved.id)).definition).toEqual(expected);
      expect((await segmentStatus(tx, saved.id)).definition).toEqual(expected);
      expect((await listSegments(tx)).segments.find((s) => s.id === saved.id)?.definition).toEqual(
        expected,
      );
      expect((await getSegment(tx, saved.id)).statuses[0]?.filter).toMatchObject({
        value: [tag.id],
      });
      const version = (await raw())?.definitionVersion;
      const view = await getSegment(tx, saved.id);
      await updateSegment(tx, {
        segment: saved.id,
        definition: view.definition,
        statuses: view.statuses,
      });
      expect((await raw())?.definitionVersion).toBe(version);
      // Reusing the old name never transfers the reference to a new label.
      await createTag(tx, { name: 'Champion' });
      await createSegment(tx, { name: 'Source' });
      expect((await segmentStatus(tx, saved.id)).memberCount).toBe(1);
    });
  });

  it('treats an id as one reference even if another tag is named like that id', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const intended = await createTag(tx, { name: 'Intended' });
      const [decoy] = await tx.insert(schema.tags).values({ name: intended.id }).returning();
      if (!decoy) throw new Error('missing decoy tag');
      await tagMember(tx, { memberId: person.memberId, tag: decoy.id });
      const saved = await createSegment(tx, {
        name: 'Only intended tag',
        definition: {
          filter: { field: 'contact.tags', op: 'any_of', value: [intended.id] },
        },
      });
      expect((await segmentStatus(tx, saved.id)).memberCount).toBe(0);
    });
  });

  it('round-trips an existing UUID-shaped label without changing its reference or version', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const a = await createTag(tx, { name: 'A' });
      // A legacy name that new writes refuse.
      const [b] = await tx.insert(schema.tags).values({ name: a.id }).returning();
      if (!b) throw new Error('missing tag');
      const saved = await createSegment(tx, {
        name: 'Round trip',
        definition: {
          filter: { field: 'contact.tags', op: 'any_of', value: [b.id] },
        },
      });
      const raw = async () =>
        (await tx.select().from(schema.segments).where(eq(schema.segments.id, saved.id)))[0];
      const before = await raw();
      const view = await getSegment(tx, saved.id);
      await updateSegment(tx, { segment: saved.id, definition: view.definition });
      expect((await raw())?.definition).toEqual(before?.definition);
      expect((await raw())?.definitionVersion).toBe(before?.definitionVersion);
      expect(view.referenceLabels).toEqual({ [b.id]: a.id });
    });
  });

  it.each(['tag', 'segment'] as const)('refuses UUID-shaped %s names on create', async (kind) => {
    const ws = await seedWorkspace(t.system);
    const name = '12345678-1234-1234-1234-123456789012';
    await expect(
      t.db.tenant<{ id: string }>(ws, async (tx) =>
        kind === 'tag' ? createTag(tx, { name }) : createSegment(tx, { name }),
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
  });
  it.each(['tag', 'segment'] as const)('refuses UUID-shaped %s names on rename', async (kind) => {
    const ws = await seedWorkspace(t.system);
    const saved = await t.db.tenant<{ id: string }>(ws, async (tx) =>
      kind === 'tag'
        ? createTag(tx, { name: 'Original' })
        : createSegment(tx, { name: 'Original' }),
    );
    const name = '12345678-1234-1234-1234-123456789012';
    await expect(
      t.db.tenant<{ id: string }>(ws, async (tx) =>
        kind === 'tag'
          ? updateTag(tx, { tag: saved.id, name })
          : updateSegment(tx, { segment: saved.id, name }),
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
  });

  it('converts legacy definitions on save and pins unsaved legacy referrers before a rename', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const tag = await createTag(tx, { name: 'Legacy' });
      const saved = await createSegment(tx, { name: 'Old shape' });
      await tx
        .update(schema.segments)
        .set({ definition: { tags: ['Legacy'] } })
        .where(eq(schema.segments.id, saved.id));
      expect((await getSegment(tx, saved.id)).definition).toEqual({ tags: [tag.id] });
      await updateSegment(tx, { segment: saved.id, description: 'next save' });
      expect(
        (await tx.select().from(schema.segments).where(eq(schema.segments.id, saved.id)))[0]
          ?.definition,
      ).toEqual({ tags: [tag.id] });
      await tx
        .update(schema.segments)
        .set({ definition: { tags: ['Legacy'] } })
        .where(eq(schema.segments.id, saved.id));
      await updateTag(tx, { tag: tag.id, name: 'Current' });
      expect((await getSegment(tx, saved.id)).definition).toEqual({ tags: [tag.id] });
    });
  });

  it.each(['contact.tags', 'contact.segments', 'organisation.tags'])(
    'refuses unknown %s at its exact saved path',
    async (field) => {
      const ws = await seedWorkspace(t.system);
      await expect(
        t.db.tenant(ws, (tx) =>
          createSegment(tx, {
            name: 'Unknown',
            definition: { filter: { not: { field, op: 'any_of', value: ['does not exist'] } } },
          }),
        ),
      ).rejects.toMatchObject({ problems: [{ path: 'definition.filter.not.value[0]' }] });
    },
  );
});
