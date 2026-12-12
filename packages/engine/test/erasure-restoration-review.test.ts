/**
 * Adversarial scenarios for what an erasure gives back.
 *
 * A note, tag, explicit membership or value on the erased id that the window
 * rule does not attribute to the erased person moves to the member holding
 * the accounts it was written about — but only when every write of it names
 * one active, unerased member, and never with anything written while the id
 * held the erased person's accounts.
 */
import { randomUUID } from 'node:crypto';
import { erasureSubjects, rebuildMemberCache, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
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
import { createTag, setCustomField, tagMember, untagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { addNote, setSegmentMemberStatus, updateNote } from '../src/notes.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { addToSegment, createSegment } from '../src/segments.js';
import { splitMemberIdentity, unmergeLink } from '../src/unmerge.js';
import { legacySplitAnchor } from './legacy-split.js';

const by = { type: 'user' as const, id: 'tester' };
const tick = () => new Promise((r) => setTimeout(r, 150));

describe.skipIf(databaseUrl() === null)('what an erasure gives back, under review', () => {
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
      return { identityId: who.id, memberId: who.memberId };
    });
  }

  const activity = (w: World, identityId: string, n: number) =>
    t.db.tenant(w.ws, (tx) =>
      tx.insert(schema.activityEvents).values(
        Array.from({ length: n }, (_, i) => ({
          connectionId: w.connection,
          externalId: `late-${randomUUID()}-${i}`,
          identityId,
          type: 'message',
          occurredAt: new Date(),
        })),
      ),
    );

  /** Note bodies, revision bodies, tag names, values and explicit statuses on each id. */
  async function held(w: World, memberIds: string[]) {
    return t.db.tenant(w.ws, async (tx) => {
      const out: Record<string, string> = {};
      for (const id of memberIds) {
        const found = (
          await tx.execute<{ v: string | null }>(sql`
            select body as v from notes where member_id = ${id}::uuid
            union all select r.body from note_revisions r join notes n on n.id = r.note_id where n.member_id = ${id}::uuid
            union all select t.name from member_tags mt join tags t on t.id = mt.tag_id where mt.member_id = ${id}::uuid
            union all select value from member_custom_values where member_id = ${id}::uuid
            union all select status from segment_members where member_id = ${id}::uuid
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

  async function merge(w: World, a: string, b: string, wait = true) {
    const merged = await t.db.tenant(w.ws, (tx) =>
      mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'looked the same', actor: by }),
    );
    if (wait) await tick();
    return merged;
  }
  async function undo(w: World, linkId: string) {
    // Exercise retained history from releases whose splits reassigned ids by activity.
    await t.db.tenant(w.ws, (tx) => legacySplitAnchor(tx, linkId));
    await t.db.tenant(w.ws, (tx) =>
      unmergeLink(tx, linkId, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
  }
  const erase = (w: World, memberId: string) =>
    redactMember(t.db, w.ws, { memberId, reason: 'erasure request' });

  /** The `member.labels_adopted` rows that moved something off the erased id. */
  const restorationRows = (w: World, erased: string) =>
    t.db.tenant(w.ws, (tx) =>
      tx
        .select({ subjects: schema.auditEvents.subjects, after: schema.auditEvents.after })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'member.labels_adopted'),
            sql`${schema.auditEvents.subjects} @> ${JSON.stringify({ moves: [{ from: erased }] })}::jsonb`,
          ),
        ),
    );

  /**
   * bea holds id x; `before` writes on x about her; ada is merged in (and
   * `during` runs); the merge is undone with ada the more active, so ada keeps
   * x and bea moves to a fresh id. Then `after` writes on x about ada.
   */
  async function idSwap(
    w: World,
    steps: {
      before?: (tx: TenantTx, x: string) => Promise<unknown>;
      mergeAt?: 'now' | 'tick';
      during?: (tx: TenantTx, x: string) => Promise<unknown>;
      after?: (tx: TenantTx, x: string) => Promise<unknown>;
    },
  ) {
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const x = bea.memberId;
    if (steps.before) await t.db.tenant(w.ws, (tx) => steps.before?.(tx, x) as Promise<unknown>);
    if (steps.mergeAt !== 'now') await tick();
    const merged = await merge(w, ada.memberId, x);
    if (steps.during) await t.db.tenant(w.ws, (tx) => steps.during?.(tx, x) as Promise<unknown>);
    await activity(w, ada.identityId, 20);
    await tick();
    await undo(w, merged.linkId as string);
    expect(await memberOf(w, ada.identityId)).toBe(x);
    const beaNow = await memberOf(w, bea.identityId);
    expect(beaNow).not.toBe(x);
    if (steps.after) await t.db.tenant(w.ws, (tx) => steps.after?.(tx, x) as Promise<unknown>);
    await tick();
    return { ada, bea, x, beaNow };
  }

  /*
   * A status lives on the explicit membership row it was set on, and moves
   * with it. One set on bea's membership while ada held the id is ada's: it
   * must not travel to bea with the membership.
   */
  it('a status set on the membership while the erased person held the id does not travel', async () => {
    const w = await world();
    const { x, beaNow } = await idSwap(w, {
      before: (tx, x) => addToSegment(tx, { segment: w.segment, memberIds: [x] }),
      after: (tx, x) =>
        setSegmentMemberStatus(
          tx,
          { segment: w.segment, memberId: x, status: 'status about ada' },
          by,
        ),
    });
    expect((await held(w, [x]))[x]).toContain('status about ada');
    await erase(w, x);
    const after = await held(w, [x, beaNow]);
    for (const id of [x, beaNow]) expect(after[id]).not.toContain('status about ada');
  });

  /*
   * A note written about bea, then edited while its id held bea's and cy's
   * accounts, names two people who are two members now: it stays where the
   * erasure leaves it rather than becoming bea's alone (ADR 0016).
   */
  it('a note edited while its id held two other people is not given to one of them', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const cy = await person(w, 'cy', 5);
    const x = bea.memberId;
    const note = await t.db.tenant(w.ws, async (tx) => {
      const created = await addNote(
        tx,
        { targetType: 'member', targetId: x, body: 'about bea', requestId: randomUUID() },
        by,
      );
      return created.id;
    });
    await tick();
    await merge(w, cy.memberId, x);
    await t.db.tenant(w.ws, (tx) =>
      updateNote(tx, { note_id: note, body: 'about bea and cy' }, by),
    );
    await tick();
    await merge(w, ada.memberId, x);
    await activity(w, ada.identityId, 40);
    await tick();
    // Seed retained pre-upgrade history that leaves x with Ada after Bea and
    // Cy are split out. Current splits preserve the anchor, but erasure must
    // still handle the ambiguous note in this historical state.
    await t.db.tenant(w.ws, (tx) =>
      tx
        .update(schema.members)
        .set({ anchorIdentityId: ada.identityId })
        .where(eq(schema.members.id, x)),
    );
    for (const who of [bea, cy]) {
      await t.db.tenant(w.ws, (tx) =>
        splitMemberIdentity(tx, who.identityId, { by, reason: 'not the same', allowPinned: true }),
      );
      await tick();
    }
    expect(await memberOf(w, ada.identityId)).toBe(x);
    const beaNow = await memberOf(w, bea.identityId);
    const cyNow = await memberOf(w, cy.identityId);
    expect(new Set([x, beaNow, cyNow]).size).toBe(3);
    await erase(w, x);
    const [row] = await t.db.tenant(w.ws, (tx) =>
      tx.select().from(schema.notes).where(eq(schema.notes.id, note)),
    );
    expect(row?.memberId).toBe(x);
    const remaining = await held(w, [beaNow, cyNow]);
    for (const id of [beaNow, cyNow]) expect(remaining[id]).not.toContain('about bea and cy');
  });

  /*
   * A row written within the clock-skew margin of the merge is a copy of both
   * people, by the rule: it is erased, never handed to the other one.
   */
  it('a tag written within the skew margin before the merge is erased, not given back', async () => {
    const w = await world();
    const { x, beaNow } = await idSwap(w, {
      before: (tx, x) => tagMember(tx, { memberId: x, tag: 'tag-at-the-edge' }),
      mergeAt: 'now',
    });
    const [tagged] = await t.db
      .tenant(w.ws, (tx) =>
        tx.execute<{ gap: number }>(sql`
        select extract(epoch from (a.created_at - mt.created_at)) * 1000 as gap
        from member_tags mt join tags t on t.id = mt.tag_id, audit_events a
        where t.name = 'tag-at-the-edge' and a.action = 'member.merged'
      `),
      )
      .then((r) => r.rows);
    expect(Math.abs(Number(tagged?.gap))).toBeLessThan(100);
    await erase(w, x);
    const after = await held(w, [x, beaNow]);
    for (const id of [x, beaNow]) expect(after[id]).not.toContain('tag-at-the-edge');
  });

  it('a tag removed from the id before the swap does not come back', async () => {
    const w = await world();
    const { x, beaNow } = await idSwap(w, {
      before: (tx, x) => tagMember(tx, { memberId: x, tag: 'tag-removed' }),
      during: (tx, x) => untagMember(tx, { memberId: x, tag: 'tag-removed' }),
    });
    await erase(w, x);
    const after = await held(w, [x, beaNow]);
    for (const id of [x, beaNow]) expect(after[id]).not.toContain('tag-removed');
  });

  it('the other person erased first: nothing is given back to an erased record', async () => {
    const w = await world();
    const { x, beaNow } = await idSwap(w, {
      before: async (tx, x) => {
        await tagMember(tx, { memberId: x, tag: 'tag-bea' });
        await addNote(tx, {
          targetType: 'member',
          targetId: x,
          body: 'note on bea',
          requestId: randomUUID(),
        });
      },
    });
    await erase(w, beaNow);
    await erase(w, x);
    const after = await held(w, [x, beaNow]);
    for (const id of [x, beaNow]) {
      expect(after[id]).not.toContain('tag-bea');
      expect(after[id]).not.toContain('note on bea');
    }
    expect(await restorationRows(w, x)).toEqual([]);
  });

  it('an explicit membership of a filter segment comes back explicit, once', async () => {
    const w = await world();
    await t.db.tenant(w.ws, (tx) => createTag(tx, { name: 'champion' }));
    const champions = await t.db.tenant(w.ws, (tx) =>
      createSegment(tx, {
        name: 'Champions',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
      }),
    );
    const { x, beaNow } = await idSwap(w, {
      before: async (tx, x) => {
        await tagMember(tx, { memberId: x, tag: 'champion' });
        await addToSegment(tx, { segment: champions.id, memberIds: [x] });
      },
    });
    await erase(w, x);
    const open = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({
          memberId: schema.segmentMemberships.memberId,
          kind: schema.segmentMemberships.kind,
        })
        .from(schema.segmentMemberships)
        .where(
          and(
            eq(schema.segmentMemberships.segmentId, champions.id),
            isNull(schema.segmentMemberships.leftAt),
          ),
        ),
    );
    expect(open).toEqual([{ memberId: beaNow, kind: 'both' }]);
  });

  it('an erasure run again gives nothing back twice', async () => {
    const w = await world();
    const { x, beaNow } = await idSwap(w, {
      before: (tx, x) => tagMember(tx, { memberId: x, tag: 'tag-bea' }),
    });
    await erase(w, x);
    const once = await held(w, [x, beaNow]);
    await erase(w, x);
    expect(await held(w, [x, beaNow])).toEqual(once);
    expect(once[beaNow]).toContain('tag-bea');
    expect(await restorationRows(w, x)).toHaveLength(1);
  });

  it('the restoration row names ids and counts, never a value', async () => {
    const w = await world();
    const { x, beaNow } = await idSwap(w, {
      before: async (tx, x) => {
        await setCustomField(tx, { memberId: x, field: 'city', value: 'old city of bea' });
        await tagMember(tx, { memberId: x, tag: 'tag-bea' });
        await setSegmentMemberStatus(
          tx,
          { segment: w.segment, memberId: x, status: 'old status of bea' },
          by,
        );
      },
    });
    await t.db.tenant(w.ws, async (tx) => {
      await setCustomField(tx, { memberId: beaNow, field: 'city', value: 'new city of bea' });
      await setSegmentMemberStatus(
        tx,
        { segment: w.segment, memberId: beaNow, status: 'new status of bea' },
        by,
      );
    });
    await erase(w, x);
    const rows = await restorationRows(w, x);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({
      kept: [expect.objectContaining({ from: x, to: beaNow })],
      statusesKept: [expect.objectContaining({ from: x, to: beaNow })],
    });
    expect(JSON.stringify(rows)).not.toContain('city of bea');
    expect(JSON.stringify(rows)).not.toContain('status of bea');
  });

  /*
   * An account's `identity.created` event names its creation member. The
   * sink sweep asks for that member after erasure has redacted the event,
   * so the answer must survive it.
   */
  it('the creation member is still reached after the creation event was redacted', async () => {
    const w = await world();
    const cy = await person(w, 'cy', 20);
    await tick();
    const ada = await t.db.tenant(w.ws, async (tx) => {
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
      return { identityId, memberId: row?.memberId as string };
    });
    await tick();
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      cy.memberId,
      ada.identityId,
    ]);
    await tick();
    await t.db.tenant(w.ws, (tx) => rebuildMemberCache(tx, w.ws, { apply: true }));
    const adaNow = await memberOf(w, ada.identityId);
    await tick();
    const during = await t.db.tenant(w.ws, (tx) => erasureSubjects(tx, [adaNow]));
    expect(during.memberIds).toContain(ada.memberId);
    await erase(w, adaNow);
    const later = await t.db.tenant(w.ws, (tx) =>
      erasureSubjects(tx, [adaNow], { accounts: [ada.identityId] }),
    );
    expect(later.memberIds).toContain(ada.memberId);
    expect(later.legacy.unattributable).toEqual([]);
    expect(later.windows.filter((x) => x.memberId === ada.memberId)).toEqual(
      during.windows.filter((x) => x.memberId === ada.memberId),
    );
  });

  /*
   * The erasure removes a tag from another id that held the person's accounts
   * for a while. Whoever holds that id now no longer has the tag, so a filter
   * segment selecting it no longer selects them.
   */
  it('another id that loses a label to the erasure leaves the filter segment it selected', async () => {
    const w = await world();
    await t.db.tenant(w.ws, (tx) => createTag(tx, { name: 'champion' }));
    const champions = await t.db.tenant(w.ws, (tx) =>
      createSegment(tx, {
        name: 'Champions',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
      }),
    );
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    await tick();
    const merged = await merge(w, ada.memberId, bea.memberId);
    expect(merged.memberId).toBe(bea.memberId);
    await t.db.tenant(w.ws, (tx) => tagMember(tx, { memberId: bea.memberId, tag: 'champion' }));
    await tick();
    await undo(w, merged.linkId as string);
    const adaNow = await memberOf(w, ada.identityId);
    const open = () =>
      t.db.tenant(w.ws, (tx) =>
        tx
          .select({ memberId: schema.segmentMemberships.memberId })
          .from(schema.segmentMemberships)
          .where(
            and(
              eq(schema.segmentMemberships.segmentId, champions.id),
              isNull(schema.segmentMemberships.leftAt),
            ),
          ),
      );
    expect(await open()).toEqual([{ memberId: bea.memberId }]);
    await erase(w, adaNow);
    expect((await held(w, [bea.memberId]))[bea.memberId]).not.toContain('champion');
    expect(await open()).toEqual([]);
  });

  /*
   * Both history walks must terminate on cycles and still reach every
   * member: accounts and labels can move back and forth between members,
   * including moves at one instant that point at each other.
   */
  it('a history that moves an account and its labels back and forth still ends', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const a = ada.memberId;
    const { b, c, tag } = await t.db.tenant(w.ws, async (tx) => {
      const [m1] = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows;
      const [m2] = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows;
      const tagged = await tagMember(tx, { memberId: a, tag: 'tag-ada' });
      return { b: m1?.id as string, c: m2?.id as string, tag: tagged.tagId };
    });
    const base = Date.now() + 1_000;
    const rebuilt = (from: string, to: string, at: number) =>
      t.db.tenant(w.ws, (tx) =>
        tx.insert(schema.auditEvents).values({
          action: 'cache.rebuilt',
          actorType: 'system',
          subjects: { moves: [{ from, to, identities: [ada.identityId] }], tombstoned: [] },
          createdAt: new Date(at),
        }),
      );
    // Two moves at one instant pointing at each other, then back and forth.
    await rebuilt(a, b, base);
    await rebuilt(b, a, base);
    await rebuilt(a, b, base + 200);
    await rebuilt(b, a, base + 400);
    await rebuilt(a, b, base + 600);
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      b,
      ada.identityId,
    ]);
    const carried = (from: string, to: string) =>
      t.db.tenant(w.ws, (tx) =>
        tx.insert(schema.auditEvents).values({
          action: 'member.labels_adopted',
          actorType: 'system',
          subjects: {
            moves: [{ from, to, tags: [tag], segments: [], notes: [], customFields: [] }],
          },
          createdAt: new Date(base + 800),
        }),
      );
    await carried(a, c);
    await carried(c, a);
    await new Promise((r) => setTimeout(r, Math.max(0, base + 900 - Date.now())));
    const result = await erase(w, b);
    expect(result.attribution.copies).toContain(a);
    expect((await held(w, [a]))[a]).not.toContain('tag-ada');
  });

  /*
   * The loser of a legacy merge is whole, and so is the loser
   * of a legacy merge into it.
   */
  it('a chain of legacy merges takes every loser on it whole', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const cy = await person(w, 'cy', 3);
    const bea = await person(w, 'bea', 5);
    // Overrides never move between members, so each stays on the id it was written on.
    const note = (memberId: string, body: string) =>
      t.db.tenant(w.ws, (tx) =>
        tx
          .insert(schema.profileOverrides)
          .values({ memberId, field: 'name', value: body, actorType: 'user' }),
      );
    await note(ada.memberId, 'frozen on ada');
    await note(bea.memberId, 'bea before');
    await tick();
    await merge(w, ada.memberId, cy.memberId);
    await note(cy.memberId, 'frozen on cy');
    const second = await merge(w, cy.memberId, bea.memberId);
    expect(second.memberId).toBe(bea.memberId);
    const c = await t.superuser.connect();
    try {
      await c.query('set session_replication_role = replica');
      await c.query(
        `update audit_events set subjects = subjects - 'moved' where action = 'member.merged' and workspace_id = $1`,
        [w.ws],
      );
    } finally {
      await c.query('reset session_replication_role');
      c.release();
    }
    await t.db.tenant(w.ws, (tx) =>
      splitMemberIdentity(tx, ada.identityId, { by, reason: 'not the same', allowPinned: true }),
    );
    await tick();
    const adaNow = await memberOf(w, ada.identityId);
    const result = await erase(w, adaNow);
    expect(result.attribution.whole).toEqual(expect.arrayContaining([ada.memberId, cy.memberId]));
    const after = await t.db.tenant(w.ws, (tx) =>
      tx.execute<{ body: string }>(sql`select value as body from profile_overrides`),
    );
    const bodies = after.rows.map((r) => r.body);
    expect(bodies).not.toContain('frozen on ada');
    expect(bodies).not.toContain('frozen on cy');
    expect(bodies).toContain('bea before');
  });
});
