import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import type { AttemptView, DestinationView } from '../src/destinations.js';
import {
  destinationWithHeld,
  processHeldPage,
  setDestinationHeld,
  settledIds,
} from '../src/held.js';
import { recordEvent } from '../src/log.js';
import type { EventsClient, PublishInput } from '../src/outpost.js';

/**
 * Orderings the formal model `models/HeldReplay.tla` found (M1 to M5 there).
 * The stand-in keeps the Outpost 1.11.1 behaviour they depend on: a publish
 * that matches nothing leaves no trace, and a delivery or a retry that comes
 * due while the destination is off is dropped without a record.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const actor = { type: 'system' as const };

function outpost(id = 'one') {
  let d: DestinationView = {
    id,
    type: 'webhook',
    topics: ['member.created'],
    disabledAt: null,
    createdAt: new Date(Date.now() - 30 * 24 * HOUR).toISOString(),
    target: 'https://example.test',
    config: {},
    recentFailures: 0,
    lastAttemptStatus: null,
  };
  let fence: string | null = null;
  const keys = new Set<string>();
  const queue: string[] = [];
  const attempts: AttemptView[] = [];
  const attempt = (eventId: string, status: 'success' | 'failed', number: number, at: Date) =>
    attempts.push({
      id: randomUUID(),
      eventId,
      destinationId: id,
      topic: null,
      status,
      time: at.toISOString(),
      code: status === 'success' ? '200' : '500',
      attemptNumber: number,
      manual: false,
    });
  const client = {
    destination: async () => d,
    setDestinationFence: async (_ws: string, _id: string, at: string | null) => {
      fence = at;
    },
    setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
      d = { ...d, disabledAt: enabled ? null : new Date().toISOString() };
      return d;
    },
    attempts: async (_ws: string, q: Parameters<EventsClient['attempts']>[1]) => ({
      attempts: attempts
        .filter(
          (a) =>
            (!q.status || a.status === q.status) &&
            (!q.eventIds || q.eventIds.includes(a.eventId)) &&
            (!q.since || Date.parse(a.time as string) >= new Date(q.since).getTime()),
        )
        .sort(
          (a, b) => (a.time as string).localeCompare(b.time as string) * (q.oldestFirst ? 1 : -1),
        )
        .slice(0, q.pageLimit ?? 20),
    }),
    publish: async (input: PublishInput) => {
      if (d.disabledAt || (fence !== null && input.createdAt < fence))
        return { duplicate: false, destinationIds: [] };
      if (keys.has(input.id)) return { duplicate: true, destinationIds: [] };
      keys.add(input.id);
      queue.push(input.id);
      return { duplicate: false, destinationIds: [id] };
    },
  } as unknown as EventsClient;
  return {
    client,
    attempt,
    view: () => d,
    /** Run every waiting delivery task: delivered when on, dropped when off. */
    drain() {
      for (const eventId of queue.splice(0))
        if (!d.disabledAt) attempt(eventId, 'success', 1, new Date());
    },
    /** Event ids that arrived, under their own id or a catch-up id. */
    arrived: () =>
      attempts
        .filter((a) => a.status === 'success')
        .map((a) => a.eventId.replace(/^held_[0-9a-f-]{36}_/, '')),
  };
}

