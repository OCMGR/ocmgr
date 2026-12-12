/**
 * Cluster mutations against the database: merge, split, round-trips, and the
 * nightly rebuild-and-diff reporting zero drift after random link/unlink runs.
 */
import { components } from '@ocmgr/core';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebuildMemberCache, splitIdentity, unlink } from '../src/cluster.js';
import * as schema from '../src/schema/index.js';
import type { TenantTx } from '../src/tenant.js';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from './harness.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function openLinks(tx: TenantTx) {
  return tx.select().from(schema.links).where(isNull(schema.links.removedAt));
}

/** Identity → member as cached, for a set of identities. */
async function cachedMembers(tx: TenantTx, ids: readonly string[]): Promise<Map<string, string>> {
  const rows = await tx
    .select({ id: schema.identities.id, memberId: schema.identities.memberId })
    .from(schema.identities);
  return new Map(rows.filter((r) => ids.includes(r.id)).map((r) => [r.id, r.memberId]));
}

describe.skipIf(databaseUrl() === null)('cluster mutations', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
  });
  afterAll(async () => {
    await t?.close();
  });

  it('link across members merges into the higher-activity survivor and tombstones the loser', async () => {
    const { a, b, r } = await t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connectionId, { activity: 1 });
      const b = await seedIdentity(tx, connectionId, { activity: 5 });
      const r = await linkPair(tx, a.id, b.id);
      return { a, b, r };
    });
    expect(r.events).toEqual([
      {
        type: 'member.merged',
        survivor: b.memberId,
        loser: a.memberId,
        moved: [a.id],
        linkId: r.linkId,
      },
    ]);
    expect(r.audit.map((x) => x.action)).toEqual(['link.added', 'member.merged']);
    expect(r.auditIds).toHaveLength(2);
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, a.id)).toBe(b.memberId);
      expect(await memberOf(tx, b.id)).toBe(b.memberId);
      const [loser] = await tx
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, a.memberId));
      expect(loser?.status).toBe('tombstone');
      expect(loser?.mergedInto).toBe(b.memberId);
      const audit = await tx
        .select({ action: schema.auditEvents.action, subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(inArray(schema.auditEvents.id, r.auditIds));
      expect(audit.map((x) => x.action).sort()).toEqual(['link.added', 'member.merged']);
      expect(audit.find((x) => x.action === 'member.merged')?.subjects).toMatchObject({
        survivor: b.memberId,
        loser: a.memberId,
        moved: [a.id],
      });
    });
  });

  it('link within a member records the link without an event; unlinking a redundant link changes nothing', async () => {
    const { a, b, c, third } = await t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const c = await seedIdentity(tx, connectionId);
      await linkPair(tx, a.id, b.id);
      await linkPair(tx, b.id, c.id);
      const third = await linkPair(tx, a.id, c.id);
      return { a, b, c, third };
    });
    expect(third.events).toEqual([]);
    expect(third.audit.map((x) => x.action)).toEqual(['link.added']);
    const r = await t.db.tenant(ws, (tx) => unlink(tx, third.linkId, { by: userActor }));
    expect(r.events).toEqual([]);
    expect(r.audit.map((x) => x.action)).toEqual(['link.removed']);
    const m = await t.db.tenant(ws, async (tx) => [
      await memberOf(tx, a.id),
      await memberOf(tx, b.id),
      await memberOf(tx, c.id),
    ]);
    expect(new Set(m).size).toBe(1);
    // A second unlink of the same link is a no-op.
    const again = await t.db.tenant(ws, (tx) => unlink(tx, third.linkId, { by: userActor }));
    expect(again).toEqual({ events: [], audit: [], auditIds: [] });
  });

  it('linking a pair that is already openly linked returns that link and writes nothing', async () => {
    // Two `match.identity` jobs, one per side of a pair, both decide to link
    // it from a graph read before the workspace lock; the second must not hit
    // `links_open_pair_key` and fail. Same order and reversed order.
    const { first, again, reversed, linkRows } = await t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const first = await linkPair(tx, a.id, b.id);
      const again = await linkPair(tx, a.id, b.id);
      const reversed = await linkPair(tx, b.id, a.id);
      const [x, y] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
      const linkRows = await tx
        .select({ id: schema.links.id })
        .from(schema.links)
        .where(
          and(
            eq(schema.links.aIdentityId, x),
            eq(schema.links.bIdentityId, y),
            isNull(schema.links.removedAt),
          ),
        );
      return { first, again, reversed, linkRows };
    });
    expect(first.redundant).toBeUndefined();
    expect(first.events.map((e) => e.type)).toEqual(['member.merged']);
    expect(again).toEqual({
      linkId: first.linkId,
      events: [],
      audit: [],
      auditIds: [],
      redundant: true,
    });
    expect(reversed).toEqual(again);
    expect(linkRows.map((r) => r.id)).toEqual([first.linkId]);
  });

  it('link → merge → unlink → split restores the components', async () => {
    const seeded = await t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connectionId, { activity: 4 });
      const b = await seedIdentity(tx, connectionId, { activity: 2 });
      const c = await seedIdentity(tx, connectionId, { activity: 1 });
      const ab = await linkPair(tx, a.id, b.id);
      const bc = await linkPair(tx, b.id, c.id);
      return { a, b, c, ab, bc };
    });
    const { a, b, c, ab, bc } = seeded;
    await t.db.tenant(ws, async (tx) => {
      const m = await cachedMembers(tx, [a.id, b.id, c.id]);
      expect(new Set(m.values())).toEqual(new Set([a.memberId]));
    });

    const split1 = await t.db.tenant(ws, (tx) =>
      unlink(tx, bc.linkId, { by: userActor, reason: 'nope' }),
    );
    expect(split1.events).toHaveLength(1);
    const ev = split1.events[0];
    if (ev?.type !== 'member.split') throw new Error('expected member.split');
    expect(ev.from).toBe(a.memberId);
    expect(ev.to).toHaveLength(1);
    const cMember = ev.to[0] as string;
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, a.id)).toBe(a.memberId);
      expect(await memberOf(tx, b.id)).toBe(a.memberId);
      expect(await memberOf(tx, c.id)).toBe(cMember);
      const [fresh] = await tx.select().from(schema.members).where(eq(schema.members.id, cMember));
      expect(fresh?.status).toBe('active');
    });

    const split2 = await t.db.tenant(ws, (tx) => splitIdentity(tx, b.id, { by: userActor }));
    expect(split2.audit.map((x) => x.action)).toEqual(['identity.split']);
    const rec = split2.audit[0];
    if (rec?.action !== 'identity.split') throw new Error('expected identity.split');
    expect(rec.removedLinkIds).toEqual([ab.linkId]);
    await t.db.tenant(ws, async (tx) => {
      const m = await cachedMembers(tx, [a.id, b.id, c.id]);
      expect(m.get(a.id)).toBe(a.memberId);
      expect(new Set(m.values()).size).toBe(3);
      const open = await openLinks(tx);
      const touching = open.filter((l) => [a.id, b.id, c.id].includes(l.aIdentityId));
      expect(touching).toEqual([]);
      expect((await rebuildMemberCache(tx, ws)).diffs).toEqual([]);
    });
  });

  it('rebuildMemberCache reports zero diff after random link/unlink sequences', async () => {
    const rnd = mulberry32(42);
    const ids = await t.db.tenant(ws, async (tx) => {
      const out: string[] = [];
      for (let i = 0; i < 10; i++) {
        out.push((await seedIdentity(tx, connectionId, { activity: Math.floor(rnd() * 6) })).id);
      }
      return out;
    });
    const pick = () => ids[Math.floor(rnd() * ids.length)] as string;
    let merges = 0;
    let splits = 0;
    for (let step = 0; step < 60; step++) {
      const r = await t.db.tenant(ws, async (tx) => {
        const open = (await openLinks(tx)).filter(
          (l) => ids.includes(l.aIdentityId) && ids.includes(l.bIdentityId),
        );
        if (open.length > 0 && rnd() < 0.4) {
          const victim = open[Math.floor(rnd() * open.length)] as (typeof open)[number];
          return unlink(tx, victim.id, { by: userActor });
        }
        const a = pick();
        let b = pick();
        while (b === a) b = pick();
        const [x, y] = a < b ? [a, b] : [b, a];
        const exists = open.some((l) => l.aIdentityId === x && l.bIdentityId === y);
        if (exists) return { events: [] };
        return linkPair(tx, a, b, { createdBy: rnd() < 0.5 ? userActor : { type: 'system' } });
      });
      for (const e of r.events) {
        if (e.type === 'member.merged') merges++;
        else splits++;
      }
      if (step % 10 === 9) {
        const check = await t.db.tenant(ws, (tx) => rebuildMemberCache(tx, ws));
        expect(check.diffs, `after step ${step}`).toEqual([]);
      }
    }
    expect(merges).toBeGreaterThan(0);
    expect(splits).toBeGreaterThan(0);

    // Independent check: components over open links equal the cached grouping.
    await t.db.tenant(ws, async (tx) => {
      const open = await openLinks(tx);
      const comps = components(
        ids,
        open.map((l) => ({
          aIdentityId: l.aIdentityId,
          bIdentityId: l.bIdentityId,
          confidence: l.confidence,
          method: 'manual',
          evidence: {},
          createdBy: { type: 'system' },
          pinned: false,
        })),
      );
      const cached = await cachedMembers(tx, ids);
      const grouped = new Map<string, string[]>();
      for (const [id, m] of cached) grouped.set(m, [...(grouped.get(m) ?? []), id].sort());
      const expected = [...grouped.values()].sort((p, q) =>
        (p[0] as string).localeCompare(q[0] as string),
      );
      expect(comps).toEqual(expected);
      // Every tombstoned member points at a live chain and holds no identities.
      const tombstones = await tx
        .select()
        .from(schema.members)
        .where(
          and(
            eq(schema.members.status, 'tombstone'),
            inArray(schema.members.id, [...grouped.keys()]),
          ),
        );
      expect(tombstones).toEqual([]);
    });
  });

  it('rebuildMemberCache with apply repairs a corrupted cache and is then clean', async () => {
    const { a, b, c } = await t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connectionId, { activity: 3 });
      const b = await seedIdentity(tx, connectionId);
      const c = await seedIdentity(tx, connectionId);
      await linkPair(tx, a.id, b.id);
      return { a, b, c };
    });
    // Corrupt: b points at c's member although b is linked to a; c's member now spans two components.
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      c.memberId,
      b.id,
    ]);
    const before = await t.db.tenant(ws, (tx) => rebuildMemberCache(tx, ws));
    expect(before.diffs.map((d) => d.identityId).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(before.repointed).toEqual([]);

    const fixed = await t.db.tenant(ws, (tx) => rebuildMemberCache(tx, ws, { apply: true }));
    expect(fixed.diffs.length).toBe(3);
    expect(fixed.repointed).toContain(b.id);
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, b.id)).toBe(a.memberId);
      expect(await memberOf(tx, a.id)).toBe(a.memberId);
      expect(await memberOf(tx, c.id)).not.toBe(a.memberId);
      const after = await rebuildMemberCache(tx, ws);
      expect(after.diffs).toEqual([]);
      const audit = await tx
        .select({ action: schema.auditEvents.action })
        .from(schema.auditEvents)
        .where(or(eq(schema.auditEvents.action, 'cache.rebuilt'), sql`false`));
      expect(audit.length).toBeGreaterThanOrEqual(1);
    });
  });

  /**
   * A member emptied by a rebuild must point at the member that took its
   * identities. Looking outside the rebuilt components could select an
   * unrelated identity and leave `merged_into = null`, violating the check
   * constraint. Unrelated identities from the earlier cases exercise that
   * boundary here.
   */
  it('rebuildMemberCache tombstones into the member that took the identities', async () => {
    const { a, b, doomed } = await t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connectionId, { activity: 9 });
      const b = await seedIdentity(tx, connectionId, { activity: 1 });
      await linkPair(tx, a.id, b.id);
      // A third member that owns nothing but is about to be emptied: point b's
      // identity at it, so the rebuild has to move b back to a and retire it.
      const spare = await seedIdentity(tx, connectionId);
      return { a, b, doomed: spare };
    });
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      doomed.memberId,
      b.id,
    ]);
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      a.memberId,
      doomed.id,
    ]);

    const fixed = await t.db.tenant(ws, (tx) => rebuildMemberCache(tx, ws, { apply: true }));
    expect(fixed.tombstoned).toContain(doomed.memberId);
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, doomed.memberId));
      expect(row?.status).toBe('tombstone');
      expect(row?.mergedInto).toBe(a.memberId);
      expect(row?.mergedInto).not.toBe(doomed.memberId);
      expect((await rebuildMemberCache(tx, ws)).diffs).toEqual([]);
    });
    // No tombstone anywhere in the workspace is a dead end.
    const dangling = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(and(eq(schema.members.status, 'tombstone'), isNull(schema.members.mergedInto))),
    );
    expect(dangling).toEqual([]);
  });
});
