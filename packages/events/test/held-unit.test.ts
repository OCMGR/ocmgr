import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  DestinationConfigError,
  type DestinationView,
  EnableDestinationInput,
} from '../src/destinations.js';
import {
  attemptedIds,
  deliverHeldChunk,
  deliverHeldReceipt,
  destinationWithHeld,
  HELD_MS,
  heldAttempts,
  heldDeliveryId,
  heldOriginalId,
  heldSince,
  heldTopics,
  processHeldPage,
  retryHeldDelivery,
  setDestinationHeld,
} from '../src/held.js';
import { getEvent } from '../src/log.js';
import type { EventsClient, PublishInput } from '../src/outpost.js';
import type { TenantRunner } from '../src/publish.js';

vi.mock('../src/log.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/log.js')>()),
  getEvent: vi.fn(),
  getEventRows: async (tx: Parameters<typeof getEvent>[0], ids: string[]) =>
    (await Promise.all(ids.map((id) => getEvent(tx, id)))).filter(Boolean),
}));
const now = new Date();
const at = (ms: number) => new Date(now.getTime() + ms);
const ws = randomUUID(),
  eventId = randomUUID(),
  holdId = randomUUID();
const destination = (disabled = true): DestinationView => ({
  id: 'one',
  type: 'webhook',
  topics: ['member.created'],
  disabledAt: disabled ? at(-120_000).toISOString() : null,
  createdAt: at(-10 * HELD_MS).toISOString(),
  target: 'https://example.test',
  config: {},
  recentFailures: 0,
  lastAttemptStatus: null,
});
const hold = () => ({
  id: holdId,
  workspaceId: ws,
  destinationId: 'one',
  disabledAt: at(-120_000),
  since: at(-900_000),
  topics: ['member.created'],
  choice: null as 'deliver' | 'skip' | null,
  enabledAt: null as Date | null,
  decidedAt: null as Date | null,
  selectedCount: null as number | null,
  resolvedAt: null as Date | null,
  prunedCounts: {} as Record<string, number>,
  nextScanAt: now,
  createdAt: now,
});
const receipt = () => ({
  id: heldDeliveryId(holdId, eventId, 'member.created'),
  workspaceId: ws,
  holdId,
  destinationId: 'one',
  eventId,
  topic: 'member.created',
  originalId: eventId,
  state: 'held' as (typeof schema.destinationHeldDeliveries.$inferSelect)['state'],
  firstSentAt: null as Date | null,
  createdAt: now,
});
function store(count = 1, existing = true, backlogAt: Date | null = at(-3_600_000)) {
  const window = hold(),
    row = receipt(),
    audits: unknown[] = [];
  let failProgress = false;
  let hasReceipt = true;
  const tx = {
    select: (columns?: { at?: unknown }) => ({
      from: (table: unknown) => {
        let result: unknown[] =
          table === schema.destinationHolds
            ? existing
              ? [columns?.at ? { at: now.toISOString().replace('Z', '123Z') } : { ...window }]
              : []
            : table === schema.outboundEvents
              ? [{ id: eventId, createdAt: at(-100_000) }]
              : hasReceipt
                ? [row]
                : [];
        const chain = {
          where: (condition: SQL) => {
            // Reads of skip decisions see this hold only once it is one.
            if (
              table === schema.destinationHolds &&
              window.choice !== 'skip' &&
              new PgDialect().sqlToQuery(condition).sql.includes('"choice" =')
            )
              result = [];
            return chain;
          },
          for: () => chain,
          limit: () => chain,
          orderBy: () => chain,
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query doubles are intentionally awaitable.
          then: (fn: (value: unknown[]) => unknown) => Promise.resolve(result).then(fn),
        };
        return chain;
      },
    }),
    execute: async () => ({
      rows: [{ count, oldestAt: at(-600_000).toISOString(), at: backlogAt?.toISOString() ?? null }],
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        if (table === schema.auditEvents) audits.push(values);
        if (table === schema.destinationHolds) {
          Object.assign(window, values);
          existing = true;
        }
        return {
          onConflictDoNothing: async () => undefined,
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query doubles are intentionally awaitable.
          then: (fn: () => unknown) => Promise.resolve().then(fn),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (value: Record<string, unknown>) => ({
        where: () => {
          if (failProgress && value.state === 'published') {
            failProgress = false;
            return Promise.reject(new Error('crash after acceptance'));
          }
          Object.assign(table === schema.destinationHolds ? window : row, value);
          return Promise.resolve();
        },
      }),
    }),
  };
  const run = (async (fn) =>
    fn({
      ...tx,
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).sql.includes('pg_try_advisory_xact_lock')
          ? { rows: [{ locked: true }] }
          : tx.execute(),
    } as never)) as TenantRunner;
  return {
    run,
    row,
    window,
    audits,
    tx,
    removeReceipt: () => {
      hasReceipt = false;
    },
    crashOnProgress: () => {
      failProgress = true;
    },
  };
}
function client() {
  const published = new Map<string, PublishInput>();
  const fake = {
    destination: vi.fn(async () => destination(false)),
    setDestinationFence: vi.fn(
      async (_workspace: string, _id: string, _at: string | null) => undefined,
    ),
    setDestinationEnabled: vi.fn(async (_ws: string, _id: string, enabled: boolean) =>
      destination(!enabled),
    ),
    attempts: vi.fn(async () => ({
      attempts: [] as { eventId: string; destinationId: string }[],
      nextCursor: undefined as string | undefined,
    })),
    publish: vi.fn(async (input: PublishInput) => {
      const duplicate = published.has(input.id);
      published.set(input.id, input);
      return { duplicate, destinationIds: [input.destinationId as string] };
    }),
  };
  return { fake, client: fake as unknown as EventsClient, published };
}
function event() {
  vi.mocked(getEvent).mockResolvedValue({
    id: eventId,
    topic: 'member.created',
    payload: { event_id: eventId, member_id: randomUUID() },
    occurredAt: at(-100_000),
    occurredAtIso: at(-100_000).toISOString(),
    createdAt: at(-100_000),
    createdAtIso: at(-100_000).toISOString(),
    publishedAt: now,
    redactedAt: null,
    attempts: 1,
    unpublishedAt: null,
    actorType: 'system',
    actorId: null,
    actorClient: null,
  });
}

