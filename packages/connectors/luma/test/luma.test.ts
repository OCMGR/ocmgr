import { type ConnectorContext, ConnectorRateLimitError } from '@ocmgr/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createLumaConnector,
  LEGACY_CANCELLATION_KEYS,
  LumaClient,
  LumaConfig,
  LumaCursor,
  parseLumaWebhook,
} from '../src/index.js';
import { communityEvent, parseGuest } from '../src/parse.js';
import { calendarMetadata, eventRow, fakeLuma, guestRow } from './fake-luma.js';

const ctx = (trustEmails = false): ConnectorContext<LumaConfig> => ({
  connectionId: '00000000-0000-4000-8000-000000000001',
  ingestRunId: '00000000-0000-4000-8000-000000000002',
  config: LumaConfig.parse({ pageSize: 1, trustEmails }),
  credentials: { apiKey: 'fake-key' },
  now: () => '2026-09-30T12:00:00Z',
});
const sleep = async () => {};
it.each(['  ', '\t', '\u00a0'])(
  'falls back to component names for a blank display name %j',
  (user_name) => {
    const parsed = parseGuest(
      ctx(),
      communityEvent(eventRow('e')),
      guestRow('g', {
        user_name,
        user_first_name: ' June ',
        user_last_name: ' Hall ',
      }),
    );
    expect(parsed.fragments.find((f) => f.field === 'name')?.value).toBe('June Hall');
  },
);
it('allowlists every fragment and payload field; prefers the earliest check-in over a join', () => {
  const parsed = parseGuest(
    ctx(),
    communityEvent(eventRow('e')),
    guestRow('g', {
      joined_at: '2026-09-21T17:00:00Z',
      event_tickets: [
        { checked_in_at: '2026-09-21T19:00:00Z' },
        { checked_in_at: '2026-09-21T18:00:00Z' },
      ],
    }),
  );
  expect(parsed.fragments.map((f) => [f.field, f.value, f.verified])).toEqual([
    ['name', 'Person g', false],
    ['email', 'g@example.test', false],
  ]);
  expect(parsed.activities.map((a) => a.payload)).toEqual([
    { title: 'Event e', event_id: 'e', thread_ref: 'luma:event:e', status: 'approved' },
    {
      title: 'Event e',
      event_id: 'e',
      thread_ref: 'luma:event:e',
      status: 'approved',
      attendance_basis: 'checked_in',
    },
  ]);
  expect(parsed.activities[1]?.occurredAt).toBe('2026-09-21T18:00:00.000Z');
  expect(JSON.stringify(parsed)).not.toContain('PRIVATE');
  expect(
    parsed.fragments.every(
      (f) =>
        Object.keys(f).sort().join(',') ===
        'connectionId,externalId,field,ingestRunId,observedAt,source,value,verified',
    ),
  ).toBe(true);
});
it('uses the first ticket check-in even when two tickets share a millisecond', () => {
  const first = '2026-09-21T19:00:00.000101+01:00';
  const guest = guestRow('g', {
    event_tickets: [{ checked_in_at: '2026-09-21T18:00:00.000302Z' }, { checked_in_at: first }],
  });
  const parsed = parseGuest(ctx(), communityEvent(eventRow('e')), guest);
  expect(parsed.activities.find((a) => a.type === 'event_attended')?.occurredAt).toBe(
    '2026-09-21T18:00:00.000101Z',
  );
});
it("maps Luma's location_type to a venue as Luma defines it: unknown is online, missing is unknown", () => {
  // EventForManage.location_type: `unknown` is an online event whose meeting
  // link Luma does not recognise; `missing` has no location at all.
  const venue = (type: string) => {
    const e = communityEvent(eventRow('e', type));
    return [e.venue, e.platform];
  };
  expect(venue('offline')).toEqual(['in_person', 'offline']);
  expect(venue('zoom')).toEqual(['online', 'zoom']);
  expect(venue('unknown')).toEqual(['online', 'unknown']);
  expect(venue('missing')).toEqual(['unknown', 'missing']);
});
it('keeps reading when Luma adds a location type or a guest status, inventing no meaning for either', async () => {
  // A strict enum would make one new vendor value fail the page and every
  // 30-minute poll after it until a code change.
  const event = communityEvent(eventRow('e', 'teams'));
  expect([event.venue, event.platform]).toEqual(['unknown', 'teams']);
  const parsed = parseGuest(ctx(), event, guestRow('g', { approval_status: 'on_hold' }));
  expect(parsed.activities.map((a) => [a.type, a.payload.status])).toEqual([
    ['event_registered', 'on_hold'],
    ['event_attended', 'on_hold'],
  ]);
  const connector = createLumaConnector({
    fetch: async (input) =>
      calendarMetadata(new URL(String(input)), [eventRow('e', 'teams')]) ??
      Response.json(
        new URL(String(input)).pathname === '/v1/calendars/events/list'
          ? { entries: [eventRow('e', 'teams')], has_more: false }
          : { entries: [guestRow('g', { approval_status: 'on_hold' })], has_more: false },
      ),
    sleep,
  });
  let cursor: LumaCursor | null = null;
  const pages = [];
  do {
    const page = await connector.backfill(ctx(), cursor);
    pages.push(page);
    cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
  } while (cursor);
  expect(pages[0]?.events?.[0]).toMatchObject({ venue: 'unknown', platform: 'teams' });
  expect(pages.flatMap((p) => p.activities).map((a) => a.payload.status)).toContain('on_hold');
});
it('accepts a null or absent next_cursor on the last page, and refuses one while has_more is true', async () => {
  for (const last of [{ next_cursor: null }, {}]) {
    const connector = createLumaConnector({
      fetch: async () => Response.json({ entries: [eventRow('e')], has_more: false, ...last }),
      sleep,
    });
    const page = await connector.backfill({ ...ctx(), pieceStore: {} }, null);
    expect(page.events).toHaveLength(1);
  }
  const stuck = createLumaConnector({
    fetch: async () =>
      Response.json({ entries: [eventRow('e')], has_more: true, next_cursor: null }),
    sleep,
  });
  await expect(stuck.backfill(ctx(), null)).rejects.toThrow(/non-advancing/);
});
it('uses joined_link as a proxy, never invents a cancellation time, and ignores unregistered invites', () => {
  const event = communityEvent(eventRow('e', 'zoom'));
  const joined = parseGuest(
    ctx(),
    event,
    guestRow('g', {
      event_tickets: [],
      joined_at: '2026-09-21T18:01:00Z',
      approval_status: 'declined',
    }),
  );
  expect(joined.activities.map((a) => a.type)).toEqual(['event_registered', 'event_attended']);
  expect(joined.activities[1]?.payload.attendance_basis).toBe('joined_link');
  expect(
    parseGuest(
      ctx(),
      event,
      guestRow('g', { registered_at: null, event_tickets: [], approval_status: 'invited' }),
    ).activities,
  ).toEqual([]);
});
it('emits nothing at all, not even a name or an address, for a host invitation nobody answered', () => {
  // An invited guest with no registered_at has not registered. A host can type
  // any address, so the invitation alone must not make somebody a member of
  // the community with that address on file.
  for (const user_id of [null, 'usr-invitee'])
    expect(
      parseGuest(
        ctx(true),
        communityEvent(eventRow('e')),
        guestRow('g', {
          user_id,
          registered_at: null,
          invited_at: '2026-09-19T12:00:00Z',
          joined_at: null,
          event_tickets: [],
          approval_status: 'invited',
        }),
      ),
    ).toEqual({ fragments: [], activities: [] });
});
it('trusts only opted-in self-registered Luma accounts, including conservative guest fallback IDs', () => {
  for (const trust of [false, true])
    for (const invited of [null, '2026-09-19T00:00:00Z'])
      for (const user of [null, 'usr-1']) {
        const result = parseGuest(
          ctx(trust),
          communityEvent(eventRow('e')),
          guestRow('g', { invited_at: invited, user_id: user }),
        );
        expect(result.fragments.find((f) => f.field === 'email')?.verified).toBe(
          trust && invited === null && user !== null,
        );
        expect(result.fragments[0]?.externalId).toBe(user ?? 'guest:g');
      }
});
describe('documented HTTP contract', () => {
  let fake: Awaited<ReturnType<typeof fakeLuma>>;
  beforeAll(async () => {
    fake = await fakeLuma();
  });
  afterAll(async () => fake.close());
  it('walks three events and paged guests, persists only allowlisted cursors and per-event marks', async () => {
    const connector = createLumaConnector({ fetch: fake.fetch, sleep });
    const context = ctx();
    expect(await connector.verify(context)).toMatchObject({
      ok: true,
      details: { calendar: { id: 'cal-1', name: 'Community' }, eventsSeen: 1, trustEmails: false },
    });
    let cursor: LumaCursor | null = null;
    const activities = [];
    const events = [];
    do {
      const page = await connector.backfill(context, cursor);
      events.push(...(page.events ?? []));
      activities.push(...page.activities);
      context.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
      expect(JSON.stringify(cursor)).not.toContain('PRIVATE');
    } while (cursor);
    expect(events).toHaveLength(3);
    expect(new Set(activities.map((a) => a.externalId)).size).toBe(6);
    const marks = Object.keys(context.pieceStore?.['luma:watermarks'] as object);
    expect(marks.filter((k) => !k.endsWith(':complete'))).toHaveLength(3);
    expect(marks.filter((k) => k.endsWith(':complete')).sort()).toEqual([
      'evt-1:complete',
      'evt-2:complete',
      'evt-3:complete',
    ]);
    expect(fake.requests.some((u) => u.searchParams.get('sort_column') === 'checked_in_at')).toBe(
      true,
    );
    expect(
      fake.requests.find((u) => u.pathname.endsWith('events/list'))?.searchParams.get('before'),
    ).toBe('2026-12-29T12:00:00.000Z');
  });
  it('stops re-walking guest lists once an event has settled, instead of the whole calendar every poll', async () => {
    // Every poll lists the calendar (cheap: one page per 50 events). Guest lists
    // are re-read only while an event can still change: until fourteen days
    // after it ends, plus one complete pass after that. The fake's events end on
    // 2026-09-21, so they settle on 2026-10-05.
    const connector = createLumaConnector({ fetch: fake.fetch, sleep });
    const poll = async (now: string, store: Record<string, unknown>) => {
      const context = { ...ctx(), now: () => now, pieceStore: store };
      const before = fake.requests.length;
      let cursor: LumaCursor | null = null;
      do {
        const page = await connector.backfill(context, cursor);
        context.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
      } while (cursor);
      const made = fake.requests.slice(before);
      return {
        store: context.pieceStore,
        guestRequests: made.filter((u) => u.pathname === '/v1/events/guests/list').length,
        listRequests: made.filter((u) => u.pathname === '/v1/calendars/events/list').length,
      };
    };
    const live = await poll('2026-09-30T12:00:00Z', {});
    expect(live.guestRequests).toBeGreaterThanOrEqual(6);
    const stillLive = await poll('2026-10-01T12:00:00Z', live.store);
    expect(stillLive.guestRequests).toBeGreaterThanOrEqual(6);
    const lastPass = await poll('2026-10-20T12:00:00Z', stillLive.store);
    expect(lastPass.guestRequests).toBeGreaterThanOrEqual(6);
    const settled = await poll('2026-10-20T12:30:00Z', lastPass.store);
    expect(settled.guestRequests).toBe(0);
    expect(settled.listRequests).toBeGreaterThan(0);
    // A settled event that is moved later becomes live again.
    const moved = fake.events[1];
    if (!moved) throw new Error('fixture event missing');
    const original = { start_at: moved.start_at, end_at: moved.end_at };
    Object.assign(moved, { start_at: '2026-10-25T18:00:00Z', end_at: '2026-10-25T20:00:00Z' });
    try {
      expect((await poll('2026-10-20T13:00:00Z', settled.store)).guestRequests).toBeGreaterThan(0);
    } finally {
      Object.assign(moved, original);
    }
  });
});
it('honours Retry-After through deferred rate limits, with bounded errors and no echoed bodies', async () => {
  const fetcher = vi.fn(
    async () => new Response('credential echo', { status: 429, headers: { 'Retry-After': '7' } }),
  );
  await expect(
    new LumaClient('fake', { fetch: fetcher, sleep, deferRateLimits: true }).get(
      '/v1/users/get-self',
    ),
  ).rejects.toEqual(new ConnectorRateLimitError(7));
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(
    new LumaClient('fake', {
      fetch: async () => new Response('credential echo', { status: 403 }),
      sleep,
    }).get('/v1/users/get-self'),
  ).rejects.toThrow(/Luma Plus/);
});
it('refuses oversized bodies without retry and retries stalled bodies as network failures', async () => {
  const large = vi.fn(async () => new Response('x'.repeat(8 * 1024 * 1024 + 1)));
  await expect(
    new LumaClient('fake', { fetch: large, sleep }).get('/v1/users/get-self'),
  ).rejects.toMatchObject({ code: 'response_too_large' });
  expect(large).toHaveBeenCalledTimes(1);
  const stalled = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{'));
          },
        }),
      ),
  );
  await expect(
    new LumaClient('fake', { fetch: stalled, sleep, timeoutMs: 20, maxRetries: 1 }).get(
      '/v1/users/get-self',
    ),
  ).rejects.toMatchObject({ code: 'network' });
  expect(stalled).toHaveBeenCalledTimes(2);
});
it('fixes the origin even under hosted egress policy; config cannot point credentials at a private URL', async () => {
  vi.stubEnv('OCMGR_EGRESS_PRIVATE', 'deny');
  try {
    expect(() => LumaConfig.parse({ baseUrl: 'http://127.0.0.1' })).toThrow();
    const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
      expect(new URL(String(url)).origin).toBe('https://public-api.luma.com');
      return Response.json({ id: 'ok' });
    });
    await new LumaClient('fake', { fetch: fetcher, sleep }).get('/v1/users/get-self');
    await expect(
      new LumaClient('fake', { fetch: fetcher, sleep }).get('http://127.0.0.1'),
    ).rejects.toThrow('invalid_path');
  } finally {
    vi.unstubAllEnvs();
  }
});
it('keeps the piece store bounded over years of events, without re-walking settled guest lists', async () => {
  // Keeping every watermark and cancellation marker would grow the piece
  // store towards its 1 MB refusal. One event a week for seven years, polled
  // monthly for four of them.
  const events = Array.from({ length: 7 * 52 }, (_, i) =>
    eventRow(`evt-${i}`, i % 2 ? 'zoom' : 'offline'),
  ).map((row, i) => ({
    ...row,
    start_at: new Date(Date.parse('2020-01-06T18:00:00Z') + i * 7 * 86_400_000).toISOString(),
    end_at: new Date(Date.parse('2020-01-06T20:00:00Z') + i * 7 * 86_400_000).toISOString(),
  }));
  let guestRequests = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const metadata = calendarMetadata(url, events);
    if (metadata) return metadata;
    if (url.pathname === '/v1/events/guests/list') {
      guestRequests++;
      return Response.json({
        entries: [guestRow(`g-${url.searchParams.get('event_id')}`)],
        has_more: false,
      });
    }
    const after = Date.parse(url.searchParams.get('after') ?? '');
    const before = Date.parse(url.searchParams.get('before') ?? '');
    const rows = events
      .filter((e) => Date.parse(e.start_at) >= after && Date.parse(e.start_at) <= before)
      .reverse();
    const offset = Number(url.searchParams.get('pagination_cursor') ?? 0);
    const size = Number(url.searchParams.get('pagination_limit'));
    const more = offset + size < rows.length;
    return Response.json({
      entries: rows.slice(offset, offset + size),
      has_more: more,
      next_cursor: more ? String(offset + size) : null,
    });
  };
  const connector = createLumaConnector({ fetch: fetcher, sleep });
  // Cancellations arrive by webhook for a few events early on.
  let store: Record<string, unknown> = {};
  for (const i of [5, 60, 110]) {
    const hook = parseLumaWebhook(
      { ...ctx(), pieceStore: store },
      { type: 'event.canceled', data: events[i] },
    );
    store = hook.pieceStore ?? {};
  }
  let lastPollGuests = 0;
  let yearEarlier = 0;
  for (let month = 0; month < 48; month++) {
    const now = new Date(
      Date.parse('2022-01-01T00:00:00Z') + month * 30 * 86_400_000,
    ).toISOString();
    const context = {
      ...ctx(),
      config: LumaConfig.parse({ pageSize: 50 }),
      now: () => now,
      pieceStore: store,
    };
    const before = guestRequests;
    let cursor: LumaCursor | null = null;
    do {
      const page = await connector.backfill(context, cursor);
      context.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
    } while (cursor);
    store = context.pieceStore;
    lastPollGuests = guestRequests - before;
    if (month === 35) yearEarlier = Object.keys(store['luma:watermarks'] as object).length;
  }
  const marks = store['luma:watermarks'] as Record<string, string>;
  // About 117 events are listed (two years back, 90 days ahead); a settled
  // one keeps one mark, a live one three. Keeping all would mean ~950 marks.
  expect(Object.keys(marks).length).toBeLessThan(200);
  expect(JSON.stringify(store).length).toBeLessThan(10_000);
  // Bounded, not merely slower: a further year of events adds nothing.
  expect(Object.keys(marks).length).toBeLessThanOrEqual(yearEarlier + 5);
  // Nothing is kept for an event that started before the window.
  const windowStart = Date.parse('2023-11-08T00:00:00Z');
  for (const key of Object.keys(marks)) {
    const i = Number(key.split(':')[0]?.slice(4));
    expect(Date.parse(events[i]?.start_at ?? '')).toBeGreaterThan(windowStart - 30 * 86_400_000);
  }
  // Cancellations live in community_events: the webhooks
  // above leave nothing in the store, and no legacy key survives a poll.
  for (const key of LEGACY_CANCELLATION_KEYS) expect(store).not.toHaveProperty(key);
  // Pruning must not make settled events live again: a late poll walks only
  // the events that can still change (the last month's and the upcoming ones).
  expect(lastPollGuests).toBeLessThan(40);
});

