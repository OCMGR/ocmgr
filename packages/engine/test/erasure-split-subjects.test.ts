/**
 * Erasure after an undone merge reaches exactly the erased person.
 *
 * A merge tombstones the loser, which keeps its last golden record, profile
 * overrides, audit snapshots and closed segment statuses. Undo gives the
 * split-off accounts a fresh member and leaves the loser's `merged_into` at
 * the survivor. Attribution from `merged_into` alone would miss A's frozen
 * record when erasing A after undo, and erase it with B instead. Both
 * directions are tested, with a plain merge and a chain.
 */
import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, inArray, sql } from 'drizzle-orm';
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
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { createSegment } from '../src/segments.js';
import { unmergeLink } from '../src/unmerge.js';
import { legacySplitAnchor } from './legacy-split.js';

const by = { type: 'user' as const, id: 'tester' };
const tick = () => new Promise((r) => setTimeout(r, 150));

describe.skipIf(databaseUrl() === null)('erasure subjects after an undone merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /**
   * One person per name, each with one account, an address, and the personal
   * rows a member id carries: a golden record, a retired override, a status
   * snapshot in the audit log and a status on a closed segment membership.
   * More activity wins a merge and keeps the id on a split, so the order is
   * fixed by `activity`.
   */
  type Person = { identityId: string; memberId: string };
  async function people<N extends string>(
    names: { name: N; activity: number }[],
  ): Promise<{ ws: string } & Record<N, Person>> {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const segment = await createSegment(tx, { name: 'Tracked' });
      const out = {} as Record<N, Person>;
      for (const { name, activity } of names) {
        const who = await seedIdentity(tx, connection, { activity });
        await tx.insert(schema.observations).values({
          identityId: who.id,
          ingestRunId: run,
          field: 'email',
          value: `${name}@private.example`,
          valueNorm: `${name}@private.example`,
          verified: true,
          observedAt: new Date(),
        });
        await recomputeProfiles(tx, [who.memberId]);
        await personalRows(tx, who.memberId, name, segment.id);
        out[name] = { identityId: who.id, memberId: who.memberId };
      }
      return out;
    });
    return { ws, ...seeded };
  }

  async function personalRows(tx: TenantTx, memberId: string, name: string, segmentId: string) {
    await tx.insert(schema.profileOverrides).values({
      memberId,
      field: 'name',
      value: `override of ${name}`,
      actorType: 'user',
      removedAt: new Date(),
    });
    await tx.insert(schema.auditEvents).values({
      action: 'segment.member_status_changed',
      actorType: 'user',
      subjects: { memberId, segmentId },
      after: { status: `status of ${name}` },
      reason: `why ${name}`,
    });
    await tx.insert(schema.segmentMemberships).values({
      segmentId,
      memberId,
      kind: 'explicit',
      leftAt: new Date(),
      status: `closed status of ${name}`,
    });
  }

  /** Everything personal still held on each member id, keyed by member id. */
  async function held(ws: string, memberIds: string[]) {
    return t.db.tenant(ws, async (tx) => {
      const profiles = await tx
        .select()
        .from(schema.memberProfiles)
        .where(inArray(schema.memberProfiles.memberId, memberIds));
      const overrides = await tx
        .select()
        .from(schema.profileOverrides)
        .where(inArray(schema.profileOverrides.memberId, memberIds));
      const statuses = await tx
        .select()
        .from(schema.segmentMemberships)
        .where(inArray(schema.segmentMemberships.memberId, memberIds));
      const audit = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'segment.member_status_changed'));
      const text = (memberId: string) =>
        JSON.stringify([
          profiles.filter((p) => p.memberId === memberId).map((p) => p.attrs),
          overrides.filter((o) => o.memberId === memberId).map((o) => o.value),
          statuses.filter((s) => s.memberId === memberId).map((s) => s.status),
          audit
            .filter((a) => (a.subjects as { memberId?: string }).memberId === memberId)
            .map((a) => [a.after, a.reason]),
        ]);
      return Object.fromEntries(memberIds.map((id) => [id, text(id)]));
    });
  }

  const memberOf = (ws: string, identityId: string) =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, identityId));
      return row?.memberId as string;
    });

  async function merge(ws: string, a: string, b: string) {
    // The rows above are written before the merge, not inside the erasure's
    // clock-skew margin of it, where a row counts for both sides.
    await tick();
    return t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'looked the same', actor: by }),
    );
  }
  async function undo(ws: string, linkId: string) {
    // Exercise retained history from releases whose splits reassigned ids by activity.
    await t.db.tenant(ws, (tx) => legacySplitAnchor(tx, linkId));
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, linkId, { by, reason: 'two people', allowPinned: true }),
    );
    // What a profile.recompute job does after a split.
    await t.db.tenant(ws, async (tx) => {
      const active = await tx
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(eq(schema.members.status, 'active'));
      await recomputeProfiles(
        tx,
        active.map((m) => m.id),
      );
    });
  }
  const erase = (ws: string, memberId: string) =>
    redactMember(t.db, ws, { memberId, reason: 'erasure request' });

  it('merge then erase: the survivor and the loser both go (unchanged)', async () => {
    const p = await people([
      { name: 'ada', activity: 1 },
      { name: 'bea', activity: 5 },
    ]);
    const merged = await merge(p.ws, p.ada.memberId, p.bea.memberId);
    expect(merged.memberId).toBe(p.bea.memberId);
    await erase(p.ws, p.ada.memberId);
    const after = await held(p.ws, [p.ada.memberId, p.bea.memberId]);
    for (const id of [p.ada.memberId, p.bea.memberId]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('bea');
    }
  });

  it('merge, undo, erase A: reaches A’s frozen record and leaves B’s alone', async () => {
    const p = await people([
      { name: 'ada', activity: 1 },
      { name: 'bea', activity: 5 },
    ]);
    const merged = await merge(p.ws, p.ada.memberId, p.bea.memberId);
    await undo(p.ws, merged.linkId as string);
    const adaNow = await memberOf(p.ws, p.ada.identityId);
    // The split gave A a fresh member; A's old one still points at B's.
    expect(adaNow).not.toBe(p.ada.memberId);
    expect(await memberOf(p.ws, p.bea.identityId)).toBe(p.bea.memberId);
    await erase(p.ws, adaNow);
    const after = await held(p.ws, [p.ada.memberId, p.bea.memberId, adaNow]);
    expect(after[p.ada.memberId]).not.toContain('ada');
    expect(after[adaNow]).not.toContain('ada');
    expect(after[p.bea.memberId]).toContain('bea@private.example');
    expect(after[p.bea.memberId]).toContain('override of bea');
    expect(after[p.bea.memberId]).toContain('status of bea');
    expect(after[p.bea.memberId]).toContain('closed status of bea');
  });

  it('merge, undo, erase B: leaves A’s frozen record alone', async () => {
    const p = await people([
      { name: 'ada', activity: 1 },
      { name: 'bea', activity: 5 },
    ]);
    const merged = await merge(p.ws, p.ada.memberId, p.bea.memberId);
    await undo(p.ws, merged.linkId as string);
    await erase(p.ws, p.bea.memberId);
    const after = await held(p.ws, [p.ada.memberId, p.bea.memberId]);
    expect(after[p.bea.memberId]).not.toContain('bea');
    expect(after[p.ada.memberId]).toContain('ada@private.example');
    expect(after[p.ada.memberId]).toContain('override of ada');
    expect(after[p.ada.memberId]).toContain('status of ada');
    expect(after[p.ada.memberId]).toContain('closed status of ada');
  });

  /*
   * A→B→C, then the B–C merge undone: A and B stay one person on a fresh
   * member, C keeps its id. Neither tombstone is C's.
   */
  it('a chain with its middle merge undone: each side reaches only its own tombstones', async () => {
    const p = await people([
      { name: 'ada', activity: 1 },
      { name: 'bea', activity: 5 },
      { name: 'cy', activity: 20 },
    ]);
    await merge(p.ws, p.ada.memberId, p.bea.memberId);
    const second = await merge(p.ws, p.bea.memberId, p.cy.memberId);
    expect(second.memberId).toBe(p.cy.memberId);
    await undo(p.ws, second.linkId as string);
    const abNow = await memberOf(p.ws, p.ada.identityId);
    expect(await memberOf(p.ws, p.bea.identityId)).toBe(abNow);
    expect(await memberOf(p.ws, p.cy.identityId)).toBe(p.cy.memberId);

    const ids = [p.ada.memberId, p.bea.memberId, p.cy.memberId, abNow];
    const before = await held(p.ws, ids);
    await erase(p.ws, p.cy.memberId);
    let after = await held(p.ws, ids);
    expect(after[p.cy.memberId]).not.toContain('cy');
    expect(after[p.ada.memberId]).toBe(before[p.ada.memberId]);
    expect(after[p.bea.memberId]).toBe(before[p.bea.memberId]);
    expect(after[abNow]).toBe(before[abNow]);

    await erase(p.ws, abNow);
    after = await held(p.ws, ids);
    for (const id of [p.ada.memberId, p.bea.memberId, abNow]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('bea');
    }
  });

  /*
   * A→B→C, then the A–B merge undone: A gets a fresh member and B's tombstone
   * — which died holding both A's and B's accounts — is a copy of both.
   */
  it('a chain with its first merge undone: a tombstone holding both is erased with either', async () => {
    const setup = async () => {
      const p = await people([
        { name: 'ada', activity: 1 },
        { name: 'bea', activity: 5 },
        { name: 'cy', activity: 20 },
      ]);
      const first = await merge(p.ws, p.ada.memberId, p.bea.memberId);
      // A merge links each member's first-seen account. Seeding all three in
      // one transaction would let the UUID tie-break choose A–C instead of
      // B–C. Make B's account older so undoing A–B leaves B on C.
      await t.db.tenant(p.ws, (tx) =>
        tx
          .update(schema.identities)
          .set({ firstSeen: new Date(Date.now() - 86_400_000) })
          .where(eq(schema.identities.id, p.bea.identityId)),
      );
      await merge(p.ws, p.bea.memberId, p.cy.memberId);
      await undo(p.ws, first.linkId as string);
      const adaNow = await memberOf(p.ws, p.ada.identityId);
      expect(adaNow).not.toBe(p.cy.memberId);
      expect(await memberOf(p.ws, p.bea.identityId)).toBe(p.cy.memberId);
      return { ...p, adaNow };
    };

    const a = await setup();
    await erase(a.ws, a.adaNow);
    let after = await held(a.ws, [a.ada.memberId, a.bea.memberId, a.cy.memberId]);
    expect(after[a.ada.memberId]).not.toContain('ada');
    expect(after[a.bea.memberId]).not.toContain('ada');
    expect(after[a.cy.memberId]).toContain('cy@private.example');
    expect(after[a.cy.memberId]).toContain('bea@private.example');

    const bc = await setup();
    const before = await held(bc.ws, [bc.ada.memberId]);
    await erase(bc.ws, bc.cy.memberId);
    after = await held(bc.ws, [bc.ada.memberId, bc.bea.memberId, bc.cy.memberId]);
    expect(after[bc.ada.memberId]).toBe(before[bc.ada.memberId]);
    expect(after[bc.ada.memberId]).toContain('ada@private.example');
    expect(after[bc.bea.memberId]).not.toContain('bea');
    expect(after[bc.cy.memberId]).not.toContain('cy');
  });

  /*
   * Erasure keeps every audit row's `subjects` (it nulls `before`, `after` and
   * `reason` only), so the `member.merged` row that attributes A's tombstone
   * survives B's erasure and still answers when A is erased later.
   */
  it('an earlier erasure of B does not blind a later erasure of A', async () => {
    const p = await people([
      { name: 'ada', activity: 1 },
      { name: 'bea', activity: 5 },
    ]);
    const merged = await merge(p.ws, p.ada.memberId, p.bea.memberId);
    await undo(p.ws, merged.linkId as string);
    const adaNow = await memberOf(p.ws, p.ada.identityId);
    await erase(p.ws, p.bea.memberId);
    let after = await held(p.ws, [p.ada.memberId]);
    expect(after[p.ada.memberId]).toContain('ada@private.example');
    await erase(p.ws, adaNow);
    after = await held(p.ws, [p.ada.memberId, adaNow, p.bea.memberId]);
    for (const id of [p.ada.memberId, adaNow, p.bea.memberId]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('bea');
    }
  });

  /*
   * A wrongly merged into B, undone, and A's fresh member then merged into C
   * (A and C are one person). Both of A's tombstones died holding A's account
   * and go with C's erasure; B's record stays.
   */
  it('a re-merge after an undo: both of the person’s tombstones go, the other’s stays', async () => {
    const p = await people([
      { name: 'ada', activity: 1 },
      { name: 'bea', activity: 5 },
      { name: 'cy', activity: 20 },
    ]);
    const wrong = await merge(p.ws, p.ada.memberId, p.bea.memberId);
    await undo(p.ws, wrong.linkId as string);
    const adaNow = await memberOf(p.ws, p.ada.identityId);
    const right = await merge(p.ws, adaNow, p.cy.memberId);
    expect(right.memberId).toBe(p.cy.memberId);
    const before = await held(p.ws, [p.bea.memberId]);
    await erase(p.ws, p.cy.memberId);
    const after = await held(p.ws, [p.ada.memberId, adaNow, p.bea.memberId, p.cy.memberId]);
    for (const id of [p.ada.memberId, adaNow, p.cy.memberId]) {
      expect(after[id]).not.toContain('ada');
      expect(after[id]).not.toContain('cy');
    }
    expect(after[p.bea.memberId]).toBe(before[p.bea.memberId]);
    expect(after[p.bea.memberId]).toContain('bea@private.example');
  });

  it('still follows merged_into for a tombstone no merge row accounts for', async () => {
    const p = await people([{ name: 'ada', activity: 1 }]);
    const alias = randomUUID();
    await t.db.tenant(p.ws, async (tx) => {
      await tx.insert(schema.members).values({
        id: alias,
        status: 'tombstone',
        mergedInto: p.ada.memberId,
      });
      await tx.execute(
        sql`insert into member_profiles (member_id, attrs) values (${alias}::uuid, '{"email":"old-ada@private.example"}')`,
      );
    });
    await erase(p.ws, p.ada.memberId);
    const after = await held(p.ws, [alias]);
    expect(after[alias]).not.toContain('ada');
  });
});
