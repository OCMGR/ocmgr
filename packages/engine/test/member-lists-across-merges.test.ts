import { randomUUID } from 'node:crypto';
import { createDb, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  claimMemberCard,
  getRoutingRule,
  listDeliveries,
  listRoutingRules,
  listSinkDeliveries,
  mergeMembers,
  sinkRecordsForMember,
} from '../src/index.js';
import { memberAliasIds, resolveMemberIds } from '../src/member-resolution.js';
import { splitMemberIdentity } from '../src/unmerge.js';
import { measurePool } from './measure-pool.js';

// Delivery rows keep the member they were written for. A list filtered by a
// member must find the rows stored under every id that resolves to it now.
describe.skipIf(databaseUrl() === null)('member-filtered delivery lists across merges', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  /** A routing card and a sink record for each of two people, then the two merged. */
  async function seeded() {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const [first, second, stranger] = await t.db.tenant(ws, async (tx) => [
      await seedIdentity(tx, connection),
      await seedIdentity(tx, connection),
      await seedIdentity(tx, connection),
    ]);
    if (!first || !second || !stranger) throw new Error('Missing seeded identities');
    const sink = randomUUID();
    const rows = new Map<string, { delivery: string; sinkDelivery: string }>();
    await t.db.tenant(ws, async (tx) => {
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Wins',
          sourceKind: 'slack',
          destinationConnectionId: connection,
          destinationChannelId: 'C1',
          enabled: true,
        })
        .returning();
      const [segment] = await tx.insert(schema.segments).values({ name: 'Members' }).returning();
      if (!rule || !segment) throw new Error('Missing rule');
      await tx.execute(
        sql`insert into sinks(id,name,kind,mapping,connection_id) values(${sink},'Contacts','crm','hubspot',${connection})`,
      );
      for (const { memberId } of [first, second, stranger]) {
        const [delivery] = await tx
          .insert(schema.deliveries)
          .values({
            ruleId: rule.id,
            destinationConnectionId: connection,
            channelId: 'C1',
            eventId: randomUUID(),
            memberId,
            segmentId: segment.id,
            transition: 'entered',
            status: 'sent',
          })
          .returning();
        const sinkDelivery = randomUUID();
        await tx.execute(
          sql`insert into sink_deliveries(id,event_id,sink_id,member_id,status,attempts,far_id,sent_at)
            values(${sinkDelivery},gen_random_uuid(),${sink},${memberId},'sent',1,${`far_${memberId}`},now())`,
        );
        rows.set(memberId, { delivery: delivery?.id as string, sinkDelivery });
      }
    });
    const { memberId: survivor } = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: first.memberId,
        otherMemberId: second.memberId,
        reason: 'same person',
      }),
    );
    const absorbed = survivor === first.memberId ? second : first;
    return {
      ws,
      sink,
      connection,
      stranger,
      survivor,
      absorbed,
      survivorRows: rows.get(survivor) as { delivery: string; sinkDelivery: string },
      absorbedRows: rows.get(absorbed.memberId) as { delivery: string; sinkDelivery: string },
    };
  }

  it('lists rows stored under the absorbed member when filtering by either id', async () => {
    const { ws, survivor, absorbed, survivorRows, absorbedRows } = await seeded();
    await t.db.tenant(ws, async (tx) => {
      for (const memberId of [survivor, absorbed.memberId]) {
        const routed = await listDeliveries(tx, { memberId });
        expect(routed.deliveries.map((d) => d.id).sort()).toEqual(
          [survivorRows.delivery, absorbedRows.delivery].sort(),
        );
        expect(routed.total).toBe(2);
        const synced = await listSinkDeliveries(tx, { memberId });
        expect(synced.deliveries.map((d) => d.id).sort()).toEqual(
          [survivorRows.sinkDelivery, absorbedRows.sinkDelivery].sort(),
        );
        expect(synced.total).toBe(2);
      }
      // One record per sink, the newest; the absorbed member's is still there.
      expect(await sinkRecordsForMember(tx, absorbed.memberId)).toHaveLength(1);
    });
  });

  it('moves the absorbed rows to whoever holds the account after a split', async () => {
    const { ws, survivor, absorbed, survivorRows, absorbedRows } = await seeded();
    const split = await t.db.tenant(ws, (tx) => splitAccount(tx, absorbed.id));
    expect(split).not.toBe(survivor);
    await t.db.tenant(ws, async (tx) => {
      expect((await memberAliasIds(tx, survivor)).sort()).toEqual([survivor]);
      expect((await memberAliasIds(tx, split)).sort()).toEqual([absorbed.memberId, split].sort());
      expect(
        (await listDeliveries(tx, { memberId: survivor })).deliveries.map((d) => d.id),
      ).toEqual([survivorRows.delivery]);
      expect((await listDeliveries(tx, { memberId: split })).deliveries.map((d) => d.id)).toEqual([
        absorbedRows.delivery,
      ]);
      expect(
        (await listSinkDeliveries(tx, { memberId: absorbed.memberId })).deliveries.map((d) => d.id),
      ).toEqual([absorbedRows.sinkDelivery]);
    });
  });

  async function splitAccount(tx: TenantTx, id: string) {
    await splitMemberIdentity(tx, id, {
      by: { type: 'user', id: 'reviewer' },
      allowPinned: true,
      reason: 'Different people after all',
    });
    return memberOf(tx, id);
  }

  it('inverts forward resolution after each merge, split and re-merge and keeps the first card claim', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection, { activity: 2 });
      const d = await seedIdentity(tx, connection, { activity: 4 });
      const now = new Date();
      await claimMemberCard(tx, a.memberId, now);
      let c = '';
      for (const step of ['merge', 'split', 're-merge']) {
        if (step === 'split') {
          c = await splitAccount(tx, a.id);
          expect(c).not.toBe(b.memberId);
        } else {
          const survivor = step === 'merge' ? b.memberId : d.memberId;
          const result = await mergeMembers(tx, {
            memberId: step === 'merge' ? a.memberId : c,
            otherMemberId: survivor,
          });
          expect(result.memberId).toBe(survivor);
        }
        const all = await tx.select().from(schema.members);
        const oracle = new Map<string, string | undefined>();
        for (const { id } of all)
          oracle.set(id, (await resolveMemberIds(tx, [id], 'omit')).get(id));
        for (const { id, status } of all) {
          if (status !== 'active') continue;
          const expected = all.filter((m) => oracle.get(m.id) === id).map((m) => m.id);
          expect((await memberAliasIds(tx, id)).sort(), step).toEqual(expected.sort());
        }
      }
      expect((await memberAliasIds(tx, d.memberId)).sort()).toEqual(
        [a.memberId, c, d.memberId].sort(),
      );
      await expect(
        claimMemberCard(tx, d.memberId, new Date(now.getTime() + 10_000)),
      ).rejects.toMatchObject({ retryAfterSeconds: 50 });
    });
  });

  it.each(['identity.split', 'cache.rebuilt'])(
    'recovers an absorbed id after a legacy %s with a surviving source',
    async (action) => {
      const { ws, survivor, absorbed } = await seeded();
      await t.db.tenant(ws, async (tx) => {
        const at = new Date();
        const id = randomUUID();
        await tx.insert(schema.members).values({ id, createdAt: at });
        await tx
          .update(schema.identities)
          .set({ memberId: id })
          .where(eq(schema.identities.id, absorbed.id));
        await tx.insert(schema.auditEvents).values({
          action,
          actorType: 'system',
          createdAt: at,
          subjects:
            action === 'identity.split'
              ? { from: survivor, to: survivor }
              : { repointed: [absorbed.id], tombstoned: [] },
        });
        expect(
          (await resolveMemberIds(tx, [absorbed.memberId], 'omit')).get(absorbed.memberId),
        ).toBe(id);
        expect((await memberAliasIds(tx, id)).sort()).toEqual([absorbed.memberId, id].sort());
        expect(await memberAliasIds(tx, survivor)).toEqual([survivor]);
      });
    },
  );

  it('recovers a dangling cached anchor for reads and keeps strict resolution', async () => {
    const { ws, survivor, stranger, absorbed } = await seeded();
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.members)
        .set({ anchorIdentityId: randomUUID() })
        .where(eq(schema.members.id, absorbed.memberId));
      await tx.insert(schema.auditEvents).values({
        action: 'member.split',
        actorType: 'system',
        subjects: { from: stranger.memberId, to: [randomUUID()] },
      });
      expect((await listDeliveries(tx, { memberId: survivor })).total).toBe(2);
      expect((await resolveMemberIds(tx, [absorbed.memberId], 'omit')).get(absorbed.memberId)).toBe(
        survivor,
      );
      await expect(resolveMemberIds(tx, [absorbed.memberId])).rejects.toThrow(
        'a member anchor has no account',
      );
    });
  });

  it('labels a saved watch with the split holder in both list and detail', async () => {
    const { ws, survivor, absorbed } = await seeded();
    await t.db.tenant(ws, async (tx) => {
      const [rule] = await tx
        .update(schema.routingRules)
        .set({ filter: { member: absorbed.memberId } })
        .returning();
      if (!rule) throw new Error('Missing watch');
      const split = await splitAccount(tx, absorbed.id);
      for (const [memberId, name] of [
        [survivor, 'Bea'],
        [split, 'Ada'],
      ] as const) {
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId, attrs: { name } })
          .onConflictDoUpdate({
            target: [schema.memberProfiles.workspaceId, schema.memberProfiles.memberId],
            set: { attrs: { name } },
          });
      }
      const page = await listRoutingRules(tx, { memberId: split });
      expect(page.total).toBe(1);
      for (const view of [page.rules[0], await getRoutingRule(tx, rule.id)]) {
        expect(view?.filter.member).toBe(absorbed.memberId);
        expect(view?.member).toEqual({ id: absorbed.memberId, name: 'Ada' });
      }
    });
  });

  it('bounds card and sink page statements after an unrelated split', async () => {
    const { ws, survivor, absorbed, stranger } = await seeded();
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.members).values(
        Array.from({ length: 36 }, () => ({
          status: 'tombstone' as const,
          mergedInto: survivor,
          anchorIdentityId: absorbed.id,
        })),
      );
      await tx.insert(schema.auditEvents).values({
        action: 'member.split',
        actorType: 'system',
        subjects: { from: stranger.memberId, to: [randomUUID()] },
      });
    });
    const measured = measurePool(t.pool);
    await createDb(measured.pool).tenant(ws, async (tx) => {
      measured.statements.length = 0;
      await claimMemberCard(tx, survivor);
      expect(measured.statements.length).toBeLessThanOrEqual(8);
      measured.statements.length = 0;
      const page = await listSinkDeliveries(tx, { memberId: survivor, includeRecords: true });
      expect(page.records).toHaveLength(1);
      expect(measured.statements.length).toBeLessThanOrEqual(6);
    });
  });

  it('binds one alias array per sink query regardless of family size', async () => {
    const { ws, survivor } = await seeded();
    const measured = measurePool(t.pool);
    await createDb(measured.pool).tenant(ws, async (tx) => {
      await tx.execute(sql`insert into members(status, merged_into)
        select 'tombstone', ${survivor} from generate_series(1,36)`);
      measured.statements.length = 0;
      await listSinkDeliveries(tx, { memberId: survivor });
      await sinkRecordsForMember(tx, survivor);
      const reads = measured.statements.filter((s) => s.text.includes('sink_deliveries'));
      expect(reads).toHaveLength(3);
      for (const read of reads) {
        expect(read.values.length).toBeLessThan(10);
        expect(read.values.filter((v) => Array.isArray(v) && v.length === 38)).toHaveLength(1);
      }
    });
  });

  it('selects the newest non-null record per sink before limiting the page', async () => {
    const { ws, survivor, absorbed, connection, sink } = await seeded();
    await t.db.tenant(ws, async (tx) => {
      const other = randomUUID();
      await tx.execute(sql`insert into sinks(id,name,kind,mapping,connection_id)
        values(${other},'Leads','crm','salesforce',${connection})`);
      await tx.execute(sql`insert into sink_deliveries(event_id,sink_id,member_id,status,attempts,far_id,sent_at)
        values(gen_random_uuid(),${other},${absorbed.memberId},'sent',1,'lead',now())`);
      await tx.execute(sql`insert into sink_deliveries(event_id,sink_id,member_id,status,attempts,far_id,sent_at)
        select gen_random_uuid(),${sink},${survivor},'sent',1,
          case when n <= 50 then 'contact-' || n end,now() from generate_series(1,51) n order by n`);
      expect((await sinkRecordsForMember(tx, survivor)).map((r) => r.farId)).toEqual([
        'contact-50',
        'lead',
      ]);
    });
  });
});