/**
 * With `since` fixed years back, keeping a completion mark for every settled
 * event would grow the store towards its 1 MB refusal. Recording coverage
 * keeps the store bounded regardless of the calendar's history.
 */
it('keeps the piece store bounded over years of events with a fixed old since', async () => {
  // Three events a week from 2015, polled fortnightly through 2023-2026.
  const start = Date.parse('2015-01-05T18:00:00Z');
  const events = Array.from({ length: 12 * 52 * 3 }, (_, i) => ({
    ...eventRow(`evt-${i}`, i % 2 ? 'zoom' : 'offline'),
    start_at: new Date(start + i * (7 / 3) * 86_400_000).toISOString(),
    end_at: new Date(start + i * (7 / 3) * 86_400_000 + 7_200_000).toISOString(),
  }));
  let guestRequests = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const metadata = calendarMetadata(url, events);
    if (metadata) return metadata;
    if (url.pathname === '/v1/events/guests/list') {
      guestRequests++;
      return Response.json({
        entries: [guestRow(`g-${url.searchParams.get('event_id')}`)],
        has_more: false,
      });
    }
    const after = Date.parse(url.searchParams.get('after') ?? '');
    const before = Date.parse(url.searchParams.get('before') ?? '');
    const rows = events
      .filter((e) => Date.parse(e.start_at) >= after && Date.parse(e.start_at) <= before)
      .reverse();
    const offset = Number(url.searchParams.get('pagination_cursor') ?? 0);
    const size = Number(url.searchParams.get('pagination_limit'));
    const more = offset + size < rows.length;
    return Response.json({
      entries: rows.slice(offset, offset + size),
      has_more: more,
      next_cursor: more ? String(offset + size) : null,
    });
  };
  const connector = createLumaConnector({ fetch: fetcher, sleep });
  let store: Record<string, unknown> = {};
  for (const i of [5, 600, 1500])
    store =
      parseLumaWebhook({ ...ctx(), pieceStore: store }, { type: 'event.canceled', data: events[i] })
        .pieceStore ?? store;
  const sizes: number[] = [];
  let lastPollGuests = 0;
  for (let poll = 0; poll < 4 * 26; poll++) {
    const now = new Date(Date.parse('2023-01-02T00:00:00Z') + poll * 14 * 86_400_000).toISOString();
    const context = {
      ...ctx(),
      config: LumaConfig.parse({ pageSize: 100, since: '2015-01-01' }),
      now: () => now,
      pieceStore: store,
    };
    const before = guestRequests;
    let cursor: LumaCursor | null = null;
    do {
      const page = await connector.backfill(context, cursor);
      context.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
    } while (cursor);
    store = context.pieceStore;
    lastPollGuests = guestRequests - before;
    sizes.push(JSON.stringify(store).length);
  }
  console.log(
    'luma-store',
    Math.max(...sizes),
    sizes.at(-1),
    Object.keys(store['luma:watermarks'] as object).length,
    lastPollGuests,
  );
  const marks = store['luma:watermarks'] as Record<string, string>;
  // Marks only for events that can still change: about 3 a week for the 14-day
  // settle period and the 90 days ahead, three marks each at most.
  expect(Object.keys(marks).length).toBeLessThan(200);
  expect(Math.max(...sizes)).toBeLessThan(20_000);
  // Bounded, not merely slower: the last year adds nothing to the store.
  expect(Math.max(...sizes.slice(-26))).toBeLessThanOrEqual(Math.max(...sizes.slice(0, 26)) + 500);
  expect(store['luma:settled']).toMatchObject({ from: '2015-01-01T00:00:00.000Z' });
  // Nothing settled is re-walked: one late poll walks only what can change.
  expect(lastPollGuests).toBeLessThan(2 * 50);
  for (const key of LEGACY_CANCELLATION_KEYS) expect(store).not.toHaveProperty(key);
}, 120_000);

