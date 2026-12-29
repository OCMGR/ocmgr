import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { sweepHeldDeliveries } from '../../engine/src/oauth-jobs.js';
import type { DestinationView } from '../src/destinations.js';
import {
  destinationWithHeld,
  HELD_CHUNK,
  HELD_PAGE,
  heldAttempts,
  heldDeliveryId,
  processHeldPage,
  setDestinationHeld,
} from '../src/held.js';
import { getEvent, recordEvent, recordEvents } from '../src/log.js';
import {
  createOutpostClient,
  destinationStateClient,
  type EventsClient,
  type PublishInput,
} from '../src/outpost.js';
import { PUBLICATION_SLOTS, publicationSlotState } from '../src/publish.js';
import { fakeDeliveryServer } from './fake-server.js';
import { seedDeliveryWorkspace } from './workspace.js';

// Run by the maintainer: no Postgres or Docker is started by the unit config.
describe.skipIf(databaseUrl() === null)('held destination ledger and tenant boundary', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('records the pre-disable queue, excludes attempted rows, and resumes deliver without duplicates', async () => {
    const ws = await seedWorkspace(t.system),
      other = await seedWorkspace(t.system);
    const now = new Date();
    const old = new Date(now.getTime() - 60_000);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push(
        (
          await t.db.tenant(ws, (tx) =>
            recordEvent(tx, {
              topic: 'member.created',
              data: { member_id: randomUUID(), sources: ['github'], profile: {} },
            }),
          )
        ).id,
      );
    await t.superuser.query('update outbound_events set created_at = $1 where workspace_id = $2', [
      old,
      ws,
    ]);
    let d: DestinationView = {
      id: 'one',
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: null,
      createdAt: new Date(now.getTime() - 86_400_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: null,
    };
    const sent = new Map<string, PublishInput>();
    const client = {
      destination: async () => d,
      setDestinationFence: async () => undefined,
      setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
        d = { ...d, disabledAt: enabled ? null : now.toISOString() };
        return d;
      },
      attempts: async () => ({ attempts: [{ eventId: ids[0], destinationId: 'one' }] }),
      publish: async (input: PublishInput) => {
        const duplicate = sent.has(input.id);
        sent.set(input.id, input);
        return { duplicate, destinationIds: ['one'] };
      },
    } as unknown as EventsClient;
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    await setDestinationHeld(
      run,
      client,
      ws,
      'one',
      false,
      { type: 'system' },
      undefined,
      () => now,
    );
    const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
    if (!hold || !ids[1]) throw new Error('Missing test hold or event');
    expect(hold.disabledAt).toBeInstanceOf(Date);
    expect(hold.since).toBeInstanceOf(Date);
    expect(hold.createdAt).toBeInstanceOf(Date);
    const secondId = ids[1];
    expect((await destinationWithHeld(run, d, now)).held?.count).toBe(3);
    await processHeldPage(run, client, ws, hold.id, () => now);
    const history = await run((tx) => heldAttempts(tx, { destinationId: 'one' }));
    expect(history.attempts).toHaveLength(2);
    expect(history.attempts.every((a) => a.code === 'cancelled_by_disable')).toBe(true);
    expect((await destinationWithHeld(run, d, now)).held?.count).toBe(2);
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.destinationHolds))).toEqual([]);
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select topics from destination_holds`)),
    ).rejects.toThrow();
    const discovered = await t.db.sweeper((tx) =>
      tx.execute(sql`select workspace_id, id, next_scan_at from destination_holds`),
    );
    expect(discovered.rows.some((row) => row.id === hold.id)).toBe(true);
    expect(
      await t.db.tenant(other, (tx) => tx.select().from(schema.destinationHeldDeliveries)),
    ).toEqual([]);
    await expect(
      t.db.tenant(other, (tx) =>
        tx.insert(schema.destinationHeldDeliveries).values({
          id: 'foreign',
          holdId: hold.id,
          destinationId: 'one',
          eventId: secondId,
          topic: 'member.created',
          originalId: secondId,
        }),
      ),
    ).rejects.toThrow();
    await setDestinationHeld(
      run,
      client,
      ws,
      'one',
      true,
      { type: 'system' },
      'deliver',
      () => now,
    );
    await processHeldPage(run, client, ws, hold.id, () => now);
    await processHeldPage(run, client, ws, hold.id, () => now);
    expect(sent.size).toBe(2);
    expect([...sent.values()].every((p) => p.destinationId === 'one')).toBe(true);
    const receipts = await run((tx) =>
      tx
        .select()
        .from(schema.destinationHeldDeliveries)
        .where(eq(schema.destinationHeldDeliveries.holdId, hold.id)),
    );
    const published = receipts.filter((r) => r.state === 'published');
    expect(published).toHaveLength(2);
    expect(
      published.every((r) => r.createdAt instanceof Date && r.firstSentAt instanceof Date),
    ).toBe(true);
    const [enabledHold] = await run((tx) => tx.select().from(schema.destinationHolds));
    expect(enabledHold?.enabledAt).toBeInstanceOf(Date);
    // enabledAt is the database clock (recordPage compares it with created_at).
    const late = new Date((enabledHold?.enabledAt ?? now).getTime() + 72 * 3_600_000 + 1);
    await processHeldPage(run, client, ws, hold.id, () => late);
    const [resolvedHold] = await run((tx) => tx.select().from(schema.destinationHolds));
    expect(resolvedHold?.resolvedAt).toEqual(late);
  });
  it.each([
    { topics: ['member.created'], count: 3, oldestMinutes: -45 },
    {
      topics: ['member.merged', 'member.redacted', 'activity.created'],
      count: 1,
      oldestMinutes: -30,
    },
    {
      topics: ['commonroom.contact', 'member.created', 'commonroom.contact'],
      count: 3,
      oldestMinutes: -45,
    },
    { topics: ['member.merged'], count: 1, oldestMinutes: -30 },
    { topics: ['member.created', 'member.merged'], count: 4, oldestMinutes: -45 },
    { topics: ['*'], count: 4, oldestMinutes: -45 },
    { topics: [], count: 0, oldestMinutes: null },
  ])(
    'counts distinct unattempted window events for $topics',
    async ({ topics, count, oldestMinutes }) => {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const now = new Date();
      const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
      const specs = [-120, -73 * 60, 60, -55, -50, -45, -40, -30, -20, -10, -90];
      const events = await run((tx) =>
        recordEvents(
          tx,
          specs.map((_, i) => ({
            topic: i === 6 || i === 7 ? 'member.merged' : 'member.created',
            data:
              i === 6 || i === 7
                ? { member_id: randomUUID(), merged_member_ids: [randomUUID()], method: 'review' }
                : { member_id: randomUUID(), sources: ['github'], profile: {} },
          })),
        ),
      );
      await t.superuser.query(
        `update outbound_events e set created_at = v.at
       from unnest($1::uuid[], $2::timestamptz[]) v(id, at) where e.id = v.id`,
        [events.map((e) => e.id), specs.map((minutes) => at(minutes).toISOString())],
      );
      const currentId = randomUUID(),
        earlierId = randomUUID(),
        otherId = randomUUID();
      await run((tx) =>
        tx.insert(schema.destinationHolds).values([
          { id: currentId, destinationId: 'count', disabledAt: now, since: at(-60), topics },
          { id: earlierId, destinationId: 'count', disabledAt: at(-1), since: at(-60), topics },
          { id: otherId, destinationId: 'other', disabledAt: now, since: at(-60), topics },
        ]),
      );
      const receipt = (
        i: number,
        state: 'attempted' | 'published',
        holdId = currentId,
        destinationId = 'count',
        topic = i === 6 || i === 7 ? 'member.merged' : 'member.created',
      ) => {
        const event = events[i];
        if (!event) throw new Error('Missing count fixture event');
        return {
          id: heldDeliveryId(holdId, event.id, topic),
          holdId,
          destinationId,
          eventId: event.id,
          topic,
          originalId: event.id,
          state,
        };
      };
      await run((tx) =>
        tx.insert(schema.destinationHeldDeliveries).values([
          // Before the saved window, before retention, and after the upper bound.
          receipt(0, 'attempted'),
          receipt(1, 'attempted'),
          receipt(2, 'attempted'),
          // An attempt in either native or compatibility delivery excludes the event.
          receipt(3, 'published'),
          receipt(3, 'attempted', currentId, 'count', 'commonroom.contact'),
          // Three attempts across topics and holds still subtract only one event.
          receipt(4, 'attempted'),
          receipt(4, 'attempted', currentId, 'count', 'commonroom.contact'),
          receipt(4, 'attempted', earlierId),
          receipt(5, 'published'),
          receipt(6, 'attempted'),
          receipt(8, 'attempted', otherId, 'other'),
        ]),
      );
      // A receipt with the same event/destination IDs in another tenant is not ours.
      const foreignId = randomUUID();
      await t.db.tenant(other, async (tx) => {
        await tx.insert(schema.destinationHolds).values({
          id: foreignId,
          destinationId: 'count',
          disabledAt: now,
          since: at(-60),
          topics,
        });
        await tx
          .insert(schema.destinationHeldDeliveries)
          .values(receipt(9, 'attempted', foreignId));
      });
      const d: DestinationView = {
        id: 'count',
        type: 'webhook',
        topics,
        disabledAt: now.toISOString(),
        createdAt: at(-24 * 60).toISOString(),
        target: 'https://example.test',
        config: {},
        recentFailures: 0,
        lastAttemptStatus: null,
      };
      expect((await destinationWithHeld(run, d, now)).held).toEqual({
        count,
        oldestAt: oldestMinutes === null ? null : at(oldestMinutes).toISOString(),
        keepHours: 72,
      });
      await run((tx) =>
        tx
          .insert(schema.destinationHeldDeliveries)
          .values(events.map((_, i) => receipt(i, 'attempted', earlierId)))
          .onConflictDoNothing(),
      );
      expect((await destinationWithHeld(run, d, now)).held).toEqual({
        count: 0,
        oldestAt: null,
        keepHours: 72,
      });
    },
  );
  it('counts just-created events when the app clock is behind the database', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'], profile: {} },
      }),
    );
    const behind = new Date(Date.now() - 30_000);
    const d: DestinationView = {
      id: 'skewed',
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: new Date(behind.getTime() - 60_000).toISOString(),
      createdAt: new Date(behind.getTime() - 86_400_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: null,
    };
    // created_at is the database clock; a 30 s skew must not hide the event,
    // or enabling would skip the prompt and fence it out as a silent skip.
    expect((await destinationWithHeld(run, d, behind)).held?.count).toBe(1);
  });
  it('reads the pre-disable backlog from the publication rows current workers write', async () => {
    const ws = await seedWorkspace(t.system);
    const now = new Date();
    const fiveHoursAgo = new Date(now.getTime() - 5 * 3_600_000);
    const { id } = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'], profile: {} },
      }),
    );
    // Current code marks publication only in outbound_publications; the legacy
    // outbound_events columns stay null and must not read as a five-hour backlog.
    await t.superuser.query('update outbound_events set created_at = $1 where id = $2', [
      fiveHoursAgo,
      id,
    ]);
    await t.superuser.query(
      'update outbound_publications set created_at = $1, published_at = $2, attempts = 1 where id = $3',
      [fiveHoursAgo, new Date(now.getTime() - 16 * 60_000), id],
    );
    let d: DestinationView = {
      id: 'operator',
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: null,
      createdAt: new Date(now.getTime() - 86_400_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: null,
    };
    const client = {
      destination: async () => d,
      setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
        d = { ...d, disabledAt: enabled ? null : now.toISOString() };
        return d;
      },
      attempts: async () => ({ attempts: [] }),
    } as unknown as EventsClient;
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    await setDestinationHeld(
      run,
      client,
      ws,
      'operator',
      false,
      { type: 'system' },
      undefined,
      () => now,
    );
    const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
    expect(hold?.since).toEqual(new Date(now.getTime() - 30 * 60_000));
  });
  it('includes accepted events for promptly or belatedly discovered disables despite clock skew', async () => {
    const ws = await seedWorkspace(t.system);
    const now = new Date();
    const at = (ms: number) => new Date(now.getTime() + ms);
    for (const ago of [73 * 3_600_000, 71 * 3_600_000, 2 * 3_600_000, 20 * 60_000]) {
      const { id } = await t.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: {} },
        }),
      );
      await t.superuser.query(
        'update outbound_events set created_at = $1, published_at = $1 where id = $2',
        [at(-ago), id],
      );
    }
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const view = (disabledAgo: number): DestinationView => ({
      id: `auto-${disabledAgo}`,
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: at(-disabledAgo).toISOString(),
      createdAt: at(-7 * 86_400_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 5,
      lastAttemptStatus: 'failed',
    });
    // All rows are already published, so the local drain backlog is empty.
    // The provider may still have dropped any of these without an attempt.
    for (const disabledAgo of [60_000, 600_000 - 1, 600_000, 600_000 + 1, 1_200_000, -7_200_000]) {
      const held = (await destinationWithHeld(run, view(disabledAgo), now)).held;
      expect(held).toEqual({
        count: 3,
        oldestAt: at(-71 * 3_600_000).toISOString(),
        keepHours: 72,
      });
    }
  });
  it('serializes a racing disable across the saved decision and remote enable', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    let d: DestinationView = {
      id: 'racing',
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: new Date(Date.now() - 60_000).toISOString(),
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: null,
    };
    let entered!: () => void, release!: () => void;
    const atFilter = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseFilter = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mutations: string[] = [];
    const client = {
      destination: async () => d,
      attempts: async () => ({ attempts: [] }),
      setDestinationFence: async () => {
        mutations.push('filter');
        entered();
        await releaseFilter;
      },
      setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
        mutations.push(enabled ? 'enable' : 'disable');
        d = { ...d, disabledAt: enabled ? null : new Date().toISOString() };
        return d;
      },
    } as unknown as EventsClient;
    const enabling = setDestinationHeld(run, client, ws, d.id, true, { type: 'system' }, 'skip');
    try {
      await atFilter;
      await expect(
        setDestinationHeld(run, client, ws, d.id, false, { type: 'system' }),
      ).rejects.toThrow(/busy|already in progress/);
      expect(mutations).toEqual(['filter']);
    } finally {
      release();
      await enabling;
    }
    await setDestinationHeld(run, client, ws, d.id, false, { type: 'system' });
    expect(mutations).toEqual(['filter', 'enable', 'disable']);
    expect(d.disabledAt).not.toBeNull();
  });

  it.each([
    { held: 0, attempts: [undefined, 'skip'] as const },
    { held: 1, attempts: [undefined, 'skip', 'deliver'] as const },
  ])(
    'saves no decision when an HTTP webhook with $held held events is refused, then delivers once it uses HTTPS',
    async ({ held, attempts }) => {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const record = () =>
        run((tx) =>
          recordEvent(tx, {
            topic: 'member.created',
            data: { member_id: randomUUID(), sources: ['github'], profile: {} },
          }),
        );
      const fake = await fakeDeliveryServer();
      try {
        const full = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
        // The client the enable route uses: its view carries no URL.
        const client = destinationStateClient(full);
        const actor = { type: 'system' as const };
        const {
          destination: { id },
        } = await full.createDestination(ws, {
          type: 'webhook',
          topics: ['member.created'],
          config: { url: 'https://example.com/hook' },
        });
        const legacy = fake.tenants.get(ws)?.get(id);
        if (!legacy) throw new Error('Missing fake destination');
        legacy.config = { url: 'http://example.com/hook' };
        await setDestinationHeld(run, client, ws, id, false, actor);
        const ids: string[] = [];
        for (let i = 0; i < held; i++) ids.push((await record()).id);

        for (const choice of attempts)
          await expect(
            setDestinationHeld(run, client, ws, id, true, actor, choice),
          ).rejects.toThrow(/must use HTTPS/);
        const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
        expect(hold).toMatchObject({ choice: null, decidedAt: null, enabledAt: null });
        expect(legacy.filter ?? null).toBeNull();

        await full.updateDestination(ws, id, { config: { url: 'https://example.com/hook' } });
        // The background job must not turn it on, or skip anything, by itself.
        await processHeldPage(run, client, ws, hold?.id as string, () => new Date());
        expect(legacy.disabled_at).toBeTruthy();

        if (!held) ids.push((await record()).id);
        const enabled = await setDestinationHeld(run, client, ws, id, true, actor, 'deliver');
        expect(enabled.disabledAt).toBeNull();
        await processHeldPage(run, client, ws, hold?.id as string, () => new Date());
        expect(fake.attempts.map((a) => a.event_id)).toEqual(
          ids.map((event) => heldDeliveryId(hold?.id as string, event, 'member.created')),
        );
      } finally {
        await fake.close();
      }
    },
  );

  it('fences a late commit using database creation time, retaining all six digits', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const now = new Date();
    let d: DestinationView = {
      id: 'late',
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: new Date(now.getTime() - 60_000).toISOString(),
      createdAt: new Date(now.getTime() - 86_400_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: null,
    };
    const fences: (string | null)[] = [];
    const owned: (readonly string[] | undefined)[] = [];
    let failFilter = true;
    const client = {
      destination: async () => d,
      setDestinationFence: async (
        _ws: string,
        _id: string,
        fence: string | null,
        ownedFences?: readonly string[],
      ) => {
        fences.push(fence);
        owned.push(ownedFences);
        if (failFilter) throw new Error('filter failed');
      },
      setDestinationEnabled: async () => {
        d = { ...d, disabledAt: null };
        return d;
      },
      attempts: async () => ({ attempts: [] }),
    } as unknown as EventsClient;
    let release!: () => void;
    let inserted!: (id: string) => void;
    const insertedId = new Promise<string>((resolve) => {
      inserted = resolve;
    });
    const commit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const late = run(async (tx) => {
      const event = await recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'], profile: {} },
      });
      inserted(event.id);
      await commit;
      return event.id;
    });
    try {
      const id = await insertedId;
      await expect(
        setDestinationHeld(run, client, ws, d.id, true, { type: 'system' }, 'skip'),
      ).rejects.toThrow('filter failed');
      expect(d.disabledAt).not.toBeNull();
      const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
      expect(hold?.decidedAt).toBeInstanceOf(Date);
      expect(hold?.enabledAt).toBeNull();
      failFilter = false;
      await setDestinationHeld(run, client, ws, d.id, true, { type: 'system' }, 'skip');
      expect(fences[1]).toBe(fences[0]);
      // The destination's own skip decision is passed as an owned fence time.
      expect(owned[1]).toEqual([fences[0]]);
      expect(fences[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      release();
      await late;
      const row = await run((tx) => getEvent(tx, id));
      expect(row?.createdAtIso).toMatch(/\.\d{6}Z$/);
      expect((row?.createdAtIso as string) < (fences[0] as string)).toBe(true);
      const [precision] = await run(
        async (tx) =>
          (
            await tx.execute<{ at: string }>(sql`
        select to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
        from outbound_events where id = ${id}
      `)
          ).rows,
      );
      expect(row?.createdAtIso).toBe(precision?.at);
    } finally {
      release();
      await late;
    }
  });
  it('prunes only resolved holds after thirty days, preserves counts atomically, and bounds batches', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const now = new Date(),
      old = new Date(now.getTime() - 31 * 86_400_000);
    const windows = await run((tx) =>
      tx
        .insert(schema.destinationHolds)
        .values([
          {
            destinationId: 'old',
            disabledAt: old,
            since: old,
            topics: ['*'],
            enabledAt: old,
            resolvedAt: old,
          },
          {
            destinationId: 'young',
            disabledAt: old,
            since: old,
            topics: ['*'],
            enabledAt: now,
            resolvedAt: now,
          },
          { destinationId: 'unresolved', disabledAt: old, since: old, topics: ['*'] },
        ])
        .returning(),
    );
    const [resolved, young, unresolved] = windows;
    if (!resolved || !young || !unresolved) throw new Error('Missing hold fixtures');
    await run((tx) =>
      tx.insert(schema.destinationHeldDeliveries).values([
        ...Array.from({ length: 1001 }, (_, i) => ({
          id: `prune-${i}`,
          holdId: resolved.id,
          destinationId: 'old',
          eventId: randomUUID(),
          topic: 'member.created',
          originalId: randomUUID(),
          state: i % 2 ? ('skipped' as const) : ('expired' as const),
        })),
        ...[young, unresolved].map((h) => ({
          id: h.id,
          holdId: h.id,
          destinationId: h.destinationId,
          eventId: randomUUID(),
          topic: 'member.created',
          originalId: randomUUID(),
          state: 'skipped' as const,
        })),
      ]),
    );
    await expect(run((tx) => tx.delete(schema.destinationHeldDeliveries))).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select event_id from destination_held_deliveries`)),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper(async (tx) => {
        expect(await sweepHeldDeliveries(tx)).toBe(1000);
        throw new Error('rollback retention');
      }),
    ).rejects.toThrow('rollback retention');
    let [saved] = await run((tx) =>
      tx.select().from(schema.destinationHolds).where(eq(schema.destinationHolds.id, resolved.id)),
    );
    expect(saved?.prunedCounts).toEqual({});
    expect(await t.db.sweeper(sweepHeldDeliveries)).toBe(1000);
    expect(await t.db.sweeper(sweepHeldDeliveries)).toBe(1);
    expect(await t.db.sweeper(sweepHeldDeliveries)).toBe(0);
    [saved] = await run((tx) =>
      tx.select().from(schema.destinationHolds).where(eq(schema.destinationHolds.id, resolved.id)),
    );
    expect(saved?.prunedCounts).toEqual({ expired: 501, skipped: 500 });
    const remaining = await run((tx) => tx.select().from(schema.destinationHeldDeliveries));
    expect(remaining.map((r) => r.holdId).sort()).toEqual([young.id, unresolved.id].sort());
    // Even a sweeper transaction carrying tenant context cannot widen expiry.
    expect(
      await t.db.sweeper(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
        return tx.execute(sql`delete from destination_held_deliveries returning id`);
      }),
    ).toMatchObject({ rows: [] });
  });
  it('reaches a later erasure behind a full page of paused receipts and resumes the backlog', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const since = new Date(Date.now() - 60_000);
    await pauseHosting(t);
    await run((tx) =>
      recordEvents(
        tx,
        Array.from({ length: HELD_PAGE }, () => ({
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: {} },
        })),
      ),
    );
    const erasure = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const [window] = await run((tx) =>
      tx
        .insert(schema.destinationHolds)
        .values({
          destinationId: 'one',
          disabledAt: since,
          since,
          topics: ['*'],
          choice: 'deliver',
          enabledAt: sql`clock_timestamp()`,
        })
        .returning(),
    );
    if (!window) throw new Error('Missing hold');
    const sent: string[] = [];
    const client = {
      attempts: async () => ({ attempts: [] }),
      destination: async () => ({ disabledAt: null }),
      publish: async (input: PublishInput) => {
        sent.push(input.id);
        return { destinationIds: ['one'] };
      },
    } as unknown as EventsClient;
    const page = () =>
      processHeldPage(run, client, ws, window.id, () => new Date(), undefined, {
        hosted: true,
      });
    expect(await page()).toBe(true);
    expect(sent).toEqual([]);
    expect(await page()).toBe(false);
    expect(sent).toEqual([`held_${window.id}_${erasure.id}`]);
    await setHosting(t, null);
    expect(await page()).toBe(true);
    expect(await page()).toBe(false);
    expect(sent).toHaveLength(HELD_PAGE + 1);
    expect(new Set(sent).size).toBe(sent.length);
  });

  it('keeps the microseconds before enable and excludes the exact enable instant', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const since = new Date(Date.now() - 60_000);
    const [a, b] = await run((tx) =>
      recordEvents(
        tx,
        [1, 2].map(() => ({
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: {} },
        })),
      ),
    );
    if (!a || !b) throw new Error('Missing events');
    await t.superuser.query(
      `update outbound_events set created_at = $1::timestamptz + case when id = $2 then interval '1 microsecond' else interval '2 microseconds' end where workspace_id = $3`,
      [since, a.id, ws],
    );
    const [window] = await run((tx) =>
      tx
        .insert(schema.destinationHolds)
        .values({
          destinationId: 'one',
          disabledAt: since,
          since,
          topics: ['member.created'],
          choice: 'skip',
          enabledAt: sql`${since}::timestamptz + interval '2 microseconds'`,
        })
        .returning(),
    );
    if (!window) throw new Error('Missing hold');
    const client = { attempts: async () => ({ attempts: [] }) } as unknown as EventsClient;
    await processHeldPage(run, client, ws, window.id, () => new Date());
    const rows = await run((tx) => tx.select().from(schema.destinationHeldDeliveries));
    expect(rows.map((r) => r.eventId)).toEqual([a.id]);
  });

  it('delivers held pages in chunks, keeps half the publication slots free, and resumes a failed send once', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const now = new Date();
    const views = new Map<string, DestinationView>(
      ['a', 'b'].map((id) => [
        id,
        {
          id,
          type: 'webhook',
          topics: ['member.created'],
          disabledAt: null,
          createdAt: new Date(now.getTime() - 86_400_000).toISOString(),
          target: 'https://example.test',
          config: {},
          recentFailures: 0,
          lastAttemptStatus: null,
        },
      ]),
    );
    const sent = new Map<string, number>();
    const checks = new Map<string, number>();
    let inFlight = 0;
    let peak = 0;
    let failOnce: string | undefined;
    const client = {
      destination: async (_ws: string, id: string) => {
        checks.set(id, (checks.get(id) ?? 0) + 1);
        return views.get(id);
      },
      setDestinationFence: async () => undefined,
      setDestinationEnabled: async (_ws: string, id: string, enabled: boolean) => {
        const d = { ...(views.get(id) as DestinationView) };
        d.disabledAt = enabled ? null : new Date().toISOString();
        views.set(id, d);
        return d;
      },
      attempts: async () => ({ attempts: [] }),
      publish: async (input: PublishInput) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 5));
          if (input.id === failOnce) {
            failOnce = undefined;
            throw new Error('outpost unavailable');
          }
          const duplicate = sent.has(input.id);
          sent.set(input.id, (sent.get(input.id) ?? 0) + 1);
          return { duplicate, destinationIds: [input.destinationId as string] };
        } finally {
          inFlight--;
        }
      },
    } as unknown as EventsClient;
    for (const id of ['a', 'b'])
      await setDestinationHeld(run, client, ws, id, false, { type: 'system' });
    for (let i = 0; i < 40; i++)
      await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: {} },
        }),
      );
    for (const id of ['a', 'b'])
      await setDestinationHeld(run, client, ws, id, true, { type: 'system' }, 'deliver');
    const holds = await run((tx) => tx.select().from(schema.destinationHolds));
    expect(holds).toHaveLength(2);
    const receipts = (holdId: string) =>
      run((tx) =>
        tx
          .select()
          .from(schema.destinationHeldDeliveries)
          .where(eq(schema.destinationHeldDeliveries.holdId, holdId)),
      );
    const [first, second] = holds;
    if (!first || !second) throw new Error('Missing holds');
    checks.clear();
    // Fail one send in the middle of the first hold's second chunk.
    let failing: string | undefined;
    const original = client.publish.bind(client);
    let seen = 0;
    client.publish = async (input) => {
      if (input.destinationId === first.destinationId && ++seen === HELD_CHUNK + 3) {
        failing = input.id;
        failOnce = input.id;
      }
      return original(input);
    };
    const results = await Promise.allSettled(
      holds.map((h) => processHeldPage(run, client, ws, h.id, () => now)),
    );
    expect(results[0]).toMatchObject({ status: 'rejected' });
    expect(results[1]).toMatchObject({ status: 'fulfilled' });
    // One held chunk publishes at a time per process: live publishing keeps the rest.
    expect(peak).toBeLessThanOrEqual(HELD_CHUNK);
    expect(HELD_CHUNK * 2).toBeLessThanOrEqual(PUBLICATION_SLOTS);
    expect(publicationSlotState()).toEqual({ held: 0, waiting: 0 });
    // One destination check per chunk, not per send.
    expect(checks.get(second.destinationId)).toBe(Math.ceil(40 / HELD_CHUNK));
    const afterFailure = await receipts(first.id);
    expect(afterFailure.find((r) => r.id === failing)?.state).toBe('sending');
    // The failed send's siblings in its chunk were recorded; later chunks waited.
    expect(afterFailure.filter((r) => r.state === 'published')).toHaveLength(2 * HELD_CHUNK - 1);
    expect((await receipts(second.id)).every((r) => r.state === 'published')).toBe(true);
    while (await processHeldPage(run, client, ws, first.id, () => now));
    const settled = await receipts(first.id);
    expect(settled).toHaveLength(40);
    expect(settled.every((r) => r.state === 'published')).toBe(true);
    expect(sent.size).toBe(80);
    expect([...sent.values()].every((n) => n === 1)).toBe(true);
  });

  it.each([false, true])(
    'resumes recording across pages and late commits (old floor: %s)',
    async (oldFloor) => {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const event = () => ({
        topic: 'member.created' as const,
        data: { member_id: randomUUID(), sources: ['github'], profile: {} },
      });
      // Commits stamped an hour ago, before the window. Their events are left
      // inside it, which no real write produces, so a scan that read them
      // would record them: none may be recorded.
      const before = await run((tx) => recordEvents(tx, Array.from({ length: 50 }, event)));
      await t.superuser.query(
        `update event_commits set created_at = now() - interval '1 hour' where workspace_id = $1`,
        [ws],
      );
      // One commit wider than a page, with a precise (seq, created_at, id) cursor.
      const window = await run((tx) =>
        recordEvents(tx, Array.from({ length: HELD_PAGE + 6 }, event)),
      );
      // Reverse UUID order within one millisecond. Truncating a timestamp or
      // translating an old UUID cursor to a timestamp would repeat or skip rows.
      await t.superuser.query(
        `update outbound_events e set created_at = date_trunc('milliseconds', now() - interval '1 minute')
           + positions.n * interval '1 microsecond'
         from (select id, row_number() over (order by id desc) as n
           from outbound_events where id = any($1::uuid[])) positions
         where e.id = positions.id`,
        [window.map((e) => e.id)],
      );
      for (let i = 0; i < 3; i++) window.push(await run((tx) => recordEvent(tx, event())));
      let release!: () => void;
      let inserted!: (id: string) => void;
      const insertedId = new Promise<string>((resolve) => {
        inserted = resolve;
      });
      const commit = new Promise<void>((resolve) => {
        release = resolve;
      });
      const late = run(async (tx) => {
        const recorded = await recordEvent(tx, event());
        inserted(recorded.id);
        await commit;
        return recorded.id;
      });
      try {
        const lateId = await insertedId;
        const now = new Date();
        let d: DestinationView = {
          id: 'resume',
          type: 'webhook',
          topics: ['member.created'],
          disabledAt: null,
          createdAt: new Date(now.getTime() - 30 * 60_000).toISOString(),
          target: 'https://example.test',
          config: {},
          recentFailures: 0,
          lastAttemptStatus: null,
        };
        const client = {
          destination: async () => d,
          setDestinationFence: async () => undefined,
          setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
            d = { ...d, disabledAt: enabled ? null : now.toISOString() };
            return d;
          },
          attempts: async () => ({ attempts: [] }),
        } as unknown as EventsClient;
        await setDestinationHeld(
          run,
          client,
          ws,
          d.id,
          false,
          { type: 'system' },
          undefined,
          () => now,
        );
        const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
        if (!hold) throw new Error('Missing test hold');
        const recorded = async () =>
          new Set(
            (
              await run((tx) =>
                tx
                  .select({ eventId: schema.destinationHeldDeliveries.eventId })
                  .from(schema.destinationHeldDeliveries)
                  .where(eq(schema.destinationHeldDeliveries.holdId, hold.id)),
              )
            ).map((r) => r.eventId),
          );
        const position = async () =>
          (
            await run((tx) =>
              tx
                .select({
                  complete: schema.destinationHolds.recordedThroughSeq,
                  seq: schema.destinationHolds.recordingSeq,
                  id: schema.destinationHolds.recordingId,
                  createdAt: schema.destinationHolds.recordedThroughCreatedAt,
                })
                .from(schema.destinationHolds)
                .where(eq(schema.destinationHolds.id, hold.id)),
            )
          )[0];
        await processHeldPage(run, client, ws, hold.id, () => now);
        // A full page: the resume point is inside the wide commit.
        const first = await position();
        if (!first?.seq || !first.id || !first.createdAt) throw new Error('Missing partial cursor');
        expect(first.complete).toBe(first.seq - 1);
        expect((await recorded()).size).toBe(HELD_PAGE);
        // During a rolling deploy a UUID-only worker may get the next job.
        // Its resume predicate must still include every unrecorded event.
        const legacyRemainder = await run((tx) =>
          tx.execute<{ id: string }>(sql`
            select e.id from event_commits c join outbound_events e on e.commit_id = c.id
            cross join destination_holds h where h.id = ${hold.id}
              and (c.seq > h.recorded_through_seq or
                (c.seq = h.recorded_through_seq and e.id > h.recorded_through_id))
          `),
        );
        const covered = new Set([...(await recorded()), ...legacyRemainder.rows.map((r) => r.id)]);
        expect(window.map((e) => e.id).filter((id) => !covered.has(id))).toEqual([]);
        if (oldFloor) {
          await run((tx) =>
            tx
              .update(schema.destinationHolds)
              // A legacy worker only writes its two columns. The time-ordered
              // position from the newer worker is now stale.
              .set({ recordedThroughSeq: first.seq, recordedThroughId: first.id })
              .where(eq(schema.destinationHolds.id, hold.id)),
          );
          // UUID order cannot be translated to creation order. Repeat the first
          // page once, without duplicating its receipts, then resume normally.
          await processHeldPage(run, client, ws, hold.id, () => now);
          expect(await position()).toEqual(first);
          expect((await recorded()).size).toBe(HELD_PAGE);
        }
        await processHeldPage(run, client, ws, hold.id, () => now);
        // A short page has seen every visible commit.
        expect((await position())?.id).toBeNull();
        expect((await position())?.createdAt).toBeNull();
        expect((await position())?.seq).toBeNull();
        expect((await position())?.complete).toBeGreaterThan(first.seq);
        expect(await recorded()).toEqual(new Set(window.map((e) => e.id)));
        release();
        await late;
        await processHeldPage(run, client, ws, hold.id, () => now);
        const all = await recorded();
        expect(all.has(lateId)).toBe(true);
        expect(all.size).toBe(window.length + 1);
        expect(before.some((e) => all.has(e.id))).toBe(false);
      } finally {
        release();
        await late;
      }
    },
  );

  it('starts the first page after the numerically last commit before the window, not the lexically last', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const event = () => ({
      topic: 'member.created' as const,
      data: { member_id: randomUUID(), sources: ['github'], profile: {} },
    });
    // Two commits before the window whose seqs sort differently as text and
    // as numbers: 9×10^k and 10^(k+1). The floor is the second; a text sort
    // would pick the first and read the second commit's events.
    const last = Number(
      (
        await t.superuser.query<{ v: string }>(
          'select last_value::text as v from event_commits_seq_seq',
        )
      ).rows[0]?.v ?? '1',
    );
    const k = String(last).length;
    await t.superuser.query(`select setval('event_commits_seq_seq', $1::bigint)`, [
      9 * 10 ** k - 1,
    ]);
    const first = await run((tx) => recordEvents(tx, Array.from({ length: 3 }, event)));
    await t.superuser.query(`select setval('event_commits_seq_seq', $1::bigint)`, [
      10 ** (k + 1) - 1,
    ]);
    const second = await run((tx) => recordEvents(tx, Array.from({ length: 3 }, event)));
    const seqs = (
      await t.superuser.query<{ seq: string }>(
        'select seq::text as seq from event_commits where workspace_id = $1 order by event_commits.seq',
        [ws],
      )
    ).rows.map((r) => r.seq);
    expect(seqs).toEqual([String(9 * 10 ** k), String(10 ** (k + 1))]);
    // Stamped before the window; their events are left inside it, so a scan
    // that started too early would record them.
    await t.superuser.query(
      `update event_commits set created_at = now() - interval '1 hour' where workspace_id = $1`,
      [ws],
    );
    const window = await run((tx) => recordEvents(tx, Array.from({ length: 4 }, event)));
    const now = new Date();
    let d: DestinationView = {
      id: 'lexical',
      type: 'webhook',
      topics: ['member.created'],
      disabledAt: null,
      createdAt: new Date(now.getTime() - 30 * 60_000).toISOString(),
      target: 'https://example.test',
      config: {},
      recentFailures: 0,
      lastAttemptStatus: null,
    };
    const client = {
      destination: async () => d,
      setDestinationFence: async () => undefined,
      setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
        d = { ...d, disabledAt: enabled ? null : now.toISOString() };
        return d;
      },
      attempts: async () => ({ attempts: [] }),
    } as unknown as EventsClient;
    await setDestinationHeld(
      run,
      client,
      ws,
      d.id,
      false,
      { type: 'system' },
      undefined,
      () => now,
    );
    const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
    if (!hold) throw new Error('Missing test hold');
    await processHeldPage(run, client, ws, hold.id, () => now);
    const recorded = new Set(
      (
        await run((tx) =>
          tx
            .select({ eventId: schema.destinationHeldDeliveries.eventId })
            .from(schema.destinationHeldDeliveries)
            .where(eq(schema.destinationHeldDeliveries.holdId, hold.id)),
        )
      ).map((r) => r.eventId),
    );
    expect([...first, ...second].some((e) => recorded.has(e.id))).toBe(false);
    expect(recorded).toEqual(new Set(window.map((e) => e.id)));
  });
});
