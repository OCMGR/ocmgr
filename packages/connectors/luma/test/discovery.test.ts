import { type ConnectorContext, DiscoveryOptions } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLumaConnector, LumaConfig } from '../src/index.js';
import { guestRow } from './fake-luma.js';

const ctx: ConnectorContext<LumaConfig> = {
  connectionId: '00000000-0000-4000-8000-000000000001',
  ingestRunId: 'discover',
  config: LumaConfig.parse({ pageSize: 2 }),
  credentials: { apiKey: 'test-key' },
  now: () => '2026-11-01T12:00:00Z',
  pieceStore: { 'luma:watermarks': { 'evt-1:registered_at': '2026-09-20T12:00:00Z' } },
};
function fixture(options: { event?: Record<string, unknown>; page?: (url: URL) => unknown } = {}) {
  const calls: URL[] = [];
  const connector = createLumaConnector({
    fetch: async (input, init) => {
      expect(init?.method ?? 'GET').toBe('GET');
      const url = new URL(String(input));
      calls.push(url);
      if (url.pathname === '/v1/calendars/get')
        return Response.json({ id: 'cal-1', name: 'OCMGR', private_extra: 'PRIVATE' });
      if (url.pathname === '/v1/events/get')
        return Response.json({
          id: 'evt-1',
          calendar_id: 'cal-1',
          access: 'manage',
          ...options.event,
        });
      if (url.pathname === '/v1/events/guests/list')
        return Response.json(options.page?.(url) ?? { entries: [guestRow('g')], has_more: false });
      throw new Error(`Unexpected path ${url.pathname}`);
    },
    sleep: async () => {},
  });
  return { calls, connector };
}

