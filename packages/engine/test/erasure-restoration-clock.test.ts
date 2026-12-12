/**
 * What an erasure gives back to another member is a write onto
 * that member, dated and announced like one.
 *
 * - The carry (`member.labels_adopted`) and the statuses the
 *   re-evaluation sets (`segment.member_status_changed`) are dated by a clock
 *   read under the second transaction's lock, not by the erasure's own `now`,
 *   read before its first transaction queued. A merge onto the restoration
 *   target that commits in between would otherwise open its window after
 *   them, and an erasure of the merged-in person after the merge is undone
 *   would leave them.
 * - The member given its tags and values back is announced
 *   (`member.updated`), so a destination or a member sink's far record
 *   (ADR 0031) ends with its labels as they are; the erased id is not.
 */
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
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
import { setCustomField, tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { createSegment } from '../src/segments.js';
import { unmergeLink } from '../src/unmerge.js';
import { legacySplitAnchor } from './legacy-split.js';

const by = { type: 'user' as const, id: 'tester' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tick = () => sleep(150);

describe.skipIf(databaseUrl() === null)('an erasure’s restoration is a dated write', () => {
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
  }

  async function world(): Promise<World> {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      return { ws, connection, run };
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

  const memberOf = (w: World, identityId: string) =>
    t.db.tenant(w.ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, identityId));
      return row?.memberId as string;
    });

  const merge = (tx: TenantTx, a: string, b: string) =>
    mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'looked the same', actor: by });

  /**
   * Bea holds id x and is tagged there; Ada is merged in and is the more
   * active, so the undo leaves Ada on x and moves Bea to a fresh id. Erasing
   * Ada then gives Bea's tag back to Bea's new id.
   */
  async function idSwap(w: World) {
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const x = bea.memberId;
    await t.db.tenant(w.ws, (tx) => tagMember(tx, { memberId: x, tag: 'bea-tag' }));
    await tick();
    const merged = await t.db.tenant(w.ws, (tx) => merge(tx, ada.memberId, x));
    await t.db.tenant(w.ws, (tx) =>
      tx.insert(schema.activityEvents).values(
        Array.from({ length: 20 }, (_, i) => ({
          connectionId: w.connection,
          externalId: `ada-${i}-${Math.random()}`,
          identityId: ada.identityId,
          type: 'message',
          occurredAt: new Date(),
        })),
      ),
    );
    await tick();
    // Retained pre-upgrade history could transfer an id by activity.
    await t.db.tenant(w.ws, async (tx) => {
      await legacySplitAnchor(tx, merged.linkId as string);
      await unmergeLink(tx, merged.linkId as string, {
        by,
        reason: 'two people',
        allowPinned: true,
      });
    });
    await tick();
    expect(await memberOf(w, ada.identityId)).toBe(x);
    const beaNow = await memberOf(w, bea.identityId);
    expect(beaNow).not.toBe(x);
    return { ada, bea, x, beaNow };
  }

  it('dates the carry and its statuses after a merge onto the target that committed first', async () => {
    const w = await world();
    const { ada, bea, x, beaNow } = await idSwap(w);
    // Cat, who is tagged; a segment Bea's restored tag puts her in, with a
    // status Cat's tag (carried onto Bea's id by the merge below) satisfies.
    const cat = await person(w, 'cat', 1);
    await t.db.tenant(w.ws, async (tx) => {
      await tagMember(tx, { memberId: cat.memberId, tag: 'cat-tag' });
      await createSegment(tx, {
        name: 'Restored',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['bea-tag'] } },
        statuses: [
          {
            key: 'hot',
            label: 'Hot',
            tone: 'healthy',
            filter: { field: 'contact.tags', op: 'any_of', value: ['cat-tag'] },
          },
        ],
      });
    });
    await tick();

    // A merge of Cat onto Bea's id holds the lock when the erasure is asked
    // for, and stamps once it has held it for a while.
    let locked!: () => void;
    const holding = new Promise<void>((r) => {
      locked = r;
    });
    const merging = t.db.tenant(w.ws, async (tx) => {
      await lockWorkspace(tx);
      locked();
      await sleep(400);
      return merge(tx, cat.memberId, beaNow);
    });
    await holding;
    const erasing = redactMember(t.db, w.ws, { memberId: x, reason: 'erasure request' });
    const [merged] = await Promise.all([merging, erasing]);
    expect(merged.memberId).toBe(beaNow);

    const stamps = await t.db.tenant(w.ws, async (tx) => {
      const rows = await tx
        .select({
          action: schema.auditEvents.action,
          createdAt: schema.auditEvents.createdAt,
          subjects: schema.auditEvents.subjects,
        })
        .from(schema.auditEvents)
        .where(
          sql`${schema.auditEvents.action} in ('member.merged', 'member.labels_adopted', 'segment.member_status_changed')`,
        );
      const mergeAt = rows.find(
        (r) =>
          r.action === 'member.merged' && (r.subjects as { loser?: string }).loser === cat.memberId,
      )?.createdAt as Date;
      const restored = rows.find(
        (r) =>
          r.action === 'member.labels_adopted' &&
          JSON.stringify(r.subjects).includes(`"from":"${x}"`),
      );
      const status = rows.find(
        (r) =>
          r.action === 'segment.member_status_changed' &&
          (r.subjects as { memberId?: string }).memberId === beaNow,
      );
      return { mergeAt, restored: restored?.createdAt, status: status?.createdAt };
    });
    expect(stamps.restored).toBeDefined();
    expect(stamps.status).toBeDefined();
    // Both written after the merge that held the lock, not before it.
    expect(stamps.restored?.getTime()).toBeGreaterThanOrEqual(stamps.mergeAt.getTime());
    expect(stamps.status?.getTime()).toBeGreaterThanOrEqual(stamps.mergeAt.getTime());

    // So undoing Cat's merge and erasing Cat takes the status Cat's data set,
    // here the snapshot of it on the audit log.
    await tick();
    // Retained pre-upgrade history could transfer an id by activity.
    await t.db.tenant(w.ws, async (tx) => {
      await legacySplitAnchor(tx, merged.linkId as string);
      await unmergeLink(tx, merged.linkId as string, {
        by,
        reason: 'two people',
        allowPinned: true,
      });
    });
    await tick();
    const catNow = await memberOf(w, cat.identityId);
    expect(catNow).not.toBe(beaNow);
    expect(await memberOf(w, bea.identityId)).toBe(beaNow);
    await redactMember(t.db, w.ws, { memberId: catNow, reason: 'erasure request' });
    await t.db.tenant(w.ws, async (tx) => {
      const snapshots = await tx
        .select({ after: schema.auditEvents.after })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'segment.member_status_changed'),
            sql`${schema.auditEvents.subjects} ->> 'memberId' = ${beaNow}`,
          ),
        );
      expect(snapshots.length).toBeGreaterThan(0);
      expect(snapshots.map((s) => s.after)).toEqual(snapshots.map(() => null));
    });
    expect(ada.memberId).toBeDefined();
  });
  it('announces the member given its labels back, and not the erased id', async () => {
    const w = await world();
    const ada = await person(w, 'ada', 1);
    const bea = await person(w, 'bea', 5);
    const x = bea.memberId;
    await t.db.tenant(w.ws, async (tx) => {
      await tagMember(tx, { memberId: x, tag: 'bea-tag' });
      await setCustomField(tx, { memberId: x, field: 'city', value: 'Bea’s city' });
    });
    await tick();
    const merged = await t.db.tenant(w.ws, (tx) => merge(tx, ada.memberId, x));
    await t.db.tenant(w.ws, (tx) =>
      tx.insert(schema.activityEvents).values(
        Array.from({ length: 20 }, (_, i) => ({
          connectionId: w.connection,
          externalId: `ada-${i}-${Math.random()}`,
          identityId: ada.identityId,
          type: 'message',
          occurredAt: new Date(),
        })),
      ),
    );
    await tick();
    // Retained pre-upgrade history could transfer an id by activity.
    await t.db.tenant(w.ws, async (tx) => {
      await legacySplitAnchor(tx, merged.linkId as string);
      await unmergeLink(tx, merged.linkId as string, {
        by,
        reason: 'two people',
        allowPinned: true,
      });
    });
    await tick();
    const beaNow = await memberOf(w, bea.identityId);
    expect(beaNow).not.toBe(x);
    const before = new Date();
    await redactMember(t.db, w.ws, { memberId: x, reason: 'erasure request' });
    await t.db.tenant(w.ws, async (tx) => {
      // Given back…
      const tags = (
        await tx.execute<{ name: string }>(sql`
          select t.name from member_tags mt join tags t on t.id = mt.tag_id
          where mt.member_id = ${beaNow}::uuid`)
      ).rows.map((r) => r.name);
      expect(tags).toEqual(['bea-tag']);
      // …and announced, with what changed.
      const updates = await tx
        .select({ payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents)
        .where(
          and(
            eq(schema.outboundEvents.topic, 'member.updated'),
            sql`${schema.outboundEvents.createdAt} >= ${before.toISOString()}::timestamptz`,
          ),
        );
      const forBea = updates
        .map((u) => u.payload as { member_id: string; changed: string[] })
        .filter((p) => p.member_id === beaNow);
      const changed = new Set(forBea.flatMap((p) => p.changed));
      expect(changed.has('tags')).toBe(true);
      expect(changed.has('custom_fields')).toBe(true);
      expect(
        updates.some(
          (u) =>
            u.payload.member_id === beaNow &&
            JSON.stringify(u.payload.tags_added) === '["bea-tag"]' &&
            JSON.stringify(u.payload.custom_fields) === '["city"]',
        ),
      ).toBe(true);
      expect(JSON.stringify(updates)).not.toContain('Bea’s city');
      // The erased id's departures are not announced.
      expect(updates.filter((u) => (u.payload as { member_id: string }).member_id === x)).toEqual(
        [],
      );
    });
  });
});
