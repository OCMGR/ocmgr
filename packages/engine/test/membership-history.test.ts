/**
 * Which accounts every member id held, at every moment, can be read back from
 * the audit log alone.
 *
 * Every path that changes `identities.member_id` is driven here — a merge
 * through the matcher's `link`, a manual merge, an undo, an identity split, a
 * bulk undo and its reversal, a manual activity's new actor, and the nightly
 * cache rebuild — and after each one the rows it wrote must account for
 * exactly the accounts that moved, through the same reading of the rows the
 * erasure uses (`membershipRecord`). At the end every snapshot is rebuilt by
 * walking the whole log back from the present. A writer that moves accounts
 * without a row in `MEMBERSHIP_ACTIONS` that says so fails both.
 */
import { MEMBERSHIP_ACTIONS } from '@ocmgr/core';
import {
  link,
  membershipRecord,
  rebuildMemberCache,
  schema,
  splitIdentity,
  type TenantTx,
  unlink,
} from '@ocmgr/db';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { linkManualActor, manualConnection } from '../src/manual-activity.js';
import { mergeMembers } from '../src/merge-members.js';
import { splitMemberIdentity, unmergeLink } from '../src/unmerge.js';
import { bulkUnmerge, undoGroup } from '../src/unmerge-bulk.js';

const by = { type: 'user' as const, id: 'tester' };
// Snapshots are timed by this process's clock, like the membership rows; an
// account's creation is stamped by the database's, so it is compared with room
// for the two clocks to disagree.
const tick = () => new Promise((r) => setTimeout(r, 150));
const SKEW_MS = 100;

type Snapshot = { at: number; members: Map<string, string> };

