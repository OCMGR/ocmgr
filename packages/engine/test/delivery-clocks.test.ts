import { randomBytes } from 'node:crypto';
import type { Connector, MessagePoster } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { recordEvent, recordEvents } from '@ocmgr/events';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createConnection,
  createRoutingRule,
  deliver,
  evaluateActivity,
  recomputeProfiles,
  updateRoutingRule,
} from '../src/index.js';
import {
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';

/**
 * An Outcome compares a card with segment memberships, and an erasure compares
 * an event or a copy in a CRM with merges. Those are dated by the database, so
 * these are too. The app's clock is ten minutes off here.
 */
const RealDate = Date;

const SLACK = {
  connector: 'slack',
  scopes: ['chat:write'],
  hasChatWrite: true,
  hasImWrite: false,
  joinChannels: false,
};

describe.skipIf(databaseUrl() === null).each([-600_000, 600_000])(
  'events, cards and copies when the app is %i ms off',
  (off) => {
    let t: TestDatabase;
    const now = () => new RealDate(RealDate.now() + off);

    beforeAll(async () => {
      vi.stubEnv('OCMGR_MASTER_KEYS', `clocks:${randomBytes(32).toString('base64')}`);
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
      vi.unstubAllEnvs();
    });

    function skewed() {
      vi.stubGlobal(
        'Date',
        class extends RealDate {
          constructor(...args: unknown[]) {
            super(...((args.length ? args : [now().getTime()]) as [number]));
          }
          static override now() {
            return now().getTime();
          }
        },
      );
      onTestFinished(() => void vi.unstubAllGlobals());
    }

    async function workspace() {
      const ws = await seedWorkspaceWithPersonalData(t.system);
      const run = <T>(f: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, f);
      const read = async () =>
        (
          await run((tx) =>
            tx.execute<{ ms: string }>(
              sql`select extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000 as ms`,
            ),
          )
        ).rows[0]?.ms;
      /** Runs `f` and says whether a time lies within it by the database's clock. */
      const during = async <T>(f: () => Promise<T>) => {
        const from = Number(await read());
        const result = await f();
        const to = Number(await read());
        const expectWithin = (at: Date | string | null | undefined) => {
          const ms = new RealDate(at as string).getTime();
          expect(ms).toBeGreaterThanOrEqual(from);
          expect(ms).toBeLessThanOrEqual(to);
        };
        return { result, expectWithin };
      };
      return { ws, run, during };
    }

    it('dates an event without a time of its own', async () => {
      const { run, during } = await workspace();
      const memberId = await run(
        async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
      );
      skewed();
      const event = {
        topic: 'member.created' as const,
        data: { member_id: memberId, sources: ['github'] },
      };
      const reported = '2026-10-10T12:00:00.123456Z';
      const { result, expectWithin } = await during(() =>
        run(async (tx) => [
          await recordEvent(tx, event),
          ...(await recordEvents(tx, [event, { ...event, occurredAt: reported }])),
        ]),
      );
      const rows = await run((tx) => tx.select().from(schema.outboundEvents));
      for (const [i, recorded] of result.entries()) {
        const row = rows.find((r) => r.id === recorded.id);
        expect(row?.payload.occurred_at).toBe(recorded.occurredAt);
        expect(row?.occurredAt.getTime()).toBe(new RealDate(recorded.occurredAt).getTime());
        if (i === 2) expect(recorded.occurredAt).toBe(reported);
        else {
          expect(recorded.occurredAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
          expectWithin(recorded.occurredAt);
        }
      }
    });

    it('dates a card when it is queued and when it is posted', async () => {
      const { ws, run, during } = await workspace();
      const { destination, activityId, ruleId } = await run(async (tx) => {
        const source = await seedConnection(tx, 'github');
        const destination = await seedConnection(tx, 'slack');
        const identity = await seedIdentity(tx, source);
        await recomputeProfiles(tx, [identity.memberId]);
        const rule = await createRoutingRule(tx, {
          name: 'issues',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'CTEST',
          now: new RealDate('2020-01-01'),
          checkDestination: async () => SLACK,
        });
        await tx
          .update(schema.connections)
          .set({ createdAt: new RealDate('2020-01-01') })
          .where(eq(schema.connections.id, source));
        const [activity] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: source,
            identityId: identity.id,
            externalId: 'event',
            type: 'issue_opened',
            occurredAt: new RealDate(),
            payload: { title: 'Issue' },
          })
          .returning();
        return { destination, activityId: activity?.id as string, ruleId: rule.id };
      });
      skewed();
      const queued = await during(() =>
        run(async (tx) => {
          // A card can wait here for somebody else's change.
          await tx.execute(sql`select pg_sleep(0.05)`);
          const { rows } = await tx.execute<{ at: Date }>(sql`select clock_timestamp() as at`);
          const evaluated = await evaluateActivity(tx, activityId);
          return { id: evaluated.created[0]?.deliveryId as string, after: rows[0]?.at };
        }),
      );
      const poster: MessagePoster = {
        post: async () => ({ channelId: 'CTEST', ts: 'posted' }),
        update: async () => {},
      };
      const posted = await during(() =>
        deliver(t.db, ws, queued.result.id, { connectionId: destination, poster, now }),
      );
      expect(posted.result.status).toBe('sent');
      const [row] = await run((tx) => tx.select().from(schema.deliveries));
      queued.expectWithin(row?.createdAt);
      expect(row?.createdAt.getTime()).toBeGreaterThanOrEqual(
        new RealDate(queued.result.after as Date).getTime(),
      );
      posted.expectWithin(row?.postedAt);
      const [announced] = await run((tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      posted.expectWithin(announced?.occurredAt);

      // A segment rule announces who came in since it was switched on.
      await run((tx) => updateRoutingRule(tx, { rule: ruleId, enabled: false }));
      const switched = await during(() =>
        run((tx) =>
          updateRoutingRule(tx, {
            rule: ruleId,
            enabled: true,
            checkDestination: async () => SLACK,
          }),
        ),
      );
      const [rule] = await run((tx) => tx.select().from(schema.routingRules));
      switched.expectWithin(rule?.replyEnabledAt);
    });

    it('dates a copy in a CRM when it is claimed and when it is sent', async () => {
      const { ws, run, during } = await workspace();
      const hubspot = pieceMapping('hubspot');
      const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;
      const memberId = await run(async (tx) => {
        const hub = await createConnection(
          tx,
          {
            kind: 'piece:hubspot',
            config: { connector: 'piece:hubspot' },
            credentials: { access_token: 'ht-test' },
          },
          connectorFor(),
        );
        const sink = await createSink(tx, {
          name: 'Contacts',
          mapping: 'hubspot',
          connectionId: hub.id,
        });
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new RealDate() })
          .where(eq(schema.sinks.id, sink.id));
        await updateSink(tx, sink.id, { enabled: true });
        const { memberId } = await seedIdentity(tx, await seedConnection(tx));
        await recomputeProfiles(tx, [memberId]);
        await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: memberId, sources: ['github'] },
        });
        return memberId;
      });
      const [queued] = await run((tx) => sweepSinkEvents(tx));
      const row = () =>
        run(async (tx) => {
          const [found] = await tx
            .select()
            .from(schema.sinkDeliveries)
            .where(eq(schema.sinkDeliveries.id, queued?.deliveryId as string));
          return found;
        });
      skewed();
      let claimed: Awaited<ReturnType<typeof row>>;
      // The answer to the first attempt is lost, so it can have left a copy.
      const lost = await during(() =>
        deliverSink(
          t.db,
          ws,
          queued?.deliveryId as string,
          {
            connectorFor,
            invoke: async () => {
              throw new Error('socket hang up');
            },
            now,
          } as SinkRuntime,
        ),
      );
      expect(await row()).toMatchObject({ status: 'pending', attempts: 1, sentAt: null });
      lost.expectWithin((await row())?.updatedAt);
      await run((tx) => tx.update(schema.sinkDeliveries).set({ nextAttemptAt: null }));
      const invoke = (async () => {
        claimed ??= await row();
        return {
          ok: true,
          result: { status: 200, body: { results: [{ id: '9001' }] } },
          store: {},
        };
      }) as unknown as NonNullable<SinkRuntime['invoke']>;
      // The worker always passes its clock.
      const sent = await during(() =>
        deliverSink(
          t.db,
          ws,
          queued?.deliveryId as string,
          {
            connectorFor,
            invoke,
            now,
          } as SinkRuntime,
        ),
      );
      expect(sent.result.status).toBe('sent');
      expect(claimed).toMatchObject({ memberId, status: 'pending', attempts: 2 });
      sent.expectWithin(claimed?.updatedAt);
      sent.expectWithin((await row())?.sentAt);
    });
  },
);
