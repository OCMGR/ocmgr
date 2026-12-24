import { randomUUID } from 'node:crypto';
import { createUsageWriter, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listEvents, markPublished } from '../src/log.js';
import { recordOutboxReceipts } from '../src/outbox-publish.js';
import { pruneLedgerBatch, sweepLedgerRetention } from '../src/retention.js';

// Deliberately DB-backed: run on an isolated CI database, never the shared Mac.
describe.skipIf(databaseUrl() === null)('outbound ledger retention', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  const workspace = () => seedWorkspace(t.system);
  async function event(ws: string, days = 100, topic = 'member.updated', state = 'published') {
    const id = randomUUID();
    await t.superuser.query(
      `insert into outbound_events (id, workspace_id, topic, payload, created_at)
      values ($1, $2, $3, '{}', now() - $4 * interval '1 day')`,
      [id, ws, topic, days],
    );
    await t.superuser.query(
      `update outbound_publications set
      published_at = case when $2 = 'published' then created_at end,
      unpublished_at = case when $2 = 'unpublished' then now() end,
      attempts = case when $2 = 'failed' then 9 else 0 end,
      last_error = case when $2 = 'failed' then 'terminal' end
      where id = $1`,
      [id, state],
    );
    await t.superuser.query(
      `update event_commits set created_at = now() - $2 * interval '1 day'
      where id = (select commit_id from outbound_events where id = $1)`,
      [id, days],
    );
    return id;
  }
  const prune = (ws: string) => t.db.sweeper((tx) => pruneLedgerBatch(tx, ws));
  async function remaining(ws: string) {
    return (
      await t.superuser.query<{ id: string }>(
        'select id from outbound_events where workspace_id = $1',
        [ws],
      )
    ).rows
      .map((r) => r.id)
      .sort();
  }
  async function sink(
    ws: string,
    enabled: boolean,
    archived: boolean,
    swept: string | null = null,
  ) {
    const conn = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const id = randomUUID();
    await t.superuser.query(
      `insert into sinks
      (id, workspace_id, name, kind, mapping, connection_id, enabled, deleted_at, swept_through_seq, swept_topics)
      values ($1, $2, 'retention', 'crm', 'hubspot', $3, $4, case when $5 then now() end, $6, array['member.redacted'])`,
      [id, ws, conn, enabled, archived, swept],
    );
    return id;
  }

  it('deletes terminal old events, publications, receipts and empty commits; never pending or young rows', async () => {
    const ws = await workspace();
    const removed = await event(ws);
    await event(ws, 100, 'member.updated', 'unpublished');
    await event(ws, 100, 'member.updated', 'failed');
    const pending = await event(ws, 200, 'member.updated', 'pending');
    const young = await event(ws, 30);
    await t.superuser.query(
      `insert into destination_usage_receipts values ($1, $2, 'dest', now() - interval '100 days')`,
      [ws, removed],
    );
    expect(await prune(ws)).toEqual({
      outbound_events: 3,
      outbound_publications: 3,
      destination_usage_receipts: 1,
      event_commits: 3,
    });
    expect(await remaining(ws)).toEqual([pending, young].sort());
    expect(
      (await t.superuser.query('select id from outbound_publications where id = $1', [removed]))
        .rowCount,
    ).toBe(0);
  });

  it('keeps a live claim and a retryable failure', async () => {
    const ws = await workspace();
    const claimed = await event(ws, 200, 'member.updated', 'pending');
    const failed = await event(ws, 200, 'member.updated', 'failed');
    await t.superuser.query('update outbound_publications set publish_job_id = $2 where id = $1', [
      claimed,
      randomUUID(),
    ]);
    await t.superuser.query(
      'update outbound_publications set attempts = 1, publish_job_id = gen_random_uuid(), publish_claimed_at = now() where id = $1',
      [failed],
    );
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query('update outbound_publications set attempts = 9 where id = $1', [
      failed,
    ]);
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query(
      "update outbound_publications set publish_claimed_at = now() - interval '4 hours' where id = $1",
      [failed],
    );
    expect((await prune(ws)).outbound_events).toBe(1);
  });

  it('holds behind sinks up to 180 days, but never caps erasure topics, including disabled and archived sinks', async () => {
    const ws = await workspace();
    const held = await event(ws);
    await event(ws, 181);
    const redacted = await event(ws, 300, 'member.redacted');
    const dissolved = await event(ws, 300, 'organisation.dissolved');
    await sink(ws, true, false, '9223372036854775807');
    const disabled = await sink(ws, false, false);
    const archived = await sink(ws, false, true);
    expect((await prune(ws)).outbound_events).toBe(1);
    expect(await remaining(ws)).toEqual([held, redacted, dissolved].sort());
    await t.superuser.query(
      'update sinks set swept_through_seq = 9223372036854775807 where id = $1',
      [disabled],
    );
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query(
      'update sinks set swept_through_seq = 9223372036854775807 where id = $1',
      [archived],
    );
    expect((await prune(ws)).outbound_events).toBe(3);
  });

  it('keeps subscribed backlog behind a disabled sink’s cleanup-only watermark', async () => {
    const ws = await workspace();
    const held = await event(ws);
    await event(ws, 181);
    const activity = await event(ws, 100, 'activity.created');
    await event(ws, 120); // Outside this sink's original subscription window.
    await event(ws, 100, 'member.redacted');
    const id = await sink(ws, false, false, '9223372036854775807');
    await t.superuser.query(
      "update sinks set topics = array['member.updated'], created_at = now() - interval '110 days' where id = $1",
      [id],
    );
    expect((await prune(ws)).outbound_events).toBe(3);
    expect(await remaining(ws)).toEqual([held, activity].sort());
    await t.superuser.query(
      'update sinks set swept_topics = topics || swept_topics where id = $1',
      [id],
    );
    expect((await prune(ws)).outbound_events).toBe(2);
  });

  it('keeps unresolved hold windows before receipts exist, and explicit held receipts outside a window', async () => {
    const ws = await workspace();
    const id = await event(ws);
    const hold = randomUUID();
    await t.superuser.query(
      `insert into destination_holds (id, workspace_id, destination_id, disabled_at, since, topics)
      values ($1, $2, 'dest', now() - interval '110 days', now() - interval '110 days', array['*'])`,
      [hold, ws],
    );
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query(`update destination_holds set since = now() where id = $1`, [hold]);
    await t.superuser.query(
      `insert into destination_held_deliveries
      (id, workspace_id, hold_id, destination_id, event_id, topic, original_id)
      values ('held-test', $1, $2, 'dest', $3::uuid, 'member.updated', $3::uuid::text)`,
      [ws, hold, id],
    );
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query('update destination_holds set resolved_at = now() where id = $1', [
      hold,
    ]);
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query(
      "update destination_held_deliveries set state = 'skipped' where id = 'held-test'",
    );
    expect((await prune(ws)).outbound_events).toBe(1);
    // Held receipt history has its own 30-day retention and remains intact.
    expect(
      (await t.superuser.query("select id from destination_held_deliveries where id = 'held-test'"))
        .rowCount,
    ).toBe(1);
  });

  it('answers hold checks only inside the workspace context, with holds still closed to the sweeper', async () => {
    const ws = await workspace();
    const id = await event(ws);
    const ask = (guc: string) =>
      t.db.sweeper(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${guc}, true)`);
        return tx.execute(
          sql`select public.ledger_retention_held(${ws}::uuid, ${id}::uuid) as held`,
        );
      });
    expect((await ask(ws)).rows).toEqual([{ held: false }]);
    const refusal = (guc: string) =>
      ask(guc).then(
        () => 'answered',
        (error: Error & { cause?: Error }) => (error.cause ?? error).message,
      );
    expect(await refusal('')).toMatch(/outside workspace/);
    expect(await refusal(await workspace())).toMatch(/outside workspace/);
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select topics from destination_holds`)),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select event_id from destination_held_deliveries`)),
    ).rejects.toThrow();
  });

  it('uses only real event metadata and returns false for absent or foreign events, even with held receipts', async () => {
    const ws = await workspace();
    const held = await event(ws);
    const outsideWindow = await event(ws, 120);
    const outsideTopics = await event(ws, 100, 'member.created');
    const foreign = await event(await workspace());
    const absent = randomUUID();
    const hold = randomUUID();
    await t.superuser.query(
      `insert into destination_holds (id, workspace_id, destination_id, disabled_at, since, topics)
      values ($1, $2, 'dest', now() - interval '110 days', now() - interval '110 days', array['member.updated'])`,
      [hold, ws],
    );
    // Receipt history can outlive its event. It must not reveal a hold without
    // a corresponding ledger row in this workspace.
    await t.superuser.query(
      `insert into destination_held_deliveries
      (id, workspace_id, hold_id, destination_id, event_id, topic, original_id)
      values ($1, $2, $3, 'dest', $4::uuid, 'member.updated', $4::uuid::text)`,
      [randomUUID(), ws, hold, absent],
    );
    await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
      for (const [id, expected] of [
        [held, true],
        [outsideWindow, false],
        [outsideTopics, false],
        [absent, false],
        [randomUUID(), false],
        [foreign, false],
      ] as const) {
        expect(
          (
            await tx.execute(
              sql`select public.ledger_retention_held(${ws}::uuid, ${id}::uuid) as held`,
            )
          ).rows,
        ).toEqual([{ held: expected }]);
      }
    });
    // There is no overload accepting fabricated timestamp/topic metadata.
    expect(
      (
        await t.superuser.query(
          `select pg_catalog.to_regprocedure('public.ledger_retention_held(uuid,uuid,timestamptz,text)') as legacy`,
        )
      ).rows,
    ).toEqual([{ legacy: null }]);
  });

  it('grants hold-check execution only to the sweeper, not PUBLIC or the application', async () => {
    const ws = await workspace();
    const id = await event(ws);
    expect(
      (
        await t.superuser.query(
          `select pg_catalog.has_function_privilege('ocmgr_sweeper', p.oid, 'EXECUTE') as sweeper,
            pg_catalog.has_function_privilege('ocmgr_app', p.oid, 'EXECUTE') as app,
            exists (select 1 from pg_catalog.aclexplode(p.proacl) a
              where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public
          from pg_catalog.pg_proc p
          where p.oid = 'public.ledger_retention_held(uuid,uuid)'::regprocedure`,
        )
      ).rows,
    ).toEqual([{ sweeper: true, app: false, public: false }]);
    await expectDbError(
      t.db.tenant(ws, (tx) =>
        tx.execute(sql`select public.ledger_retention_held(${ws}::uuid, ${id}::uuid)`),
      ),
      /permission denied for function ledger_retention_held/,
    );
  });

  it('keeps pending MCP and routine work, but ignores replay cursors and resumes after a pruned cursor', async () => {
    const ws = await workspace();
    const old = await event(ws);
    const mcp = await event(ws);
    const routine = await event(ws);
    const next = await event(ws, 1);
    const position = (await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 100 }))).events.find(
      (e) => e.id === old,
    )?.position;
    if (!position) throw new Error('Missing event position');
    await t.superuser.query(
      `insert into mcp_subscriptions
      (id, workspace_id, principal, event_name, arguments, replay_cursor, callback_hash, expires_at)
      values ('retention-sub', $1, 'principal', 'member.updated', '{}', '0', 'hash', now() + interval '1 day')`,
      [ws],
    );
    await t.superuser.query(
      `insert into mcp_event_deliveries (workspace_id, event_id, principal) values ($1, $2, 'principal')`,
      [ws, mcp],
    );
    await t.superuser.query(
      `insert into routine_destinations (id, workspace_id, url, topics, token_enc)
      values ('retention-routine', $1, 'https://example.test', array['member.updated'], '\\x00')`,
      [ws],
    );
    await t.superuser.query(
      `insert into routine_deliveries (id, workspace_id, destination_id, event_id, status)
      values ('routine-test', $1, 'retention-routine', $2, 'sending')`,
      [ws, routine],
    );
    expect((await prune(ws)).outbound_events).toBe(1);
    expect(await remaining(ws)).toEqual([mcp, routine, next].sort());
    const replay = await t.db.tenant(ws, (tx) => listEvents(tx, { after: position, limit: 100 }));
    expect(replay.events.map((e) => e.id)).toEqual([mcp, routine, next]);
    await t.superuser.query(
      'update mcp_event_deliveries set published_at = now() where event_id = $1',
      [mcp],
    );
    await t.superuser.query(
      "update routine_deliveries set status = 'success' where id = 'routine-test'",
    );
    expect((await prune(ws)).outbound_events).toBe(2);
  });

  it('keeps pending segment cards until sent', async () => {
    const ws = await workspace();
    const id = await event(ws, 100, 'segment.entered');
    const deliveryId = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx, 'slack');
      const [member] = await tx.insert(schema.members).values({}).returning();
      const [segment] = await tx
        .insert(schema.segments)
        .values({ name: 'Retention', definition: {} })
        .returning();
      if (!member || !segment) throw new Error('Missing fixture');
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Retention',
          segmentId: segment.id,
          destinationConnectionId: conn,
          destinationChannelId: 'C1',
        })
        .returning();
      if (!rule) throw new Error('Missing fixture');
      const [delivery] = await tx
        .insert(schema.deliveries)
        .values({
          ruleId: rule.id,
          eventId: id,
          memberId: member.id,
          segmentId: segment.id,
          transition: 'entered',
          destinationConnectionId: conn,
        })
        .returning();
      return delivery?.id;
    });
    expect((await prune(ws)).outbound_events).toBe(0);
    expect(await remaining(ws)).toEqual([id]);
    await t.superuser.query("update deliveries set status = 'sent' where id = $1", [deliveryId]);
    expect((await prune(ws)).outbound_events).toBe(1);
    expect(await remaining(ws)).toEqual([]);
  });

  it.each(['pending', 'unpublished'])(
    'keeps old %s history published before usage collection, then imports its success',
    async (state) => {
      const ws = await workspace();
      const id = await event(ws, 100, 'member.updated', state);
      await t.superuser.query(
        'update outbound_publications set publish_job_id = gen_random_uuid(), publish_claimed_at = now() where id = $1',
        [id],
      );
      const sentAt = new Date();
      expect(await t.db.tenant(ws, (tx) => markPublished(tx, id, sentAt))).toEqual({
        redactedAt: null,
      });

      // The publication claim is gone and there is no receipt yet. Retention
      // can run before the next twice-daily collection of Outpost successes.
      expect((await prune(ws)).outbound_events).toBe(0);
      expect(await remaining(ws)).toEqual([id]);
      await createUsageWriter(t.pool).recordDestinationSuccesses(ws, [
        { eventId: id, destinationId: 'late-dest', sentAt },
      ]);
      const receipts = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.destinationUsageReceipts),
      );
      expect(receipts).toEqual([
        { workspaceId: ws, eventId: id, destinationId: 'late-dest', sentAt },
      ]);

      // Once the publication window expires, the imported receipt takes over.
      await t.superuser.query(
        "update outbound_publications set published_at = now() - interval '8 days' where id = $1",
        [id],
      );
      expect((await prune(ws)).outbound_events).toBe(0);
    },
  );

  async function pairedWebhook(ws: string) {
    const dest = 'des_paired';
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into workflow_definitions(principal, subscription_id, revision, enabled, plan)
        values ('workspace', ${dest}, 1, true, '{"webhook_key":"test"}')`),
    );
    return (id: string, suffix = '') =>
      recordOutboxReceipts(
        (fn) => t.db.tenant(ws, fn),
        [
          {
            tenant: ws,
            dest,
            key: id + suffix,
            original: id,
            transport: id + suffix,
            topic: 'member.created',
          },
        ],
      );
  }

  it.each(['', '.commonroom'])(
    'holds a late publication past the usage window while its paired webhook dispatch exists (suffix "%s")',
    async (suffix) => {
      const ws = await workspace();
      const id = await event(ws, 200, 'member.created');
      const receipt = await pairedWebhook(ws);
      await receipt(id, suffix);
      await t.superuser.query(
        "update outbound_publications set published_at = now() - interval '8 days' where id = $1",
        [id],
      );
      await t.superuser.query(
        "update workflow_dispatches set created_at = now() - interval '8 days' where workspace_id = $1",
        [ws],
      );
      expect((await prune(ws)).outbound_events).toBe(0);
      expect(await remaining(ws)).toEqual([id]);
      await t.superuser.query(
        "update workflow_dispatches set created_at = now() - interval '15 days' where workspace_id = $1",
        [ws],
      );
      await t.db.sweeper((tx) =>
        tx.execute(sql`delete from workflow_dispatches where workspace_id = ${ws}`),
      );
      expect((await prune(ws)).outbound_events).toBe(1);
    },
  );

  it('skips paired webhook reservations when retention removed the event first', async () => {
    const ws = await workspace();
    const receipt = await pairedWebhook(ws);
    const expired = await event(ws, 100, 'member.created');
    const live = await event(ws, 1, 'member.created');
    expect((await prune(ws)).outbound_events).toBe(1);
    await receipt(expired);
    await receipt(expired, '.commonroom');
    await receipt(live);
    const dispatches = await t.db.tenant(ws, (tx) => tx.select().from(schema.workflowDispatches));
    expect(dispatches.map((d) => d.eventKey)).toEqual([live]);
  });

  it('keeps publications through the collection window, then expires those without successes', async () => {
    const ws = await workspace();
    const id = await event(ws);
    await t.db.sweeper(async (tx) => {
      // Use this transaction's database clock to exercise the exact boundary.
      await t.superuser.query(
        `update outbound_publications set published_at = $2::timestamptz - interval '168 hours' where id = $1`,
        [id, (await tx.execute<{ now: string }>(sql`select now()::text`)).rows[0]?.now],
      );
      expect((await pruneLedgerBatch(tx, ws)).outbound_events).toBe(0);
    });
    await t.superuser.query(
      "update outbound_publications set published_at = now() - interval '168 hours 1 second' where id = $1",
      [id],
    );
    expect((await prune(ws)).outbound_events).toBe(1);
  });

  it('retains a late delivery success until its usage receipt is 90 days old', async () => {
    const ws = await workspace();
    const id = await event(ws);
    await t.superuser.query(
      `insert into destination_usage_receipts values ($1, $2, 'dest', now())`,
      [ws, id],
    );
    expect((await prune(ws)).outbound_events).toBe(0);
    // Past the rollup window but inside the receipt's own 90 days: still kept,
    // so the receipt delete never comes up short against the event's FK.
    await t.superuser.query(
      `update destination_usage_receipts set sent_at = now() - interval '4 days' where event_id = $1`,
      [id],
    );
    expect((await prune(ws)).outbound_events).toBe(0);
    await t.superuser.query(
      `update destination_usage_receipts set sent_at = now() - interval '91 days' where event_id = $1`,
      [id],
    );
    expect((await prune(ws)).outbound_events).toBe(1);
  });

  it('enforces restrictive age policies even with a tenant GUC, and denies payloads and application deletes', async () => {
    const ws = await workspace();
    const id = await event(ws, 30);
    await t.superuser.query(
      `insert into destination_usage_receipts values ($1, $2, 'dest', now() - interval '30 days')`,
      [ws, id],
    );
    await t.db.sweeper(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
      for (const table of [
        'destination_usage_receipts',
        'outbound_publications',
        'outbound_events',
        'event_commits',
      ]) {
        expect(
          (
            await tx.execute(
              sql`delete from ${sql.identifier(table)} where workspace_id = ${ws}::uuid`,
            )
          ).rowCount,
        ).toBe(0);
      }
    });
    await expectDbError(
      t.db.sweeper((tx) => tx.execute(sql`select payload from outbound_events`)),
      /permission denied/,
    );
    await expectDbError(
      t.db.tenant(ws, (tx) => tx.execute(sql`delete from outbound_events where id = ${id}`)),
      /permission denied/,
    );
  });

  it('does not delete an event while a new pending reader holds its row lock', async () => {
    const ws = await workspace();
    const id = await event(ws);
    await event(ws); // Another eligible event in the same batch.
    let ready = () => {};
    let release = () => {};
    const inserted = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const commit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writer = t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.mcpEventDeliveries).values({ eventId: id, principal: 'concurrent' });
      ready();
      await commit;
    });
    try {
      await Promise.race([inserted, writer]);
      expect((await prune(ws)).outbound_events).toBe(1);
      expect(await remaining(ws)).toContain(id);
    } finally {
      release();
      await writer;
    }
    expect((await prune(ws)).outbound_events).toBe(0);
  });

  it('checks the complete FK inventory rather than silently omitting a future dependent table', async () => {
    const rows = await t.superuser.query<{
      child: string;
    }>(`select conrelid::regclass::text as child from pg_constraint
      where contype = 'f' and confrelid = 'public.outbound_events'::regclass order by child`);
    expect(rows.rows.map((r) => r.child)).toEqual([
      'destination_usage_receipts',
      'outbound_publications',
    ]);
  });

  it('deletes exactly 20,000 of 25,000 eligible events in one run', async () => {
    const isolated = await freshDatabase();
    try {
      const ws = await seedWorkspace(isolated.system);
      await isolated.superuser.query(
        `insert into outbound_events (workspace_id, topic, payload, created_at)
        select $1, 'member.updated', '{}', now() - interval '100 days' from generate_series(1, 25000)`,
        [ws],
      );
      await isolated.superuser.query('update outbound_publications set published_at = created_at');
      const log = vi.fn();
      expect((await sweepLedgerRetention(isolated.db, log)).outbound_events).toBe(20000);
      expect(
        (await isolated.superuser.query('select count(*)::int as n from outbound_events')).rows[0]
          ?.n,
      ).toBe(5000);
      expect(log).toHaveBeenLastCalledWith(
        'events: ledger retention',
        expect.objectContaining({ capped: true }),
      );
    } finally {
      await isolated.close();
    }
  });
});