describe('held filter fence ordering and recovery', () => {
  it('releases a partial checkout reservation without touching Outpost when the pool is busy', async () => {
    const state = store(),
      remote = client();
    const release = vi.fn();
    const reserve = vi.fn().mockReturnValueOnce(release).mockReturnValueOnce(null);
    const run: TenantRunner = (fn) =>
      state.run((tx) => fn(Object.assign(tx, { tryReserveCredentialRefresh: reserve })));
    await expect(
      setDestinationHeld(run, remote.client, ws, 'one', true, { type: 'system' }, 'skip'),
    ).rejects.toThrow('Destination changes are busy');
    expect(release).toHaveBeenCalledOnce();
    expect(remote.fake.destination).not.toHaveBeenCalled();
  });

  it.each(['skip', 'deliver'] as const)(
    '%s writes the filter before enabling and catching up',
    async (choice) => {
      event();
      const state = store(),
        remote = client();
      remote.fake.destination.mockResolvedValue(destination());
      await setDestinationHeld(
        state.run,
        remote.client,
        ws,
        'one',
        true,
        { type: 'system' },
        choice,
        () => now,
      );
      expect(remote.fake.setDestinationFence).toHaveBeenCalledWith(
        ws,
        'one',
        choice === 'deliver' ? null : now.toISOString().replace('Z', '123Z'),
        expect.any(Array),
      );
      expect(remote.fake.setDestinationFence.mock.invocationCallOrder[0]).toBeLessThan(
        remote.fake.setDestinationEnabled.mock.invocationCallOrder[0] as number,
      );
      remote.fake.destination.mockResolvedValue(destination(false));
      state.tx.execute = async () => ({ rows: [] });
      await processHeldPage(state.run, remote.client, ws, holdId, () => now);
      if (choice === 'deliver') {
        expect(remote.fake.publish).toHaveBeenCalledWith(
          expect.objectContaining({ createdAt: at(-100_000).toISOString() }),
        );
        expect(remote.fake.setDestinationEnabled.mock.invocationCallOrder[0]).toBeLessThan(
          remote.fake.publish.mock.invocationCallOrder[0] as number,
        );
      } else expect(remote.fake.publish).not.toHaveBeenCalled();
    },
  );

  it('leaves a failed filter update disabled and recovers the same fence', async () => {
    const state = store(),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination());
    remote.fake.setDestinationFence.mockRejectedValueOnce(new Error('filter unavailable'));
    await expect(
      setDestinationHeld(
        state.run,
        remote.client,
        ws,
        'one',
        true,
        { type: 'system' },
        'skip',
        () => now,
      ),
    ).rejects.toThrow('filter unavailable');
    expect(remote.fake.setDestinationEnabled).not.toHaveBeenCalled();
    expect(state.window.choice).toBe('skip');
    expect(state.window.enabledAt).toBeNull();
    const original = remote.fake.setDestinationFence.mock.calls[0];
    state.tx.execute = async () => ({ rows: [] });
    await processHeldPage(state.run, remote.client, ws, holdId, () => at(60_000));
    expect(remote.fake.setDestinationFence.mock.calls[1]).toEqual(original);
    expect(remote.fake.setDestinationEnabled).toHaveBeenCalledWith(ws, 'one', true);
  });

  it('keeps a window and delivers what it catches when nothing was held yet', async () => {
    const state = store(0, false),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination());
    await setDestinationHeld(
      state.run,
      remote.client,
      ws,
      'one',
      true,
      { type: 'system' },
      undefined,
      () => now,
    );
    // An event that commits after the count is still owed: never a silent skip.
    expect(state.window.choice).toBe('deliver');
    expect(remote.fake.setDestinationFence).toHaveBeenCalledWith(ws, 'one', null, []);
    expect(remote.fake.setDestinationEnabled).toHaveBeenCalledWith(ws, 'one', true);
    expect(state.audits.map((a) => (a as { action: string }).action)).toEqual([
      'destination.enabled',
    ]);
  });

  it('does not recover an earlier choice over a newer remote disable', async () => {
    const state = store(),
      remote = client();
    state.window.choice = 'deliver';
    remote.fake.destination.mockResolvedValue({
      ...destination(),
      disabledAt: at(-1).toISOString(),
    });
    await processHeldPage(state.run, remote.client, ws, holdId, () => now);
    expect(remote.fake.setDestinationFence).not.toHaveBeenCalled();
    expect(remote.fake.setDestinationEnabled).not.toHaveBeenCalled();
  });

  it('refuses individual retries of a skipped hold', async () => {
    const state = store(),
      remote = client();
    state.window.choice = 'skip';
    await expect(
      retryHeldDelivery(state.run, remote.client, ws, eventId, 'one', { type: 'system' }),
    ).rejects.toThrow('that decision is final');
    expect(remote.fake.publish).not.toHaveBeenCalled();
  });
});