/**
 * Cancellation is per-event state in `community_events`, not in
 * the piece store. Luma's listing never says an event was cancelled, so what
 * the connector sends from a listing, or from any webhook but
 * `event.canceled`, is `scheduled` with `cancellationKnown: false`, which the
 * engine's upsert reads as "keep a stored cancellation"
 * (packages/engine/test/luma.test.ts proves the row stays cancelled).
 */
describe('cancellation is the stored row, not the piece store', () => {
  const old = { ...eventRow('evt-old'), start_at: '2016-03-02T18:00:00Z', end_at: null };
  const fresh = eventRow('evt-new');
  const asked: string[] = [];
  const connector = createLumaConnector({
    fetch: async (input) => {
      const url = new URL(String(input));
      const metadata = calendarMetadata(url, [fresh, old]);
      if (metadata) return metadata;
      if (url.pathname === '/v1/events/guests/list')
        return Response.json({ entries: [], has_more: false });
      asked.push(url.searchParams.get('after') ?? '');
      const after = Date.parse(url.searchParams.get('after') ?? '');
      return Response.json({
        entries: [fresh, old].filter((e) => Date.parse(e.start_at) >= after),
        has_more: false,
      });
    },
    sleep,
  });

  it('marks only event.canceled as cancelled, and every other snapshot as not known', () => {
    const cancelled = parseLumaWebhook(ctx(), { type: 'event.canceled', data: old });
    expect(cancelled.events?.[0]).toMatchObject({ status: 'cancelled' });
    expect(cancelled.events?.[0]?.cancellationKnown).toBeUndefined();
    // Nothing to remember in the store: the row is the memory.
    expect(cancelled.pieceStore).toBeUndefined();
    for (const type of ['event.updated', 'event.created'])
      expect(parseLumaWebhook(ctx(), { type, data: old }).events?.[0]).toMatchObject({
        status: 'scheduled',
        cancellationKnown: false,
      });
  });

  it('lists from since, however far back, and never claims an event is scheduled', async () => {
    asked.length = 0;
    const page = await connector.backfill(
      { ...ctx(), config: LumaConfig.parse({ pageSize: 50, since: '2015-01-01' }) },
      null,
    );
    expect(asked).toEqual(['2015-01-01T00:00:00.000Z']);
    expect(page.events?.map((e) => [e.externalId, e.status, e.cancellationKnown])).toEqual([
      ['evt-new', 'scheduled', false],
      ['evt-old', 'scheduled', false],
    ]);
  });

  it('drops the old map, archive and floor from a store that still holds them', async () => {
    const legacy = {
      'luma:watermarks': {},
      'luma:cancelled-events': { 'evt-new': fresh.start_at },
      'luma:cancelled-archive': [['evt-old', 16_862]],
      'luma:cancelled-floor': '2018-01-01T00:00:00.000Z',
      'other:key': 1,
    };
    asked.length = 0;
    const page = await connector.backfill(
      {
        ...ctx(),
        config: LumaConfig.parse({ pageSize: 50, since: '2015-01-01' }),
        pieceStore: legacy,
      },
      null,
    );
    // A legacy floor must not narrow the listing; it is discarded with the rest.
    expect(asked).toEqual(['2015-01-01T00:00:00.000Z']);
    expect(page.events?.find((e) => e.externalId === 'evt-old')).toBeDefined();
    for (const key of LEGACY_CANCELLATION_KEYS) expect(page.pieceStore).not.toHaveProperty(key);
    expect(page.pieceStore).toMatchObject({ 'other:key': 1 });
    const hook = parseLumaWebhook(
      { ...ctx(), pieceStore: legacy },
      { type: 'event.updated', data: old },
    );
    for (const key of LEGACY_CANCELLATION_KEYS) expect(hook.pieceStore).not.toHaveProperty(key);
    expect(hook.pieceStore).toMatchObject({ 'other:key': 1 });
    expect(hook.events?.[0]?.cancellationKnown).toBe(false);
  });
});

