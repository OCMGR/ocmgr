/**
 * The bulk label paths must not be one round trip per member or per label.
 *
 * `addToSegment` must resolve member ids in a batch. On the ingest path,
 * `applyLabelAssertions` can turn one CSV column into the same tag on every
 * row; tag creation must be batched too, keeping round trips independent of
 * the number of members.
 *
 * The assertion is the query count itself, because that is the property: a
 * behavioural test passes just as happily against the version that issues a
 * thousand of them.
 */
import { createDb, schema, type TenantDb, withoutPlanRecoveryMarker } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
} from '../../db/test/harness.js';
import {
  addToSegment,
  applyLabelAssertions,
  createSegment,
  createTag,
  deleteTag,
  getTag,
  mergeMembers,
} from '../src/index.js';
import { resolveMemberIds } from '../src/member-resolution.js';
import { unmergeLink } from '../src/unmerge.js';

/** A pool that counts every statement its transactions issue. */
function countingPool(
  pool: pg.Pool,
  after?: (text: string) => Promise<void>,
): { pool: pg.Pool; count: () => number; reset: () => void } {
  let n = 0;
  const bind = <T extends object>(target: T) =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            n += 1;
            const result = await value.apply(t, args);
            const query = args[0] as string | { text: string };
            await after?.(typeof query === 'string' ? query : query.text);
            return result;
          };
        }
        if (prop === 'connect' && typeof value === 'function') {
          return async () => bind((await (value as () => Promise<object>).call(t)) as object);
        }
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return {
    pool: bind(pool) as pg.Pool,
    count: () => n,
    reset: () => {
      n = 0;
    },
  };
}

