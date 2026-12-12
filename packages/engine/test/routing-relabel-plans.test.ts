/** Relabel preflight joins stay bounded across tenant sizes and independent statistics. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { destinationsForMember, membersWithRecentCards } from '../src/routing/queries.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = { [key: string]: unknown; Plans?: Plan[] };
const work = (p: Plan): number =>
  (Number(p['Actual Rows'] ?? 0) +
    Number(p['Rows Removed by Filter'] ?? 0) +
    Number(p['Rows Removed by Join Filter'] ?? 0)) *
    Number(p['Actual Loops'] ?? 1) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);

it.skipIf(databaseUrl() === null)(
  'bounds relabel preflight joins while retaining exact member and destination scopes',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool),
      report: Record<string, unknown>[] = [];
    const since = new Date('2026-10-01T00:00:00Z'),
      recent = new Date('2026-10-15T00:00:00Z'),
      old = new Date('2026-09-01T00:00:00Z');
    const tables = ['members', 'identities', 'activity_events', 'deliveries', 'routing_rules'];
    try {
      // The benchmark accumulates 66k actors beside two five-actor tenants.
      // Keep those tenants in the MCV list with a full shared ANALYZE sample;
      // otherwise sampling can move unseen estimates across the recovery cutoff.
      for (const table of tables)
        await t.superuser.query(
          `alter table ${table} set(autovacuum_enabled=false),alter column workspace_id set statistics 10000`,
        );
      for (const shape of [
        { name: 'tiny', population: 5 },
        { name: 'normal', population: 1000 },
        ...(benchmark ? [{ name: 'large', population: 10000 }] : []),
      ])
        for (const state of shape.name === 'tiny'
          ? ['healthy', 'unseen']
          : ['healthy', 'unseen', 'identities', 'activity_events', 'deliveries', 'routing_rules']) {
          await t.superuser.query('analyze');
          const ws = await seedWorkspace(t.system);
          const f = await t.db.tenant(ws, async (tx) => {
            const source = await seedConnection(tx, 'github'),
              destination = await seedConnection(tx, 'slack'),
              second = await seedConnection(tx, 'slack');
            const [rule] = await tx
              .insert(schema.routingRules)
              .values({
                name: 'history',
                sourceKind: 'github',
                destinationConnectionId: destination,
                destinationChannelId: 'C1',
              })
              .returning();
            const [segment] = await tx
              .insert(schema.segments)
              .values({ name: 'Explicit segment' })
              .returning();
            if (!rule || !segment) throw Error('missing fixture rule/segment');
            const [segmentRule] = await tx
              .insert(schema.routingRules)
              .values({
                name: 'segment',
                segmentId: segment.id,
                destinationConnectionId: second,
                destinationChannelId: 'C2',
              })
              .returning();
            if (!segmentRule) throw Error('missing segment rule');
            await tx.execute(
              sql`insert into members(id) select gen_random_uuid() from generate_series(1,${shape.population})`,
            );
            await tx.execute(
              sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${source}::uuid,'github',id::text,id from members`,
            );
            await tx.execute(
              sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)select ${source}::uuid,id,id::text,'comment',${recent.toISOString()}::timestamptz from identities`,
            );
            const actors = new Map(
              (
                await tx.execute<{ id: string; member_id: string }>(
                  sql`select id,member_id from identities`,
                )
              ).rows.map((r) => [r.id, r.member_id]),
            );
            const events = (
              await tx.execute<{ id: string; identity_id: string }>(
                sql`select id,identity_id from activity_events order by id`,
              )
            ).rows;
            const members = events.map((e) => actors.get(e.identity_id));
            if (members.some((m) => !m)) throw Error('missing owner');
            await tx.execute(sql`insert into deliveries(posted_connection_id,rule_id,activity_id,status,slack_ts,posted_at,channel_id)
       select ${destination}::uuid, ${rule.id}::uuid,id,case when n%7=2 then 'pending'::delivery_status else 'sent'::delivery_status end,
        case when n%7=3 then null else '123.45' end,
        case when n%7=4 then ${old.toISOString()}::timestamptz else ${recent.toISOString()}::timestamptz end,'C1'
       from(select id,row_number()over(order by id)n from activity_events)a`);
            const first = members[0];
            if (!first) throw Error('missing first member');
            const [event] = await tx
              .insert(schema.outboundEvents)
              .values({ topic: 'segment.member_entered', payload: {}, occurredAt: recent })
              .returning();
            if (!event) throw Error('missing segment event');
            await tx.insert(schema.deliveries).values({
              postedConnectionId: second,
              ruleId: segmentRule.id,
              eventId: event.id,
              memberId: first,
              segmentId: segment.id,
              transition: 'entered',
              status: 'sent',
              slackTs: '789.01',
              postedAt: recent,
              channelId: 'C2',
            });
            // These helpers are enqueue preflights, not the delivery's erasure authority.
            // The actual relabel rechecks the graph later.
            await tx.insert(schema.auditEvents).values({
              actorType: 'system',
              action: 'member.redacted',
              subjects: { memberId: first },
            });
            const qualifying = new Set(
              members.filter((_, index) => ![2, 3, 4].includes((index + 1) % 7)) as string[],
            );
            qualifying.add(first);
            return {
              members: members as string[],
              first,
              qualifying,
              destinations: [destination, second],
            };
          });
          for (const table of tables)
            if (state === 'healthy' || (state !== 'unseen' && state !== table))
              await t.superuser.query(`analyze ${table}`);
          for (const scope of shape.name === 'tiny' ? [1] : [1, 25, 500]) {
            const ids = f.members.slice(0, scope);
            for (const operation of ['members', 'destinations'] as const) {
              const entry: Record<string, unknown> = { shape, state, scope, operation };
              report.push(entry);
              meter.statements.length = 0;
              try {
                const start = performance.now();
                const result = await db.tenant(ws, async (tx) => {
                  if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                  return operation === 'members'
                    ? membersWithRecentCards(tx, ids, since)
                    : destinationsForMember(tx, f.first, since);
                });
                entry.ms = performance.now() - start;
                expect([...result].sort()).toEqual(
                  operation === 'members'
                    ? ids.filter((id) => f.qualifying.has(id)).sort()
                    : [...f.destinations].sort(),
                );
                const queries = meter.statements.filter((q) =>
                  q.text.includes(
                    operation === 'members'
                      ? 'select distinct coalesce(d.member_id, i.member_id)'
                      : 'select distinct d.posted_connection_id',
                  ),
                );
                expect(queries).toHaveLength(1);
                const q = queries[0];
                if (!q) throw Error('missing actual query');
                entry.resultChecked = true;
                entry.result = result;
                entry.statements = [...meter.statements];
                entry.query = q;
                expect(q.text).not.toContain('join routing_rules');
                const bounded =
                  shape.name !== 'tiny' &&
                  ['unseen', 'identities', 'activity_events'].includes(state);
                expect(q.text.includes('left join lateral')).toBe(bounded);
                expect(q.text).toContain(
                  bounded
                    ? 'event.workspace_id = d.workspace_id'
                    : 'a.workspace_id = d.workspace_id',
                );
                expect(q.text).toContain(
                  bounded
                    ? 'account.workspace_id = a.workspace_id'
                    : 'i.workspace_id = a.workspace_id',
                );
                if (benchmark) {
                  const plan = await t.db.tenant(ws, async (tx) => {
                    if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                    return (
                      await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                        sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                      )
                    ).rows[0]?.['QUERY PLAN'][0];
                  });
                  if (!plan) throw Error('missing plan');
                  entry.plan = plan;
                  entry.work = work(plan.Plan);
                  entry.buffers =
                    Number(plan.Plan['Shared Hit Blocks'] ?? 0) +
                    Number(plan.Plan['Shared Read Blocks'] ?? 0);
                  expect(entry.work).toBeLessThan(1000 + 12 * shape.population);
                  expect(entry.buffers).toBeLessThan(1000 + 5 * shape.population);
                }
              } catch (error) {
                const e = error as Error & { cause?: Error; query?: string; params?: unknown[] };
                entry.error = e.message;
                entry.cause = e.cause?.message;
                entry.failedQuery = { text: e.query, values: e.params };
              }
              writeFileSync(
                join(
                  tmpdir(),
                  `commonfolk-routing-relabel-final-${benchmark ? 'benchmark' : 'default'}.json`,
                ),
                JSON.stringify(report, null, 2),
              );
            }
          }
          meter.statements.length = 0;
          await db.tenant(ws, async (tx) => {
            const start = meter.statements.length;
            expect(await membersWithRecentCards(tx, [], since)).toEqual([]);
            expect(await membersWithRecentCards(tx, ['invalid'], since)).toEqual([]);
            expect(meter.statements.length).toBe(start);
          });
        }
      expect(report).toHaveLength(benchmark ? 76 : 40);
      expect(report.filter((r) => r.error)).toEqual([]);
    } finally {
      await t.close();
    }
  },
  240000,
);

it.skipIf(databaseUrl() === null)(
  'preserves cutoff, explicit owners, distinct results and preflight tenant boundaries',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool);
    const since = new Date('2026-10-01T00:00:00Z');
    try {
      const ws = await seedWorkspace(t.system),
        other = await seedWorkspace(t.system);
      const foreign = await t.db.tenant(other, async (tx) => {
        const source = await seedConnection(tx, 'github'),
          destination = await seedConnection(tx, 'slack');
        const [m] = await tx.insert(schema.members).values({}).returning();
        if (!m) throw Error('no foreign member');
        const [rule] = await tx
          .insert(schema.routingRules)
          .values({
            name: 'Foreign',
            sourceKind: 'github',
            destinationConnectionId: destination,
            destinationChannelId: 'CF',
          })
          .returning();
        if (!rule) throw Error('no foreign rule');
        const [account] = await tx
          .insert(schema.identities)
          .values({
            connectionId: source,
            sourceKind: 'github',
            externalId: 'foreign',
            memberId: m.id,
          })
          .returning();
        if (!account) throw Error('no foreign account');
        const [event] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: source,
            identityId: account.id,
            externalId: 'foreign',
            type: 'comment',
            occurredAt: since,
          })
          .returning();
        if (!event) throw Error('no foreign event');
        await tx.insert(schema.deliveries).values({
          postedConnectionId: destination,
          ruleId: rule.id,
          activityId: event.id,
          status: 'sent',
          slackTs: 'foreign',
          postedAt: since,
          channelId: 'CF',
        });
        return m.id;
      });
      const f = await t.db.tenant(ws, async (tx) => {
        const source = await seedConnection(tx, 'github'),
          destination = await seedConnection(tx, 'slack'),
          second = await seedConnection(tx, 'slack');
        const [owner, explicit, excluded, inactive] = await tx
          .insert(schema.members)
          .values([{}, {}, {}, {}])
          .returning();
        if (!owner || !explicit || !excluded || !inactive) throw Error('missing members');
        await tx.execute(
          sql`update members set status='tombstone',merged_into=${owner.id}::uuid where id=${inactive.id}::uuid`,
        );
        const [segment] = await tx.insert(schema.segments).values({ name: 'Explicit' }).returning();
        if (!segment) throw Error('no segment');
        const [firstRule, duplicateRule, segmentRule] = await tx
          .insert(schema.routingRules)
          .values([
            {
              name: 'First',
              sourceKind: 'github',
              destinationConnectionId: destination,
              destinationChannelId: 'C1',
            },
            {
              name: 'Duplicate destination',
              sourceKind: 'github',
              destinationConnectionId: destination,
              destinationChannelId: 'C2',
            },
            {
              name: 'Explicit',
              segmentId: segment.id,
              destinationConnectionId: second,
              destinationChannelId: 'C3',
            },
          ])
          .returning();
        if (!firstRule || !duplicateRule || !segmentRule) throw Error('missing rules');
        const eventFor = async (memberId: string, key: string) => {
          const [account] = await tx
            .insert(schema.identities)
            .values({ connectionId: source, sourceKind: 'github', externalId: key, memberId })
            .returning();
          if (!account) throw Error('no account');
          const [event] = await tx
            .insert(schema.activityEvents)
            .values({
              connectionId: source,
              identityId: account.id,
              externalId: key,
              type: 'comment',
              occurredAt: since,
            })
            .returning();
          if (!event) throw Error('no event');
          return event.id;
        };
        const ownerEvent = await eventFor(owner.id, 'owner'),
          oldEvent = await eventFor(excluded.id, 'old'),
          pendingEvent = await eventFor(excluded.id, 'pending'),
          nullEvent = await eventFor(excluded.id, 'null'),
          inactiveEvent = await eventFor(inactive.id, 'inactive');
        await tx.insert(schema.deliveries).values([
          {
            postedConnectionId: destination,
            ruleId: firstRule.id,
            activityId: ownerEvent,
            status: 'sent',
            slackTs: '1',
            postedAt: since,
            channelId: 'C1',
          },
          {
            postedConnectionId: destination,
            ruleId: duplicateRule.id,
            activityId: ownerEvent,
            status: 'sent',
            slackTs: '2',
            postedAt: since,
            channelId: 'C2',
          },
          {
            postedConnectionId: destination,
            ruleId: firstRule.id,
            activityId: oldEvent,
            status: 'sent',
            slackTs: '3',
            postedAt: new Date(since.getTime() - 1),
            channelId: 'C1',
          },
          {
            postedConnectionId: destination,
            ruleId: firstRule.id,
            activityId: pendingEvent,
            status: 'pending',
            slackTs: '4',
            postedAt: since,
            channelId: 'C1',
          },
          {
            postedConnectionId: destination,
            ruleId: firstRule.id,
            activityId: nullEvent,
            status: 'sent',
            slackTs: null,
            postedAt: since,
            channelId: 'C1',
          },
          {
            postedConnectionId: destination,
            ruleId: firstRule.id,
            activityId: inactiveEvent,
            status: 'sent',
            slackTs: '5',
            postedAt: since,
            channelId: 'C1',
          },
        ]);
        for (const member of [owner, explicit]) {
          const [event] = await tx
            .insert(schema.outboundEvents)
            .values({ topic: 'segment.member_entered', payload: {}, occurredAt: since })
            .returning();
          if (!event) throw Error('no segment event');
          await tx.insert(schema.deliveries).values({
            postedConnectionId: second,
            ruleId: segmentRule.id,
            eventId: event.id,
            memberId: member.id,
            segmentId: segment.id,
            transition: 'entered',
            status: 'sent',
            slackTs: '6',
            postedAt: since,
            channelId: 'C3',
          });
        }
        // Preflights deliberately do not resolve or erase owners; the actual relabel
        // operation performs fresh authority checks. This audit-only marker tests that contract.
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'member.redacted',
          subjects: { memberId: owner.id },
        });
        return {
          owner: owner.id,
          explicit: explicit.id,
          excluded: excluded.id,
          inactive: inactive.id,
          destination,
          second,
        };
      });
      await db.tenant(ws, async (tx) => {
        expect(
          new Set(
            await membersWithRecentCards(
              tx,
              [f.owner, f.owner, f.explicit, f.excluded, f.inactive, foreign, 'invalid'],
              since,
            ),
          ),
        ).toEqual(new Set([f.owner, f.explicit, f.inactive]));
        expect(new Set(await destinationsForMember(tx, f.owner, since))).toEqual(
          new Set([f.destination, f.second]),
        );
        expect(await destinationsForMember(tx, f.explicit, since)).toEqual([f.second]);
        expect(await destinationsForMember(tx, f.inactive, since)).toEqual([f.destination]);
        expect(await destinationsForMember(tx, f.excluded, since)).toEqual([]);
        expect(await destinationsForMember(tx, foreign, since)).toEqual([]);
        const start = meter.statements.length;
        expect(await membersWithRecentCards(tx, [], since)).toEqual([]);
        expect(await membersWithRecentCards(tx, ['invalid'], since)).toEqual([]);
        expect(meter.statements.length).toBe(start);
      });
    } finally {
      await t.close();
    }
  },
  30000,
);
