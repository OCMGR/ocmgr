import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { databaseUrl, expectDbError, freshDatabase } from '../../db/test/harness.js';
import { assertEventRetryable } from '../src/availability.js';
import {
  attemptPublishChunk,
  claimPublishDrain,
  eventBacklog,
  getEvent,
  listEvents,
  markPublishedChunk,
  recordEvent,
} from '../src/log.js';
import { seedDeliveryWorkspace } from './workspace.js';

it.skipIf(databaseUrl() === null)(
  'initializes tenant-isolated state on insert and publishes without updating the body ledger',
  async () => {
    const t = await freshDatabase();
    try {
      const a = await seedDeliveryWorkspace(t);
      const b = await seedDeliveryWorkspace(t);
      const event = await t.db.tenant(a, (tx) =>
        recordEvent(tx, {
          topic: 'member.merged',
          data: {
            member_id: randomUUID(),
            merged_member_ids: [],
            method: 'review',
          },
        }),
      );
      const before = await t.db.tenant(a, (tx) =>
        tx
          .select({ row: sql`to_jsonb(outbound_events)`, xmin: sql`xmin::text` })
          .from(schema.outboundEvents),
      );
      const inserted = await t.db.tenant(a, (tx) => tx.select().from(schema.outboundPublications));
      expect(inserted).toHaveLength(1);
      expect(inserted[0]).toMatchObject({
        id: event.id,
        workspaceId: a,
        attempts: 0,
        publishJobId: null,
        publishedAt: null,
        status: 'pending',
      });
      expect(await t.db.tenant(b, (tx) => tx.select().from(schema.outboundPublications))).toEqual(
        [],
      );
      expect(await t.db.tenant(b, (tx) => tx.select().from(schema.outboundEventRead))).toEqual([]);
      await expectDbError(
        t.db.tenant(b, (tx) =>
          tx.insert(schema.outboundPublications).values({
            workspaceId: a,
            id: randomUUID(),
            topic: 'member.merged',
            createdAt: new Date(),
            occurredAt: new Date(),
          }),
        ),
        /row-level security/i,
      );
      await expectDbError(
        t.db.tenant(b, (tx) =>
          tx.insert(schema.outboundPublications).values({
            id: event.id,
            topic: 'member.merged',
            createdAt: new Date(),
            occurredAt: new Date(),
          }),
        ),
        /foreign key/i,
      );
      await expectDbError(
        t.db.tenant(a, (tx) =>
          tx.execute(sql`delete from outbound_publications where id = ${event.id}`),
        ),
        /permission denied/i,
      );
      await expectDbError(
        t.db.redactor(a, (tx) =>
          tx.execute(sql`update outbound_publications set attempts = 9 where id = ${event.id}`),
        ),
        /permission denied/i,
      );
      // The sweeper may discover pending scopes but cannot read error text or mutate state.
      expect(
        (
          await t.db.sweeper((tx) =>
            tx
              .select({ workspaceId: schema.outboundPublications.workspaceId })
              .from(schema.outboundPublications),
          )
        ).some((r) => r.workspaceId === a),
      ).toBe(true);
      await expectDbError(
        t.db.sweeper((tx) => tx.execute(sql`select last_error from outbound_publications`)),
        /permission denied/i,
      );
      await expectDbError(
        t.db.sweeper((tx) => tx.execute(sql`update outbound_publications set attempts = 1`)),
        /permission denied/i,
      );
      const owner = randomUUID();
      await t.db.tenant(a, (tx) => claimPublishDrain(tx, owner));
      const attempted = await t.db.tenant(a, (tx) => attemptPublishChunk(tx, [event.id], owner));
      expect(attempted).toHaveLength(1);
      expect(attempted[0]?.attempts).toBe(1);
      expect(await t.db.tenant(a, (tx) => attemptPublishChunk(tx, [event.id], owner))).toEqual([]);
      await t.db.tenant(a, (tx) => markPublishedChunk(tx, [{ id: event.id, at: new Date() }]));
      expect(
        await t.db.tenant(a, (tx) =>
          tx
            .select({ row: sql`to_jsonb(outbound_events)`, xmin: sql`xmin::text` })
            .from(schema.outboundEvents),
        ),
      ).toEqual(before);
      expect((await t.db.tenant(a, (tx) => getEvent(tx, event.id)))?.publishedAt).not.toBeNull();
      expect(
        (await t.db.tenant(a, (tx) => listEvents(tx, { status: 'published' }))).events,
      ).toHaveLength(1);
      expect((await t.db.tenant(a, (tx) => eventBacklog(tx))).pending).toBe(0);
      await t.db.tenant(a, (tx) =>
        tx
          .update(schema.outboundPublications)
          .set({ lastError: 'provider body' })
          .where(eq(schema.outboundPublications.id, event.id)),
      );
      expect(
        await t.db.tenant(a, (tx) =>
          tx
            .select({ row: sql`to_jsonb(outbound_events)`, xmin: sql`xmin::text` })
            .from(schema.outboundEvents),
        ),
      ).toEqual(before);
      await t.db.redactor(a, (tx) =>
        tx.execute(
          sql`update outbound_events set payload = '{}'::jsonb, redacted_at = clock_timestamp() where id = ${event.id}`,
        ),
      );
      const [state] = await t.db.tenant(a, (tx) => tx.select().from(schema.outboundPublications));
      // Erasure replaces provider text with fixed text, so the failure stays visible.
      expect(state).toMatchObject({
        lastError: 'Delivery error detail removed by erasure.',
        deliveryBodyChanged: true,
        attempts: 1,
      });
      expect(
        await t.db.tenant(a, (tx) =>
          tx
            .select({
              attempts: schema.outboundEvents.attempts,
              publishedAt: schema.outboundEvents.publishedAt,
              deliveryBodyChanged: schema.outboundEvents.deliveryBodyChanged,
            })
            .from(schema.outboundEvents),
        ),
      ).toEqual([{ attempts: 0, publishedAt: null, deliveryBodyChanged: null }]);
      await expect(t.db.tenant(a, (tx) => assertEventRetryable(tx, event.id))).rejects.toThrow(
        /redacted/,
      );
      const { rows } = await t.superuser.query(
        `select relrowsecurity, relforcerowsecurity from pg_class where oid = 'outbound_publications'::regclass`,
      );
      expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'returns the erased body and marker after waiting for an erasure transaction',
  async () => {
    const t = await freshDatabase();
    const blocker = await t.superuser.connect();
    let work: ReturnType<typeof t.db.tenant> | undefined;
    try {
      const ws = await seedDeliveryWorkspace(t);
      const event = await t.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.merged',
          data: { member_id: randomUUID(), merged_member_ids: [], method: 'review' },
        }),
      );
      const owner = randomUUID();
      await t.db.tenant(ws, (tx) => claimPublishDrain(tx, owner));
      await blocker.query('begin');
      await blocker.query(
        "update outbound_events set payload = '{}'::jsonb, redacted_at = clock_timestamp() where id = $1",
        [event.id],
      );
      work = t.db.tenant(ws, (tx) => attemptPublishChunk(tx, [event.id], owner));
      // Observe the actual blocked statement, not an assumed timing window.
      const deadline = Date.now() + 5_000;
      let waiting = false;
      while (Date.now() < deadline) {
        const result =
          await t.superuser.query(`select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and query like '%publication_locked%'`);
        if (result.rows.length) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting, 'claim must be blocked behind erasure').toBe(true);
      await blocker.query('commit');
      const rows = (await work) as Awaited<ReturnType<typeof attemptPublishChunk>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toEqual({});
      expect(rows[0]?.redactedAt).toBeInstanceOf(Date);
    } finally {
      await blocker.query('rollback');
      await work?.catch(() => undefined);
      blocker.release();
      await t.close();
    }
  },
);
