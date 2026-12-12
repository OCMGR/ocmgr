import { randomUUID } from 'node:crypto';
import type { BillingPolar, PolarUsageLike } from '@ocmgr/auth';
import { countUsageDay, createUsageWriter, schema } from '@ocmgr/db';
import { type EventsClient, recordEvent } from '@ocmgr/events';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  usageMeter,
  usageMeteredProduct,
  usageRequest,
  usageResponse,
} from '../../auth/test/polar-webhook.js';
import {
  databaseUrl,
  freshDatabase,
  seedBillingChild,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { collectDestinationUsage, syncUsage } from '../src/usage.js';

const config: BillingPolar = {
  mode: 'polar',
  accessToken: 'test',
  webhookSecret: 'test',
  server: 'sandbox',
  productStarter: 'starter_test',
  productPro: 'pro_test',
  meterIn: 'meter_in',
  meterOut: 'meter_out',
};
const now = new Date('2026-09-17T00:50:00Z');
describe.skipIf(databaseUrl() === null)('Polar daily usage submission', () => {
  let t: TestDatabase;
  let ws: string;
  const requests: ReturnType<typeof usageRequest.parse>[] = [];
  const client: PolarUsageLike = {
    products: { get: async ({ id }) => usageMeteredProduct(id) },
    meters: { get: async ({ id }) => usageMeter(id) },
    events: {
      ingest: async (request) => {
        requests.push(usageRequest.parse(request));
        return usageResponse.parse({ inserted: 1, duplicates: 0 });
      },
    },
  };
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  it('counts Common Room deliveries once per original event and destination', async () => {
    const workspace = await seedWorkspace(t.system);
    const event = await t.db.tenant(workspace, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Fixture' } },
      }),
    );
    const time = '2026-09-16T12:00:00Z';
    const compatibilityId = `${event.id}.commonroom`;
    const attempts = [
      { eventId: compatibilityId, destinationId: 'compatibility-only' },
      { eventId: compatibilityId, destinationId: 'both-topics' },
      { eventId: event.id, destinationId: 'both-topics' },
    ].map((attempt) => ({ ...attempt, time, status: 'success' }));
    const deliveryClient = { attempts: async () => ({ attempts }) } as unknown as EventsClient;
    const writer = createUsageWriter(t.pool);
    await collectDestinationUsage(writer, deliveryClient, workspace, now);
    await collectDestinationUsage(writer, deliveryClient, workspace, now);
    const counts = await t.db.tenant(workspace, (tx) => countUsageDay(tx, '2026-09-16'));
    expect(counts.find((row) => row.metric === 'events_out')?.count).toBe(2);
    const receipts = await t.db.tenant(workspace, (tx) =>
      tx.select().from(schema.destinationUsageReceipts),
    );
    expect(receipts.map((row) => [row.eventId, row.destinationId]).sort()).toEqual([
      [event.id, 'both-topics'],
      [event.id, 'compatibility-only'],
    ]);
  });
  it('submits closed billable metrics once, never today or backfill, and records acknowledgements', async () => {
    await t.superuser.query(
      `insert into usage_days(workspace_id,day,metric,count,rolled_up_at)
      select $1,day::date,metric,7,$2 from unnest(array['2026-09-16','2026-09-17']) day
      cross join unnest(array['events_in','events_out','events_in_backfill','events_out_backfill']) metric`,
      [ws, now],
    );
    const options = { db: t.db, writer: createUsageWriter(t.pool), client, config, now };
    expect(await syncUsage(options)).toBe(2);
    expect(await syncUsage(options)).toBe(0);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.events[0]).toMatchObject({
        external_customer_id: ws,
        external_id: expect.stringMatching(new RegExp(`^${ws}:2026-09-16:events_(in|out)$`)),
        metadata: { count: 7 },
      });
    }
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.usageDays));
    expect(rows.filter((r) => r.billedAt !== null)).toHaveLength(2);
    expect(rows.filter((r) => r.submittedCount !== null)).toHaveLength(2);
  });
  it('freezes a lost-ack payload across recomputation and accepts the duplicate ack on retry', async () => {
    await t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count,rolled_up_at) values($1,'2026-09-15','events_in',3,$2)",
      [ws, now],
    );
    const attempts: ReturnType<typeof usageRequest.parse>[] = [];
    const flaky: PolarUsageLike = {
      ...client,
      events: {
        ingest: async (request) => {
          attempts.push(usageRequest.parse(request));
          if (attempts.length === 1) throw new Error('lost acknowledgement');
          return usageResponse.parse({ inserted: 0, duplicates: 1 });
        },
      },
    };
    const options = { db: t.db, writer: createUsageWriter(t.pool), client: flaky, config, now };
    await expect(syncUsage(options)).rejects.toThrow('Usage sync failed for 1 workspace');
    await t.superuser.query(
      "update usage_days set count=9 where workspace_id=$1 and day='2026-09-15'",
      [ws],
    );
    expect(await syncUsage(options)).toBe(1);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[1]?.events[0]?.metadata).toEqual({ count: 3 });
    const row = await t.superuser.query(
      "select count,submitted_count,billed_at from usage_days where workspace_id=$1 and day='2026-09-15'",
      [ws],
    );
    expect(row.rows[0]).toMatchObject({
      count: '9',
      submitted_count: '3',
      billed_at: expect.any(Date),
    });
  });
  it('off touches neither database nor Polar, and unsafe meter configuration never sends', async () => {
    const fail = new Proxy(
      {},
      {
        get() {
          throw new Error('must not touch');
        },
      },
    );
    expect(
      await syncUsage({
        db: fail as never,
        writer: fail as never,
        client: fail as never,
        config: { mode: 'off' },
        now,
      }),
    ).toBe(0);
    const options = { db: t.db, writer: createUsageWriter(t.pool), client, now };
    await expect(syncUsage({ ...options, config: { ...config, meterIn: '' } })).rejects.toThrow(
      'Set POLAR_METER',
    );
    await expect(
      syncUsage({
        ...options,
        config,
        client: {
          ...client,
          meters: {
            get: async ({ id }) => ({ ...usageMeter(id), aggregation: { func: 'count' } }),
          },
        },
      }),
    ).rejects.toThrow('sum count');
    expect(requests).toHaveLength(2);
  });
  it('stops after one batch whose acknowledgements did not land, and says so once', async () => {
    /*
     * `prepareSubmission` selects rows with a null `billed_at`, so a batch
     * whose acknowledgements change nothing is the same batch on the next turn
     * of the loop — and every row in it has already been ingested at Polar.
     * Stop after one pass with a log line and leave the rows for tomorrow's
     * run; retrying in the loop would resend them until the job expires.
     */
    await t.superuser.query(
      `insert into usage_days(workspace_id,day,metric,count,rolled_up_at)
      values($1,'2026-09-13','events_in',4,$2),($1,'2026-09-13','events_out',5,$2)`,
      [ws, now],
    );
    const sent: ReturnType<typeof usageRequest.parse>[] = [];
    const counting: PolarUsageLike = {
      ...client,
      events: {
        ingest: async (request) => {
          sent.push(usageRequest.parse(request));
          if (sent.length > 20) throw new Error('syncUsage looped');
          return usageResponse.parse({ inserted: 1, duplicates: 0 });
        },
      },
    };
    const real = createUsageWriter(t.pool);
    // The one failure this is about: the update matches no row. Ingest still
    // happened, so this is not something a throw would model.
    const writer = { ...real, acknowledgeSubmission: async () => false };
    const logged: string[] = [];
    expect(
      await syncUsage({
        db: t.db,
        writer,
        client: counting,
        config,
        now,
        log: (message) => logged.push(message),
      }),
    ).toBe(2);
    expect(sent).toHaveLength(2);
    expect(logged).toEqual(['usage sync acknowledged nothing; leaving the batch for the next run']);
    const rows = await t.superuser.query(
      "select billed_at from usage_days where workspace_id=$1 and day='2026-09-13'",
      [ws],
    );
    expect(rows.rows.every((r) => r.billed_at === null)).toBe(true);
    // And tomorrow's run, with a writer that works, picks them up.
    expect(await syncUsage({ db: t.db, writer: real, client: counting, config, now })).toBe(2);
  });

  it('uses UTC midnight for freshness even when Postgres uses a different time zone', async () => {
    const workspace = await seedWorkspace(t.system);
    const pool = new pg.Pool({ connectionString: t.url, options: '-c timezone=America/New_York' });
    try {
      await t.superuser.query(
        "insert into usage_days(workspace_id,day,metric,count,rolled_up_at) values($1,'2026-09-16','events_in',2,'2026-09-17T00:40Z')",
        [workspace],
      );
      const writer = createUsageWriter(pool);
      const when = new Date('2026-09-17T00:50Z');
      const rows = await writer.prepareSubmission(workspace, when);
      expect(rows).toEqual([{ day: '2026-09-16', metric: 'events_in', count: 2 }]);
      const row = rows[0];
      if (!row) throw new Error('Expected a prepared row');
      await writer.acknowledgeSubmission(workspace, row, when);
    } finally {
      await pool.end();
    }
  });

  it('submits healthy workspaces after one tenant fails and retries only outstanding rows', async () => {
    const spaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)].sort();
    const [first, second] = spaces;
    await t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count,rolled_up_at) select w,'2026-09-16','events_in',3,$2 from unnest($1::uuid[]) w",
      [spaces, now],
    );
    const visited: string[] = [];
    let refuse = true;
    const selective: PolarUsageLike = {
      ...client,
      events: {
        ingest: async (request) => {
          const event = request.events[0];
          if (!event || !('externalCustomerId' in event)) throw new Error('missing customer');
          const customer = event.externalCustomerId;
          visited.push(customer);
          if (refuse && customer === first) throw new Error('fixture provider diagnostic');
          return usageResponse.parse({ inserted: 1, duplicates: 0 });
        },
      },
    };
    const logs: unknown[] = [];
    const options = {
      db: t.db,
      writer: createUsageWriter(t.pool),
      client: selective,
      config,
      now,
      log: (message: string, fields?: Record<string, unknown>) => logs.push([message, fields]),
    };
    await expect(syncUsage(options)).rejects.toThrow('Usage sync failed for 1 workspace');
    expect(visited).toEqual([first, second]);
    expect(logs).toEqual([
      ['usage sync failed for one workspace', { workspace_id: first, stage: 'submit' }],
    ]);
    refuse = false;
    expect(await syncUsage(options)).toBe(1);
    expect(visited).toEqual([first, second, first]);
  });

  it('requires a fresh rollup before submitting retained unbilled days', async () => {
    await t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count,rolled_up_at) values($1,'2026-09-14','events_in',2,'2026-09-16')",
      [ws],
    );
    await expect(
      syncUsage({
        db: t.db,
        writer: createUsageWriter(t.pool),
        client,
        config,
        now: new Date('2026-09-18T00:50Z'),
      }),
    ).rejects.toThrow('Usage sync failed for 1 workspace');
    expect(requests).toHaveLength(2);
  });
});