describe.skipIf(databaseUrl() === null)('membership history from the audit log', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function state(tx: TenantTx) {
    const rows = await tx
      .select({ id: schema.identities.id, memberId: schema.identities.memberId })
      .from(schema.identities);
    return new Map(rows.map((r) => [r.id, r.memberId]));
  }
  async function log(tx: TenantTx) {
    return tx
      .select({
        id: schema.auditEvents.id,
        action: schema.auditEvents.action,
        subjects: schema.auditEvents.subjects,
        createdAt: schema.auditEvents.createdAt,
      })
      .from(schema.auditEvents)
      .where(inArray(schema.auditEvents.action, [...MEMBERSHIP_ACTIONS]));
  }

  it('every membership change is recorded, and every past moment can be rebuilt', async () => {
    const ws = await seedWorkspace(t.system);
    const snapshots: Snapshot[] = [];
    const seen = new Set<string>();

    /**
     * Run one writer and check that the membership rows it added explain,
     * account by account, what it changed.
     */
    const step = async (name: string, run: (tx: TenantTx) => Promise<unknown>) => {
      await t.db.tenant(ws, async (tx) => {
        const before = await state(tx);
        await run(tx);
        const after = await state(tx);
        const written = (await log(tx)).filter((r) => !seen.has(r.id));
        for (const r of written) seen.add(r.id);
        const net = new Map<string, string>();
        for (const r of written.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())) {
          const record = membershipRecord(r.action, r.subjects);
          expect(record.legacy, `${name}: ${r.action} is recorded without its moves`).toBe(
            undefined,
          );
          for (const m of record.moves) {
            expect(net.get(m.identity) ?? before.get(m.identity), `${name}: ${m.identity}`).toBe(
              m.from,
            );
            net.set(m.identity, m.to);
          }
        }
        for (const [identity, member] of after) {
          if (!before.has(identity)) continue; // created by this step
          expect(net.get(identity) ?? before.get(identity), `${name}: ${identity}`).toBe(member);
        }
      });
      await tick();
      const members = await t.db.tenant(ws, state);
      snapshots.push({ at: Date.now(), members });
      await tick();
    };

    const ids = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const out = [];
      for (let i = 0; i < 8; i++) out.push(await seedIdentity(tx, c, { activity: i }));
      return out;
    });
    const [a, b, c, d, e, f, g, h] = ids as [
      (typeof ids)[number],
      (typeof ids)[number],
      (typeof ids)[number],
      (typeof ids)[number],
      (typeof ids)[number],
      (typeof ids)[number],
      (typeof ids)[number],
      (typeof ids)[number],
    ];
    await step('seed', async () => {});
    const meta = { confidence: 0.99, method: 'probabilistic' as const, createdBy: by };

    let ab = '';
    await step('matcher link', async (tx) => {
      ab = (await link(tx, a.id, b.id, meta)).linkId;
      await link(tx, b.id, c.id, meta);
    });
    await step('unlink', (tx) => unlink(tx, ab, { by }));
    let manual = '';
    await step('manual merge', async (tx) => {
      manual = (
        await mergeMembers(tx, {
          memberId: d.memberId,
          otherMemberId: e.memberId,
          reason: 'same',
          actor: by,
        })
      ).linkId as string;
    });
    await step('undo merge', (tx) =>
      unmergeLink(tx, manual, { by, reason: 'two people', allowPinned: true }),
    );
    await step('three into one', async (tx) => {
      await link(tx, f.id, g.id, meta);
      await link(tx, g.id, h.id, meta);
      await link(tx, f.id, a.id, meta);
    });
    await step('identity split', (tx) =>
      splitMemberIdentity(tx, g.id, { by, reason: 'not them', allowPinned: true }),
    );
    await step('db identity split', async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      if (row === undefined) throw new Error('no a');
      await splitIdentity(tx, a.id, { by });
    });
    let group = '';
    await step('bulk undo', async (tx) => {
      await link(tx, a.id, c.id, meta);
      await link(tx, c.id, d.id, meta);
      const result = await bulkUnmerge(tx, {
        filter: { method: 'probabilistic' },
        by,
        reason: 'bad night',
      });
      group = result.groupId as string;
    });
    await step('undo the bulk undo', (tx) => undoGroup(tx, group, { by }));
    await step('manual activity actor', async (tx) => {
      const connectionId = await manualConnection(tx);
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, h.id));
      await linkManualActor(
        tx,
        {
          member_id: row?.memberId,
          id: 'm-1',
          type: 'meetup',
          title: 'Spoke at the meetup',
          occurred_at: new Date().toISOString(),
        },
        connectionId,
      );
    });

    // Rebuild every snapshot from the present, walking the log backwards.
    await t.db.tenant(ws, async (tx) => {
      const now = await state(tx);
      const created = new Map(
        (
          await tx
            .select({ id: schema.identities.id, createdAt: schema.identities.createdAt })
            .from(schema.identities)
        ).map((r) => [r.id, r.createdAt.getTime()]),
      );
      const rows = (await log(tx)).sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
      for (const snapshot of snapshots) {
        const rebuilt = new Map(now);
        // Newest first, one instant at a time: a bulk undo moves an account
        // more than once at one clock reading, so within an instant each move
        // is undone when it is the one that put the account where it is.
        const later = rows.filter((r) => r.createdAt.getTime() > snapshot.at);
        const instants = [...new Set(later.map((r) => r.createdAt.getTime()))];
        for (const instant of instants) {
          const moves = later
            .filter((r) => r.createdAt.getTime() === instant)
            .flatMap((r) => membershipRecord(r.action, r.subjects).moves);
          const used = new Set<(typeof moves)[number]>();
          for (;;) {
            const m = moves.find((x) => !used.has(x) && rebuilt.get(x.identity) === x.to);
            if (m === undefined) break;
            used.add(m);
            rebuilt.set(m.identity, m.from);
          }
          expect(used.size, 'every move at an instant is used once').toBe(moves.length);
        }
        for (const [identity, member] of snapshot.members)
          expect(rebuilt.get(identity), `at ${new Date(snapshot.at).toISOString()}`).toBe(member);
        for (const identity of rebuilt.keys())
          if (!snapshot.members.has(identity))
            expect(created.get(identity) as number).toBeGreaterThan(snapshot.at - SKEW_MS);
      }
    });
  });

  it('a cache rebuild records which member each repointed account left', async () => {
    const ws = await seedWorkspace(t.system);
    const { x, y, z } = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const x = await seedIdentity(tx, c);
      const y = await seedIdentity(tx, c);
      const z = await seedIdentity(tx, c);
      await link(tx, x.id, y.id, { confidence: 1, method: 'manual', createdBy: by });
      return { x, y, z };
    });
    const survivor = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, x.id));
      return row?.memberId as string;
    });
    // Corrupt the cache: y points at z's member although it is linked to x.
    await t.superuser.query('update identities set member_id = $1 where id = $2', [
      z.memberId,
      y.id,
    ]);
    const before = await t.db.tenant(ws, state);
    await t.db.tenant(ws, (tx) => rebuildMemberCache(tx, ws, { apply: true }));
    const after = await t.db.tenant(ws, state);
    const [row] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ subjects: schema.auditEvents.subjects })
        .from(schema.auditEvents)
        .where(and(eq(schema.auditEvents.action, 'cache.rebuilt'))),
    );
    const moves = membershipRecord('cache.rebuilt', row?.subjects).moves;
    const diff = [...after]
      .filter(([id, member]) => before.get(id) !== member)
      .map(([identity, to]) => ({ identity, from: before.get(identity), to }));
    // Which side keeps which member is the rebuild's tie-break; that it moved is not.
    expect(diff.length).toBeGreaterThan(0);
    expect(after.get(x.id)).toBe(after.get(y.id));
    expect(after.get(z.id)).not.toBe(after.get(x.id));
    expect(survivor).toBeTruthy();
    const byIdentity = (m: { identity: string }, n: { identity: string }) =>
      m.identity < n.identity ? -1 : 1;
    expect([...moves].sort(byIdentity)).toEqual(diff.sort(byIdentity));
  });
});