it('reads a null location_type as an unknown venue with no platform', () => {
  expect(communityEvent({ ...eventRow('e'), location_type: null })).toMatchObject({
    venue: 'unknown',
    platform: null,
  });
});

/**
 * An event created or moved across the page cursor during a walk can escape
 * its listing. Trusting that walk alone would permanently skip the event's
 * guests. Coverage is trusted only once the next walk lists the same settled
 * events; a mismatch drops it, and the walk after reads them.
 */
it('reads the guests of a settled event created mid-walk, which the walk never listed', async () => {
  const week = 7 * 86_400_000;
  const past = (i: number, id = `evt-${i}`) => ({
    ...eventRow(id),
    start_at: new Date(Date.parse('2026-08-25T18:00:00Z') - i * week).toISOString(),
    end_at: new Date(Date.parse('2026-08-25T20:00:00Z') - i * week).toISOString(),
  });
  const events = Array.from({ length: 6 }, (_, i) => past(i));
  // Created in the middle of the first walk, above its page cursor, already settled.
  const late = {
    ...past(0, 'evt-late'),
    start_at: '2026-09-01T18:00:00Z',
    end_at: '2026-09-01T20:00:00Z',
  };
  const guestsAsked: string[] = [];
  let listCalls = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const metadata = calendarMetadata(url, events);
    if (metadata) return metadata;
    if (url.pathname === '/v1/events/guests/list') {
      const id = url.searchParams.get('event_id') ?? '';
      guestsAsked.push(id);
      return Response.json({ entries: [guestRow(`g-${id}`)], has_more: false });
    }
    if (++listCalls === 2) events.push(late);
    const after = Date.parse(url.searchParams.get('after') ?? '');
    const before = Date.parse(url.searchParams.get('before') ?? '');
    const rows = events
      .filter((e) => Date.parse(e.start_at) >= after && Date.parse(e.start_at) <= before)
      .sort((a, b) => Date.parse(b.start_at) - Date.parse(a.start_at));
    // An offset cursor, as a listing that shifts under insertion behaves.
    const offset = Number(url.searchParams.get('pagination_cursor') ?? 0);
    const size = Number(url.searchParams.get('pagination_limit'));
    const more = offset + size < rows.length;
    return Response.json({
      entries: rows.slice(offset, offset + size),
      has_more: more,
      next_cursor: more ? String(offset + size) : null,
    });
  };
  const connector = createLumaConnector({ fetch: fetcher, sleep });
  let store: Record<string, unknown> = {};
  const poll = async (now: string) => {
    const before = guestsAsked.length;
    const context = {
      ...ctx(),
      config: LumaConfig.parse({ pageSize: 2 }),
      now: () => now,
      pieceStore: store,
    };
    let cursor: LumaCursor | null = null;
    const listed: string[] = [];
    do {
      const page = await connector.backfill(context, cursor);
      listed.push(...(page.events ?? []).map((e) => e.externalId));
      context.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
    } while (cursor);
    store = context.pieceStore;
    return { listed, guests: guestsAsked.slice(before) };
  };
  const first = await poll('2026-10-20T12:00:00Z');
  // The walk really did miss it: the shifted offset listed a neighbour twice.
  expect(first.listed).not.toContain('evt-late');
  for (let i = 1; i <= 4; i++) await poll(`2026-10-20T${12 + i}:00:00Z`);
  // Polling reads the late event's guests, and then settles down again.
  expect(guestsAsked).toContain('evt-late');
  const quiet = await poll('2026-10-20T18:00:00Z');
  expect(quiet.listed).toContain('evt-late');
  expect(quiet.guests).toEqual([]);
  expect(store['luma:settled']).toMatchObject({ through: expect.any(String) });
});
it('reads newly listed historical guests even after their date band became trusted', async () => {
  const events = [eventRow('evt-original')];
  const guestsAsked: string[] = [];
  const connector = createLumaConnector({
    sleep,
    fetch: async (input) => {
      const url = new URL(String(input));
      const metadata = calendarMetadata(url, events);
      if (metadata) return metadata;
      if (url.pathname === '/v1/events/guests/list') {
        const id = url.searchParams.get('event_id') ?? '';
        guestsAsked.push(id);
        return Response.json({ entries: [guestRow(`g-${id}`)], has_more: false });
      }
      return Response.json({ entries: events, has_more: false });
    },
  });
  const context: ConnectorContext<LumaConfig> = {
    ...ctx(),
    config: LumaConfig.parse({ since: '2026-01-01' }),
    now: () => '2026-10-20T12:00:00Z',
    pieceStore: {},
  };
  const poll = async () => {
    let cursor: LumaCursor | null = null;
    do {
      const page = await connector.backfill(context, cursor);
      context.pieceStore = page.pieceStore ?? context.pieceStore ?? {};
      cursor = page.nextCursor ? LumaCursor.parse(page.nextCursor) : null;
    } while (cursor);
  };
  await poll();
  await poll();
  expect(context.pieceStore?.['luma:settled']).toBeDefined();
  guestsAsked.length = 0;
  // A calendar can acquire a historical event after both agreement walks.
  events.push(eventRow('evt-late'));
  await poll();
  await poll();
  expect(guestsAsked).toContain('evt-late');
  // Once the changed listing agrees again, polling becomes quiet again.
  await poll();
  guestsAsked.length = 0;
  await poll();
  expect(guestsAsked).toEqual([]);
});
it('drops missing roster marks only after the whole listing and reads a returning event from the start', async () => {
  const events = ['first', 'last'];
  const connector = createLumaConnector({
    sleep,
    fetch: async (input) => {
      const url = new URL(String(input));
      const metadata = calendarMetadata(
        url,
        events.map((id) => eventRow(id)),
      );
      if (metadata) return metadata;
      if (url.pathname === '/v1/events/guests/list') {
        const id = url.searchParams.get('event_id');
        return Response.json({ entries: [guestRow(String(id))], has_more: false });
      }
      const offset = Number(url.searchParams.get('pagination_cursor') ?? 0);
      const more = offset + 1 < events.length;
      return Response.json({
        entries: events.slice(offset, offset + 1).map((id) => eventRow(id)),
        has_more: more,
        next_cursor: more ? String(offset + 1) : null,
      });
    },
  });
  const previous = '2026-09-29T12:00:00Z';
  const context: ConnectorContext<LumaConfig> = {
    ...ctx(),
    config: LumaConfig.parse({ since: '2015-01-01', pageSize: 1 }),
    pieceStore: {
      'luma:uses-pass-start': true,
      'luma:reads-attribution': true,
      'luma:watermarks': {
        'removed:complete': previous,
        'removed:registered_at': previous,
        'removed:checked_in_at': previous,
        'partial:registered_at': previous,
        'last:complete': previous,
      },
    },
  };
  const step = async (cursor: LumaCursor | null) => {
    const page = await connector.backfill(context, cursor);
    context.pieceStore = page.pieceStore ?? {};
    return page;
  };
  let page = await step(null);
  expect(context.pieceStore?.['luma:watermarks']).toHaveProperty('last:complete', previous);
  while (page.nextCursor) page = await step(page.nextCursor);
  const marks = context.pieceStore?.['luma:watermarks'] as Record<string, string>;
  expect(Object.keys(marks).some((k) => k.startsWith('removed:') || k.startsWith('partial:'))).toBe(
    false,
  );
  expect(marks['last:complete']).toBe(new Date(context.now()).toISOString());
  events.push('removed');
  let cursor: LumaCursor | null = null;
  const activities: string[] = [];
  do {
    const page = await step(cursor);
    activities.push(...page.activities.map((a) => a.externalId));
    cursor = page.nextCursor;
  } while (cursor);
  expect(activities).toContain('guest:removed:2026-09-20T12:00:00.000Z:registered');
});
it('rechecks the roster when an interrupted guest pass crosses settlement', async () => {
  // This event settles at 20:00. A check-in moves above the saved cursor
  // while the worker is stopped, thirty seconds before the cutoff.
  let now = '2026-10-05T19:59:00Z';
  const late = guestRow('late', { event_tickets: [] });
  const first = guestRow('first');
  const connector = createLumaConnector({
    sleep,
    fetch: async (input) => {
      const url = new URL(String(input));
      const metadata = calendarMetadata(url, [eventRow('event')]);
      if (metadata) return metadata;
      const guests = late.event_tickets.length ? [late, first] : [first, late];
      const roster = url.pathname.endsWith('/guests/list');
      const offset = Number(url.searchParams.get('pagination_cursor') ?? 0);
      return Response.json({
        entries: roster ? guests.slice(offset, offset + 1) : [eventRow('event')],
        has_more: roster && offset === 0,
        next_cursor: roster && offset === 0 ? '1' : null,
      });
    },
  });
  const context = { ...ctx(), now: () => now, pieceStore: {} as Record<string, unknown> };
  let cursor: LumaCursor | null = null;
  const seen = new Set<string>();
  async function step() {
    const page = await connector.backfill(context, cursor);
    context.pieceStore = page.pieceStore ?? {};
    cursor = page.nextCursor && LumaCursor.parse(page.nextCursor);
    for (const activity of page.activities) seen.add(activity.externalId);
    return cursor;
  }
  await step(); // listing
  await step(); // registration pages
  await step();
  expect(await step()).toMatchObject({ stream: 'checked_in_at', after: '1' });
  late.event_tickets.push({ id: 'ticket-late', checked_in_at: '2026-10-05T19:59:30Z', amount: 0 });
  now = '2026-10-05T20:01:00Z';
  expect(await step()).toBeNull();
  expect(seen.has('guest:late:attended')).toBe(false);
  do {
    await step();
  } while (cursor);
  expect(seen.has('guest:late:attended')).toBe(true);
  expect(await step()).toBeNull(); // subsequent poll skips the settled roster
});
it('finishes an old checkpoint and then rechecks rosters its coverage may have skipped', async () => {
  const band = { from: '2026-01-01T00:00:00.000Z', through: '2026-10-20T00:00:00.000Z' };
  const context = {
    ...ctx(),
    now: () => '2026-11-01T12:00:00Z',
    pieceStore: {
      'luma:settled': band,
      'luma:settled-pending': { ...band, digest: '1:123:rosters' },
      'luma:watermarks': { 'old:complete': band.through },
    } as Record<string, unknown>,
  };
  const connector = createLumaConnector({
    sleep,
    fetch: async (input) =>
      Response.json({
        entries: new URL(String(input)).pathname.endsWith('/events/list') ? [eventRow('old')] : [],
        has_more: false,
      }),
  });
  const resumed = await connector.backfill(context, LumaCursor.parse({ after: 'old-cursor' }));
  expect(resumed.nextCursor).toBeNull();
  context.pieceStore = resumed.pieceStore ?? {};
  const fresh = await connector.backfill(context, null);
  expect(fresh.nextCursor).toMatchObject({ stream: 'registered_at', previous: null });
});
it('recovers a settled event’s roster if its guest endpoint becomes available again', async () => {
  let available = false;
  let rosterReads = 0;
  const connector = createLumaConnector({
    sleep,
    fetch: async (input) => {
      const url = new URL(String(input));
      const metadata = calendarMetadata(url, [eventRow('evt-restored')]);
      if (metadata) return metadata;
      if (url.pathname === '/v1/calendars/events/list')
        return Response.json({ entries: [eventRow('evt-restored')], has_more: false });
      rosterReads++;
      return available
        ? Response.json({ entries: [guestRow('restored')], has_more: false })
        : Response.json({}, { status: 404 });
    },
  });
  const band = { from: '2026-01-01T00:00:00.000Z', through: '2026-11-01T11:00:00.000Z' };
  const context = {
    ...ctx(),
    now: () => '2026-11-01T12:00:00Z',
    pieceStore: {
      'luma:settled': band,
      'luma:settled-pending': { ...band, digest: '1:123' },
    } as Record<string, unknown>,
  };
  const poll = async () => {
    let cursor: LumaCursor | null = null;
    let activities = 0;
    do {
      const page = await connector.backfill(context, cursor);
      activities += page.activities.length;
      context.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor;
    } while (cursor);
    return activities;
  };
  expect(await poll()).toBe(0);
  expect(rosterReads).toBe(1);
  available = true;
  const recovered = (await poll()) + (await poll());
  expect(recovered).toBeGreaterThan(0);
  expect(await poll()).toBe(0);
});