describe.skipIf(databaseUrl() === null)('held replay orderings found by the model', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function setup() {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const remote = outpost();
    const record = async (age = 0) => {
      const { id } = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: {} },
        }),
      );
      if (age) {
        const at = new Date(Date.now() - age);
        for (const table of ['outbound_events', 'outbound_publications'])
          await t.superuser.query(`update ${table} set created_at = $1 where id = $2`, [at, id]);
        await t.superuser.query(
          `update event_commits set created_at = $1
           where id = (select commit_id from outbound_events where id = $2)`,
          [at, id],
        );
      }
      return id;
    };
    /** Ordinary publishing, as the drain does it. */
    const publish = async (id: string, age = 0) => {
      const [row] = await run((tx) =>
        tx.select().from(schema.outboundEvents).where(eq(schema.outboundEvents.id, id)),
      );
      if (!row) throw new Error('Missing test event');
      await remote.client.publish({
        id,
        workspaceId: ws,
        topic: row.topic,
        occurredAt: row.occurredAt,
        createdAt: row.createdAt.toISOString().replace('Z', '000Z'),
        data: row.payload as Record<string, unknown>,
      });
      await t.superuser.query('update outbound_publications set published_at = $1 where id = $2', [
        new Date(Date.now() - age),
        id,
      ]);
    };
    const toggle = (enabled: boolean, choice?: 'deliver' | 'skip') =>
      setDestinationHeld(run, remote.client, ws, 'one', enabled, actor, choice);
    const holds = () =>
      run((tx) =>
        tx.select().from(schema.destinationHolds).orderBy(asc(schema.destinationHolds.disabledAt)),
      );
    /** The background job: every hold, until nothing is left to do. */
    const settle = async () => {
      for (const hold of await holds())
        while (await processHeldPage(run, remote.client, ws, hold.id, () => new Date()));
      remote.drain();
    };
    const held = async () => (await destinationWithHeld(run, remote.view())).held?.count;
    return { ws, run, remote, record, publish, toggle, holds, settle, held };
  }

  it('M1: holds an old event that was published just before the disable', async () => {
    const s = await setup();
    const id = await s.record(40 * MINUTE);
    await s.publish(id);
    await s.toggle(false);
    s.remote.drain(); // Outpost drops the task: the destination is off.
    expect(await s.held()).toBe(1);
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it.each([
    ['before anything was recorded', false],
    ['after the first hold recorded its receipts', true],
  ])('M2: a second disable %s takes over the events still owed', async (_label, recorded) => {
    const s = await setup();
    await s.toggle(false);
    const id = await s.record();
    await s.publish(id);
    if (recorded) await s.settle();
    // Two hours pass with the destination off.
    await t.superuser.query(
      `update outbound_events set created_at = now() - interval '2 hours' where id = $1`,
      [id],
    );
    await t.superuser.query(
      `update outbound_publications set created_at = now() - interval '2 hours',
         published_at = now() - interval '2 hours' where id = $1`,
      [id],
    );
    await t.superuser.query(
      `update destination_holds set disabled_at = now() - interval '121 minutes',
         since = now() - interval '136 minutes' where workspace_id = $1`,
      [s.ws],
    );
    await s.toggle(true, 'deliver');
    await s.toggle(false);
    expect(await s.held()).toBe(1);
    await s.settle();
    expect(s.remote.arrived()).toEqual([]);
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it('M2: a catch-up that finished long ago does not widen the next window', async () => {
    const s = await setup();
    await s.toggle(false);
    const id = await s.record();
    await s.publish(id);
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
    await t.superuser.query(
      `update destination_held_deliveries set first_sent_at = now() - interval '20 minutes'
       where workspace_id = $1`,
      [s.ws],
    );
    await t.superuser.query(
      `update destination_holds set since = now() - interval '5 hours' where workspace_id = $1`,
      [s.ws],
    );
    await s.toggle(false);
    const next = (await s.holds()).at(-1);
    expect(next?.since.getTime()).toBeGreaterThan(Date.now() - 16 * MINUTE);
  });

  it('M3: a later deliver never sends what an earlier skip gave up', async () => {
    const s = await setup();
    await s.toggle(false);
    const skipped = await s.record();
    await s.toggle(true, 'skip');
    await s.toggle(false);
    const wanted = await s.record();
    expect(await s.held()).toBe(1);
    await s.toggle(true, 'deliver');
    // Ordinary publishing was behind, and only now reaches the skipped event.
    await s.publish(skipped);
    await s.settle();
    expect(s.remote.arrived()).toEqual([wanted]);
  });

  it('M4: enabling with nothing held loses no event that commits late', async () => {
    const s = await setup();
    await s.toggle(false);
    let release!: () => void;
    let inserted!: () => void;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stamped = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    // An import page: its events are stamped now and commit later.
    const page = s.run(async (tx) => {
      const event = await recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'], profile: {} },
      });
      inserted();
      await open;
      return event.id;
    });
    try {
      await stamped;
      expect(await s.held()).toBe(0);
      await s.toggle(true); // Nothing held, so nobody is asked.
    } finally {
      release();
    }
    const id = await page;
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
    expect((await s.holds())[0]).toMatchObject({ choice: 'deliver', selectedCount: 0 });
  });

  it('M5: sends an event whose only attempts failed and whose retry was dropped', async () => {
    const s = await setup();
    // The endpoint broke three hours ago; somebody turns the destination off to fix it.
    const recovered = await s.record(4 * HOUR);
    const failed = await s.record(3 * HOUR);
    for (const id of [failed, recovered]) await s.publish(id, 3 * HOUR);
    s.remote.drain = () => undefined;
    const first = Date.now() - 3 * HOUR;
    s.remote.attempt(recovered, 'failed', 1, new Date(first - HOUR));
    s.remote.attempt(recovered, 'success', 2, new Date(first - HOUR + MINUTE));
    for (let n = 1; n <= 8; n++)
      s.remote.attempt(failed, 'failed', n, new Date(first + 30_000 * (2 ** (n - 1) - 1)));
    const before = s.remote.arrived();
    expect(before).toEqual([recovered]);
    await s.toggle(false);
    await s.settle();
    const since = (await s.holds())[0]?.since.getTime() ?? 0;
    // Back to the first failure still owed, not to the one that recovered.
    expect(Math.abs(since - (first - 15 * MINUTE))).toBeLessThan(MINUTE);
    expect(await s.held()).toBe(1);
    // Attempt 9 was due 64 minutes after attempt 8, so before this moment.
    await s.toggle(true, 'deliver');
    await s.settle();
    const receipts = await s.run((tx) => tx.select().from(schema.destinationHeldDeliveries));
    expect(receipts.map((r) => [r.eventId, r.state])).toEqual([[failed, 'published']]);
  });
});

