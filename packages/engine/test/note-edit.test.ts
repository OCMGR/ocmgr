import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  addNoteWithMentions,
  deleteNote,
  listNotes,
  mutateNote,
  updateNote,
  updateNoteWithMentions,
} from '../src/notes.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('author edits and soft deletion', () => {
  let t: TestDatabase, ws: string, member: string;
  const actor = { type: 'user' as const, id: 'author' };
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
  beforeAll(async () => {
    t = await freshDatabase();
  });
  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
    member = await run(async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId);
  });
  afterAll(async () => {
    await t?.close();
  });
  it('allows only the same API key to change its note', async () => {
    const key = { type: 'api' as const, id: 'key-author' };
    const note = await addNoteWithMentions(
      run,
      { targetType: 'member', targetId: member, requestId: 'key-note', body: 'Original' },
      key,
    );
    for (const denied of [
      { type: 'api' as const, id: 'another-key' },
      { type: 'user' as const, id: key.id },
    ]) {
      await expect(
        run((tx) => updateNote(tx, { note_id: note.id, body: 'Wrong' }, denied)),
      ).rejects.toThrow(/original author/);
      await expect(run((tx) => deleteNote(tx, { note_id: note.id }, denied))).rejects.toThrow(
        /original author/,
      );
    }
    expect(
      await run((tx) => updateNote(tx, { note_id: note.id, body: 'Corrected' }, key)),
    ).toMatchObject({ body: 'Corrected' });
    expect(await run((tx) => deleteNote(tx, { note_id: note.id }, key))).toMatchObject({
      deleted: true,
    });
  });
  it('allows the same terminal operator to edit and delete, without impersonating a user', async () => {
    const operator = { type: 'operator' as const, id: 'Sam' };
    const note = await addNoteWithMentions(
      run,
      {
        targetType: 'member',
        targetId: member,
        requestId: 'terminal-note',
        body: 'Original',
        mentions: [],
      },
      operator,
    );
    for (const denied of [
      { type: 'operator' as const, id: 'Pat' },
      { type: 'user' as const, id: 'Sam' },
    ]) {
      await expect(
        run((tx) => updateNote(tx, { note_id: note.id, body: 'Wrong author' }, denied)),
      ).rejects.toThrow(/author/);
      await expect(run((tx) => deleteNote(tx, { note_id: note.id }, denied))).rejects.toThrow(
        /author/,
      );
    }
    expect(
      await run((tx) => updateNote(tx, { note_id: note.id, body: 'Corrected' }, operator)),
    ).toMatchObject({ body: 'Corrected' });
    await run((tx) => deleteNote(tx, { note_id: note.id }, operator));
    const audit = await run((tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.actorId, 'Sam')),
    );
    expect(audit.length).toBeGreaterThanOrEqual(3);
    expect(audit.every((row) => row.actorType === 'operator')).toBe(true);
  });
  it('retains revisions, sends only new mentions, rolls back dry runs and erases deleted revisions', async () => {
    const notify = vi.fn(async () => {});
    const service = {
      validate: async () => true,
      detect: async (body: string) => ['Ada', 'Bob'].filter((name) => body.includes(`@${name}`)),
      notify,
    };
    const note = await addNoteWithMentions(
      run,
      {
        targetType: 'member',
        targetId: member,
        requestId: 'edits',
        body: '@Ada original',
        mentions: ['Ada'],
      },
      actor,
      service,
    );
    for (const denied of [
      { type: 'user' as const, id: 'other' },
      { type: 'api' as const, id: 'author' },
      { type: 'user' as const },
    ]) {
      await expect(
        run((tx) => updateNote(tx, { note_id: note.id, body: 'stolen' }, denied)),
      ).rejects.toThrow(/original author/);
      await expect(run((tx) => deleteNote(tx, { note_id: note.id }, denied))).rejects.toThrow(
        /original author/,
      );
    }
    await updateNoteWithMentions(
      run,
      { note_id: note.id, body: '@Ada @Bob dry', dry_run: true },
      actor,
      service,
    );
    expect(await run((tx) => tx.select().from(schema.noteRevisions))).toHaveLength(0);
    expect(notify).toHaveBeenCalledTimes(1);
    const edited = await updateNoteWithMentions(
      run,
      { note_id: note.id, body: '@Ada @Bob edited' },
      actor,
      service,
    );
    expect(edited.editedAt).not.toBeNull();
    expect(edited.mentions).toEqual(['Ada', 'Bob']);
    expect(notify.mock.calls).toHaveLength(2);
    const revisions = await run((tx) => tx.select().from(schema.noteRevisions));
    expect(revisions).toMatchObject([
      { noteId: note.id, body: '@Ada original', mentionUserIds: ['Ada'] },
    ]);
    await updateNoteWithMentions(
      run,
      { note_id: note.id, body: '@Ada @Bob edited' },
      actor,
      service,
    );
    expect(await run((tx) => tx.select().from(schema.noteRevisions))).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(2);
    await mutateNote(run, true, (tx) => deleteNote(tx, { note_id: note.id }, actor));
    expect(
      (await run((tx) => listNotes(tx, { targetType: 'member', targetId: member }))).notes,
    ).toHaveLength(1);
    await run((tx) => deleteNote(tx, { note_id: note.id }, actor));
    expect(
      (await run((tx) => listNotes(tx, { targetType: 'member', targetId: member }))).notes,
    ).toHaveLength(0);
    expect(
      (await run((tx) => tx.select().from(schema.notes).where(eq(schema.notes.id, note.id))))[0]
        ?.deletedAt,
    ).not.toBeNull();
    await expect(
      run((tx) => updateNote(tx, { note_id: note.id, body: 'restore' }, actor)),
    ).rejects.toThrow(/deleted/);
    await redactMember(t.db, ws, { memberId: member, reason: 'erasure test', actor });
    expect((await run((tx) => tx.select().from(schema.noteRevisions)))[0]?.body).toBeNull();
    expect((await run((tx) => tx.select().from(schema.notes)))[0]?.body).toBeNull();
    const audits = await run((tx) => tx.select().from(schema.auditEvents));
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining(['note.updated', 'note.deleted']),
    );
  });
});