describe.skipIf(databaseUrl() === null)('bulk label paths are not per-member', () => {
  let t: TestDatabase;
  let ws: string;
  let db: TenantDb;
  let counter: ReturnType<typeof countingPool>;
  let memberIds: string[];
  let externalIds: string[];
  const N = 40;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    counter = countingPool(t.pool);
    db = createDb(counter.pool);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const seeded = [];
      for (let i = 0; i < N; i += 1) {
        seeded.push(await seedIdentity(tx, connectionId, { externalId: `bulk-${i}` }));
      }
      memberIds = seeded.map((s) => s.memberId);
      externalIds = seeded.map((_, i) => `bulk-${i}`);
      await createSegment(tx, { name: 'Bulk' });
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it(`adds ${N} members to a segment in a constant number of queries`, async () => {
    await t.db.tenant(ws, (tx) => createSegment(tx, { name: 'Single' }));
    counter.reset();
    await db.tenant(ws, (tx) =>
      addToSegment(tx, { segment: 'Single', memberIds: memberIds.slice(0, 1) }),
    );
    const singleCount = counter.count();
    counter.reset();
    const result = await db.tenant(ws, (tx) => addToSegment(tx, { segment: 'Bulk', memberIds }));
    expect(result.added).toBe(N);
    /*
     * An explicit add mirrors into `segment_memberships`, announces members
     * that moved and re-evaluates live filter segments that may name this one.
     * Audit rows use one insert for the whole slice (ADR 0036), and one read
     * carries existing filter membership statuses onto explicit rows.
     * Home pins read settings so returned counts exclude staff. All of these
     * costs are constant in the number of members.
     */
    // Three bounded tombstone reads guard explicit membership,
    // its history mirror and its event; none is per member.
    // Explicit transition events and dual-reason membership add bounded writes.
    // The add reads the database's clock once, and once whether a merge or its
    // undoing still moves any of these memberships.
    expect(counter.count()).toBe(singleCount);
    expect(counter.count()).toBeLessThan(29);
  });

  it.each(['new', 'existing', 'deleted'] as const)(
    `applies ${N} assertions of one tag and one field without re-looking-up either (%s tag)`,
    async (state) => {
      const tagName = `champion-${state}`;
      const existing = await t.db.tenant(ws, async (tx) => {
        if (state === 'new') return undefined;
        const tag = await createTag(tx, { name: tagName });
        if (state === 'deleted') await deleteTag(tx, { tag: tag.id });
        return tag;
      });
      const identityIdByExternalId = await t.db.tenant(ws, async (tx) => {
        const rows = await tx
          .select({ id: schema.identities.id, externalId: schema.identities.externalId })
          .from(schema.identities);
        return new Map(rows.map((r) => [r.externalId, r.id]));
      });
      counter.reset();
      const result = await db.tenant(ws, (tx) =>
        applyLabelAssertions(
          tx,
          externalIds.flatMap((externalId) => [
            { kind: 'tag' as const, externalId, key: tagName.toUpperCase() },
            { kind: 'custom' as const, externalId, key: `language-${state}`, value: 'Python' },
          ]),
          identityIdByExternalId,
        ),
      );
      expect(result.tags).toBe(N);
      expect(result.customValues).toBe(N);
      // Definitions, previous values, assignments and change events are all
      // bounded batches; the input size must not determine the round trips.
      // Imports need only tag definitions, whether new, existing or revived;
      // usage-count plan probes must not increase their query cost.
      // A new field definition reads once whether its name overlaps another's.
      // A revived tag also takes the fence and reads the organisation sets, once.
      // Whether a merge or its undoing moved any of them is one read.
      // The page also reads the database's clock: when it writes, and when it
      // evaluates the segments, which comes after any segment it made.
      expect(counter.count()).toBeLessThan(state === 'deleted' ? 35 : 33);
      const tag = await t.db.tenant(ws, (tx) => getTag(tx, tagName));
      expect(tag.memberCount).toBe(N);
      expect(tag.deletedAt).toBeUndefined();
      if (existing !== undefined) {
        expect(tag.id).toBe(existing.id);
        expect(tag.name).toBe(existing.name);
      }
      // The public create call still returns the full, current usage counts.
      expect(await t.db.tenant(ws, (tx) => createTag(tx, { name: tagName }))).toEqual({
        ...tag,
        created: false,
        restored: false,
      });
    },
  );

  it('follows many merged people in as many queries as one', async () => {
    const pairs = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const made = new Map<string, string>();
      for (let i = 0; i < 12; i += 1) {
        const [kept, lost] = [
          await seedIdentity(tx, connectionId, { externalId: `kept-${i}` }),
          await seedIdentity(tx, connectionId, { externalId: `lost-${i}` }),
        ];
        const merged = await mergeMembers(tx, {
          memberId: kept.memberId,
          otherMemberId: lost.memberId,
          reason: 'same person',
        });
        made.set(
          merged.memberId === kept.memberId ? lost.memberId : kept.memberId,
          merged.memberId,
        );
      }
      return made;
    });
    const queries = async (ids: string[]) => {
      counter.reset();
      const found = await db.tenant(ws, (tx) => resolveMemberIds(tx, ids));
      expect(new Set(found.values()).size).toBe(ids.length);
      for (const id of ids) expect(found.get(id)).toBe(pairs.get(id));
      return counter.count();
    };
    const ids = [...pairs.keys()];
    expect(await queries(ids)).toBe(await queries(ids.slice(0, 1)));
    const statements: string[] = [];
    const reader = countingPool(t.pool, async (text) => {
      if (text.includes("subjects->>'loser'")) statements.push(text);
    });
    await createDb(reader.pool).tenant(ws, (tx) => resolveMemberIds(tx, ids));
    expect(statements).toHaveLength(1);
    for (const text of statements) expect(withoutPlanRecoveryMarker(text)).not.toBe(text);
  });

  it('does not let a later loss override the original merge endpoint', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { activity: 2 });
      const b = await seedIdentity(tx, connection);
      const other = await seedIdentity(tx, connection);
      const { linkId } = await linkPair(tx, a.id, b.id);
      // The cache agrees only with the later record. The first link still
      // identifies B without the cache.
      await tx
        .update(schema.members)
        .set({ anchorIdentityId: other.id })
        .where(eq(schema.members.id, b.memberId));
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.merged',
        createdAt: new Date('2100-01-01'),
        subjects: { loser: b.memberId, survivor: other.memberId, moved: [other.id], linkId },
      });
      const ids = [b.memberId, b.memberId.toUpperCase(), b.memberId];
      for (const mode of ['throw', 'omit'] as const)
        expect(await resolveMemberIds(tx, ids, mode)).toEqual(
          new Map(ids.map((id) => [id, a.memberId])),
        );
    });
  });

  it.each([
    ['throw', false],
    ['omit', false],
    ['throw', true],
    ['omit', true],
  ] as const)(
    'never follows a merge made after the anchor left (%s, legacy %s)',
    async (unavailable, legacy) => {
      const ws = await seedWorkspace(t.system);
      const { a, b, z, linkId } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection, { activity: 2 });
        const b = await seedIdentity(tx, connection);
        const z = await seedIdentity(tx, connection, { activity: 5 });
        const { linkId } = await linkPair(tx, a.id, b.id);
        expect(await memberOf(tx, b.id)).toBe(a.memberId);
        if (legacy)
          await tx
            .update(schema.members)
            .set({ anchorIdentityId: null })
            .where(eq(schema.members.id, b.memberId));
        // Exercise the anchor path even on versions that skip it in omit
        // mode until the first split.
        await tx.insert(schema.auditEvents).values({
          action: 'member.split',
          actorType: 'system',
          subjects: { from: z.memberId, to: [] },
        });
        return { a, b, z, linkId };
      });
      // Commit the split and the unrelated merge just after the anchor read.
      let split = '';
      const reader = countingPool(t.pool, async (text) => {
        const read = legacy
          ? /from "identities" (?:left join "members" .* )?where "identities"."id"/i
          : /join identities i on i.id = m.anchor_identity_id/i;
        if (split || !read.test(text)) return;
        split = await t.db.tenant(ws, async (tx) => {
          await unmergeLink(tx, linkId, { by: userActor, allowRelink: true });
          const own = await memberOf(tx, b.id);
          expect(own).not.toBe(a.memberId);
          await linkPair(tx, a.id, z.id);
          expect(await memberOf(tx, a.id)).toBe(z.memberId);
          expect(await memberOf(tx, b.id)).toBe(own);
          return own;
        });
      });
      const found = await createDb(reader.pool).tenant(ws, (tx) =>
        resolveMemberIds(tx, [b.memberId], unavailable),
      );
      expect(split).not.toBe('');
      expect([a.memberId, split]).toContain(found.get(b.memberId));
    },
  );
});
