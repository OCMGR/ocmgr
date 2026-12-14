/**
 * Adversarial scenarios for erasure by recorded membership windows.
 *
 * Each test builds one shape the rule "a row keyed on member id X and written
 * at w is a copy of the erased person when X held one of their accounts at w"
 * could get wrong, and says which way it would err: clearing the other
 * person's rows (over-erasure) or leaving the erased person's (under-erasure).
 */
import { randomUUID } from 'node:crypto';
import {
  adoptMemberLabels,
  rebuildMemberCache,
  SKEW_MS,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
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
import { ingest } from '../src/ingest.js';
import { applyLabelAssertions, setCustomField, tagMember, untagMember } from '../src/labels.js';
import { linkManualActor, manualConnection } from '../src/manual-activity.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote, updateNote } from '../src/notes.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { addToSegment, createSegment, removeFromSegment } from '../src/segments.js';
import { unmergeLink } from '../src/unmerge.js';

const by = { type: 'user' as const, id: 'tester' };
/*
 * Long enough that a row written before a tick and one written after it are on
 * opposite sides of every attribution margin, whichever of the host's and the
 * database's clocks is ahead and by up to the margin itself: a bound is widened
 * by SKEW_MS, and the two clocks can disagree by as much again. At 150 ms the
 * test tolerated 50 ms of skew; a Docker VM ahead by more than that erased
 * bea's own pre-merge note and tag (CI flake 2026-12-14).
 */
const TICK_MS = 2 * SKEW_MS + 50;
const tick = () => new Promise((r) => setTimeout(r, TICK_MS));

describe.skipIf(databaseUrl() === null)('erasure windows under adversarial histories', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  interface World {
    ws: string;
    connection: string;
    run: string;
    segment: string;
  }
  type Person = { identityId: string; memberId: string };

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
      await rows(tx, who.memberId, name);
      return { identityId: who.id, memberId: who.memberId };
    });
  }

  /** An override, a note and a tag on `memberId`, each saying `label`. */
  async function rows(tx: TenantTx, memberId: string, label: string, at?: Date) {
    await tx.insert(schema.profileOverrides).values({
      memberId,
      field: 'name',
      value: `override of ${label}`,
      actorType: 'user',
      removedAt: new Date(),
      ...(at === undefined ? {} : { createdAt: at }),
    });
    if (at !== undefined) return;
    await addNote(
      tx,
      {
        targetType: 'member',
        targetId: memberId,
        body: `note on ${label}`,
        requestId: randomUUID(),
      },
      by,
    );
    await tagMember(tx, { memberId, tag: `tag-${label}` });
  }
  const write = (w: World, memberId: string, label: string, at?: Date) =>
    t.db.tenant(w.ws, (tx) => rows(tx, memberId, label, at));

  /** Every override value, note body, tag name and custom value on each id. */
  async function held(w: World, memberIds: string[]) {
    return t.db.tenant(w.ws, async (tx) => {
      const out: Record<string, string> = {};
      for (const id of memberIds) {
        const found = (
          await tx.execute<{ v: string | null }>(sql`
            select value as v from profile_overrides where member_id = ${id}::uuid
            union all select body from notes where member_id = ${id}::uuid
            union all select r.body from note_revisions r join notes n on n.id = r.note_id where n.member_id = ${id}::uuid
            union all select t.name from member_tags mt join tags t on t.id = mt.tag_id where mt.member_id = ${id}::uuid
            union all select value from member_custom_values where member_id = ${id}::uuid
            union all select status from segment_memberships where member_id = ${id}::uuid
          `)
        ).rows;
        out[id] = found
          .map((r) => r.v ?? '')
          .sort()
          .join('|');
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

  const lastAudit = (w: World, action: string) =>
    t.db.tenant(w.ws, async (tx) => {
      const [row] = await tx
        .select({ at: schema.auditEvents.createdAt })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, action))
        .orderBy(sql`created_at desc`)
        .limit(1);
      return row?.at as Date;
    });

  async function merge(w: World, a: string, b: string) {
    const merged = await t.db.tenant(w.ws, (tx) =>
      mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'looked the same', actor: by }),
    );
    await tick();
    return merged;
  }
  async function undo(w: World, linkId: string) {
    await t.db.tenant(w.ws, (tx) =>
      unmergeLink(tx, linkId, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
  }
  const erase = (w: World, memberId: string) =>
    redactMember(t.db, w.ws, { memberId, reason: 'erasure request' });

  /*
   * A manual activity actor is created on an existing member and linked to
   * that member's oldest account. Created on the survivor during a wrong
   * merge, it can leave with the loser's account on undo. Its membership
   * window must start at creation; extending it backwards would erase the
   * survivor's own pre-merge history with the loser.
   */
  it('a manual actor created on the survivor during the window does not date back', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    await tick();
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    expect(merged.memberId).toBe(bea.memberId);
    const actor = await t.db.tenant(w.ws, async (tx) => {
      const connectionId = await manualConnection(tx);
      return linkManualActor(
        tx,
        {
          member_id: bea.memberId,
          id: 'm-1',
          type: 'meetup',
          title: 'Spoke at the meetup',
          occurred_at: new Date().toISOString(),
        },
        connectionId,
        by,
      );
    });
    await tick();
    await write(w, bea.memberId, 'window');
    await tick();
    await undo(w, merged.linkId as string);
    const adaNow = await memberOf(w, ada.identityId);
    expect(adaNow).not.toBe(bea.memberId);
    // The actor went with the account it was anchored to.
    expect(await memberOf(w, actor.id)).toBe(adaNow);
    await erase(w, adaNow);
    const after = await held(w, [bea.memberId]);
    for (const kept of ['override of bea', 'note on bea', 'tag-bea'])
      expect(after[bea.memberId]).toContain(kept);
    expect(after[bea.memberId]).not.toContain('override of window');
  });

  /*
   * Membership rows use the application's clock, most rows the database's;
   * these clocks can disagree by milliseconds. A write just after a merge
   * can be dated before it, or one just before a split dated after it.
   * The attribution margin must include those writes or the erased person's
   * copy would remain on the other id.
   */
  it('rows within a few milliseconds of skew of a merge or a split still count', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    const mergedAt = await lastAudit(w, 'member.merged');
    await write(w, bea.memberId, 'skew-merge', new Date(mergedAt.getTime() - 8));
    await undo(w, merged.linkId as string);
    const splitAt = await lastAudit(w, 'member.split');
    await write(w, bea.memberId, 'skew-split', new Date(splitAt.getTime() + 8));
    const adaNow = await memberOf(w, ada.identityId);
    await erase(w, adaNow);
    const after = await held(w, [bea.memberId]);
    expect(after[bea.memberId]).not.toContain('skew-merge');
    expect(after[bea.memberId]).not.toContain('skew-split');
    expect(after[bea.memberId]).toContain('override of bea');
  });

  it('a row written exactly at the merge instant is a copy of both', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    const mergedAt = await lastAudit(w, 'member.merged');
    await write(w, bea.memberId, 'instant', mergedAt);
    await undo(w, merged.linkId as string);
    await erase(w, await memberOf(w, ada.identityId));
    const after = await held(w, [bea.memberId]);
    expect(after[bea.memberId]).not.toContain('instant');
    expect(after[bea.memberId]).toContain('override of bea');
  });

  /*
   * A chain of three merges, two of them undone, in either order. What the
   * third person's id held before ada arrived, and after she left, is theirs.
   */
  for (const order of ['inner first', 'outer first'] as const)
    it(`a chain of three with two merges undone, ${order}`, async () => {
      const w = await world();
      const ada = await person(w, 'ada', 1);
      const bea = await person(w, 'bea', 5);
      const cy = await person(w, 'cy', 20);
      await tick();
      const inner = await merge(w, ada.memberId, bea.memberId);
      const outer = await merge(w, inner.memberId, cy.memberId);
      const top = outer.memberId;
      await write(w, top, 'window');
      await tick();
      const [first, second] =
        order === 'inner first' ? [inner.linkId, outer.linkId] : [outer.linkId, inner.linkId];
      await undo(w, first as string);
      const adaMid = await memberOf(w, ada.identityId);
      await write(w, adaMid, 'middle');
      await tick();
      await undo(w, second as string);
      const [adaNow, beaNow, cyNow] = await Promise.all([
        memberOf(w, ada.identityId),
        memberOf(w, bea.identityId),
        memberOf(w, cy.identityId),
      ]);
      expect(new Set([adaNow, beaNow, cyNow]).size).toBe(3);
      await write(w, cyNow, 'after-cy');
      await write(w, beaNow, 'after-bea');
      await tick();
      const before = await held(w, [beaNow]);
      await erase(w, adaNow);
      const after = await held(w, [cyNow, beaNow, adaMid]);
      expect(after[cyNow]).not.toContain('override of window');
      for (const kept of ['override of cy', 'note on cy', 'override of after-cy'])
        expect(after[cyNow]).toContain(kept);
      // Written while the middle id held ada's account.
      expect(after[adaMid]).not.toContain('override of middle');
      if (beaNow !== adaMid && beaNow !== top) expect(after[beaNow]).toBe(before[beaNow]);
      expect(after[beaNow]).toContain('override of after-bea');
    });

  it('a tag carried by the merge and re-added by a person after the split stays', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await undo(w, merged.linkId as string);
    await t.db.tenant(w.ws, (tx) => untagMember(tx, { memberId: bea.memberId, tag: 'tag-ada' }));
    await tick();
    await t.db.tenant(w.ws, (tx) => tagMember(tx, { memberId: bea.memberId, tag: 'tag-ada' }));
    await tick();
    await erase(w, await memberOf(w, ada.identityId));
    expect((await held(w, [bea.memberId]))[bea.memberId]).toContain('tag-ada');
  });

  it('a value rewritten in the window and again after the split is the survivor’s', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const set = (value: string) =>
      t.db.tenant(w.ws, (tx) =>
        setCustomField(tx, { memberId: bea.memberId, field: 'city', value }),
      );
    await set('city of bea');
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await set('city of the window');
    await tick();
    await undo(w, merged.linkId as string);
    await set('city of bea again');
    await tick();
    await erase(w, await memberOf(w, ada.identityId));
    expect((await held(w, [bea.memberId]))[bea.memberId]).toContain('city of bea again');
  });

  /*
   * A value holds only its latest content. A value first set inside the
   * window and rewritten after the split is the survivor's own; its
   * `created_at` must not make it a copy of the erased person.
   */
  it('a value created in the window and rewritten after the split is the survivor’s', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const set = (value: string) =>
      t.db.tenant(w.ws, (tx) =>
        setCustomField(tx, { memberId: bea.memberId, field: 'city', value }),
      );
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await set('city of the window');
    await tick();
    await undo(w, merged.linkId as string);
    await set('city of bea after');
    await tick();
    await erase(w, await memberOf(w, ada.identityId));
    expect((await held(w, [bea.memberId]))[bea.memberId]).toContain('city of bea after');
  });

  /*
   * A Common Room migration supplies the extraction's time as `now`.
   * A value overwritten on the survivor inside the window must use a
   * write stamp, or the extraction time could put it before the merge.
   */
  it('a value an import overwrote inside the window goes, whatever time the import claimed', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await t.db.tenant(w.ws, (tx) =>
      setCustomField(tx, { memberId: bea.memberId, field: 'city', value: 'city of bea' }),
    );
    const extracted = new Date(Date.now() - 3_600_000);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await t.db.tenant(w.ws, (tx) =>
      applyLabelAssertions(
        tx,
        [{ kind: 'custom', externalId: 'imported', key: 'city', value: 'city from the import' }],
        new Map([['imported', bea.identityId]]),
        { historical: true, now: extracted },
      ),
    );
    await tick();
    await undo(w, merged.linkId as string);
    expect((await held(w, [bea.memberId]))[bea.memberId]).toContain('city from the import');
    await erase(w, await memberOf(w, ada.identityId));
    expect((await held(w, [bea.memberId]))[bea.memberId]).not.toContain('city from the import');
  });

  it('a note written on A before the merge and edited on B after the split goes with either', async () => {
    for (const erased of ['ada', 'bea'] as const) {
      const w = await world();
      const ada = await person(w, 'ada', 1);
      const bea = await person(w, 'bea', 5);
      await tick();
      const merged = await merge(w, ada.memberId, bea.memberId);
      await undo(w, merged.linkId as string);
      const [note] = await t.db.tenant(w.ws, (tx) =>
        tx
          .select({ id: schema.notes.id })
          .from(schema.notes)
          .where(
            and(eq(schema.notes.memberId, bea.memberId), eq(schema.notes.body, 'note on ada')),
          ),
      );
      expect(note).toBeDefined();
      await t.db.tenant(w.ws, (tx) =>
        updateNote(tx, { note_id: note?.id as string, body: 'edited about bea' }, by),
      );
      await tick();
      await erase(w, erased === 'ada' ? await memberOf(w, ada.identityId) : bea.memberId);
      const after = (await held(w, [bea.memberId]))[bea.memberId] as string;
      expect(after).not.toContain('note on ada');
      expect(after).not.toContain('edited about bea');
    }
  });

  it('segment statuses: set before the merge stays, set inside the window goes', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const other = await t.db.tenant(w.ws, (tx) => createSegment(tx, { name: 'Other' }));
    const status = (segmentId: string, label: string) =>
      t.db.tenant(w.ws, async (tx) => {
        await tx.insert(schema.auditEvents).values({
          action: 'segment.member_status_changed',
          actorType: 'user',
          subjects: { memberId: bea.memberId, segmentId },
          after: { status: label },
        });
        await tx
          .update(schema.segmentMemberships)
          .set({ status: label })
          .where(
            and(
              eq(schema.segmentMemberships.memberId, bea.memberId),
              eq(schema.segmentMemberships.segmentId, segmentId),
            ),
          );
      });
    await t.db.tenant(w.ws, (tx) =>
      tx.insert(schema.segmentMemberships).values([
        { segmentId: w.segment, memberId: bea.memberId, kind: 'explicit' },
        { segmentId: other.id, memberId: bea.memberId, kind: 'explicit' },
      ]),
    );
    await status(w.segment, 'status set before');
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await status(other.id, 'status set inside');
    await tick();
    await undo(w, merged.linkId as string);
    await t.db.tenant(w.ws, (tx) =>
      tx
        .update(schema.segmentMemberships)
        .set({ leftAt: new Date() })
        .where(eq(schema.segmentMemberships.memberId, bea.memberId)),
    );
    await tick();
    await erase(w, await memberOf(w, ada.identityId));
    const after = (await held(w, [bea.memberId]))[bea.memberId] as string;
    expect(after).toContain('status set before');
    expect(after).not.toContain('status set inside');
  });

  it('an outbound event snapshotted inside the window goes, whenever it occurred', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const before = new Date(Date.now() - 60_000);
    const event = (label: string, createdAt: Date) =>
      t.db.tenant(w.ws, async (tx) => {
        const [row] = await tx
          .insert(schema.outboundEvents)
          .values({
            topic: 'member.updated',
            payload: { member_id: bea.memberId, label },
            occurredAt: before,
            createdAt,
          })
          .returning({ id: schema.outboundEvents.id });
        return row?.id as string;
      });
    const pre = await event('pre', before);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    const inside = await event('inside', new Date());
    await tick();
    await undo(w, merged.linkId as string);
    await erase(w, await memberOf(w, ada.identityId));
    const redacted = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ id: schema.outboundEvents.id, redactedAt: schema.outboundEvents.redactedAt })
        .from(schema.outboundEvents)
        .where(sql`${schema.outboundEvents.id} in (${pre}::uuid, ${inside}::uuid)`),
    );
    const state = Object.fromEntries(redacted.map((r) => [r.id, r.redactedAt !== null]));
    expect(state[pre]).toBe(false);
    expect(state[inside]).toBe(true);
  });

  /*
   * `activity.created` carries the activity's own time as `occurred_at`.
   * The other person's activity imported after the split, dated inside the
   * wrong merge, names only them; its snapshot is taken after the id stops
   * holding ada's account.
   */
  it('an activity event written after the split stays, whenever the activity happened', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    const inWindow = new Date();
    await tick();
    await undo(w, merged.linkId as string);
    await tick();
    const event = (topic: string) =>
      t.db.tenant(w.ws, async (tx) => {
        const [row] = await tx
          .insert(schema.outboundEvents)
          .values({
            topic,
            payload: { member_id: bea.memberId, identity_id: bea.identityId },
            occurredAt: inWindow,
          })
          .returning({ id: schema.outboundEvents.id });
        return row?.id as string;
      });
    const activity = await event('activity.created');
    // A writer's own clock: `occurred_at` is when it was written, and counts.
    const updated = await event('member.updated');
    await erase(w, await memberOf(w, ada.identityId));
    const rows = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ id: schema.outboundEvents.id, redactedAt: schema.outboundEvents.redactedAt })
        .from(schema.outboundEvents)
        .where(sql`${schema.outboundEvents.id} in (${activity}::uuid, ${updated}::uuid)`),
    );
    const state = Object.fromEntries(rows.map((r) => [r.id, r.redactedAt !== null]));
    expect(state[activity]).toBe(false);
    expect(state[updated]).toBe(true);
  });

  /*
   * The first transaction decides which tags, memberships and values on
   * other ids are the person's; the second removes them. A row removed and
   * recreated, or a value rewritten, between those transactions belongs to
   * the new write and must survive even when its key matches.
   * Driven deterministically: the writes commit after the destructive
   * transaction and before the cleanup one starts.
   */
  it('labels written on the other id between the two transactions stay', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await t.db.tenant(w.ws, async (tx) => {
      await tagMember(tx, { memberId: bea.memberId, tag: 'tag-window' });
      await addToSegment(tx, { segment: w.segment, memberIds: [bea.memberId] });
      await setCustomField(tx, { memberId: bea.memberId, field: 'city', value: 'city of window' });
    });
    await tick();
    await undo(w, merged.linkId as string);
    const adaNow = await memberOf(w, ada.identityId);
    let between = false;
    const racing: TenantDb = {
      ...t.db,
      redactor: async (workspaceId, run) => {
        const result = await t.db.redactor(workspaceId, run);
        await t.db.tenant(w.ws, async (tx) => {
          await untagMember(tx, { memberId: bea.memberId, tag: 'tag-window' });
          await removeFromSegment(tx, { segment: w.segment, memberIds: [bea.memberId] });
        });
        await tick();
        await t.db.tenant(w.ws, async (tx) => {
          await tagMember(tx, { memberId: bea.memberId, tag: 'tag-window' });
          await addToSegment(tx, { segment: w.segment, memberIds: [bea.memberId] });
          await setCustomField(tx, { memberId: bea.memberId, field: 'city', value: 'city of bea' });
        });
        between = true;
        return result;
      },
    };
    const result = await redactMember(racing, w.ws, { memberId: adaNow, reason: 'erasure' });
    expect(between).toBe(true);
    // The first transaction counted the window's three rows on bea's id.
    expect(result.attribution.copies).toContain(bea.memberId);
    const after = (await held(w, [bea.memberId]))[bea.memberId] as string;
    expect(after).toContain('tag-window');
    expect(after).toContain('city of bea');
    const [membership] = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ segmentId: schema.segmentMembers.segmentId })
        .from(schema.segmentMembers)
        .where(eq(schema.segmentMembers.memberId, bea.memberId)),
    );
    expect(membership?.segmentId).toBe(w.segment);
    const open = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ id: schema.segmentMemberships.id })
        .from(schema.segmentMemberships)
        .where(
          and(
            eq(schema.segmentMemberships.memberId, bea.memberId),
            eq(schema.segmentMemberships.segmentId, w.segment),
            sql`${schema.segmentMemberships.leftAt} is null`,
          ),
        ),
    );
    expect(open).toHaveLength(1);
  });

  it('a member erased twice: the second erasure succeeds and reaches no further', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await undo(w, merged.linkId as string);
    const adaNow = await memberOf(w, ada.identityId);
    await erase(w, adaNow);
    const once = await held(w, [bea.memberId]);
    const again = await erase(w, adaNow);
    expect(again.memberId).toBe(adaNow);
    expect(await held(w, [bea.memberId])).toEqual(once);
    expect(once[bea.memberId]).toContain('override of bea');
  });

  it('an erased person returning as a new account is a new scope', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    await undo(w, merged.linkId as string);
    await erase(w, await memberOf(w, ada.identityId));
    const kept = await held(w, [bea.memberId]);
    const back = await person(w, 'ada-again', 1);
    await tick();
    const result = await erase(w, back.memberId);
    expect(result.attribution.copies).toEqual([]);
    expect(await held(w, [bea.memberId])).toEqual(kept);
  });

  /*
   * A tag written on cy's id while it holds ada's account can stay after
   * undo and be carried by later merges through ids that never held ada's
   * accounts. The `member.labels_adopted` walk must reach the end of that
   * chain, without a fixed round limit leaving a copy behind.
   */
  it('a tag carried through a chain longer than sixteen merges still goes', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const cy = await person(w, 'cy', 5);
    await tick();
    const merged = await merge(w, ada.memberId, cy.memberId);
    expect(merged.memberId).toBe(cy.memberId);
    await t.db.tenant(w.ws, (tx) => tagMember(tx, { memberId: cy.memberId, tag: 'tag-window' }));
    await tick();
    await undo(w, merged.linkId as string);
    expect(await memberOf(w, cy.identityId)).toBe(cy.memberId);
    const chain = await t.db.tenant(w.ws, async (tx) => {
      const out: string[] = [];
      for (let i = 0; i < 20; i++) out.push((await seedIdentity(tx, w.connection)).memberId);
      return out;
    });
    const base = Date.now();
    let from = cy.memberId;
    for (const [i, to] of chain.entries()) {
      await t.db.tenant(w.ws, (tx) => adoptMemberLabels(tx, [{ from, to }], new Date(base + i)));
      from = to;
    }
    const end = chain.at(-1) as string;
    expect((await held(w, [end]))[end]).toContain('tag-window');
    await tick();
    await erase(w, await memberOf(w, ada.identityId));
    const after = (await held(w, [end]))[end] as string;
    expect(after).not.toContain('tag-window');
    expect(after).toContain('tag-cy');
  });

  /*
   * A cache rebuild that moves an account off a pre-existing member the cache
   * had wrongly put it on. The wrong write is not recorded, so the erasure
   * cannot say when it began; it cannot have begun before the account existed.
   */
  it('a cache rebuild off a pre-existing member does not date that member back', async () => {
    const w = await world();
    const cy = await person(w, 'cy', 20);
    await tick();
    const ada = await person(w, 'ada', 1);
    await tick();
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      cy.memberId,
      ada.identityId,
    ]);
    await write(w, cy.memberId, 'corrupt');
    await tick();
    await t.db.tenant(w.ws, (tx) => rebuildMemberCache(tx, w.ws, { apply: true }));
    const adaNow = await memberOf(w, ada.identityId);
    expect(adaNow).not.toBe(cy.memberId);
    await tick();
    await erase(w, adaNow);
    const after = (await held(w, [cy.memberId]))[cy.memberId] as string;
    expect(after).toContain('override of cy');
    expect(after).not.toContain('override of corrupt');
  });

  /*
   * The member ada's account was created on can keep her rows after an
   * unrecorded write puts the account on cy's member. A repair records only
   * where it moves the account from, so erasure also reads the creation
   * member from `identity.created` to reach her earlier rows.
   */
  async function corruptedAndRepaired(w: World, viaIngest: boolean, startedEarlierMs = 0) {
    const cy = await person(w, 'cy', 20);
    await tick();
    const ada = viaIngest
      ? await t.db.tenant(w.ws, async (tx) => {
          const ingested = await ingest(tx, {
            connectionId: w.connection,
            ingestRunId: w.run,
            activities: [],
            fragments: [
              {
                source: 'github',
                connectionId: w.connection,
                externalId: 'ada-account',
                field: 'email',
                value: 'ada@private.example',
                verified: true,
                observedAt: new Date().toISOString(),
                ingestRunId: w.run,
              },
            ],
          });
          const identityId = ingested.touchedIdentityIds[0] as string;
          const [row] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.id, identityId));
          await rows(tx, row?.memberId as string, 'ada');
          return { identityId, memberId: row?.memberId as string };
        })
      : await person(w, 'ada', 1);
    /*
     * An ingest page stamps its accounts and their members with `now()`, the
     * start of its transaction, and its creation events with the clock when
     * it writes them, at the end. A page that queued behind a long holder of
     * the graph lock started that long before its events.
     */
    if (startedEarlierMs > 0) {
      const earlier = `${startedEarlierMs} milliseconds`;
      // cy's member is older than the page, as it was older than ada's account.
      await t.superuser.query(
        'update members set created_at = created_at - $1::interval where id = $2',
        [`${2 * startedEarlierMs} milliseconds`, cy.memberId],
      );
      await t.superuser.query(
        'update identities set created_at = created_at - $1::interval where id = $2',
        [earlier, ada.identityId],
      );
      await t.superuser.query(
        'update members set created_at = created_at - $1::interval where id = $2',
        [earlier, ada.memberId],
      );
    }
    await tick();
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      cy.memberId,
      ada.identityId,
    ]);
    await tick();
    await t.db.tenant(w.ws, (tx) => rebuildMemberCache(tx, w.ws, { apply: true }));
    const adaNow = await memberOf(w, ada.identityId);
    expect(adaNow).not.toBe(cy.memberId);
    expect(adaNow).not.toBe(ada.memberId);
    await tick();
    return { ada, cy, adaNow };
  }

  it('after a cache repair, the member the account was created on is reached', async () => {
    const w = await world();
    const { ada, cy, adaNow } = await corruptedAndRepaired(w, true);
    expect((await held(w, [ada.memberId]))[ada.memberId]).toContain('ada');
    const result = await erase(w, adaNow);
    expect(result.attribution.copies).toContain(ada.memberId);
    expect(result.attribution.unattributable).toEqual([]);
    expect((await held(w, [ada.memberId]))[ada.memberId]).not.toContain('ada');
    expect((await held(w, [cy.memberId]))[cy.memberId]).toContain('override of cy');
  });

  /*
   * Nothing bounds an ingest transaction's length: its accounts can be
   * stamped at its start, before waiting for the graph lock behind a
   * `match --all` or rebuild, and its events at its end. A creation-event
   * read must not use a fixed interval after `created_at`. The repair can
   * only see the account after commit, so its time is a valid upper bound.
   */
  it('reaches the creation member when the page that created the account ran long', async () => {
    const w = await world();
    const { ada, adaNow } = await corruptedAndRepaired(w, true, 2 * 60 * 60 * 1000);
    const result = await erase(w, adaNow);
    expect(result.attribution.unattributable).toEqual([]);
    expect(result.attribution.copies).toContain(ada.memberId);
    expect((await held(w, [ada.memberId]))[ada.memberId]).not.toContain('ada');
  });

  it('after a cache repair with no creation event, the erasure says it could not tell', async () => {
    const w = await world();
    const { ada, adaNow } = await corruptedAndRepaired(w, false);
    const result = await erase(w, adaNow);
    expect(result.attribution.unattributable).toEqual([
      expect.objectContaining({ identityId: ada.identityId, reason: 'creation-member-unknown' }),
    ]);
  });
});
