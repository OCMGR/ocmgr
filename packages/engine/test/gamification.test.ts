import type { GamificationSnapshot, GamificationStats } from '@ocmgr/core';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { recordGamification } from '../src/gamification.js';
import { ingest } from '../src/ingest.js';
import { getMember } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

async function seedIdentity(tx: TenantTx, connectionId: string, options: { externalId: string }) {
  const [member] = await tx.insert(schema.members).values({}).returning();
  if (!member) throw new Error('Missing test member');
  const [identity] = await tx
    .insert(schema.identities)
    .values({
      connectionId,
      sourceKind: 'circle',
      externalId: options.externalId,
      memberId: member.id,
    })
    .returning();
  if (!identity) throw new Error('Missing test identity');
  return { id: identity.id, memberId: member.id, connectionId };
}

const first = '2026-09-01T10:00:00.000Z';
const later = '2026-09-02T10:00:00.000Z';
const stats: GamificationStats = {
  totalPoints: 100,
  currentLevel: 5,
  currentLevelName: 'Contributor',
  pointsToNextLevel: 60,
  levelProgress: 25,
};
const snapshot = (
  externalId = '42:user:7',
  observedAt = first,
  value: GamificationStats | null = stats,
): GamificationSnapshot => ({ externalId, observedAt, stats: value });