it('skips the guest walk of an event deleted mid-walk instead of failing on it forever', async () => {
  // The guest walk spans runs, one page per call; an event deleted after its
  // events page answers 404 on every retry, which would block every later event.
  const made: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const metadata = calendarMetadata(url, [eventRow('evt-gone'), eventRow('evt-live')]);
    if (metadata) return metadata;
    if (url.pathname === '/v1/events/guests/list') {
      const id = url.searchParams.get('event_id') ?? '';
      made.push(`${id}:${url.searchParams.get('sort_column')}`);
      if (id === 'evt-gone') return Response.json({ message: 'not found' }, { status: 404 });
      return Response.json({ entries: [guestRow(`g-${id}`)], has_more: false });
    }
    return Response.json({
      entries: [eventRow('evt-gone'), eventRow('evt-live')],
      has_more: false,
      next_cursor: null,
    });
  };
  const connector = createLumaConnector({ fetch: fetcher, sleep });
  const context: ConnectorContext<LumaConfig> = {
    ...ctx(),
    config: LumaConfig.parse({ pageSize: 50 }),
  };
  const pages = [];
  let cursor: LumaCursor | null = null;
  do {
    const page = await connector.backfill(context, cursor);
    pages.push(page);
    context.pieceStore = page.pieceStore ?? {};
    cursor = page.nextCursor;
  } while (cursor);
  expect(made).toEqual([
    'evt-gone:registered_at',
    'evt-live:registered_at',
    'evt-live:checked_in_at',
  ]);
  expect(pages.flatMap((p) => p.warnings ?? []).join(' ')).toContain(
    'no longer serves event evt-gone',
  );
  expect(pages.flatMap((p) => p.activities).length).toBeGreaterThan(0);
});