describe('settledIds', () => {
  const enabledAt = new Date('2026-12-29T12:00:00.000Z');
  const attempt = (status: 'success' | 'failed', attemptNumber: number | null, time: string) =>
    ({ eventId: 'e', status, attemptNumber, time }) as AttemptView;
  it.each([
    [
      'a success, even before later failures',
      [
        attempt('success', 1, '2026-12-29T09:00:00.000Z'),
        attempt('failed', 2, '2026-12-29T09:01:00.000Z'),
      ],
      true,
    ],
    [
      'a failure whose retry came due while off',
      [attempt('failed', 1, '2026-12-29T11:59:29.000Z')],
      false,
    ],
    [
      'a failure whose retry is still to come',
      [attempt('failed', 1, '2026-12-29T11:59:31.000Z')],
      true,
    ],
    [
      'only the last failure counts',
      [
        attempt('failed', 1, '2026-12-29T09:00:00.000Z'),
        attempt('failed', 9, '2026-12-29T11:00:00.000Z'),
      ],
      true,
    ],
    [
      'a late attempt number uses its longer delay',
      [attempt('failed', 8, '2026-12-29T10:00:00.000Z')],
      false,
    ],
    ['out of retries', [attempt('failed', 11, '2026-12-29T01:00:00.000Z')], true],
    ['no schedule to work out', [attempt('failed', null, '2026-12-29T01:00:00.000Z')], true],
  ])('%s', (_label, attempts, settled) => {
    expect(settledIds(attempts, enabledAt).has('e')).toBe(settled);
  });
  it('settles no failure while the destination is off', () => {
    expect(settledIds([attempt('failed', 9, '2026-12-29T11:59:59.000Z')], null).size).toBe(0);
  });
});