describe.skipIf(databaseUrl() === null)('family usage submission', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('uses the parent customer, separate workspace keys, and separate billed acknowledgements', async () => {
    const parent = await seedWorkspace(t.system);
    const child = await seedBillingChild(t, parent);
    await t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count) values ($1,'2026-09-16','events_in',4), ($2,'2026-09-16','events_in',7)",
      [parent, child],
    );
    const sent: ReturnType<typeof usageRequest.parse>[] = [];
    const client: PolarUsageLike = {
      products: { get: async ({ id }) => usageMeteredProduct(id) },
      meters: { get: async ({ id }) => usageMeter(id) },
      events: {
        ingest: async (input) => {
          sent.push(usageRequest.parse(input));
          return usageResponse.parse({ inserted: 1, duplicates: 0 });
        },
      },
    };
    const options = { db: t.db, writer: createUsageWriter(t.pool), client, config, now };
    expect(await syncUsage(options)).toBe(2);
    expect(sent.map((r) => r.events[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          external_customer_id: parent,
          external_id: `${parent}:2026-09-16:events_in`,
          metadata: { count: 4 },
        }),
        expect.objectContaining({
          external_customer_id: parent,
          external_id: `${child}:2026-09-16:events_in`,
          metadata: { count: 7 },
        }),
      ]),
    );
    for (const id of [parent, child])
      expect(
        (await t.db.tenant(id, (tx) => tx.select().from(schema.usageDays)))[0]?.billedAt,
      ).toEqual(now);
    expect(await syncUsage(options)).toBe(0);
  });
});