it.each(['another calendar', 'view access', 'before since'])(
  'rechecks guest scope after a queued event moves to %s',
  async (change) => {
    const context = ctx();
    context.config.since = '2026-09-01';
    const event = eventRow('meeting');
    const urls: URL[] = [];
    const connector = createLumaConnector({
      sleep,
      fetch: async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        if (url.pathname.endsWith('/events/list'))
          return Response.json({ entries: [event], has_more: false });
        if (url.pathname.endsWith('/calendars/get'))
          return Response.json({ id: 'my-calendar', name: 'Community' });
        if (url.pathname.endsWith('/events/get'))
          return Response.json({
            ...event,
            calendar_id: change === 'another calendar' ? 'other' : 'my-calendar',
            access: change === 'view access' ? 'view' : 'manage',
            start_at: change === 'before since' ? '2026-08-01T00:00:00Z' : event.start_at,
          });
        throw new Error('Unexpected path');
      },
    });
    const events = await connector.backfill(context, null);
    const guests = await connector.backfill(context, events.nextCursor);
    expect(guests.fragments).toEqual([]);
    expect(guests.stats.skippedEvents).toBe(1);
    expect(urls.some((url) => url.pathname.endsWith('/guests/list'))).toBe(false);
  },
);

it('keeps both listing boundaries precise even when the provider rounds its filters', async () => {
  const context = ctx();
  context.config.since = '2026-09-21T19:00:00.06405700000+01:00';
  const entries = (
    [
      ['early', '2026-09-21T18:00:00.064056Z'],
      ['first', '2026-09-21T18:00:00.064057Z'],
      ['last', '2026-12-29T12:00:00Z'],
      ['late', '2026-12-29T12:00:00.000001Z'],
    ] as const
  ).map(([id, start]) => ({ ...eventRow(id), start_at: start, end_at: null }));
  const connector = createLumaConnector({
    sleep,
    fetch: async () => Response.json({ entries, has_more: false }),
  });
  const page = await connector.backfill(context, null);
  expect(page.events?.map((event) => event.externalId)).toEqual(['first', 'last']);
  expect(page.nextCursor?.cycleFrom).toBe('2026-09-21T18:00:00.064057Z');
});