describe('current Luma roster discovery', () => {
  it('pages a real-shaped two-guest response with a request-only limit and preserves source state', async () => {
    const before = {
      config: structuredClone(ctx.config),
      pieceStore: structuredClone(ctx.pieceStore),
    };
    const { connector, calls } = fixture({
      page: (url) => {
        expect(url.searchParams.get('pagination_limit')).toBe('1');
        const cursor = url.searchParams.get('pagination_cursor');
        expect([null, 'opaque+/=&cursor']).toContain(cursor);
        return cursor
          ? { entries: [guestRow('second')], has_more: false }
          : { entries: [guestRow('first')], has_more: true, next_cursor: 'opaque+/=&cursor' };
      },
    });
    const Result = z.object({
      roster: z.object({
        guests: z.array(z.object({ guestId: z.string() })),
        nextCursor: z.string().nullable(),
      }),
    });
    const first = Result.parse(await connector.discover(ctx, { resourceId: 'evt-1', pageSize: 1 }));
    const second = Result.parse(
      await connector.discover(ctx, {
        resourceId: 'evt-1',
        pageSize: 1,
        cursor: first.roster.nextCursor ?? undefined,
      }),
    );
    expect(first.roster.guests.map((guest) => guest.guestId)).toEqual(['first']);
    expect(second.roster.guests.map((guest) => guest.guestId)).toEqual(['second']);
    expect(second.roster.nextCursor).toBeNull();
    expect(calls.filter((url) => url.pathname === '/v1/events/guests/list')).toHaveLength(2);
    expect(ctx.config).toEqual(before.config);
    expect(ctx.pieceStore).toEqual(before.pieceStore);
  });

  it.each([0, 101, 1.5, NaN])(
    'refuses invalid requested size %s before provider access',
    async (pageSize) => {
      const { connector, calls } = fixture();
      await expect(connector.discover(ctx, { resourceId: 'evt-1', pageSize })).rejects.toThrow();
      expect(calls).toHaveLength(0);
    },
  );

  it('requires an event for a requested size and bounds an oversized provider response', async () => {
    const { connector, calls } = fixture({
      page: () => ({ entries: [guestRow('one'), guestRow('two')], has_more: false }),
    });
    await expect(connector.discover(ctx, { pageSize: 1 })).rejects.toThrow('resourceId');
    expect(calls).toHaveLength(0);
    await expect(connector.discover(ctx, { resourceId: 'evt-1', pageSize: 1 })).rejects.toThrow();
  });

  it('preserves calendar-only discovery and reads no guests without an event', async () => {
    const { connector, calls } = fixture();
    expect(await connector.discover(ctx)).toEqual({
      calendar: { id: 'cal-1', name: 'OCMGR' },
      streams: ['events', 'registrations', 'attendance'],
    });
    expect(calls.map((url) => url.pathname)).toEqual(['/v1/calendars/get']);
  });

  it('returns bounded cursor pages, omits private profile/payment data and unanswered invitations', async () => {
    const { connector, calls } = fixture({
      page: (url) =>
        url.searchParams.has('pagination_cursor')
          ? { entries: [guestRow('g2', { approval_status: 'future_status' })], has_more: false }
          : {
              entries: [
                guestRow('g1'),
                guestRow('invite', {
                  registered_at: null,
                  joined_at: null,
                  event_tickets: [],
                  approval_status: 'invited',
                }),
              ],
              has_more: true,
              next_cursor: 'opaque+/=&cursor',
            },
    });
    const first = await connector.discover(ctx, { resourceId: 'evt-1' });
    expect(first).toEqual({
      calendar: { id: 'cal-1', name: 'OCMGR' },
      roster: {
        eventId: 'evt-1',
        observedAt: ctx.now(),
        hasMore: true,
        nextCursor: 'opaque+/=&cursor',
        note: expect.stringContaining('not registration history'),
        guests: [
          {
            guestId: 'g1',
            userId: 'usr-g1',
            status: 'approved',
            registeredAt: '2026-09-20T12:00:00Z',
            checkedInAt: '2026-09-21T18:05:00Z',
            joinedAt: null,
          },
        ],
      },
    });
    const second = await connector.discover(ctx, {
      resourceId: 'evt-1',
      cursor: 'opaque+/=&cursor',
    });
    expect(second).toMatchObject({
      roster: {
        hasMore: false,
        nextCursor: null,
        guests: [{ guestId: 'g2', status: 'future_status' }],
      },
    });
    for (const url of calls.filter((url) => url.pathname.endsWith('/guests/list'))) {
      expect(url.searchParams.get('event_id')).toBe('evt-1');
      expect(url.searchParams.get('pagination_limit')).toBe('2');
      expect(url.searchParams.has('approval_status')).toBe(false);
    }
    expect(calls.at(-1)?.searchParams.get('pagination_cursor')).toBe('opaque+/=&cursor');
    expect(JSON.stringify([first, second])).not.toMatch(
      /PRIVATE|example.test|amount|registration_answers|Person g/,
    );
  });

  it.each([50, 100])(
    'reads all 101 guests through opaque cursor pages of %i without accumulating state',
    async (pageSize) => {
      const guests = Array.from({ length: 101 }, (_, i) => guestRow(`page-${i}`));
      const cursors = new Map<string, number>([
        ['opaque+/=50', 50],
        ['opaque+/=100', 100],
      ]);
      const page = (url: URL) => {
        const cursor = url.searchParams.get('pagination_cursor');
        const start = cursor === null ? 0 : cursors.get(cursor);
        if (start === undefined) throw new Error('Unexpected cursor');
        const end = start + pageSize;
        return {
          entries: guests.slice(start, end),
          has_more: end < guests.length,
          next_cursor: end < guests.length ? `opaque+/=${end}` : null,
        };
      };
      const context = {
        ...ctx,
        config: LumaConfig.parse({ pageSize }),
        pieceStore: structuredClone(ctx.pieceStore ?? {}),
      };
      const before = structuredClone(context.pieceStore);
      const ids: string[] = [];
      const counts: number[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
        // Discovery must resume using only the caller's opaque cursor, including
        // after recreating the connector between requests.
        const { connector } = fixture({ page });
        const result = await connector.discover(context, {
          resourceId: 'evt-1',
          ...(cursor ? { cursor } : {}),
        });
        const roster = z
          .object({
            guests: z.array(z.object({ guestId: z.string() })),
            hasMore: z.boolean(),
            nextCursor: z.string().nullable(),
          })
          .parse(z.object({ roster: z.unknown() }).parse(result).roster);
        counts.push(roster.guests.length);
        ids.push(...roster.guests.map((g) => g.guestId));
        expect(roster.hasMore).toBe(roster.nextCursor !== null);
        expect(JSON.stringify(result)).not.toMatch(/PRIVATE|example.test|Person page/);
        cursor = roster.nextCursor ?? undefined;
        if (!cursor) break;
      }
      expect(cursor).toBeUndefined();
      expect(counts).toEqual(pageSize === 50 ? [50, 50, 1] : [100, 1]);
      expect(ids).toEqual(guests.map((guest) => guest.id));
      expect(new Set(ids).size).toBe(101);
      expect(context.pieceStore).toEqual(before);
    },
  );

  it.each([{ id: 'other-event' }, { calendar_id: 'other-calendar' }, { access: 'view' }])(
    'refuses guest reads outside the exact managed calendar/event: %j',
    async (event) => {
      const { connector, calls } = fixture({ event });
      await expect(connector.discover(ctx, { resourceId: 'evt-1' })).rejects.toThrow(/not managed/);
      expect(calls).toHaveLength(2);
    },
  );

  it('reads changed status with an unchanged registration time without altering history or checkpoints', async () => {
    let status = 'declined';
    const { connector } = fixture({
      page: () => ({ entries: [guestRow('g', { approval_status: status })], has_more: false }),
    });
    const before = structuredClone(ctx.pieceStore);
    const cancelled = await connector.discover(ctx, { resourceId: 'evt-1' });
    status = 'approved';
    const resumed = await connector.discover(ctx, { resourceId: 'evt-1' });
    const repeat = await connector.discover(ctx, { resourceId: 'evt-1' });
    expect(cancelled).toMatchObject({
      roster: { guests: [{ status: 'declined', registeredAt: '2026-09-20T12:00:00Z' }] },
    });
    expect(resumed).toMatchObject({
      roster: { guests: [{ status: 'approved', registeredAt: '2026-09-20T12:00:00Z' }] },
    });
    expect(repeat).toEqual(resumed);
    expect(ctx.pieceStore).toEqual(before);
    expect(resumed).not.toHaveProperty('activities');
    expect(resumed).not.toHaveProperty('fragments');
  });

  it('keeps check-in separate from join-link attendance and preserves missing user IDs', async () => {
    const { connector } = fixture({
      page: () => ({
        entries: [
          guestRow('g', {
            user_id: null,
            registered_at: null,
            event_tickets: [],
            joined_at: '2026-09-21T19:00:00Z',
          }),
        ],
        has_more: false,
      }),
    });
    expect(await connector.discover(ctx, { resourceId: 'evt-1' })).toMatchObject({
      roster: {
        guests: [
          { userId: null, registeredAt: null, checkedInAt: null, joinedAt: '2026-09-21T19:00:00Z' },
        ],
      },
    });
  });

  it('reflects a removed check-in without claiming that historical attendance was erased', async () => {
    let checkedIn: string | null = '2026-09-21T18:05:00Z';
    const { connector } = fixture({
      page: () => ({
        entries: [guestRow('g', { event_tickets: [{ checked_in_at: checkedIn }] })],
        has_more: false,
      }),
    });
    expect(await connector.discover(ctx, { resourceId: 'evt-1' })).toMatchObject({
      roster: { guests: [{ checkedInAt: '2026-09-21T18:05:00Z' }] },
    });
    checkedIn = null;
    const current = await connector.discover(ctx, { resourceId: 'evt-1' });
    expect(current).toMatchObject({ roster: { guests: [{ checkedInAt: null, joinedAt: null }] } });
    expect(current).not.toHaveProperty('activities');
  });

  it.each([null, '', 'same'])('refuses non-advancing cursors (%s)', async (next_cursor) => {
    const { connector } = fixture({ page: () => ({ entries: [], has_more: true, next_cursor }) });
    await expect(connector.discover(ctx, { resourceId: 'evt-1', cursor: 'same' })).rejects.toThrow(
      /non-advancing/,
    );
  });

  it('refuses oversized pages and cursors, and invalid pagination before network access', async () => {
    const { connector } = fixture({
      page: () => ({ entries: [guestRow('a'), guestRow('b'), guestRow('c')], has_more: false }),
    });
    await expect(connector.discover(ctx, { resourceId: 'evt-1' })).rejects.toThrow();
    expect(DiscoveryOptions.safeParse({ cursor: 'x'.repeat(2049) }).success).toBe(false);
    const empty = fixture();
    await expect(empty.connector.discover(ctx, { cursor: 'cursor' })).rejects.toThrow(/resourceId/);
    await expect(empty.connector.discover(ctx, { resourceId: 'evt-1', page: 2 })).rejects.toThrow(
      /cursor pagination/,
    );
    expect(empty.calls).toHaveLength(0);
  });

  it('propagates a provider failure rather than returning a stale or empty successful roster', async () => {
    const connector = createLumaConnector({
      fetch: async () => new Response('{}', { status: 403 }),
      sleep: async () => {},
    });
    await expect(connector.discover(ctx, { resourceId: 'evt-1' })).rejects.toThrow(/403/);
  });
});
