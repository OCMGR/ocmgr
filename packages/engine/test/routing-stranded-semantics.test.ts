/** Focused semantic controls for stranded-page owner lookup and terminal batching. */
import { createDb, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';
import { tagMember } from '../src/labels.js';
import {
  ROUTING_STRANDED_RULE_STOPPED,
  ROUTING_STRANDED_STALE,
  strandedDeliveries,
} from '../src/routing/recovery.js';
import { measurePool } from './measure-pool.js';

it.skipIf(databaseUrl() === null)(
  'preserves mixed reasons, terminal insertion order, live DM gates and rollback',
  async () => {
    const t = await freshDatabase();
    const meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const now = new Date('2026-10-16T12:00:00Z');
    const recent = new Date(now.getTime() - 2 * 3600000),
      old = new Date(now.getTime() - 48 * 3600000);
    try {
      const ws = await seedWorkspace(t.system);
      const seeded = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx, 'github'),
          destination = await seedConnection(tx, 'slack');
        const actor = await seedIdentity(tx, source),
          erased = await seedIdentity(tx, source),
          twin = await seedIdentity(tx, source);
        const staff = (await tx.insert(schema.members).values({}).returning())[0];
        if (!staff) throw Error('no staff member');
        await tx.insert(schema.identities).values({
          connectionId: destination,
          sourceKind: 'slack',
          externalId: 'USTAFF',
          memberId: staff.id,
        });
        await tagMember(tx, { memberId: staff.id, tag: 'team' });
        const loser = (
          await tx
            .insert(schema.members)
            .values({ status: 'tombstone', mergedInto: erased.memberId })
            .returning()
        )[0];
        if (!loser) throw Error('no merged member');
        await tx.execute(
          sql`insert into audit_events(actor_type,action,subjects)values('system','member.redacted',jsonb_build_object('memberId',${erased.memberId}::text,'twinIdentityIds',jsonb_build_array(${twin.id}::text)))`,
        );
        const live = (
          await tx
            .insert(schema.routingRules)
            .values({
              name: 'live',
              sourceKind: 'github',
              destinationConnectionId: destination,
              destinationChannelId: 'C1',
            })
            .returning()
        )[0];
        const stopped = (
          await tx
            .insert(schema.routingRules)
            .values({
              name: 'stopped',
              sourceKind: 'github',
              destinationConnectionId: destination,
              destinationChannelId: 'C1',
              enabled: false,
            })
            .returning()
        )[0];
        if (!live || !stopped) throw Error('missing rules');
        const specs = [
          { name: 'stopped', rule: stopped.id, actor, at: recent },
          { name: 'erased', rule: live.id, actor: erased, at: recent },
          { name: 'staff-dm', rule: live.id, actor, at: recent, dm: 'USTAFF' },
          { name: 'invalid-dm', rule: live.id, actor, at: recent, dm: 'UUNKNOWN' },
          { name: 'twin-stopped', rule: stopped.id, actor: twin, at: recent },
          { name: 'offered', rule: live.id, actor, at: recent },
          { name: 'merged-erased', rule: live.id, actor, at: recent, member: loser.id },
          { name: 'expired', rule: live.id, actor, at: old },
          { name: 'expired-stopped', rule: stopped.id, actor, at: old },
          { name: 'leased', rule: live.id, actor, at: recent, leased: true },
        ];
        const rows: { id: string; name: string; member: string; at: Date }[] = [];
        for (const [index, spec] of specs.entries()) {
          const activity = (
            await tx
              .insert(schema.activityEvents)
              .values({
                connectionId: source,
                identityId: spec.actor.id,
                externalId: spec.name,
                type: 'comment',
                occurredAt: now,
              })
              .returning()
          )[0];
          if (!activity) throw Error('no activity');
          const id = `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
          await tx.insert(schema.deliveries).values({
            destinationConnectionId: destination,
            id,
            ruleId: spec.rule,
            activityId: activity.id,
            ...(spec.member ? { memberId: spec.member } : {}),
            ...(spec.dm ? { destinationUserId: spec.dm } : {}),
            ...(spec.leased ? { leasedUntil: new Date(now.getTime() + 60000) } : {}),
            channelId: spec.dm ? null : 'C1',
            createdAt: spec.at,
            updatedAt: spec.at,
          });
          rows.push({
            id,
            name: spec.name,
            member: spec.member ?? spec.actor.memberId,
            at: spec.at,
          });
        }
        return rows;
      });
      const failure = Error('fail at live DM check');
      await expect(
        db.tenant(ws, async (tx) => {
          const proxy = new Proxy(tx, {
            get(target, key, receiver) {
              if (key !== 'execute') return Reflect.get(target, key, receiver);
              return (query: Parameters<TenantTx['execute']>[0]) => {
                const text =
                  typeof query === 'string'
                    ? query
                    : new PgDialect().sqlToQuery(query.getSQL()).sql;
                if (text.includes('as is_team')) throw failure;
                return target.execute(query);
              };
            },
          }) as TenantTx;
          await strandedDeliveries(proxy, now);
        }),
      ).rejects.toBe(failure);
      await t.db.tenant(ws, async (tx) => {
        expect(
          (await tx.select().from(schema.deliveries)).every((r) => r.status === 'pending'),
        ).toBe(true);
        expect(
          (await tx.execute(sql`select id from outbound_events where topic='routing.delivered'`))
            .rows,
        ).toEqual([]);
        expect(
          (await tx.select().from(schema.pieceStore)).filter(
            (r) => r.key === 'ocmgr:routing-stale-cursor',
          ),
        ).toEqual([]);
      });
      meter.statements.length = 0;
      const offered = await db.tenant(ws, (tx) => strandedDeliveries(tx, now));
      const captured = [...meter.statements];
      const id = (name: string) => {
        const row = seeded.find((r) => r.name === name);
        if (!row) throw Error(name);
        return row.id;
      };
      expect(offered).toEqual([id('staff-dm'), id('offered')]);
      const expectedTerminal = ['stopped', 'invalid-dm', 'expired', 'expired-stopped'].map(id);
      const inserted = captured
        .filter((q) => /^insert into "?outbound_events"?\s/.test(q.text))
        .flatMap((q) =>
          q.values.flat().flatMap((value) => {
            if (typeof value !== 'string') return [];
            try {
              const payload = JSON.parse(value);
              return payload?.delivery_id ? [payload.delivery_id as string] : [];
            } catch {
              return [];
            }
          }),
        );
      expect(inserted).toEqual(expectedTerminal);
      expect(captured.filter((q) => q.text.includes('as is_team'))).toHaveLength(2);
      await t.db.tenant(ws, async (tx) => {
        const rows = await tx.select().from(schema.deliveries);
        for (const row of rows) {
          const spec = seeded.find((r) => r.id === row.id);
          if (!spec) throw Error('unexpected delivery');
          const pending = ['staff-dm', 'offered', 'leased'].includes(spec.name);
          expect(row.status).toBe(pending ? 'pending' : 'skipped');
          expect(row.updatedAt.toISOString()).toBe(
            spec.name === 'leased' ? recent.toISOString() : now.toISOString(),
          );
          if (spec.name === 'stopped') expect(row.error).toBe(ROUTING_STRANDED_RULE_STOPPED);
          if (spec.name === 'expired' || spec.name === 'expired-stopped')
            expect(row.error).toBe(ROUTING_STRANDED_STALE);
          if (spec.name === 'erased' || spec.name === 'merged-erased')
            expect(row.error).toBe(
              'not posted: the member was erased before this could be delivered',
            );
          if (spec.name === 'invalid-dm')
            expect(row.error).toContain('Slack user UUNKNOWN is no longer on your team');
        }
        const events = (
          await tx.execute<{ payload: { delivery_id: string; member_id: string; status: string } }>(
            sql`select payload from outbound_events where topic='routing.delivered'`,
          )
        ).rows;
        expect(events.map((e) => e.payload.delivery_id).sort()).toEqual(
          [...expectedTerminal].sort(),
        );
        for (const e of events) {
          expect(e.payload.status).toBe('skipped');
          expect(e.payload.member_id).toBe(
            seeded.find((r) => r.id === e.payload.delivery_id)?.member,
          );
        }
      });
    } finally {
      await t.close();
    }
  },
  60000,
);

it.skipIf(databaseUrl() === null)(
  'advances the bounded old-row cursor through terminal history and resets at the end',
  async () => {
    const t = await freshDatabase();
    const now = new Date('2026-10-16T12:00:00Z');
    const old = new Date(now.getTime() - 48 * 3600000);
    const key = 'ocmgr:routing-stale-cursor';
    try {
      const ws = await seedWorkspace(t.system),
        otherWs = await seedWorkspace(t.system);
      const seeded = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx, 'github');
        const destination = await seedConnection(tx, 'slack');
        const actor = await seedIdentity(tx, source);
        const [rule] = await tx
          .insert(schema.routingRules)
          .values({
            name: 'cursor',
            sourceKind: 'github',
            destinationConnectionId: destination,
            destinationChannelId: 'C1',
          })
          .returning();
        if (!rule) throw Error('no cursor rule');
        const ids: string[] = [];
        for (let n = 1; n <= 5; n++) {
          const [event] = await tx
            .insert(schema.activityEvents)
            .values({
              connectionId: source,
              identityId: actor.id,
              externalId: `cursor-${n}`,
              type: 'comment',
              occurredAt: old,
            })
            .returning();
          if (!event) throw Error('no cursor activity');
          const id = `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
          ids.push(id);
          await tx.insert(schema.deliveries).values({
            destinationConnectionId: destination,
            id,
            ruleId: rule.id,
            activityId: event.id,
            channelId: 'C1',
            status: n <= 3 ? 'skipped' : 'pending',
            createdAt: old,
            updatedAt: old,
          });
        }
        return { ids, destination, memberId: actor.memberId };
      });
      const remote = await t.db.tenant(otherWs, async (tx) => {
        const connectionId = await seedConnection(tx, 'slack');
        return (
          await tx
            .insert(schema.pieceStore)
            .values({
              connectionId,
              key,
              value: 'other-workspace-cursor',
            })
            .returning()
        )[0];
      });
      const checkpoints = [seeded.ids[1], seeded.ids[3], null, seeded.ids[1]];
      const pending = [seeded.ids.slice(3), seeded.ids.slice(4), [], []];
      const announced = [[], seeded.ids.slice(3, 4), seeded.ids.slice(3), seeded.ids.slice(3)];
      for (let pass = 0; pass < checkpoints.length; pass++) {
        // Each sweep commits its checkpoint, exactly as the minute job does.
        expect(await t.db.tenant(ws, (tx) => strandedDeliveries(tx, now, 2))).toEqual([]);
        await t.db.tenant(ws, async (tx) => {
          const stores = await tx.select().from(schema.pieceStore);
          expect(stores).toHaveLength(1);
          expect(stores[0]).toMatchObject({
            connectionId: seeded.destination,
            key,
            value: checkpoints[pass],
          });
          const deliveries = (await tx.select().from(schema.deliveries)).sort((a, b) =>
            a.id.localeCompare(b.id),
          );
          expect(deliveries.map((row) => row.id)).toEqual(seeded.ids);
          expect(deliveries.filter((row) => row.status === 'pending').map((row) => row.id)).toEqual(
            pending[pass],
          );
          for (const row of deliveries.slice(0, 3)) {
            expect(row.status).toBe('skipped');
            expect(row.updatedAt.toISOString()).toBe(old.toISOString());
          }
          for (const row of deliveries.slice(3).filter((row) => row.status === 'skipped')) {
            expect(row.error).toBe(ROUTING_STRANDED_STALE);
            expect(row.updatedAt.toISOString()).toBe(now.toISOString());
          }
          const events = (
            await tx.execute<{
              payload: { delivery_id: string; member_id: string; status: string };
            }>(sql`select payload from outbound_events where topic='routing.delivered'`)
          ).rows;
          expect(events.map((row) => row.payload.delivery_id).sort()).toEqual(announced[pass]);
          for (const { payload } of events)
            expect(payload).toMatchObject({ member_id: seeded.memberId, status: 'skipped' });
        });
      }
      expect(await t.db.tenant(otherWs, (tx) => tx.select().from(schema.pieceStore))).toEqual([
        remote,
      ]);
    } finally {
      await t.close();
    }
  },
);