it('does not count a guest pass just before settlement as the final one', async () => {
  const context = {
    ...ctx(),
    now: () => '2026-10-05T20:30:00Z',
    pieceStore: {
      'luma:uses-pass-start': true,
      'luma:reads-attribution': true,
      'luma:watermarks': { 'meeting:complete': '2026-10-05T20:00:00.000Z' },
    },
  };
  const event = { ...eventRow('meeting'), end_at: '2026-09-21T20:00:00.000001Z' };
  const connector = createLumaConnector({
    sleep,
    fetch: async () => Response.json({ entries: [event], has_more: false }),
  });
  const page = await connector.backfill(context, null);
  expect(page.nextCursor?.stream).toBe('registered_at');
});

it('reads where a registration came from: its UTMs and an ad network, never the click ID', () => {
  const event = communityEvent(eventRow('evt'));
  const from = (attribution_params: unknown) =>
    parseGuest(ctx(), event, guestRow('g', { attribution_params }));
  const { activities } = from({
    utm_source: ' LinkedIn ',
    utm_campaign: 'spring-launch',
    utm_content: 'ada@example.com',
    gclid: 'PRIVATE CLICK',
    fbclid: 'PRIVATE CLICK',
    // A template that copied the click ID into a UTM.
    utm_term: 'google-PRIVATE CLICK',
  });
  expect(activities.map((a) => [a.type, a.attribution])).toEqual([
    [
      'event_registered',
      {
        version: 1,
        utmSource: 'LinkedIn',
        utmCampaign: 'spring-launch',
        // An ad's own click ID wins over the one Meta puts on every link.
        adNetwork: 'google',
      },
    ],
    ['event_attended', undefined],
  ]);
  expect(JSON.stringify(activities)).not.toContain('PRIVATE');
  expect(from({ fbclid: 'x' }).activities[0]?.attribution).toEqual({
    version: 1,
    adNetwork: 'meta',
  });
  expect(
    from({
      gclid: 'Private/Click',
      GCLID: 'another-click',
      utm_source: 'google',
      utm_term: 'Private%2FClick',
      utm_campaign: 'spring-private/click',
    }).activities[0]?.attribution,
  ).toEqual({ version: 1, utmSource: 'google', adNetwork: 'google' });
  // Nothing captured, or a shape Luma does not document, never costs the guest.
  for (const odd of [null, undefined, {}, 'utm', [], { utm_source: 5, gclid: '' }])
    expect(from(odd).activities[0]).not.toHaveProperty('attribution');
});

