import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, runRecipe } from '../src/connector.js';
import { PieceHttpError } from '../src/runtime.js';
import { ZOOM_EVENTS_SCOPES, zoomEventsPage, zoomSetupForConfig } from '../src/zoom-events.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const event = {
  event_id: 'E1',
  name: 'Community conference',
  start_time: '2026-10-30T10:00:00Z',
  end_time: '2026-10-30T12:00:00Z',
  attendance_type: 'virtual',
};
const person = {
  tickets: [{ ticket_id: 'T1' }],
  register_date: '2026-10-29T10:00:00Z',
  email: 'Ada@example.com',
  first_name: 'Ada',
  last_name: 'Lovelace',
  event_join_link: 'SECRET-JOIN',
  custom_questions: [{ answer: 'SECRET-ANSWER' }],
};
const attendance = {
  ...person,
  event_attendance: 'attended',
  tickets: [{ ticket_id: 'T1', questions: ['SECRET-ANSWER'] }],
  session_attendance: [
    {
      session_id: 'S1',
      session_name: 'First session',
      session_attendance: 'attended',
      session_join_time: '2026-10-30T10:05:00Z',
      duration_spent_in_session: 30,
    },
    {
      session_id: 'S2',
      session_name: 'Recording only',
      session_attendance: 'absent',
      recording_view: true,
    },
  ],
};
const ctx = context({ enabled: true, product: 'events' });

async function walk() {
  const calls: { path: string; query: Record<string, unknown> }[] = [];
  const pages = [];
  let cursor: unknown = null;
  for (let i = 0; i < 20; i++) {
    const out = await zoomEventsPage(
      async (path, query) => {
        calls.push({ path, query });
        if (path === '/zoom_events/events')
          return { events: query.event_status_type === 'past' ? [event] : [], next_page_token: '' };
        if (path.endsWith('/ticket_registration'))
          return {
            registrations: [person],
            next_page_token: '',
          };
        return {
          attendees: [attendance, { ...attendance, tickets: [], email: 'missing@example.com' }],
          next_page_token: '',
        };
      },
      ctx,
      cursor,
    );
    pages.push(out.page);
    cursor = JSON.parse(JSON.stringify(out.cursor));
    expect(JSON.stringify(cursor)).not.toMatch(/SECRET|Ada|Lovelace|example.com|"T1"/);
    if (cursor === null) break;
  }
  expect(cursor).toBeNull();
  return {
    pages,
    calls,
    activities: pages.flatMap((p) => p.activities),
    fragments: pages.flatMap((p) => p.fragments),
  };
}