describe.skipIf(databaseUrl() === null)('account gamification snapshots', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({ config: { communityId: '42' } })
        .where(eq(schema.connections.id, connectionId));
      const identity = await seedIdentity(tx, connectionId, { externalId: '42:user:7' });
      return { connectionId, identity };
    });
    return { ws, ...data };
  }
  it('resolves known accounts without creating identities, matcher evidence or activity', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        fragments: [],
        activities: [],
        gamification: [snapshot(), snapshot(), snapshot('unknown')],
      });
      expect(result).toMatchObject({
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 0,
        touchedIdentityIds: [],
        gamification: { written: 1, unknown: 1, erased: 0 },
      });
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(0);
      expect(await tx.select().from(schema.observations)).toHaveLength(0);
      expect(await tx.select().from(schema.outboundEvents)).toHaveLength(0);
      expect(await tx.select().from(schema.identityKeys)).toHaveLength(0);
      const [account] = await tx.select().from(schema.identities);
      expect(account?.lastSeen).toBeNull();
      expect((await getMember(tx, identity.memberId)).identities[0]?.gamification).toBeUndefined();
      expect(
        (await getMember(tx, identity.memberId, { fields: ['gamification'] })).identities[0]
          ?.gamification,
      ).toEqual({ observedAt: first, stats });
    });
  });
  it('orders snapshots within a millisecond in one page and across writes', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const read = async () =>
        (await getMember(tx, identity.memberId, { fields: ['gamification'] })).identities[0]
          ?.gamification;
      const old = snapshot('42:user:7', '2026-09-01T11:00:00.000278+01:00');
      const lower = { ...stats, totalPoints: 12 };
      const newer = snapshot('42:user:7', '2026-09-01T10:00:00.000536Z', lower);
      await recordGamification(tx, connectionId, [old, newer, old]);
      // Extra digits must not round up and block the next database tick.
      const sameTick = snapshot('42:user:7', '2026-09-01T10:00:00.0005369Z');
      expect((await recordGamification(tx, connectionId, [sameTick])).written).toBe(0);
      expect(await read()).toEqual({ observedAt: newer.observedAt, stats: lower });
      const clear = snapshot('42:user:7', '2026-09-01T10:00:00.000537Z', null);
      await recordGamification(tx, connectionId, [clear]);
      expect((await recordGamification(tx, connectionId, [newer])).written).toBe(0);
      expect(await read()).toEqual({ observedAt: clear.observedAt, stats: null });
    });
  });

  it('replays idempotently, ignores stale snapshots and accepts lower points and level', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordGamification(tx, connectionId, [snapshot()]);
      expect((await recordGamification(tx, connectionId, [snapshot()])).written).toBe(0);
      const reset = {
        ...stats,
        totalPoints: 0,
        currentLevel: 1,
        currentLevelName: 'New member',
        pointsToNextLevel: 10,
        levelProgress: 0,
      };
      await recordGamification(tx, connectionId, [snapshot('42:user:7', later, reset)]);
      expect((await recordGamification(tx, connectionId, [snapshot()])).written).toBe(0);
      expect(
        (await getMember(tx, identity.memberId, { fields: ['gamification'] })).identities[0]
          ?.gamification,
      ).toEqual({ observedAt: later, stats: reset });
      expect(await tx.select().from(schema.identityGamification)).toHaveLength(1);
    });
  });
  it('distinguishes provider-unavailable from zero; omitted input makes no assertion', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordGamification(tx, connectionId, [snapshot()]);
      await recordGamification(tx, connectionId, []);
      expect(
        (await getMember(tx, identity.memberId, { fields: ['gamification'] })).identities[0]
          ?.gamification?.stats?.totalPoints,
      ).toBe(100);
      await recordGamification(tx, connectionId, [snapshot('42:user:7', later, null)]);
      expect(
        (await getMember(tx, identity.memberId, { fields: ['gamification'] })).identities[0]
          ?.gamification,
      ).toEqual({ observedAt: later, stats: null });
    });
  });
  it('keeps each source account value through merge and split', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const second = await seedIdentity(tx, connectionId, { externalId: '42:user:8' });
      await recordGamification(tx, connectionId, [
        snapshot(),
        snapshot('42:user:8', first, { ...stats, totalPoints: 12 }),
      ]);
      const { linkId } = await link(tx, identity.id, second.id, linkMeta());
      const merged = await getMember(tx, await memberOf(tx, identity.id), {
        fields: ['gamification'],
      });
      expect(
        merged.identities
          .map((i) => i.gamification?.stats?.totalPoints)
          .sort((a, b) => (a ?? 0) - (b ?? 0)),
      ).toEqual([12, 100]);
      await unmergeLink(tx, linkId, { by: userActor, reason: 'Wrong grouping' });
      expect(await memberOf(tx, identity.id)).not.toBe(await memberOf(tx, second.id));
      expect(
        (await getMember(tx, await memberOf(tx, identity.id), { fields: ['gamification'] }))
          .identities[0]?.gamification?.stats?.totalPoints,
      ).toBe(100);
      expect(
        (await getMember(tx, await memberOf(tx, second.id), { fields: ['gamification'] }))
          .identities[0]?.gamification?.stats?.totalPoints,
      ).toBe(12);
    });
  });
  it('enforces tenant and connection boundaries, including direct database writes', async () => {
    const { ws, connectionId, identity } = await setup();
    const other = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) => recordGamification(tx, connectionId, [snapshot()]));
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.identityGamification))).toEqual(
      [],
    );
    await expect(
      t.db.tenant(other, (tx) => recordGamification(tx, connectionId, [snapshot()])),
    ).rejects.toThrow('Circle connection');
    const wrong = await t.db.tenant(ws, (tx) => seedConnection(tx, 'circle'));
    await expect(
      t.db.tenant(ws, (tx) =>
        tx.insert(schema.identityGamification).values({
          connectionId: wrong,
          identityId: identity.id,
          stats,
          observedAt: new Date(first),
        }),
      ),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(other, (tx) =>
        tx
          .insert(schema.identityGamification)
          .values({ connectionId, identityId: identity.id, stats, observedAt: new Date(first) }),
      ),
    ).rejects.toThrow();
  });
  it('erases both connection copies and refuses late replay or database restoration', async () => {
    const { ws, connectionId, identity } = await setup();
    const twin = await t.db.tenant(ws, async (tx) => {
      const second = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({ config: { communityId: '42' } })
        .where(eq(schema.connections.id, second));
      const account = await seedIdentity(tx, second, { externalId: '42:user:7' });
      await recordGamification(tx, connectionId, [snapshot()]);
      await recordGamification(tx, second, [snapshot()]);
      return { second, account };
    });
    await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Gamification erasure test',
    });
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx.select().from(schema.identityGamification);
      expect(rows).toHaveLength(2);
      for (const row of rows)
        expect(row).toMatchObject({ stats: null, observedAt: null, redactedAt: expect.any(Date) });
      expect(
        await recordGamification(tx, connectionId, [snapshot('42:user:7', later)]),
      ).toMatchObject({ written: 0, erased: 1 });
      expect(
        await recordGamification(tx, twin.second, [snapshot('42:user:7', later)]),
      ).toMatchObject({ written: 0, erased: 1 });
      expect(
        (await getMember(tx, twin.account.memberId, { fields: ['gamification'] })).identities[0]
          ?.gamification,
      ).toBeUndefined();
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.identityGamification)
          .set({ stats, observedAt: new Date(later) })
          .where(eq(schema.identityGamification.identityId, identity.id)),
      ),
    ).rejects.toThrow();
    await expect(t.db.tenant(ws, (tx) => tx.delete(schema.identityGamification))).rejects.toThrow();
  });
  it('withholds retained metadata for an erased twin on a live mixed holder', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const second = await seedIdentity(tx, connectionId, { externalId: '42:user:8' });
      await recordGamification(tx, connectionId, [snapshot(), snapshot('42:user:8')]);
      await link(tx, identity.id, second.id, linkMeta());
      // A retained legacy row is deliberately not marked redacted. Reads must
      // still respect the account tombstone rather than relying on cleanup.
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { twinIdentityIds: [identity.id] },
      });
      for (const fields of [['gamification'], ['gamification', 'emails']] as const) {
        const member = await getMember(tx, await memberOf(tx, second.id), { fields: [...fields] });
        expect(
          member.identities.find((i) => i.identityId === identity.id)?.gamification,
        ).toBeUndefined();
        expect(
          member.identities.find((i) => i.identityId === second.id)?.gamification?.stats
            ?.totalPoints,
        ).toBe(100);
      }
    });
  });
  it('rejects future, unbounded and malformed inputs', async () => {
    const { ws, connectionId } = await setup();
    for (const bad of [
      snapshot('42:user:7', '2099-01-01T00:00:00Z'),
      snapshot('42:user:7', first, { ...stats, totalPoints: -1 }),
      snapshot('42:user:7', first, { ...stats, totalPoints: Number.MAX_SAFE_INTEGER + 1 }),
      snapshot('42:user:7', first, { ...stats, levelProgress: 101 }),
    ])
      await expect(
        t.db.tenant(ws, (tx) => recordGamification(tx, connectionId, [bad])),
      ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) =>
        recordGamification(
          tx,
          connectionId,
          Array.from({ length: 1001 }, () => snapshot()),
        ),
      ),
    ).rejects.toThrow();
  });
});
