import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { inArray, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { drainFixtureTimes } from '../../../scripts/perf/drain-claim-explain.mjs';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { eventsDeliverySince } from '../src/availability.js';
import {
  claimPublishDrain,
  EVENT_PUBLISH_MAX_ATTEMPTS,
  EVENTS_PUBLISH_BATCH_SIZE,
  recordEvents,
  selectPublishDrain,
} from '../src/log.js';
import { seedDeliveryWorkspace } from './workspace.js';

it.skipIf(databaseUrl() === null)(
  'explains the production select under RLS without claiming, then claims those same eligible rows',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedDeliveryWorkspace(t);
      const since = await t.db.tenant(ws, eventsDeliverySince);
      if (since === null) throw Error('Missing fixture delivery boundary');
      const times = drainFixtureTimes(since);
      // Thirty ineligible rows, one full production page, then a five-row tail.
      const input = await t.db.tenant(ws, (tx) =>
        recordEvents(
          tx,
          Array.from({ length: 30 + EVENTS_PUBLISH_BATCH_SIZE + 5 }, () => ({
            topic: 'member.merged',
            data: { member_id: randomUUID(), merged_member_ids: [randomUUID()], method: 'review' },
          })),
        ),
      );
      await t.db.tenant(ws, async (tx) => {
        // Keep the immutable boundary recorded by seedDeliveryWorkspace. Its value
        // is at least workspace creation, even when availability was in 2000.
        await tx.update(schema.outboundPublications).set({ createdAt: times.clean });
        await tx
          .update(schema.outboundPublications)
          .set({
            createdAt: times.older,
            attempts: 1,
            publishClaimedAt: times.older,
            publishStoppedAt: times.older,
          })
          .where(
            inArray(
              schema.outboundPublications.id,
              input.slice(0, 15).map((row) => row.id),
            ),
          );
        await tx
          .update(schema.outboundPublications)
          .set({
            createdAt: times.older,
            attempts: EVENT_PUBLISH_MAX_ATTEMPTS,
            publishClaimedAt: times.older,
          })
          .where(
            inArray(
              schema.outboundPublications.id,
              input.slice(15, 30).map((row) => row.id),
            ),
          );
      });
      const expected = input
        .slice(30)
        .map((row) => row.id)
        .sort()
        .slice(0, EVENTS_PUBLISH_BATCH_SIZE);
      await t.db.tenant(ws, async (tx) => {
        expect(await eventsDeliverySince(tx)).toEqual(since);
        const eligibility = await tx.execute(sql`select count(*)::int as before_boundary
          from outbound_publications where created_at < (select events_delivery_since from workspace_settings)`);
        expect(eligibility.rows[0]?.before_boundary).toBe(0);
        const before = await tx.select().from(schema.outboundPublications);
        const selection = selectPublishDrain(tx);
        const result = await tx.execute(
          sql`explain (analyze, buffers, format json) ${selection.getSQL()}`,
        );
        const document = result.rows[0]?.['QUERY PLAN'] as { Plan: { 'Actual Rows': number } }[];
        expect(document[0]?.Plan['Actual Rows']).toBe(EVENTS_PUBLISH_BATCH_SIZE);
        const after = await tx.select().from(schema.outboundPublications);
        expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
          before.sort((a, b) => a.id.localeCompare(b.id)),
        );
        expect((await selectPublishDrain(tx)).map((row) => row.id)).toEqual(expected);
        const first = await claimPublishDrain(tx, randomUUID());
        expect(first.map((row) => row.id)).toEqual(expected);
        const cursor = first.at(-1);
        if (!cursor) throw Error('missing first claim');
        const next = selectPublishDrain(tx, EVENTS_PUBLISH_BATCH_SIZE, cursor);
        const secondExplain = await tx.execute(
          sql`explain (analyze, buffers, format json) ${next.getSQL()}`,
        );
        const secondDocument = secondExplain.rows[0]?.['QUERY PLAN'] as {
          Plan: { 'Actual Rows': number };
        }[];
        expect(secondDocument[0]?.Plan['Actual Rows']).toBe(5);
        const remaining = input
          .slice(30)
          .map((row) => row.id)
          .sort()
          .slice(EVENTS_PUBLISH_BATCH_SIZE);
        expect((await next).map((row) => row.id)).toEqual(remaining);
        expect(
          (await claimPublishDrain(tx, randomUUID(), EVENTS_PUBLISH_BATCH_SIZE, cursor)).map(
            (row) => row.id,
          ),
        ).toEqual(remaining);
      });
    } finally {
      await t.close();
    }
  },
);