describe('Zoom Events', () => {
  it('keeps the first session title and exact arrival across offsets and fraction lengths', async () => {
    const prefix = 'x'.repeat(511);
    const start = '2026-10-30T10:00:00.123456Z';
    const session = (session_id: string, session_name: string, session_join_time: string) => ({
      session_id,
      session_name,
      session_join_time,
      session_attendance: 'attended',
    });
    const read = async (path: string, query: Record<string, unknown>) => {
      if (path === '/zoom_events/events')
        return {
          events: query.event_status_type === 'past' ? [{ ...event, start_time: start }] : [],
        };
      if (path.endsWith('/ticket_registration'))
        return {
          registrations: [
            {
              ...person,
              display_name: `${prefix}🎉`,
              register_date: '2026-10-29T10:00:00.000123Z',
            },
          ],
        };
      return {
        attendees: [
          {
            ...attendance,
            session_attendance: [
              session('S1', 'Later', '2026-10-30T10:05:00.100011Z'),
              session('S1', `${prefix}🪴`, '2026-10-30T11:05:00.10001+01:00'),
              session('S2', 'Earlier', '2026-10-30T10:05:00.100Z'),
            ],
          },
        ],
      };
    };
    const pages = [];
    let cursor: unknown = null;
    for (let i = 0; i < 10; i++) {
      const out = await zoomEventsPage(read, ctx, cursor);
      pages.push(out.page);
      cursor = out.cursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(pages.flatMap((p) => p.events ?? [])).toMatchObject([{ startsAt: start }]);
    expect(pages.flatMap((p) => p.fragments)[0]?.value).toBe(prefix);
    expect(pages.flatMap((p) => p.activities)).toMatchObject([
      { occurredAt: '2026-10-29T10:00:00.000123Z' },
      { type: 'event_attended', occurredAt: '2026-10-30T10:05:00.100Z' },
      { occurredAt: '2026-10-30T10:05:00.10001Z', payload: { title: prefix } },
      { payload: { title: 'Earlier' } },
    ]);
  });
  describe('a pagination token Zoom no longer accepts', () => {
    const later = { ...ctx, now: () => '2026-10-01T00:16:00.000Z' };
    const refuse = async () => {
      throw new PieceHttpError(400);
    };

    it('restarts the event listing, without doubling what it already listed', async () => {
      const first = await zoomEventsPage(
        async () => ({ events: [event], next_page_token: 'stale' }),
        ctx,
        null,
      );
      const restarted = await zoomEventsPage(refuse, later, first.cursor);
      expect(restarted.page.stats.pageTokenRestarts).toBe(1);
      expect(restarted.cursor).toMatchObject({ status: 0, next: null, listed: false, events: [] });
      const queries: Record<string, unknown>[] = [];
      const done = await zoomEventsPage(
        async (_path, query) => {
          queries.push(query);
          return { events: [event] };
        },
        later,
        JSON.parse(JSON.stringify(restarted.cursor)),
      );
      expect(queries[0]?.next_page_token).toBeUndefined();
      expect(done.cursor).toMatchObject({ listed: true, events: [{ event_id: 'E1' }] });
      expect((done.cursor as { events: unknown[] }).events).toHaveLength(1);
    });

    it('restarts a report and advances to the next stage', async () => {
      const listed = await zoomEventsPage(async () => ({ events: [event] }), ctx, null);
      const paged = await zoomEventsPage(
        async () => ({ registrations: [person], next_page_token: 'stale' }),
        ctx,
        listed.cursor,
      );
      expect(paged.cursor).toMatchObject({ stage: 'registrations', child: 'stale' });
      const restarted = await zoomEventsPage(refuse, later, paged.cursor);
      expect(restarted.cursor).toMatchObject({ stage: 'registrations', child: null });
      const done = await zoomEventsPage(
        async () => ({ registrations: [person] }),
        later,
        restarted.cursor,
      );
      expect(done.page.activities.map((a) => a.type)).toEqual(['event_registered']);
      expect(done.cursor).toMatchObject({ stage: 'attendance', child: null });
    });

    it('rethrows a refusal of a fresh token, or of a walk holding none', async () => {
      const first = await zoomEventsPage(
        async () => ({ events: [event], next_page_token: 'fresh' }),
        ctx,
        null,
      );
      await expect(zoomEventsPage(refuse, ctx, first.cursor)).rejects.toThrow('400');
      await expect(zoomEventsPage(refuse, later, null)).rejects.toThrow('400');
    });
  });

  describe('a report Zoom refuses or no longer has', () => {
    const second = { ...event, event_id: 'E2' };
    const refuse = (status: number) => async () => {
      throw new PieceHttpError(status);
    };
    const listed = async () => {
      let cursor: unknown = null;
      for (const status of ['upcoming', 'past']) {
        const out = await zoomEventsPage(
          async () => ({ events: status === 'past' ? [event, second] : [] }),
          ctx,
          cursor,
        );
        cursor = out.cursor;
      }
      return cursor;
    };

    it.each([
      [403, 'reportsRefused'],
      [404, 'reportsUnavailable'],
      [410, 'reportsUnavailable'],
    ])('skips a report answering %i and reads the one behind it', async (status, stat) => {
      const out = await zoomEventsPage(refuse(status), ctx, await listed());
      expect(out.page.stats[stat]).toBe(1);
      expect(out.page.activities).toEqual([]);
      expect(out.cursor).toMatchObject({
        stage: 'attendance',
        child: null,
        events: [{ event_id: 'E1' }, { event_id: 'E2' }],
      });
      const next = await zoomEventsPage(
        async () => ({ attendees: [attendance] }),
        ctx,
        JSON.parse(JSON.stringify(out.cursor)),
      );
      expect(next.page.activities.map((a) => a.type)).toContain('event_attended');
      expect(next.cursor).toMatchObject({ stage: 'registrations', events: [{ event_id: 'E2' }] });
    });

    it('leaves a refused attendance report and moves to the next event', async () => {
      const first = await zoomEventsPage(
        async () => ({ registrations: [person] }),
        ctx,
        await listed(),
      );
      const out = await zoomEventsPage(refuse(403), ctx, first.cursor);
      expect(out.cursor).toMatchObject({ stage: 'registrations', events: [{ event_id: 'E2' }] });
    });

    it('marks the cycle when every report of a kind was refused, but not when one was read', async () => {
      const finish = async (answer: (path: string) => Promise<unknown>) => {
        let cursor = await listed();
        let stats: Record<string, number> = {};
        for (let i = 0; i < 30 && cursor !== null; i++) {
          const out = await zoomEventsPage(
            async (path, query) =>
              path === '/zoom_events/events' ? { events: [], query } : answer(path),
            ctx,
            cursor,
          );
          stats = out.page.stats;
          cursor = out.cursor;
        }
        expect(cursor).toBeNull();
        return stats;
      };
      const denied = await finish(refuse(403));
      expect(denied.walkRefusedAll).toBe(1);
      // Registrations answer, attendance is refused: its own scope, its own verdict.
      expect(
        (
          await finish(async (path) => {
            if (path.endsWith('/event_attendance')) throw new PieceHttpError(403);
            return { registrations: [person] };
          })
        ).walkRefusedAll,
      ).toBe(1);
      // One event's reports refused, the other's read: that is one event.
      expect(
        (
          await finish(async (path) => {
            if (path.includes('/E1/')) throw new PieceHttpError(403);
            return { registrations: [person], attendees: [attendance] };
          })
        ).walkRefusedAll,
      ).toBeUndefined();
    });

    it('still fails on a refused listing and on anything but 403, 404 and 410', async () => {
      await expect(zoomEventsPage(refuse(403), ctx, null)).rejects.toThrow('403');
      await expect(zoomEventsPage(refuse(500), ctx, await listed())).rejects.toThrow('500');
    });
  });

  it('imports hosted event metadata, ticket identities and actual session joins with stable IDs', async () => {
    const first = await walk();
    expect(first.calls.filter((c) => c.path === '/zoom_events/events').map((c) => c.query)).toEqual(
      ['upcoming', 'past', 'cancelled'].map((status) => ({
        page_size: 300,
        role_type: 'host',
        event_status_type: status,
      })),
    );
    expect(first.pages.flatMap((p) => p.events ?? [])).toEqual([
      expect.objectContaining({
        externalId: 'events:E1',
        threadRef: 'zoom-events:event:E1',
        platform: 'zoom-events',
        url: null,
        status: 'scheduled',
      }),
    ]);
    expect(first.activities).toEqual([
      expect.objectContaining({
        type: 'event_registered',
        occurredAt: '2026-10-29T10:00:00.000Z',
        identityExternalId: 'events-ticket:E1:T1',
      }),
      expect.objectContaining({
        externalId: 'events-ticket:E1:T1:event_attended',
        type: 'event_attended',
        occurredAt: '2026-10-30T10:05:00.000Z',
        identityExternalId: 'events-ticket:E1:T1',
      }),
      expect.objectContaining({
        externalId: 'events-ticket:E1:T1:session:S1',
        type: 'session_attended',
        payload: expect.objectContaining({ session_id: 'S1', thread_ref: 'zoom-events:event:E1' }),
      }),
    ]);
    expect(
      first.fragments.every((f) => !f.verified && f.externalId === 'events-ticket:E1:T1'),
    ).toBe(true);
    expect(first.fragments.some((f) => f.field === 'email' && f.value === 'ada@example.com')).toBe(
      true,
    );
    expect(first.pages.map(stored).join('')).not.toMatch(
      /SECRET|duration_spent|custom_questions|recording_view/,
    );
    expect(first.activities.filter((a) => a.type === 'event_registered')).toHaveLength(1);
    expect((await walk()).activities.map((a) => a.externalId)).toEqual(
      first.activities.map((a) => a.externalId),
    );
  });

  it('pages parents and tickets, skips cancelled children, and never silently hides API failures', async () => {
    const requested: string[] = [];
    let cursor: unknown = null;
    for (let i = 0; i < 12; i++) {
      const out = await zoomEventsPage(
        async (path, query) => {
          requested.push(path);
          if (path === '/zoom_events/events')
            return {
              events:
                query.event_status_type === 'cancelled'
                  ? [event]
                  : query.event_status_type === 'upcoming' && !query.next_page_token
                    ? [event]
                    : [],
              next_page_token:
                query.event_status_type === 'upcoming' && !query.next_page_token ? 'parents2' : '',
            };
          if (path.endsWith('/ticket_registration'))
            return {
              registrations: [person],
              next_page_token: query.next_page_token ? '' : 'tickets2',
            };
          return { attendees: [] };
        },
        ctx,
        cursor,
      );
      cursor = out.cursor;
      if (out.page.events?.some((e) => e.status === 'cancelled')) expect(cursor).toBeNull();
      if (!cursor) break;
    }
    expect(requested.filter((p) => p.endsWith('/ticket_registration'))).toHaveLength(2);
    expect(requested.filter((p) => p.endsWith('/event_attendance'))).toHaveLength(1);
    await expect(
      zoomEventsPage(
        async () => {
          throw new Error('refused');
        },
        ctx,
        null,
      ),
    ).rejects.toThrow('refused');
  });

  it('rejects malformed paths, oversized pages and stuck pagination before checkpointing', async () => {
    await expect(
      zoomEventsPage(async () => ({ events: [{ ...event, event_id: '../escape' }] }), ctx, null),
    ).rejects.toThrow();
    await expect(
      zoomEventsPage(async () => ({ events: Array.from({ length: 301 }, () => event) }), ctx, null),
    ).rejects.toThrow('Invalid Zoom Events');
    const first = await zoomEventsPage(
      async () => ({ events: [], next_page_token: 'stuck' }),
      ctx,
      null,
    );
    await expect(
      zoomEventsPage(async () => ({ events: [], next_page_token: 'stuck' }), ctx, first.cursor),
    ).rejects.toThrow('did not advance');
    await expect(
      zoomEventsPage(async () => ({}), ctx, { ...(first.cursor as object), unknown: 'private' }),
    ).rejects.toThrow();
  });

  it('consumes parent tokens before slow child reports and stays below the piece-store byte limit', async () => {
    let minute = 0;
    let cursor: unknown = null;
    const calls: string[] = [];
    for (let n = 0; n < 50; n++) {
      const out = await zoomEventsPage(
        async (path, query) => {
          calls.push(path);
          if (path === '/zoom_events/events') {
            if (query.next_page_token) {
              if (minute >= 15) throw new Error('Expired parent token');
              return { events: [] };
            }
            return {
              events:
                query.event_status_type === 'past'
                  ? Array.from({ length: 10 }, (_, i) => ({ ...event, event_id: `E${i}` }))
                  : [],
              next_page_token: query.event_status_type === 'past' ? 'parent-page-2' : '',
            };
          }
          return path.endsWith('/ticket_registration') ? { registrations: [] } : { attendees: [] };
        },
        ctx,
        cursor,
      );
      cursor = out.cursor;
      minute++;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(calls.slice(0, 3)).toEqual(Array(3).fill('/zoom_events/events'));
    expect(minute).toBeGreaterThan(15);
    let large: unknown = null;
    const many = () => ({
      events: Array.from({ length: 300 }, (_, i) => ({
        ...event,
        event_id: `E${i}`,
        name: '界'.repeat(512),
      })),
      next_page_token: 'more',
    });
    large = (await zoomEventsPage(async () => many(), ctx, null)).cursor;
    await expect(
      zoomEventsPage(async () => ({ ...many(), next_page_token: 'more2' }), ctx, large),
    ).rejects.toThrow('512 KiB');
  });

  it('does not fabricate attendance times for lobby visitors, absentees or recordings', async () => {
    const state = {
      status: 1,
      next: null,
      listed: true,
      events: [event],
      stage: 'attendance',
      child: null,
    };
    const out = await zoomEventsPage(
      async () => ({
        attendees: [
          {
            ...attendance,
            session_attendance: [
              {
                session_id: 'S2',
                session_attendance: 'absent',
                session_join_time: '2026-10-30T10:00:00Z',
                recording_view: true,
              },
            ],
          },
        ],
      }),
      ctx,
      state,
    );
    expect(out.page.activities).toEqual([]);
    expect(out.page.stats.attendanceWithoutJoinTime).toBe(1);
  });

  it('refuses ambiguous ticket sets rather than changing an identity when tickets change', async () => {
    for (const tickets of [
      [{ ticket_id: 'T2' }, { ticket_id: 'T1' }],
      [{ ticket_id: 'T1' }, { ticket_id: 'T2' }],
    ]) {
      const out = await zoomEventsPage(
        async () => ({ attendees: [{ ...attendance, tickets }] }),
        ctx,
        {
          status: 1,
          next: null,
          listed: true,
          events: [event],
          stage: 'attendance',
          child: null,
        },
      );
      expect(out.page.activities).toEqual([]);
      expect(out.page.fragments).toEqual([]);
      expect(out.page.stats.ambiguousTickets).toBe(1);
    }
  });

  it('runs Events through connector checkpoints and fences a product switch', async () => {
    const runtime = fakeRuntime((path, query) => {
      if (path === '/zoom_events/events')
        return { status: 200, body: { events: query.event_status_type === 'past' ? [event] : [] } };
      if (path.endsWith('/ticket_registration'))
        return { status: 200, body: { registrations: [person] } };
      if (path.endsWith('/event_attendance'))
        return { status: 200, body: { attendees: [attendance] } };
      throw new Error(`Unexpected path ${path}`);
    });
    const connector = createPieceConnector(pieceMapping('zoom'), runtime);
    let cursor: Parameters<typeof connector.backfill>[1] = null;
    const activities = [];
    for (let i = 0; i < 20; i++) {
      const page = await connector.backfill(ctx, cursor);
      activities.push(...page.activities);
      cursor = page.nextCursor;
      if (cursor) {
        await expect(
          connector.backfill(context({ enabled: true, product: 'webinars' }), cursor),
        ).rejects.toThrow('settings/mapping changed');
      } else break;
    }
    expect(cursor).toBeNull();
    expect(activities.map((a) => a.type)).toEqual([
      'event_registered',
      'event_attended',
      'session_attended',
    ]);
    expect(runtime.asked.every((c) => c.url?.startsWith('/zoom_events/'))).toBe(true);
  });

  it('isolates Events requests and OAuth scopes from the default webinar product', async () => {
    const mapping = pieceMapping('zoom');
    expect(mapping.piece.setup.auth).toMatchObject({ kind: 'oauth2' });
    if (mapping.piece.setup.auth?.kind !== 'oauth2') throw new Error('Missing OAuth setup');
    expect(mapping.piece.setup.auth.scopes).not.toContain(ZOOM_EVENTS_SCOPES[0]);
    expect(zoomSetupForConfig(mapping.piece.setup, { product: 'events' }).auth).toMatchObject({
      scopes: ZOOM_EVENTS_SCOPES,
    });
    const runtime = fakeRuntime((url) => {
      if (url === '') return { status: 200, body: {} };
      expect(url).toBe('/zoom_events/events');
      return { status: 200, body: { events: [] } };
    });
    const connector = createPieceConnector(mapping, runtime);
    expect((await connector.verify(ctx)).ok).toBe(true);
    expect(runtime.asked.some((c) => c.url === '/users/me/webinars')).toBe(false);
    const recipe = mapping.piece.backfill.find((r) => r.walk === 'zoom-events');
    if (!recipe) throw new Error('Missing Events recipe');
    const before = runtime.asked.length;
    await runRecipe(mapping, recipe, context({ enabled: true }), null, runtime);
    expect(runtime.asked).toHaveLength(before);
  });
});