async function saveWindow(disabled: DestinationView, backlogAt: Date | null, initiated = false) {
  const state = store(1, false, backlogAt),
    remote = client();
  remote.fake.destination.mockResolvedValue(
    initiated ? { ...disabled, disabledAt: null } : disabled,
  );
  remote.fake.setDestinationEnabled.mockResolvedValue(disabled);
  await setDestinationHeld(
    state.run,
    remote.client,
    ws,
    disabled.id,
    false,
    { type: 'system' },
    undefined,
    () => now,
  );
  return state.window;
}

describe('held destination delivery', () => {
  it('includes the pre-disable queue and backlog, bounds retention and creation time', () => {
    expect(heldSince(now, null, now)).toEqual(at(-1_800_000));
    expect(heldSince(now, at(-3_600_000), now)).toEqual(at(-3_600_000));
    expect(heldSince(now, at(-4 * HELD_MS), now)).toEqual(at(-HELD_MS));
    expect(heldSince(now, null, now, at(-60_000).toISOString())).toEqual(at(-60_000));
    expect(heldSince(at(-4 * HELD_MS), null, now)).toEqual(at(-HELD_MS));
    expect(heldTopics(['commonroom.activity'])).toEqual([
      'commonroom.activity',
      'activity.created',
    ]);
  });
  it.each([
    ['just before ten minutes', 10 * 60_000 - 1],
    ['exactly ten minutes', 10 * 60_000],
    ['just after ten minutes', 10 * 60_000 + 1],
    ['late sweep or provider clock behind', 2 * 3_600_000],
    ['worker down longer than retention', HELD_MS + 3_600_000],
    ['provider clock just ahead', -1],
    ['provider clock two hours ahead', -2 * 3_600_000],
  ])('retains the full local discovery window: %s', async (_label, age) => {
    const d = { ...destination(), disabledAt: at(-age).toISOString() };
    // Neither an empty current backlog nor recent pending rows describe events
    // accepted earlier by the provider and then dropped before any attempt.
    for (const backlog of [null, at(-3_600_000)]) {
      const saved = await saveWindow(d, backlog);
      expect(saved.disabledAt).toEqual(at(-age));
      expect(saved.since).toEqual(at(-HELD_MS));
    }
  });
  it('does not make discovery shorter after the pre-disable backlog has drained', async () => {
    const d = { ...destination(), disabledAt: now.toISOString() };
    const explicit = await saveWindow(d, at(-6 * 3_600_000), true);
    const discovered = await saveWindow(d, null);
    expect(explicit.since).toEqual(at(-6 * 3_600_000));
    expect(discovered.since).toEqual(at(-HELD_MS));
    expect(discovered.since.getTime()).toBeLessThanOrEqual(explicit.since.getTime());
    expect((await saveWindow(d, null, true)).since).toEqual(at(-30 * 60_000));
  });
  it('bounds discovery by destination creation and reuses the persisted window', async () => {
    const d = { ...destination(), createdAt: at(-30 * 60_000).toISOString() };
    expect((await saveWindow(d, null)).since).toEqual(at(-30 * 60_000));
    const state = store(),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination());
    const before = state.window.since;
    await setDestinationHeld(
      state.run,
      remote.client,
      ws,
      'one',
      false,
      { type: 'system' },
      undefined,
      () => at(20 * 60_000),
    );
    expect(state.window.since).toEqual(before);
  });
  it('decodes a raw string backlog when disabling and emits ISO oldestAt in the view', async () => {
    const state = store(4, false),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination(false));
    const view = await setDestinationHeld(
      state.run,
      remote.client,
      ws,
      'one',
      false,
      { type: 'system' },
      undefined,
      () => now,
    );
    expect(state.window.since).toEqual(at(-3_600_000));
    expect(state.window.disabledAt).toBeInstanceOf(Date);
    expect(view.held).toEqual({ count: 4, oldestAt: at(-600_000).toISOString(), keepHours: 72 });
  });
  it.each([null, '2026-12-01 14:15:16.123456+00'])(
    'decodes raw history timestamps and preserves precise pagination (firstSentAt %s)',
    async (firstSentAt) => {
      const timestamp = '2026-12-01 14:15:16.123456+00';
      const execute = vi.fn(async () => ({
        rows: Array.from({ length: 20 }, (_, i) => ({
          ...receipt(),
          id: `held-test-${i}`,
          state: 'published',
          createdAt: timestamp,
          firstSentAt,
          cursorAt: timestamp,
        })),
      }));
      const page = await heldAttempts({ execute } as never, { destinationId: 'one' });
      expect(page.attempts).toHaveLength(20);
      expect(page.attempts.every((a) => a.time === '2026-12-01T14:15:16.123Z')).toBe(true);
      expect(
        JSON.parse(Buffer.from(page.nextCursor?.slice(3) ?? '', 'base64url').toString()),
      ).toEqual({ at: timestamp, id: 'held-test-19' });
    },
  );
  it('resolves only after the late-commit window and all recorded work finish', async () => {
    const state = store(),
      remote = client();
    state.window.choice = 'skip';
    state.window.enabledAt = now;
    state.tx.execute = async () => ({ rows: [] });
    state.removeReceipt();
    await processHeldPage(state.run, remote.client, ws, holdId, () => now);
    expect(state.window.resolvedAt).toBeNull();
    await processHeldPage(state.run, remote.client, ws, holdId, () => at(HELD_MS + 1));
    expect(state.window.resolvedAt).toEqual(at(HELD_MS + 1));
  });
  it('does not recreate pruned receipts when manual recovery reopens a hold', async () => {
    const state = store(),
      remote = client();
    state.window.prunedCounts = { expired: 1000 };
    state.window.choice = 'skip';
    state.window.enabledAt = now;
    state.removeReceipt();
    const execute = vi.spyOn(state.tx, 'execute');
    await processHeldPage(state.run, remote.client, ws, holdId, () => now);
    expect(execute).not.toHaveBeenCalled();
  });
  it('never scans or recreates receipts for a resolved hold', async () => {
    const state = store(),
      remote = client();
    state.window.resolvedAt = now;
    const execute = vi.spyOn(state.tx, 'execute');
    expect(await processHeldPage(state.run, remote.client, ws, holdId, () => now)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(remote.fake.attempts).not.toHaveBeenCalled();
  });
  it('uses a different stable ID for each destination window and retains the native ID', () => {
    const id = heldDeliveryId(holdId, eventId, 'member.created');
    expect(id).not.toBe(eventId);
    expect(heldOriginalId(id)).toBe(eventId);
    expect(heldDeliveryId(randomUUID(), eventId, 'member.created')).not.toBe(id);
    expect(heldOriginalId(heldDeliveryId(holdId, eventId, 'commonroom.contact'))).toBe(
      `${eventId}.commonroom`,
    );
  });
  it('counts locally, requires an explicit choice with count and oldest age, and changes nothing on refusal', async () => {
    const state = store(12),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination());
    const view = await destinationWithHeld(state.run, destination(), now);
    expect(view.held).toEqual({ count: 12, oldestAt: at(-600_000).toISOString(), keepHours: 72 });
    await expect(
      setDestinationHeld(
        state.run,
        remote.client,
        ws,
        'one',
        true,
        { type: 'system' },
        undefined,
        () => now,
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining('12'),
      hint: expect.stringMatching(/deliver.*skip/),
    });
    expect(remote.fake.attempts).not.toHaveBeenCalled();
    expect(remote.fake.setDestinationEnabled).not.toHaveBeenCalled();
    expect(state.audits).toEqual([]);
  });
  it('skip enables and audits the upper bound without publishing', async () => {
    const state = store(7),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination());
    await setDestinationHeld(
      state.run,
      remote.client,
      ws,
      'one',
      true,
      { type: 'system' },
      'skip',
      () => now,
    );
    expect(state.window.choice).toBe('skip');
    expect(state.audits).toContainEqual(
      expect.objectContaining({
        action: 'destination.held_skipped',
        subjects: { destinationId: 'one', count: 7, holdId },
      }),
    );
    expect(remote.fake.publish).not.toHaveBeenCalled();
  });
  it('publishes only to this destination and never repeats a committed receipt after restart', async () => {
    event();
    const state = store(),
      remote = client();
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    expect(remote.fake.publish).toHaveBeenCalledTimes(1);
    expect(remote.published.get(state.row.id)).toMatchObject({
      destinationId: 'one',
      data: { event_id: eventId },
    });
    expect(state.row.state).toBe('published');
  });
  it('resumes a crash after acceptance using the same idempotency key', async () => {
    event();
    const state = store(),
      remote = client();
    state.crashOnProgress();
    await expect(
      deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now),
    ).rejects.toThrow('crash');
    expect(state.row.state).toBe('sending');
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    expect(remote.published.size).toBe(1);
    expect(state.row.state).toBe('published');
  });
  it('claims nothing when its job stopped while the chunk waited for the gate', async () => {
    event();
    const state = store(),
      remote = client();
    expect(
      await deliverHeldChunk(state.run, remote.client, ws, [state.row], () => now, undefined, {
        stopped: () => true,
      }),
    ).toBe(false);
    expect(state.row.state).toBe('held');
    expect(remote.fake.publish).not.toHaveBeenCalled();
    expect(
      await deliverHeldChunk(state.run, remote.client, ws, [state.row], () => now, undefined, {
        stopped: () => false,
      }),
    ).toBe(true);
    expect(state.row.state).toBe('published');
  });
  it.each(['cancel', 'supersede'] as const)(
    'withholds the payload after %s during transport setup',
    async (action) => {
      event();
      const state = store(),
        remote = client();
      const controller = new AbortController();
      state.window.choice = 'deliver';
      state.window.enabledAt = now;
      state.tx.execute = async () => ({ rows: [] });
      const originalId = state.window.id;
      const clientWithSetup: EventsClient = {
        ...remote.client,
        async publishCurrent(_workspace, read) {
          if (action === 'cancel') controller.abort();
          else Object.assign(state.window, { id: randomUUID(), choice: 'skip' });
          const input = await read();
          return input ? remote.fake.publish(input) : null;
        },
      };
      expect(
        await processHeldPage(state.run, clientWithSetup, ws, originalId, () => now, undefined, {
          signal: controller.signal,
        }),
      ).toBe(true);
      expect(remote.fake.publish).not.toHaveBeenCalled();
      expect(state.row.state).toBe('sending');
      expect(state.row.firstSentAt).toBeNull();
    },
  );

  it('reports a failed transport setup as the chunk error, never as an unhandled rejection', async () => {
    event();
    const state = store(),
      remote = client();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    // The payload read is real I/O: a macrotask gap before its transaction.
    const run = (async (fn) => {
      await new Promise((r) => setTimeout(r, 20));
      return state.run(fn);
    }) as TenantRunner;
    const failing = {
      ...remote.client,
      publishCurrent: async () => {
        throw new Error('ensure tenant failed');
      },
    } as EventsClient;
    try {
      await expect(deliverHeldReceipt(run, failing, ws, state.row, () => now)).rejects.toThrow(
        'ensure tenant failed',
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
  it('starts the send clock only for a send that reached its payload', async () => {
    event();
    const state = store(),
      remote = client();
    remote.fake.destination.mockResolvedValueOnce(destination(true));
    await expect(
      deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now),
    ).rejects.toThrow('off again');
    expect(state.row.state).toBe('sending');
    expect(state.row.firstSentAt).toBeNull();
    remote.fake.publish.mockRejectedValueOnce(new Error('outpost unavailable'));
    await expect(
      deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now),
    ).rejects.toThrow('outpost unavailable');
    expect(state.row.firstSentAt).toEqual(now);
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    expect(state.row.state).toBe('published');
  });
  it('records uncertainty after a long crash instead of resending outside the dedupe window', async () => {
    event();
    const state = store(),
      remote = client();
    state.row.state = 'sending';
    state.row.firstSentAt = at(-3_600_000);
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    expect(state.row.state).toBe('uncertain');
    expect(remote.fake.publish).not.toHaveBeenCalled();
  });
  it('expires old events and rechecks current redaction at dispatch', async () => {
    event();
    const old = await getEvent({} as never, eventId);
    if (!old) throw new Error('Missing test event');
    const state = store(),
      remote = client();
    vi.mocked(getEvent).mockResolvedValue({ ...old, createdAt: at(-HELD_MS - 1) });
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    expect(state.row.state).toBe('expired');
    expect(remote.fake.publish).not.toHaveBeenCalled();
    state.row.state = 'held';
    state.row.firstSentAt = null;
    vi.mocked(getEvent).mockResolvedValue({
      ...old,
      redactedAt: now,
      payload: { event_id: eventId, profile: { email: 'private@example.test' } },
    });
    await deliverHeldReceipt(state.run, remote.client, ws, state.row, () => now);
    expect(JSON.stringify([...remote.published.values()])).not.toContain('private@example.test');
  });
  it('checks only the page event IDs, tenant, destination and time window', async () => {
    const remote = client();
    remote.fake.attempts
      .mockResolvedValueOnce({
        attempts: [
          { eventId, destinationId: 'one' },
          { eventId: 'foreign', destinationId: 'other' },
        ],
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({ attempts: [], nextCursor: undefined });
    expect(await attemptedIds(remote.client, ws, 'one', [eventId], at(-900_000))).toEqual(
      new Set([eventId]),
    );
    expect(remote.fake.attempts).toHaveBeenCalledWith(
      ws,
      expect.objectContaining({
        eventIds: [eventId],
        destinationId: 'one',
        since: at(-900_000),
        pageLimit: 1000,
      }),
    );
  });
  it('excludes attempts made before disable and records cancelled candidates without sending', async () => {
    event();
    const state = store(),
      remote = client();
    state.tx.execute = async () => ({ rows: [] });
    remote.fake.attempts.mockResolvedValue({
      attempts: [{ eventId, destinationId: 'one' }],
      nextCursor: undefined,
    });
    await processHeldPage(state.run, remote.client, ws, holdId, () => now);
    expect(state.row.state).toBe('attempted');
    expect(remote.fake.publish).not.toHaveBeenCalled();
    state.row.state = 'held';
    remote.fake.attempts.mockResolvedValue({ attempts: [], nextCursor: undefined });
    await processHeldPage(state.run, remote.client, ws, holdId, () => now);
    expect(state.row.state).toBe('cancelled');
  });
  it('recovers the audit and skip decision if the request crashed after remote enable', async () => {
    event();
    const state = store(),
      remote = client();
    state.window.choice = 'skip';
    state.window.selectedCount = 1;
    state.tx.execute = async () => ({ rows: [] });
    await processHeldPage(state.run, remote.client, ws, holdId, () => now);
    expect(state.row.state).toBe('skipped');
    expect(state.audits).toContainEqual(
      expect.objectContaining({
        action: 'destination.held_skipped',
        subjects: { destinationId: 'one', holdId, count: 1, recovered: true },
      }),
    );
    expect(remote.fake.publish).not.toHaveBeenCalled();
  });
  it('rejects invalid choices and conflicting decisions', async () => {
    expect(EnableDestinationInput.safeParse({ id: 'one', held: 'guess' }).success).toBe(false);
    const state = store(),
      remote = client();
    remote.fake.destination.mockResolvedValue(destination());
    state.window.choice = 'skip';
    await expect(
      setDestinationHeld(
        state.run,
        remote.client,
        ws,
        'one',
        true,
        { type: 'system' },
        'deliver',
        () => now,
      ),
    ).rejects.toBeInstanceOf(DestinationConfigError);
    expect(remote.fake.setDestinationEnabled).not.toHaveBeenCalled();
  });
});
