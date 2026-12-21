import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  listDeliveries,
  listSinkDeliveries,
  mergeMembers,
  sinkRecordsForMember,
} from '../src/index.js';
import { memberAliasIds } from '../src/member-resolution.js';
import { splitMemberIdentity } from '../src/unmerge.js';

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
    const split = await t.db.tenant(ws, async (tx) => {
      await splitMemberIdentity(tx, absorbed.id, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different people after all',
      });
      const [row] = (
        await tx.execute<{ member_id: string }>(
          sql`select member_id from identities where id=${absorbed.id}`,
        )
      ).rows;
      return row?.member_id as string;
    });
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
});
