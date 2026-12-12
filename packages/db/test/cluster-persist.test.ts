/**
 * The delta writer against its oracle.
 *
 * `persistDelta` writes the rows `ClusterIndex` says an operation touched;
 * `persistDiff` works them out by comparing a whole before/after
 * `ClusterState`. Both are driven from the *same* core result here, so the
 * member and link ids they mint are identical and the two row sets can be
 * compared literally rather than up to renaming.
 *
 * Each step runs both writers against the same committed state in transactions
 * that are rolled back, compares every row of every table a mutation can touch,
 * and only then commits the delta path to advance the sequence.
 */
import { ClusterIndex, type ClusterState, type NewLink } from '@ocmgr/core';
import { asc, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockWorkspace } from '../src/cluster.js';
import { loadMembers, persistDelta, persistDiff } from '../src/cluster-persist.js';
import * as schema from '../src/schema/index.js';
import type { TenantTx } from '../src/tenant.js';
import {
  databaseUrl,
  freshDatabase,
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

/**
 * Every row a cluster mutation can write, ordered so two runs are comparable.
 * `audit_events.id` is minted by the database and is the one value that cannot
 * match across two rolled-back runs, so audit rows are keyed on their content.
 */
async function snapshot(tx: TenantTx) {
  const identities = await tx
    .select({ id: schema.identities.id, memberId: schema.identities.memberId })
    .from(schema.identities)
    .orderBy(asc(schema.identities.id));
  const members = await tx
    .select({
      id: schema.members.id,
      status: schema.members.status,
      mergedInto: schema.members.mergedInto,
      createdAt: schema.members.createdAt,
    })
    .from(schema.members)
    .orderBy(asc(schema.members.id));
  const links = await tx.select().from(schema.links).orderBy(asc(schema.links.id));
  const audit = await tx
    .select({
      action: schema.auditEvents.action,
      actorType: schema.auditEvents.actorType,
      actorId: schema.auditEvents.actorId,
      subjects: schema.auditEvents.subjects,
      reason: schema.auditEvents.reason,
      createdAt: schema.auditEvents.createdAt,
    })
    .from(schema.auditEvents);
  audit.sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
  return { identities, members, links, audit };
}

class Rollback extends Error {
  constructor(readonly value: unknown) {
    super('rollback');
  }
}

describe.skipIf(databaseUrl() === null)('persistDelta vs persistDiff', () => {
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

  /** Run `fn` in a tenant transaction and roll it back, keeping its value. */
  async function rolledBack<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    try {
      await t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        throw new Rollback(await fn(tx));
      });
    } catch (err) {
      if (err instanceof Rollback) return err.value as T;
      throw err;
    }
    throw new Error('unreachable: the transaction was expected to roll back');
  }

  it('writes byte-for-byte the same rows over a randomised sequence', async () => {
    const rnd = mulberry32(20260907);
    const ids = await t.db.tenant(ws, async (tx) => {
      const seeded = [];
      for (let i = 0; i < 12; i += 1) {
        seeded.push(await seedIdentity(tx, connectionId, { activity: Math.floor(rnd() * 6) }));
      }
      return seeded.map((s) => s.id);
    });
    const pick = () => ids[Math.floor(rnd() * ids.length)] as string;

    const counts = { link: 0, unlink: 0, split: 0, merges: 0, splits: 0, created: 0 };
    for (let step = 0; step < 60; step += 1) {
      const now = new Date(Date.UTC(2026, 0, 1, 0, 0, step));
      const roll = rnd();

      // Plan the step against committed state: one core result, two writers.
      const planned = await rolledBack(async (tx) => {
        const openLinks = await tx
          .select()
          .from(schema.links)
          .where(isNull(schema.links.removedAt));

        const memberOf = async (identityId: string) => {
          const [row] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.id, identityId));
          return (row as { memberId: string }).memberId;
        };
        const plan = async (
          memberIds: string[],
          run: (ix: ClusterIndex, state: ClusterState) => ReturnType<ClusterIndex['unlink']>,
        ) => {
          const state = await loadMembers(tx, memberIds);
          const ix = ClusterIndex.from(state);
          const delta = run(ix, state);
          return { state, delta, after: ix.snapshot() };
        };
        const options = {
          now: now.toISOString(),
          ids: { member: () => randomId(rnd), link: () => randomId(rnd) },
        };

        if (roll < 0.55 || openLinks.length === 0) {
          const a = pick();
          let b = pick();
          while (b === a) b = pick();
          const [x, y] = a < b ? [a, b] : [b, a];
          const link: NewLink = {
            id: randomId(rnd),
            aIdentityId: x,
            bIdentityId: y,
            confidence: 0.9,
            method: 'manual',
            evidence: {},
            createdBy: userActor,
            pinned: false,
          };
          // A second link between the same pair would violate the unique index;
          // that is a database concern, not a difference between the writers.
          if (openLinks.some((l) => l.aIdentityId === x && l.bIdentityId === y)) return null;
          counts.link += 1;
          return plan([await memberOf(x), await memberOf(y)], (ix) => ix.link(link, options));
        }
        if (roll < 0.85) {
          const row = openLinks[Math.floor(rnd() * openLinks.length)] as (typeof openLinks)[number];
          counts.unlink += 1;
          return plan([await memberOf(row.aIdentityId)], (ix) =>
            ix.unlink(row.id, userActor, options),
          );
        }
        const identityId = pick();
        counts.split += 1;
        return plan([await memberOf(identityId)], (ix) =>
          ix.splitIdentity(identityId, userActor, options),
        );
      });
      if (planned === null) continue;
      const { state, delta, after } = planned;
      counts.merges += delta.tombstoned.length;
      counts.splits += delta.createdMembers.length > 0 ? 1 : 0;
      counts.created += delta.createdMembers.length;

      const viaDelta = await rolledBack(async (tx) => {
        await persistDelta(tx, delta, now);
        return snapshot(tx);
      });
      const viaDiff = await rolledBack(async (tx) => {
        await persistDiff(tx, state, after, delta.audit, now);
        return snapshot(tx);
      });
      expect(viaDelta, `step ${step}`).toEqual(viaDiff);

      await t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        await persistDelta(tx, delta, now);
      });
    }

    // A sequence that never merged or never split would prove nothing.
    expect(counts.merges).toBeGreaterThan(0);
    expect(counts.splits).toBeGreaterThan(0);
    expect(counts.split).toBeGreaterThan(0);
  });
});

/** A uuid from the seeded PRNG, so a replay of the sequence mints the same ids. */
function randomId(rnd: () => number): string {
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
}