it('re-reads settled guest lists once links are on, to fill in where registrations came from', async () => {
  const guestReads: string[] = [];
  const event = { ...eventRow('old'), start_at: '2026-01-10T18:00:00Z', end_at: null };
  const connector = createLumaConnector({
    sleep,
    fetch: async (input) => {
      const url = new URL(String(input));
      const metadata = calendarMetadata(url, [event]);
      if (metadata) return metadata;
      if (url.pathname === '/v1/events/guests/list') {
        guestReads.push(url.searchParams.get('sort_column') ?? '');
        return Response.json({
          entries: [guestRow('g', { attribution_params: { utm_source: 'linkedin' } })],
          has_more: false,
        });
      }
      return Response.json({ entries: [event], has_more: false });
    },
  });
  const context: ConnectorContext<LumaConfig> = {
    ...ctx(),
    pieceStore: {
      'luma:uses-pass-start': true,
      'luma:watermarks': { 'old:complete': '2026-09-01T12:00:00Z' },
    },
  };
  const sources = new Set<unknown>();
  const walk = async (afterPage?: (page: number) => unknown) => {
    let cursor: LumaCursor | null = null;
    let pages = 0;
    do {
      const page = await connector.backfill(context, cursor);
      pages += 1;
      afterPage?.(pages);
      for (const a of page.activities) sources.add(a.attribution?.utmSource);
      context.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor;
    } while (cursor);
  };
  // Ingest drops attribution while links are off, so the re-read waits for them.
  vi.stubEnv('OCMGR_LINKS', 'off');
  await walk();
  expect(guestReads).toEqual([]);
  vi.stubEnv('OCMGR_LINKS', 'on');
  await walk();
  expect(guestReads).toEqual(['registered_at', 'checked_in_at']);
  expect(sources).toContain('linkedin');
  await walk();
  expect(guestReads).toHaveLength(2);
  // Registrations read while links were off lost theirs, so they are read again.
  vi.stubEnv('OCMGR_LINKS', 'off');
  await walk();
  vi.stubEnv('OCMGR_LINKS', 'on');
  // Turned off part way: the walk ends, and the re-read is still owed.
  await walk((page) => page === 1 && vi.stubEnv('OCMGR_LINKS', 'off'));
  expect(guestReads).toHaveLength(4);
  vi.stubEnv('OCMGR_LINKS', 'on');
  await walk();
  expect(guestReads).toHaveLength(6);
  await walk();
  expect(guestReads).toHaveLength(6);
  vi.unstubAllEnvs();
});
