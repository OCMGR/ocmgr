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

function outpost(createdAgo = 30 * 24 * HOUR, id = 'one') {
  let d: DestinationView = {
    id,
    type: 'webhook',
    topics: ['member.created'],
    disabledAt: null,
    createdAt: new Date(Date.now() - createdAgo).toISOString(),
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
    /** Pretend that the destination went off at this time. */
    offSince: (at: Date) => {
      d = { ...d, disabledAt: at.toISOString() };
    },
    /** Forget the waiting delivery tasks: the test says how each one ended. */
    clear: () => {
      queue.splice(0);
    },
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

  async function setup(destinationAge?: number) {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const remote = outpost(destinationAge);
    const backdate = async (id: string, age: number) => {
      const at = new Date(Date.now() - age);
      for (const table of ['outbound_events', 'outbound_publications'])
        await t.superuser.query(`update ${table} set created_at = $1 where id = $2`, [at, id]);
      await t.superuser.query(
        `update event_commits set created_at = $1
         where id = (select commit_id from outbound_events where id = $2)`,
        [at, id],
      );
      await t.superuser.query(
        `update outbound_publications set published_at = $1
         where id = $2 and published_at is not null`,
        [at, id],
      );
    };
    const record = async (age = 0) => {
      const { id } = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: {} },
        }),
      );
      if (age) await backdate(id, age);
      return id;
    };
    /** The destination and its only hold went off this long ago. */
    const offFor = async (age: number) => {
      const at = new Date(Date.now() - age);
      remote.offSince(at);
      await t.superuser.query(
        'update destination_holds set disabled_at = $2, since = $3 where workspace_id = $1',
        [ws, at, new Date(at.getTime() - 15 * MINUTE)],
      );
    };
    const receipts = () =>
      run((tx) => tx.select().from(schema.destinationHeldDeliveries)).then((rows) =>
        rows.map((r) => [r.eventId, r.state]),
      );
    /** Failed attempts on the default schedule, the first one this long ago. */
    const fail = (id: string, count: number, age: number) => {
      const first = Date.now() - age;
      for (let n = 1; n <= count; n++)
        remote.attempt(id, 'failed', n, new Date(first + 30_000 * (2 ** (n - 1) - 1)));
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
    return {
      ws,
      run,
      remote,
      record,
      backdate,
      publish,
      toggle,
      offFor,
      holds,
      receipts,
      fail,
      settle,
      held,
    };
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
    await s.backdate(id, 2 * HOUR);
    await s.offFor(121 * MINUTE);
    await s.toggle(true, 'deliver');
    expect(await s.holds()).toHaveLength(1);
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
      `update destination_held_deliveries set first_sent_at = now() - interval '75 minutes'
       where workspace_id = $1`,
      [s.ws],
    );
    await t.superuser.query(
      `update destination_holds set since = now() - interval '5 hours' where workspace_id = $1`,
      [s.ws],
    );
    await s.toggle(false);
    const next = (await s.holds()).at(-1);
    expect(next?.since.getTime()).toBeGreaterThan(Date.now() - 31 * MINUTE);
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
    // Back to the event still owed, not to the one that recovered.
    expect(Math.abs(since - first)).toBeLessThan(MINUTE);
    expect(await s.held()).toBe(1);
    // Attempt 9 was due 64 minutes after attempt 8, so before this moment.
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(await s.receipts()).toEqual([[failed, 'published']]);
  });

  it('M5: sends an event that was published an hour late and then failed', async () => {
    const s = await setup();
    const id = await s.record(3 * HOUR);
    await s.publish(id, 2 * HOUR);
    s.remote.clear();
    s.fail(id, 7, 2 * HOUR);
    await s.toggle(false);
    await s.settle();
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it('M5: sends an event whose catch-up failed before a second disable', async () => {
    const s = await setup();
    await s.toggle(false);
    const id = await s.record();
    await s.publish(id);
    await s.backdate(id, 5 * HOUR);
    await s.offFor(301 * MINUTE);
    await s.toggle(true, 'deliver');
    // The endpoint is still broken: the catch-up is accepted, its attempts fail.
    const { drain } = s.remote;
    s.remote.drain = () => undefined;
    await s.settle();
    s.remote.clear();
    const [receipt] = await s.run((tx) => tx.select().from(schema.destinationHeldDeliveries));
    if (!receipt) throw new Error('Missing receipt');
    await t.superuser.query(
      `update destination_held_deliveries set first_sent_at = now() - interval '2 hours'
       where workspace_id = $1`,
      [s.ws],
    );
    await t.superuser.query(
      `update destination_holds set enabled_at = now() - interval '121 minutes'
       where workspace_id = $1`,
      [s.ws],
    );
    s.fail(receipt.id, 7, 2 * HOUR);
    await s.toggle(false);
    s.remote.drain = drain;
    await s.settle();
    // Attempt 8 was due 63.5 minutes after the first, so before now: dropped.
    expect(await s.held()).toBe(1);
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it('M5: opens the window to neither before the destination existed nor before a skip', async () => {
    const s = await setup(HOUR);
    const before = await s.record(70 * MINUTE);
    const failed = await s.record(59 * MINUTE);
    await s.publish(failed, 59 * MINUTE);
    s.remote.clear();
    // One failure points at an event from before the destination existed.
    s.fail(before, 6, 58 * MINUTE);
    s.fail(failed, 6, 58 * MINUTE);
    await s.toggle(false);
    await s.settle();
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(await s.receipts()).toEqual([[failed, 'published']]);

    const skipped = await setup();
    const id = await skipped.record(59 * MINUTE);
    await skipped.publish(id, 59 * MINUTE);
    skipped.remote.clear();
    skipped.fail(id, 6, 58 * MINUTE);
    await skipped.toggle(false);
    await skipped.toggle(true, 'skip');
    await skipped.toggle(false);
    await skipped.settle();
    await skipped.toggle(true, 'deliver');
    await skipped.settle();
    expect(skipped.remote.arrived()).toEqual([]);
  });

  it('M5: asks before it sends an old failure, also when the job has not run yet', async () => {
    const s = await setup();
    const id = await s.record(HOUR);
    await s.publish(id, HOUR);
    s.remote.clear();
    s.fail(id, 6, HOUR);
    await s.toggle(false);
    await expect(s.toggle(true)).rejects.toThrow('Up to 1 events were held');
    expect(s.remote.view().disabledAt).not.toBeNull();
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it('M5: comes on when the delivery history cannot be read, and sends the failure later', async () => {
    const s = await setup();
    const id = await s.record(HOUR);
    await s.publish(id, HOUR);
    s.remote.clear();
    s.fail(id, 6, HOUR);
    await s.toggle(false);
    const attempts = s.remote.client.attempts;
    s.remote.client.attempts = async () => {
      throw new Error('the history store does not answer');
    };
    await s.toggle(true);
    expect(s.remote.view().disabledAt).toBeNull();
    s.remote.client.attempts = attempts;
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it('M5: waits for the delivery history when a retry was due as the destination came on', async () => {
    const s = await setup();
    const kept = await s.record(20 * MINUTE);
    const dropped = await s.record(20 * MINUTE);
    for (const id of [kept, dropped]) {
      await s.publish(id, 20 * MINUTE);
      // Attempt 5 is due 7.5 minutes after the first one, so just about now.
      s.fail(id, 4, 7.5 * MINUTE);
    }
    s.remote.clear();
    await s.toggle(false);
    await s.toggle(true, 'deliver');
    await s.settle();
    expect((await s.receipts()).map(([, state]) => state)).toEqual(['held', 'held']);
    // One retry ran after all; the other one never shows.
    s.remote.attempt(kept, 'success', 5, new Date());
    const [hold] = await s.holds();
    const later = new Date(Date.now() + 5 * MINUTE);
    while (await processHeldPage(s.run, s.remote.client, s.ws, hold?.id as string, () => later));
    expect(Object.fromEntries(await s.receipts())).toEqual({
      [kept]: 'attempted',
      [dropped]: 'published',
    });
  });

  it('M1: holds an event published 10 minutes late, 6 minutes before the disable', async () => {
    const s = await setup();
    const id = await s.record(16 * MINUTE);
    await s.publish(id, 6 * MINUTE);
    await s.toggle(false);
    s.remote.drain(); // Outpost drops the task: the destination is off.
    expect(await s.held()).toBe(1);
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
  });

  it('M2: a catch-up accepted on a later try, just before the second disable', async () => {
    const s = await setup();
    await s.toggle(false);
    const id = await s.record();
    await s.publish(id);
    await s.backdate(id, 2 * HOUR);
    await s.offFor(121 * MINUTE);
    await s.toggle(true, 'deliver');
    // The first try reads the event, and then its call fails.
    const { publish } = s.remote.client;
    s.remote.client.publish = async () => {
      throw new Error('503');
    };
    await expect(s.settle()).rejects.toThrow('503');
    s.remote.client.publish = publish;
    await t.superuser.query(
      `update destination_held_deliveries set first_sent_at = now() - interval '54 minutes'
       where workspace_id = $1`,
      [s.ws],
    );
    // The second try is accepted, and Outpost has not delivered it yet.
    const { drain } = s.remote;
    s.remote.drain = () => undefined;
    await s.settle();
    expect(await s.receipts()).toEqual([[id, 'published']]);
    s.remote.drain = drain;
    await s.toggle(false);
    s.remote.drain(); // Outpost drops the task: the destination is off.
    await s.toggle(true, 'deliver');
    await s.settle();
    expect(s.remote.arrived()).toEqual([id]);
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
      'settled',
    ],
    [
      'a failure whose retry came due while off',
      [attempt('failed', 1, '2026-12-29T11:57:29.000Z')],
      'dropped',
    ],
    [
      'a failure whose retry is still to come',
      [attempt('failed', 1, '2026-12-29T12:01:31.000Z')],
      'settled',
    ],
    [
      'a retry due when the destination came on',
      [attempt('failed', 1, '2026-12-29T11:59:29.000Z')],
      'waiting',
    ],
    [
      'only the last failure counts',
      [
        attempt('failed', 1, '2026-12-29T09:00:00.000Z'),
        attempt('failed', 9, '2026-12-29T11:00:00.000Z'),
      ],
      'settled',
    ],
    [
      'a late attempt number uses its longer delay',
      [attempt('failed', 8, '2026-12-29T10:00:00.000Z')],
      'dropped',
    ],
    ['out of retries', [attempt('failed', 11, '2026-12-29T01:00:00.000Z')], 'settled'],
    ['no schedule to work out', [attempt('failed', null, '2026-12-29T01:00:00.000Z')], 'settled'],
  ])('%s', (_label, attempts, expected) => {
    const outcome = (now: Date) => {
      const { settled, waiting } = settledIds(attempts, enabledAt, now);
      return settled.has('e') ? 'settled' : waiting.has('e') ? 'waiting' : 'dropped';
    };
    expect(outcome(enabledAt)).toBe(expected);
    // No new attempt a few minutes later: the retry was dropped.
    expect(outcome(new Date('2026-12-29T12:05:00.000Z'))).toBe(
      expected === 'waiting' ? 'dropped' : expected,
    );
  });
  it('settles no failure while the destination is off', () => {
    const { settled, waiting } = settledIds(
      [attempt('failed', 9, '2026-12-29T11:59:59.000Z')],
      null,
      enabledAt,
    );
    expect([settled.size, waiting.size]).toEqual([0, 0]);
  });
});
