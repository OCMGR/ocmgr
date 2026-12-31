/**
 * Erasure attributes rows on a still-active member id by the accounts that id
 * held when each row was written.
 *
 * After A is wrongly merged into B and the merge undone, B's id (or A's, when
 * retained split history hands the surviving id to A) carries three kinds of
 * history: rows written before the merge, while it held one person's
 * accounts; rows written during the wrong merge, while it held both; and rows
 * written after the split. Only the middle kind is a copy of both people.
 * Attributing every row to the id's current holder would erase the wrong
 * person's history.
 */
import { randomUUID } from 'node:crypto';
import { MEMBERSHIP_ACTIONS } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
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
import { setCustomField, tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote, updateNote } from '../src/notes.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { addToSegment, createSegment } from '../src/segments.js';
import { splitMemberIdentity, unmergeLink } from '../src/unmerge.js';
import { legacySplitAnchor } from './legacy-split.js';

const by = { type: 'user' as const, id: 'tester' };
/** A clock tick between phases, wide enough for the app and database clocks to disagree. */
const tick = () => new Promise((r) => setTimeout(r, 150));

describe.skipIf(databaseUrl() === null)('erasure attributes rows by recorded split moves', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  type Person = { identityId: string; memberId: string };
  interface World {
    ws: string;
    connection: string;
    run: string;
    segment: string;
  }

  async function world(): Promise<World> {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const segment = await createSegment(tx, { name: 'Tracked' });
      return { ws, connection, run, segment: segment.id };
    });
  }

  async function person(w: World, name: string, activity: number): Promise<Person> {
    return t.db.tenant(w.ws, async (tx) => {
      const who = await seedIdentity(tx, w.connection, { activity });
      await tx.insert(schema.observations).values({
        identityId: who.id,
        ingestRunId: w.run,
        field: 'email',
        value: `${name}@private.example`,
        valueNorm: `${name}@private.example`,
        verified: true,
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, [who.memberId]);
      await rows(tx, w, who.memberId, name);
      return { identityId: who.id, memberId: who.memberId };
    });
  }

  /**
   * The personal rows a member id carries, every one of them saying `label`:
   * an override, a status snapshot in the audit log, a status on a closed
   * segment membership, a note, a tag and a custom value.
   */
  async function rows(tx: TenantTx, w: World, memberId: string, label: string) {
    await tx.insert(schema.profileOverrides).values({
      memberId,
      field: 'name',
      value: `override of ${label}`,
      actorType: 'user',
      removedAt: new Date(),
    });
    await tx.insert(schema.auditEvents).values({
      action: 'segment.member_status_changed',
      actorType: 'user',
      subjects: { memberId, segmentId: w.segment },
      after: { status: `status of ${label}` },
      reason: `why ${label}`,
    });
    await tx.insert(schema.segmentMemberships).values({
      segmentId: w.segment,
      memberId,
      kind: 'explicit',
      leftAt: new Date(),
      status: `closed status of ${label}`,
    });
    await addNote(tx, {
      targetType: 'member',
      targetId: memberId,
      body: `note on ${label}`,
      requestId: randomUUID(),
    });
    await tagMember(tx, { memberId, tag: `tag-${label}` });
    await setCustomField(tx, { memberId, field: `field-${label}`, value: `value of ${label}` });
  }

  const write = (w: World, memberId: string, label: string) =>
    t.db.tenant(w.ws, (tx) => rows(tx, w, memberId, label));

  /** Everything personal still held on each member id, as one string per id. */
  async function held(w: World, memberIds: string[]) {
    return t.db.tenant(w.ws, async (tx) => {
      const out: Record<string, string> = {};
      for (const id of memberIds) {
        const profile = await tx
          .select({ attrs: schema.memberProfiles.attrs })
          .from(schema.memberProfiles)
          .where(eq(schema.memberProfiles.memberId, id));
        const overrides = await tx
          .select({ value: schema.profileOverrides.value })
          .from(schema.profileOverrides)
          .where(eq(schema.profileOverrides.memberId, id));
        const statuses = await tx
          .select({ status: schema.segmentMemberships.status })
          .from(schema.segmentMemberships)
          .where(eq(schema.segmentMemberships.memberId, id));
        const audit = (
          await tx.execute<{ after: unknown; reason: string | null }>(sql`
            select after, reason from audit_events
            where action = 'segment.member_status_changed' and subjects ->> 'memberId' = ${id}
          `)
        ).rows;
        const notes = (
          await tx.execute<{ body: string | null; revisions: string[] | null }>(sql`
            select n.body, (select array_agg(r.body) from note_revisions r where r.note_id = n.id) as revisions
            from notes n where n.member_id = ${id}::uuid
          `)
        ).rows;
        const tags = (
          await tx.execute<{ name: string }>(sql`
            select t.name from member_tags mt join tags t on t.id = mt.tag_id where mt.member_id = ${id}::uuid
          `)
        ).rows;
        const values = await tx
          .select({ value: schema.memberCustomValues.value })
          .from(schema.memberCustomValues)
          .where(eq(schema.memberCustomValues.memberId, id));
        out[id] = JSON.stringify([profile, overrides, statuses, audit, notes, tags, values]);
      }
      return out;
    });
  }

  const memberOf = (w: World, identityId: string) =>
    t.db.tenant(w.ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, identityId));
      return row?.memberId as string;
    });

  async function merge(w: World, a: string, b: string) {
    const merged = await t.db.tenant(w.ws, (tx) =>
      mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'looked the same', actor: by }),
    );
    await tick();
    return merged;
  }

  /** Undo a merge; `recompute` is what a profile.recompute job does afterwards. */
  async function undo(w: World, linkId: string, recompute = true) {
    // Exercise retained history from releases whose splits reassigned ids by activity.
    await t.db.tenant(w.ws, (tx) => legacySplitAnchor(tx, linkId));
    await t.db.tenant(w.ws, (tx) =>
      unmergeLink(tx, linkId, { by, reason: 'two people', allowPinned: true }),
    );
    if (recompute)
      await t.db.tenant(w.ws, async (tx) => {
        const active = await tx
          .select({ id: schema.members.id })
          .from(schema.members)
          .where(eq(schema.members.status, 'active'));
        await recomputeProfiles(
          tx,
          active.map((m) => m.id),
        );
      });
    await tick();
  }

  const erase = (w: World, memberId: string) =>
    redactMember(t.db, w.ws, { memberId, reason: 'erasure request' });

  /** Ada (less active) wrongly merged into Bea, rows written in the window, undone. */
  async function wrongMergeUndone(options: { recompute?: boolean } = {}) {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    expect(merged.memberId).toBe(bea.memberId);
    await write(w, bea.memberId, 'window');
    await tick();
    await undo(w, merged.linkId as string, options.recompute ?? true);
    const adaNow = await memberOf(w, ada.identityId);
    expect(adaNow).not.toBe(ada.memberId);
    expect(await memberOf(w, bea.identityId)).toBe(bea.memberId);
    await write(w, bea.memberId, 'after-bea');
    await write(w, adaNow, 'after-ada');
    await tick();
    return { w, ada, bea, adaNow };
  }

  it('erasing A clears what was written on B’s id during the wrong merge, and nothing of B’s', async () => {
    const { w, ada, bea, adaNow } = await wrongMergeUndone();
    const result = await erase(w, adaNow);
    const after = await held(w, [ada.memberId, bea.memberId, adaNow]);
    expect(after[bea.memberId]).not.toContain('window');
    // A's own labels and note came onto B's id with the merge and stayed there.
    expect(after[bea.memberId]).not.toContain('ada');
    for (const kept of [
      'bea@private.example',
      'override of bea',
      'status of bea',
      'closed status of bea',
      'note on bea',
      'tag-bea',
      'value of bea',
      'override of after-bea',
      'note on after-bea',
      'tag-after-bea',
      'value of after-bea',
    ])
      expect(after[bea.memberId]).toContain(kept);
    expect(after[ada.memberId]).not.toContain('ada');
    expect(after[adaNow]).not.toContain('ada');
    expect(result.attribution.copies).toEqual(expect.arrayContaining([ada.memberId, bea.memberId]));
    expect(result.attribution.whole).toEqual([ada.memberId]);
    expect(result.attribution.unattributable).toEqual([]);
  });

  it('erasing B clears B’s id and the window, and leaves A’s history alone', async () => {
    const { w, ada, bea, adaNow } = await wrongMergeUndone();
    const before = await held(w, [ada.memberId, adaNow]);
    await erase(w, bea.memberId);
    const after = await held(w, [ada.memberId, bea.memberId, adaNow]);
    expect(after[bea.memberId]).not.toContain('bea');
    expect(after[bea.memberId]).not.toContain('window');
    // What came onto B's id with the merge was written against it while it
    // held both people's accounts: a copy of both, erased with either.
    expect(after[bea.memberId]).not.toContain('ada');
    expect(after[ada.memberId]).toBe(before[ada.memberId]);
    expect(after[adaNow]).toBe(before[adaNow]);
    expect(after[adaNow]).toContain('value of after-ada');
  });

  it('rebuilds the other id’s golden record even when nothing did after the split', async () => {
    const { w, bea, adaNow } = await wrongMergeUndone({ recompute: false });
    // Seed a retained golden record from an undo that left both people's
    // facts on B's id. Erasure must work even when no recompute has rebuilt
    // that record since the split.
    await t.db.tenant(w.ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { email: ['ada@private.example', 'bea@private.example'] } })
        .where(eq(schema.memberProfiles.memberId, bea.memberId)),
    );
    expect((await held(w, [bea.memberId]))[bea.memberId]).toContain('ada@private.example');
    await erase(w, adaNow);
    const after = await held(w, [bea.memberId]);
    expect(after[bea.memberId]).not.toContain('ada@private.example');
    expect(after[bea.memberId]).toContain('bea@private.example');
  });

  /*
   * Retained splits can hand the surviving id to the more active side.
   * When A keeps B's old id and B gets a fresh one, B's pre-merge history
   * sits on A's member.
   */
  async function idSwap() {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    const x = bea.memberId;
    await write(w, x, 'window');
    await t.db.tenant(w.ws, async (tx) => {
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 20 }, (_, i) => ({
          connectionId: w.connection,
          externalId: `late-${randomUUID()}-${i}`,
          identityId: ada.identityId,
          type: 'message',
          occurredAt: new Date(),
        })),
      );
    });
    await tick();
    await undo(w, merged.linkId as string);
    expect(await memberOf(w, ada.identityId)).toBe(x);
    const beaNow = await memberOf(w, bea.identityId);
    expect(beaNow).not.toBe(x);
    await write(w, x, 'after-ada');
    await write(w, beaNow, 'after-bea');
    await tick();
    return { w, ada, bea, x, beaNow };
  }

  it('id swap: erasing A, who now holds B’s old id, keeps B’s pre-merge history', async () => {
    const { w, ada, x, beaNow } = await idSwap();
    const before = await held(w, [beaNow]);
    expect(before[beaNow]).not.toContain('note on bea');
    await erase(w, x);
    const after = await held(w, [ada.memberId, x, beaNow]);
    for (const kept of ['override of bea', 'status of bea', 'closed status of bea'])
      expect(after[x]).toContain(kept);
    for (const gone of ['window', 'after-ada', 'ada']) expect(after[x]).not.toContain(gone);
    expect(after[ada.memberId]).not.toContain('ada');
    // Written about B on B's old id before A arrived: given back to B
    // rather than left on, or erased with, A's record.
    expect(after[x]).not.toContain('note on bea');
    for (const restored of ['note on bea', 'tag-bea', 'value of bea'])
      expect(after[beaNow]).toContain(restored);
    for (const gone of ['window', 'ada']) expect(after[beaNow]).not.toContain(gone);
    expect(after[beaNow]).toContain('note on after-bea');
  });

  it('id swap: a note that an erasure gave back comes back from the next merge too', async () => {
    const { w, x, beaNow } = await idSwap();
    await erase(w, x);
    expect((await held(w, [beaNow]))[beaNow]).toContain('note on bea');
    const cy = await person(w, 'cy', 50);
    await tick();
    const merged = await merge(w, cy.memberId, beaNow);
    const survivor = (await memberOf(w, cy.identityId)) as string;
    expect((await held(w, [survivor]))[survivor]).toContain('note on bea');
    await t.db.tenant(w.ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two', allowPinned: true }),
    );
    const cyNow = await memberOf(w, cy.identityId);
    expect((await held(w, [cyNow]))[cyNow]).not.toContain('on bea');
  });

  /*
   * After an id swap, B's notes, tags, explicit memberships and values
   * written while the id held only B's accounts belong to B. Erasing A
   * gives each back to B's member with its revisions and author; one
   * `member.labels_adopted` row lists the ids. A note written while the
   * id held both stays erased.
   */
  it('id swap: what was written about B on A’s erased id goes back to B, intact', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const x = bea.memberId;
    const author = { type: 'user' as const, id: 'author-of-bea-note' };
    const note = await t.db.tenant(w.ws, async (tx) => {
      const created = await addNote(
        tx,
        {
          targetType: 'member',
          targetId: x,
          body: 'first draft about bea',
          requestId: randomUUID(),
        },
        author,
      );
      await updateNote(tx, { note_id: created.id, body: 'second draft about bea' }, author);
      await addToSegment(tx, { segment: w.segment, memberIds: [x] });
      return created.id;
    });
    const noteBefore = await t.db.tenant(w.ws, async (tx) => ({
      note: (await tx.select().from(schema.notes).where(eq(schema.notes.id, note)))[0],
      revisions: await tx
        .select()
        .from(schema.noteRevisions)
        .where(eq(schema.noteRevisions.noteId, note)),
    }));
    expect(noteBefore.revisions.length).toBeGreaterThan(0);
    await tick();
    const merged = await merge(w, ada.memberId, x);
    const shared = await t.db.tenant(w.ws, async (tx) => {
      const created = await addNote(tx, {
        targetType: 'member',
        targetId: x,
        body: 'written while x held both',
        requestId: randomUUID(),
      });
      return created.id;
    });
    await t.db.tenant(w.ws, (tx) =>
      tx.insert(schema.activityEvents).values(
        Array.from({ length: 20 }, (_, i) => ({
          connectionId: w.connection,
          externalId: `late-${randomUUID()}-${i}`,
          identityId: ada.identityId,
          type: 'message',
          occurredAt: new Date(),
        })),
      ),
    );
    await tick();
    await undo(w, merged.linkId as string);
    expect(await memberOf(w, ada.identityId)).toBe(x);
    const beaNow = await memberOf(w, bea.identityId);
    const result = await erase(w, x);

    await t.db.tenant(w.ws, async (tx) => {
      const [moved] = await tx.select().from(schema.notes).where(eq(schema.notes.id, note));
      // Bea's now, and written on the erased id.
      expect(moved).toEqual({
        ...noteBefore.note,
        memberId: beaNow,
        originIdentityId: expect.any(String),
        originMemberId: noteBefore.note?.memberId,
      });
      expect(
        await tx.select().from(schema.noteRevisions).where(eq(schema.noteRevisions.noteId, note)),
      ).toEqual(noteBefore.revisions);
      const [inWindow] = await tx.select().from(schema.notes).where(eq(schema.notes.id, shared));
      expect(inWindow).toMatchObject({ memberId: x, body: null });
      const [segment] = await tx
        .select({ id: schema.segmentMemberships.id })
        .from(schema.segmentMemberships)
        .where(
          and(
            eq(schema.segmentMemberships.memberId, beaNow),
            eq(schema.segmentMemberships.segmentId, w.segment),
            isNull(schema.segmentMemberships.leftAt),
          ),
        );
      expect(segment).toBeDefined();
      const restored = await tx
        .select({ subjects: schema.auditEvents.subjects, reason: schema.auditEvents.reason })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'member.labels_adopted'),
            // Dated under the second transaction's lock.
            sql`${schema.auditEvents.createdAt} >= ${result.redactedAt}::timestamptz`,
            sql`${schema.auditEvents.subjects} @> ${JSON.stringify({ moves: [{ from: x }] })}::jsonb`,
          ),
        );
      expect(restored).toHaveLength(1);
      expect(restored[0]?.reason).toContain('restored by an erasure');
      expect(restored[0]?.subjects).toMatchObject({
        moves: [{ from: x, to: beaNow, notes: expect.arrayContaining([note]) }],
      });
      // Ids only: with the ids taken out, no word about Bea is left. A random
      // UUID can contain "bea", so checking it would cause a false failure.
      expect(
        JSON.stringify(restored[0]?.subjects).replace(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
          '',
        ),
      ).not.toContain('bea');
    });
    const after = await held(w, [x, beaNow]);
    for (const restored of ['second draft about bea', 'tag-bea', 'value of bea'])
      expect(after[beaNow]).toContain(restored);
    expect(after[x]).not.toContain('draft about bea');
    expect(result.tags).toBe(1);

    // A later erasure of B reads the restored rows back through the erased id.
    await erase(w, beaNow);
    const gone = await held(w, [x, beaNow]);
    for (const id of [x, beaNow]) expect(gone[id]).not.toContain('about bea');
  });

  it('id swap: erasing B reaches B’s pre-merge history on the id A kept', async () => {
    const { w, ada, x, beaNow } = await idSwap();
    const before = await held(w, [ada.memberId]);
    await erase(w, beaNow);
    const after = await held(w, [ada.memberId, x, beaNow]);
    for (const gone of ['override of bea', 'status of bea', 'note on bea', 'tag-bea', 'window'])
      expect(after[x]).not.toContain(gone);
    expect(after[beaNow]).not.toContain('bea');
    for (const kept of ['override of after-ada', 'note on after-ada', 'tag-after-ada'])
      expect(after[x]).toContain(kept);
    expect(after[ada.memberId]).toBe(before[ada.memberId]);
  });

  it('a chain A→B→C with the middle merge undone: C’s window goes with A and B', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const cy = await person(w, 'cy', 20);
    await t.db.tenant(w.ws, (tx) =>
      tx
        .update(schema.identities)
        .set({ firstSeen: new Date(Date.now() - 86_400_000) })
        .where(eq(schema.identities.id, bea.identityId)),
    );
    await tick();
    await merge(w, ada.memberId, bea.memberId);
    const second = await merge(w, bea.memberId, cy.memberId);
    expect(second.memberId).toBe(cy.memberId);
    await write(w, cy.memberId, 'window');
    await tick();
    await undo(w, second.linkId as string);
    const ab = await memberOf(w, ada.identityId);
    expect(await memberOf(w, bea.identityId)).toBe(ab);
    await write(w, cy.memberId, 'after-cy');
    await tick();
    await erase(w, ab);
    const after = await held(w, [ada.memberId, bea.memberId, cy.memberId, ab]);
    expect(after[cy.memberId]).not.toContain('window');
    for (const kept of ['override of cy', 'note on cy', 'tag-cy', 'override of after-cy'])
      expect(after[cy.memberId]).toContain(kept);
    for (const id of [ada.memberId, bea.memberId, ab]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('bea');
    }
  });

  /*
   * Ada has two accounts; one of them is split out of the merged member and
   * the other stays with Bea's. The split moved only some accounts, and the
   * erased member holds only the one it moved: Bea's id held an account of
   * the erased member until the split and not after it.
   */
  it('a partial split: the window ends when the erased member’s account left', async () => {
    const w = await world();
    const bea = await person(w, 'bea', 5);
    const ada = await person(w, 'ada', 1);
    const second = await t.db.tenant(w.ws, (tx) => seedIdentity(tx, w.connection));
    await tick();
    await merge(w, second.memberId, bea.memberId);
    await merge(w, ada.memberId, bea.memberId);
    await write(w, bea.memberId, 'window');
    await tick();
    const split = await t.db.tenant(w.ws, (tx) =>
      splitMemberIdentity(tx, ada.identityId, { by, reason: 'not her', allowPinned: true }),
    );
    expect(split.toMemberId).not.toBe(bea.memberId);
    expect(await memberOf(w, second.id)).toBe(bea.memberId);
    await tick();
    await write(w, bea.memberId, 'after-split');
    await tick();
    const [record] = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'identity.split')),
    );
    expect(record?.subjects).toMatchObject({
      moves: [{ to: split.toMemberId, identities: [ada.identityId] }],
      kept: [bea.identityId, second.id].sort(),
    });
    await erase(w, split.toMemberId);
    const after = await held(w, [bea.memberId]);
    expect(after[bea.memberId]).not.toContain('window');
    for (const kept of ['override of bea', 'override of after-split', 'note on after-split'])
      expect(after[bea.memberId]).toContain(kept);
  });

  it('a re-merge after the undo: the window on the other id goes with the person', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const cy = await person(w, 'cy', 20);
    await tick();
    const wrong = await merge(w, ada.memberId, bea.memberId);
    await write(w, bea.memberId, 'window');
    await tick();
    await undo(w, wrong.linkId as string);
    const adaNow = await memberOf(w, ada.identityId);
    const right = await merge(w, adaNow, cy.memberId);
    expect(right.memberId).toBe(cy.memberId);
    await erase(w, cy.memberId);
    const after = await held(w, [ada.memberId, adaNow, bea.memberId, cy.memberId]);
    expect(after[bea.memberId]).not.toContain('window');
    expect(after[bea.memberId]).toContain('override of bea');
    for (const id of [ada.memberId, adaNow, cy.memberId]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('cy');
    }
  });

  it('an earlier erasure does not blind a later one', async () => {
    const { w, ada, bea, adaNow } = await wrongMergeUndone();
    await erase(w, adaNow);
    let after = await held(w, [bea.memberId]);
    expect(after[bea.memberId]).toContain('override of bea');
    // The first erasure kept every membership row's `subjects`.
    const kept = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.split')),
    );
    expect(kept[0]?.subjects).toMatchObject({ moves: [{ identities: [ada.identityId] }] });
    await erase(w, bea.memberId);
    after = await held(w, [ada.memberId, bea.memberId, adaNow]);
    for (const id of [ada.memberId, bea.memberId, adaNow]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('bea');
    }
  });

  /*
   * A legacy split row can lack `moves`. A split only moves accounts off
   * `from` onto the members it names, so erasure reads the answer from
   * `from` and `to`, and says it did.
   */
  it('a legacy split without moves is read through its from and to, and listed', async () => {
    const { w, ada, bea, adaNow } = await wrongMergeUndone();
    const [split] = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ id: schema.auditEvents.id })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.split')),
    );
    // The log is append-only even to the superuser; a row of the old shape is
    // made by stepping round the trigger for this one statement.
    const c = await t.superuser.connect();
    try {
      await c.query('set session_replication_role = replica');
      await c.query(
        `update audit_events set subjects = subjects - 'moves' - 'kept' where id = $1`,
        [split?.id],
      );
    } finally {
      await c.query('reset session_replication_role');
      c.release();
    }
    const result = await erase(w, adaNow);
    expect(result.attribution.derivedSplits).toEqual([split?.id]);
    expect(result.attribution.unattributable).toEqual([]);
    const after = await held(w, [bea.memberId]);
    expect(after[bea.memberId]).not.toContain('window');
    expect(after[bea.memberId]).toContain('override of bea');
    expect(ada.memberId).not.toBe(adaNow);
  });

  /*
   * A legacy cache rebuild can say an account was repointed without saying
   * from where. Erasure cannot trace history past it, so it attributes
   * every row on the erased member, nothing on the ids it cannot see,
   * and records that fallback.
   */
  it('an unrecorded repoint falls back to the current holder and is flagged', async () => {
    const { w, bea, adaNow, ada } = await wrongMergeUndone();
    const rebuild = await t.db.tenant(w.ws, async (tx) => {
      const [row] = await tx
        .insert(schema.auditEvents)
        .values({
          action: 'cache.rebuilt',
          actorType: 'system',
          subjects: {
            diffs: 1,
            repointed: [ada.identityId],
            createdMembers: [],
            tombstoned: [],
          },
        })
        .returning({ id: schema.auditEvents.id });
      return row?.id as string;
    });
    await tick();
    const result = await erase(w, adaNow);
    expect(result.attribution.unattributable).toEqual([
      expect.objectContaining({
        identityId: ada.identityId,
        auditId: rebuild,
        reason: 'cache-rebuild-without-moves',
      }),
    ]);
    const [audit] = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ after: schema.auditEvents.after })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.id, result.auditId)),
    );
    expect(audit?.after).toMatchObject({
      attribution: { unattributable: [expect.objectContaining({ auditId: rebuild })] },
    });
    const after = await held(w, [bea.memberId, adaNow]);
    // Without recorded moves, B's id is attributed to its current holder.
    expect(after[bea.memberId]).toContain('override of window');
    expect(after[adaNow]).not.toContain('after-ada');
  });

  /*
   * A legacy merge row without `moved` names the members but not which
   * accounts moved. Erasure cannot tell whether ada's account came from
   * the loser, so its history stops there and is flagged. The loser is a
   * tombstone that may have held her account all its life, and nothing
   * else reaches it once the account is split off the survivor: erasure
   * clears it whole.
   */
  it('a legacy merge without moved takes its loser whole, and is listed', async () => {
    const { w, ada, bea, adaNow } = await wrongMergeUndone();
    const [merged] = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ id: schema.auditEvents.id })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.merged')),
    );
    const c = await t.superuser.connect();
    try {
      await c.query('set session_replication_role = replica');
      await c.query(`update audit_events set subjects = subjects - 'moved' where id = $1`, [
        merged?.id,
      ]);
    } finally {
      await c.query('reset session_replication_role');
      c.release();
    }
    expect((await held(w, [ada.memberId]))[ada.memberId]).toContain('ada');
    const result = await erase(w, adaNow);
    expect(result.attribution.unattributable).toEqual([
      expect.objectContaining({
        identityId: ada.identityId,
        auditId: merged?.id,
        reason: 'merge-without-moved',
      }),
    ]);
    expect(result.attribution.whole).toEqual([ada.memberId]);
    const after = await held(w, [ada.memberId, bea.memberId, adaNow]);
    expect(after[ada.memberId]).not.toContain('ada');
    expect(after[adaNow]).not.toContain('ada');
    // The survivor's window still opens at the merge: its own history stays.
    expect(after[bea.memberId]).not.toContain('window');
    expect(after[bea.memberId]).toContain('override of bea');
  });

  it('nothing personal is written to a membership row’s subjects', async () => {
    const { w } = await wrongMergeUndone();
    const rowsWritten = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ action: schema.auditEvents.action, subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(
          inArray(schema.auditEvents.action, [
            ...MEMBERSHIP_ACTIONS,
            'member.labels_adopted',
            'member.redacted',
          ]),
        ),
    );
    expect(rowsWritten.map((r) => r.action)).toEqual(
      expect.arrayContaining(['member.merged', 'member.split', 'member.labels_adopted']),
    );
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const leaves = (v: unknown): string[] =>
      typeof v === 'string'
        ? [v]
        : Array.isArray(v)
          ? v.flatMap(leaves)
          : v !== null && typeof v === 'object'
            ? Object.values(v).flatMap(leaves)
            : [];
    for (const row of rowsWritten)
      for (const leaf of leaves(row.subjects)) expect(leaf, row.action).toMatch(uuid);
  });
});
