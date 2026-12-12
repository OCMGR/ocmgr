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
import { archiveCustomField } from '../src/custom-field-archive.js';
import { defineCustomField, listCustomFields, setCustomField } from '../src/labels.js';
import { AddNoteInput, addNote, ListNotesInput, listNotes } from '../src/notes.js';
import { setOrganisationCustomField } from '../src/organisation-custom-fields.js';
import { segmentFields, segmentPredicate } from '../src/segment-filter.js';
import { createSegment } from '../src/segments.js';

describe.skipIf(databaseUrl() === null)('custom-field catalogue lifecycle', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('refuses typo clears, empty first writes and whitespace keys without creating definitions', async () => {
    const ws = await seedWorkspace(t.system);
    const person = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    for (const [field, value] of [
      ['typo', null],
      ['empty', ''],
      ['seats twelve', '12'],
    ] as const) {
      await expect(
        t.db.tenant(ws, (tx) => setCustomField(tx, { memberId: person.memberId, field, value })),
      ).rejects.toThrow();
    }
    expect(await t.db.tenant(ws, (tx) => listCustomFields(tx))).toEqual({ fields: [] });
  });
  it('archives and restores legacy bad keys without deleting values or breaking saved filters', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const { person, field } = await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      const field = await defineCustomField(tx, { key: 'old typo key' });
      await setCustomField(tx, { memberId: person.memberId, field: field.key, value: 'kept' });
      return { person, field };
    });
    await expect(
      t.db.tenant(other, (tx) => archiveCustomField(tx, { field: field.id }, { type: 'user' })),
    ).rejects.toThrow('No such custom field');
    await t.db.tenant(ws, async (tx) => {
      await archiveCustomField(tx, { field: field.key }, { type: 'user' });
      expect((await listCustomFields(tx)).fields).toEqual([]);
      expect((await listCustomFields(tx, { includeArchived: true })).fields[0]).toMatchObject({
        key: field.key,
        archivedAt: expect.any(String),
      });
      expect((await segmentFields(tx)).some((entry) => entry.id.endsWith(field.key))).toBe(false);
      expect(
        await segmentPredicate(tx, {
          filter: { field: `contact.custom.${field.key}`, op: 'is', value: 'kept' },
        }),
      ).not.toBeNull();
      expect(
        (
          await tx
            .select()
            .from(schema.memberCustomValues)
            .where(eq(schema.memberCustomValues.fieldId, field.id))
        )[0]?.value,
      ).toBe('kept');
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        setCustomField(tx, { memberId: person.memberId, field: field.key, value: 'new' }),
      ),
    ).rejects.toThrow('archived');
    await t.db.tenant(ws, async (tx) => {
      await archiveCustomField(tx, { field: field.id, archived: false }, { type: 'user' });
      await setCustomField(tx, { memberId: person.memberId, field: field.key, value: null });
      expect((await listCustomFields(tx)).fields).toHaveLength(1);
    });
  });
  it('also refuses clears of unknown organisation fields', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.organisations)
        .values({ key: 'domain:example.org', kind: 'email_domain', name: 'Example' });
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        setOrganisationCustomField(tx, {
          organisation: 'domain:example.org',
          field: 'typo',
          value: null,
        }),
      ),
    ).rejects.toThrow('nothing to clear');
  });
  it('resolves note targets by segment name and organisation key', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Speakers' });
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:notes.example', kind: 'email_domain', name: 'Notes' })
        .returning();
      for (const [targetType, targetId, resolved] of [
        ['segment', 'Speakers', segment.id],
        ['organisation', 'domain:notes.example', organisation?.id],
      ] as const) {
        const note = await addNote(
          tx,
          AddNoteInput.parse({ targetType, targetId, body: 'Follow up', requestId: targetType }),
        );
        expect(note.targetId).toBe(resolved);
        const page = await listNotes(tx, ListNotesInput.parse({ targetType, targetId }));
        expect(page.notes[0]?.id).toBe(note.id);
      }
    });
  });
});
