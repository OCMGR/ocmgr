/**
 * Deciding what an erasure gives back reads the membership log once.
 *
 * `labelRestorations` asks which accounts a member held at every moment a
 * retained row was written: its creation, each carry, each edit and status.
 * Asking separately would re-read every split, identity split and cache
 * rebuild under the workspace and graph locks for each moment. The statement
 * count must not grow with those moments: here a note edited once and one
 * edited six times cost the same.
 */
import { randomUUID } from 'node:crypto';
import { createDb, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote, updateNote } from '../src/notes.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';
import { legacySplitAnchor } from './legacy-split.js';
import { measurePool } from './measure-pool.js';

const by = { type: 'user' as const, id: 'tester' };
const tick = () => new Promise((r) => setTimeout(r, 120));

describe.skipIf(databaseUrl() === null)('restoration reads the membership log once', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * Bea's note on id x, edited `edits` times while x held only Bea's account;
   * Ada merged in and, the more active, keeps x when the merge is undone.
   * Returns the erasure's statements, and where the note ended up.
   */
  async function erasureWithEdits(edits: number) {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const ada = await seedIdentity(tx, connection, { activity: 1 });
      const bea = await seedIdentity(tx, connection, { activity: 5 });
      for (const [who, name] of [
        [ada, 'ada'],
        [bea, 'bea'],
      ] as const)
        await tx.insert(schema.observations).values({
          identityId: who.id,
          ingestRunId: run,
          field: 'email',
          value: `${name}@private.example`,
          valueNorm: `${name}@private.example`,
          verified: true,
          observedAt: new Date(),
        });
      await recomputeProfiles(tx, [ada.memberId, bea.memberId]);
      const note = await addNote(
        tx,
        {
          targetType: 'member',
          targetId: bea.memberId,
          body: 'about bea',
          requestId: randomUUID(),
        },
        by,
      );
      return { connection, ada, bea, x: bea.memberId, note: note.id };
    });
    for (let i = 0; i < edits; i += 1) {
      await tick();
      await t.db.tenant(ws, (tx) =>
        updateNote(tx, { note_id: f.note, body: `about bea, edit ${i}` }, by),
      );
    }
    await tick();
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.ada.memberId,
        otherMemberId: f.x,
        reason: 'looked the same',
        actor: by,
      }),
    );
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.activityEvents).values(
        Array.from({ length: 20 }, (_, i) => ({
          connectionId: f.connection,
          externalId: `ada-${i}-${randomUUID()}`,
          identityId: f.ada.id,
          type: 'message',
          occurredAt: new Date(),
        })),
      ),
    );
    await tick();
    // Retained pre-upgrade history can contain activity-driven id swaps.
    await t.db.tenant(ws, (tx) => legacySplitAnchor(tx, merged.linkId as string));
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
    const memberOf = (id: string) =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, id));
        return row?.memberId as string;
      });
    expect(await memberOf(f.ada.id)).toBe(f.x);
    const beaNow = await memberOf(f.bea.id);

    const measured = measurePool(t.pool);
    await redactMember(createDb(measured.pool), ws, { memberId: f.x, reason: 'erasure request' });
    const [noteNow] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ memberId: schema.notes.memberId, body: schema.notes.body })
        .from(schema.notes)
        .where(eq(schema.notes.id, f.note)),
    );
    return { statements: measured.statements, beaNow, noteNow };
  }

  it('costs the same statements however many times the given-back note was edited', async () => {
    const once = await erasureWithEdits(1);
    const often = await erasureWithEdits(6);
    // Both notes go back to Bea, every edit of them read.
    for (const run of [once, often]) {
      expect(run.noteNow?.memberId).toBe(run.beaNow);
      expect(run.noteNow?.body).not.toBeNull();
    }
    const membershipReads = (run: typeof once) =>
      run.statements.filter((s) => s.text.includes("'member.split'")).length;
    expect(membershipReads(often)).toBe(membershipReads(once));
    expect(often.statements.length).toBe(once.statements.length);
  });
});
