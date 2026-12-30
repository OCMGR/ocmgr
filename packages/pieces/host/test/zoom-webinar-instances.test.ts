import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, runRecipe } from '../src/connector.js';
import { PieceHttpError } from '../src/runtime.js';
import { ZOOM_EVENTS_SCOPES, zoomSetupForConfig } from '../src/zoom-events.js';
import {
  requireWebinarInstanceScope,
  webinarUuidPath,
  ZOOM_PAST_INSTANCES_SCOPE,
  zoomWebinarInstancesPage,
} from '../src/zoom-webinar-instances.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const id = '81361692886';
const webinar = {
  id: Number(id),
  type: 9,
  topic: 'Recurring community call',
  start_time: '2026-10-20T10:00:00Z',
};
const instances = [
  { uuid: '/older//==', occurrence_id: '123456', start_time: '2026-10-19T10:00:00Z' },
  { uuid: 'new+instance/==', start_time: '2026-10-20T10:00:00Z' },
];
const person = {
  id: 'zoom-ada',
  registrant_id: 'reg-ada',
  name: 'Ada Lovelace',
  user_email: 'Ada@example.com',
  join_time: '2026-10-19T10:01:00Z',
  duration: 99,
  join_url: 'SECRET-JOIN',
  ip_address: 'SECRET-IP',
};
const ctx = context({ enabled: true, webinar_attendance: 'all-occurrences' });
const recipe = pieceMapping('zoom').piece.backfill.find((r) => r.walk === 'zoom-webinar-instances');
if (!recipe) throw new Error('Missing historical recipe');

async function walk() {
  const calls: string[] = [],
    pages = [];
  let cursor: unknown = null;
  for (let i = 0; i < 30; i++) {
    const before = calls.length;
    const out = await zoomWebinarInstancesPage(
      async (path, query) => {
        calls.push(path);
        if (path === '/users/me/webinars')
          return {
            webinars: query.next_page_token
              ? [webinar, { ...webinar, id: 89965359174, type: 5 }]
              : [webinar],
            next_page_token: query.next_page_token ? '' : 'parent-two',
          };
        if (path.endsWith('/instances')) return { webinars: [...instances].reverse() };
        if (path.endsWith('/participants'))
          return {
            participants: query.next_page_token
              ? [
                  { ...person, join_time: '2026-10-20T10:10:00Z' },
                  { ...person, id: 'zoom-grace', registrant_id: '', name: 'Grace', user_email: '' },
                ]
              : [person, person, { name: 'Anonymous', join_time: person.join_time }],
            next_page_token: query.next_page_token ? '' : 'child-two',
          };
        throw new Error('Unexpected path');
      },
      ctx,
      cursor,
    );
    expect(calls.length - before).toBeLessThanOrEqual(1);
    pages.push(out.page);
    cursor = JSON.parse(JSON.stringify(out.cursor));
    expect(JSON.stringify(cursor)).not.toMatch(/Ada|Grace|example.com|SECRET|duration|ip_address/);
    if (!cursor) break;
  }
  expect(cursor).toBeNull();
  return {
    calls,
    pages,
    activities: pages.flatMap((p) => p.activities),
    fragments: pages.flatMap((p) => p.fragments),
  };
}

describe('optional recurring webinar history', () => {
  it('orders close occurrences and selects the earliest join on a participant page', async () => {
    const prefix = 'x'.repeat(511);
    const start = '2026-10-19T10:00:00.123456Z';
    const read = async (path: string) => {
      if (path === '/users/me/webinars') return { webinars: [webinar] };
      if (path.endsWith('/instances'))
        return {
          webinars: [
            { uuid: 'later', start_time: '2026-10-19T10:00:00.123457Z' },
            { uuid: 'first', start_time: start },
          ],
        };
      expect(path).toBe('/past_webinars/first/participants');
      return {
        participants: [
          { ...person, join_time: '2026-10-19T10:01:00.120002Z' },
          { ...person, id: '', join_time: '2026-10-19T11:01:00.120001+01:00', name: `${prefix}𠮷` },
        ],
      };
    };
    const listed = await zoomWebinarInstancesPage(read, ctx, null);
    const ordered = await zoomWebinarInstancesPage(read, ctx, listed.cursor);
    const { page } = await zoomWebinarInstancesPage(read, ctx, ordered.cursor);
    const occurredAt = '2026-10-19T10:01:00.120001Z';
    expect(page.activities).toMatchObject([
      { type: 'event_attended', occurredAt },
      {
        type: 'session_attended',
        occurredAt,
        payload: { session_id: 'first', session_starts_at: start },
      },
    ]);
    expect(page.fragments.find((f) => f.field === 'name')?.value).toBe(prefix);
  });
  it('accepts an undefined initial checkpoint', async () => {
    expect(
      (await zoomWebinarInstancesPage(async () => ({ webinars: [] }), ctx, undefined)).cursor,
    ).toBeNull();
  });

  it('keeps no-fixed-time instances when Zoom omits an occurrence ID', async () => {
    const listed = await zoomWebinarInstancesPage(
      async () => ({ webinars: [{ ...webinar, type: 6 }] }),
      ctx,
      null,
    );
    for (const occurrence_id of [undefined, null, '']) {
      const found = await zoomWebinarInstancesPage(
        async () => ({ webinars: [{ ...instances[0], occurrence_id }] }),
        ctx,
        listed.cursor,
      );
      const report = await zoomWebinarInstancesPage(
        async () => ({ participants: [person] }),
        ctx,
        found.cursor,
      );
      expect(
        report.page.activities.find((a) => a.type === 'session_attended')?.payload,
      ).not.toHaveProperty('occurrence_id');
    }
  });

  it('chooses the earliest valid join on the page and skips the attendee on subsequent pages', async () => {
    const listed = await zoomWebinarInstancesPage(async () => ({ webinars: [webinar] }), ctx, null);
    const found = await zoomWebinarInstancesPage(
      async () => ({ webinars: [instances[0]] }),
      ctx,
      listed.cursor,
    );
    const report = await zoomWebinarInstancesPage(
      async () => ({
        participants: [
          { ...person, join_time: 'invalid' },
          { ...person, join_time: '2026-10-19T10:10:00Z' },
          person,
        ],
        next_page_token: 'second',
      }),
      ctx,
      found.cursor,
    );
    expect(report.page.activities.filter((a) => a.type === 'session_attended')).toHaveLength(1);
    expect(report.page.activities.map((a) => a.occurredAt)).toEqual([
      '2026-10-19T10:01:00.000Z',
      '2026-10-19T10:01:00.000Z',
    ]);
    const next = await zoomWebinarInstancesPage(
      async () => ({ participants: [{ ...person, join_time: '2026-10-19T10:00:30Z' }] }),
      ctx,
      report.cursor,
    );
    expect(next.page.activities).toEqual([]);
    expect(next.page.fragments).toEqual([]);
  });

  it('preserves all legacy activities, event IDs and identities when history is enabled', async () => {
    async function collect(all: boolean) {
      const runtime = fakeRuntime((path) => {
        if (path === '/users/me/webinars') return { status: 200, body: { webinars: [webinar] } };
        if (path.endsWith('/instances')) return { status: 200, body: { webinars: instances } };
        if (path.endsWith('/registrants'))
          return {
            status: 200,
            body: {
              registrants: [
                {
                  id: 'reg-ada',
                  email: person.user_email,
                  first_name: 'Ada',
                  create_time: person.join_time,
                },
              ],
            },
          };
        return { status: 200, body: { participants: [person] } };
      });
      const connector = createPieceConnector(pieceMapping('zoom'), runtime);
      let cursor: Parameters<typeof connector.backfill>[1] = null;
      const pages = [];
      for (let i = 0; i < 30; i++) {
        const page = await connector.backfill(all ? ctx : context({ enabled: true }), cursor);
        pages.push(page);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      expect(cursor).toBeNull();
      return {
        activities: pages.flatMap((p) => p.activities),
        events: pages.flatMap((p) => p.events ?? []),
        ids: [...new Set(pages.flatMap((p) => p.fragments.map((f) => f.externalId)))].sort(),
      };
    }
    const before = await collect(false),
      after = await collect(true);
    const legacy = [
      ...new Map(
        after.activities.filter((a) => a.type !== 'session_attended').map((a) => [a.externalId, a]),
      ).values(),
    ];
    expect(legacy).toEqual(before.activities);
    expect(after.activities.filter((a) => a.type === 'session_attended')).toHaveLength(2);
    expect(after.events).toEqual(before.events);
    expect(after.ids).toEqual(before.ids);
  });
  it('walks older UUIDs, paginates parents before children, and deduplicates rejoins across pages per instance', async () => {
    const out = await walk();
    expect(out.calls.slice(0, 3)).toEqual([
      '/users/me/webinars',
      '/users/me/webinars',
      `/past_webinars/${id}/instances`,
    ]);
    expect(out.calls.filter((p) => p.endsWith('/instances'))).toHaveLength(1);
    const sessions = out.activities.filter((a) => a.type === 'session_attended');
    expect(sessions).toHaveLength(4);
    expect(new Set(out.activities.map((a) => a.externalId)).size).toBe(6);
    expect(
      sessions.every(
        (a) => a.type === 'session_attended' && a.payload?.thread_ref === `zoom:event:${id}`,
      ),
    ).toBe(true);
    expect(sessions[0]).toMatchObject({
      identityExternalId: 'registrant:reg-ada',
      payload: {
        session_id: '/older//==',
        occurrence_id: '123456',
        session_starts_at: '2026-10-19T10:00:00.000Z',
      },
    });
    expect(sessions[1]?.identityExternalId).toBe('zoom_user:zoom-grace');
    expect(out.pages.flatMap((p) => p.events ?? [])).toEqual([]);
    expect(out.fragments.every((f) => !f.verified)).toBe(true);
    expect(out.pages.map(stored).join('')).not.toMatch(/SECRET|duration|ip_address|join_url/);
    expect((await walk()).activities.map((a) => a.externalId)).toEqual(
      out.activities.map((a) => a.externalId),
    );
  });

  it('encodes UUID path segments exactly as Zoom documents, rejecting paths', () => {
    expect(webinarUuidPath('/older//==')).toBe('%252Folder%252F%252F%253D%253D');
    expect(webinarUuidPath('new+instance/==')).toBe('new%2Binstance%2F%3D%3D');
    expect(() => webinarUuidPath('../users/me')).toThrow();
    expect(() => webinarUuidPath('https://evil.example')).toThrow();
  });

  it('resets per-instance deduplication and page counts before advancing to another series', async () => {
    const listed = await zoomWebinarInstancesPage(
      async () => ({ webinars: [webinar, { ...webinar, id: 89965359174, type: 6 }] }),
      ctx,
      null,
    );
    const found = await zoomWebinarInstancesPage(
      async () => ({ webinars: [instances[0]] }),
      ctx,
      listed.cursor,
    );
    const first = await zoomWebinarInstancesPage(
      async () => ({ participants: [person], next_page_token: 'last' }),
      ctx,
      found.cursor,
    );
    expect(first.cursor).toMatchObject({ pages: 1, seen: ['registrant:reg-ada'] });
    let calls = 0;
    await expect(
      zoomWebinarInstancesPage(
        async () => {
          calls++;
          return {};
        },
        ctx,
        { ...first.cursor, pages: 1000 },
      ),
    ).rejects.toThrow('page limit');
    expect(calls).toBe(0);
    const last = await zoomWebinarInstancesPage(
      async () => ({ participants: [person] }),
      ctx,
      first.cursor,
    );
    expect(last.page.activities).toHaveLength(0);
    expect(last.cursor).toMatchObject({
      stage: 'instances',
      next: null,
      pages: 0,
      seen: [],
      instances: [],
      webinars: [{ id: '89965359174' }],
    });
    const secondSeries = await zoomWebinarInstancesPage(
      async () => ({ webinars: [instances[0]] }),
      ctx,
      last.cursor,
    );
    const report = await zoomWebinarInstancesPage(
      async () => ({ participants: [person] }),
      ctx,
      secondSeries.cursor,
    );
    expect(report.cursor).toBeNull();
    expect(
      report.page.activities.find((a) => a.type === 'session_attended')?.payload?.thread_ref,
    ).toBe('zoom:event:89965359174');
  });

  describe('a series or occurrence Zoom no longer has', () => {
    const other = { ...webinar, id: 89965359174, type: 6 };
    const listTwo = () =>
      zoomWebinarInstancesPage(async () => ({ webinars: [webinar, other] }), ctx, null);

    it.each([404, 410])('skips a deleted series on %i and reads the next one', async (status) => {
      const listed = await listTwo();
      const skipped = await zoomWebinarInstancesPage(
        async () => {
          throw new PieceHttpError(status);
        },
        ctx,
        listed.cursor,
      );
      expect(skipped.page.activities).toEqual([]);
      expect(skipped.page.stats.seriesUnavailable).toBe(1);
      expect(skipped.cursor).toMatchObject({
        stage: 'instances',
        webinars: [{ id: '89965359174' }],
      });
      const paths: string[] = [];
      const found = await zoomWebinarInstancesPage(
        async (path) => {
          paths.push(path);
          return { webinars: [instances[0]] };
        },
        ctx,
        skipped.cursor,
      );
      expect(paths).toEqual(['/past_webinars/89965359174/instances']);
      expect(found.cursor).toMatchObject({ stage: 'participants' });
    });

    it('skips a deleted occurrence and reads the next one in the series', async () => {
      const listed = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar] }),
        ctx,
        null,
      );
      const found = await zoomWebinarInstancesPage(
        async () => ({ webinars: instances }),
        ctx,
        listed.cursor,
      );
      const skipped = await zoomWebinarInstancesPage(
        async () => {
          throw new PieceHttpError(404);
        },
        ctx,
        found.cursor,
      );
      expect(skipped.page.activities).toEqual([]);
      expect(skipped.page.stats.occurrencesUnavailable).toBe(1);
      expect(skipped.cursor).toMatchObject({
        stage: 'participants',
        next: null,
        pages: 0,
        instances: [{ uuid: 'new+instance/==' }],
      });
      const done = await zoomWebinarInstancesPage(
        async () => ({ participants: [person] }),
        ctx,
        skipped.cursor,
      );
      expect(done.cursor).toBeNull();
      expect(done.page.activities.map((a) => a.type)).toContain('session_attended');
    });

    it('ends the walk when the last series is the deleted one', async () => {
      const listed = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar] }),
        ctx,
        null,
      );
      const skipped = await zoomWebinarInstancesPage(
        async () => {
          throw new PieceHttpError(404);
        },
        ctx,
        listed.cursor,
      );
      expect(skipped.cursor).toBeNull();
    });
  });

  describe('a series or occurrence Zoom refuses (403)', () => {
    const other = { ...webinar, id: 89965359174, type: 6 };
    const refuse = async () => {
      throw new PieceHttpError(403);
    };
    const listTwo = () =>
      zoomWebinarInstancesPage(async () => ({ webinars: [webinar, other] }), ctx, null);

    it('skips a refused series, says so, and walks the series behind it', async () => {
      const listed = await listTwo();
      const skipped = await zoomWebinarInstancesPage(refuse, ctx, listed.cursor);
      expect(skipped.page.activities).toEqual([]);
      expect(skipped.page.stats.seriesRefused).toBe(1);
      expect(skipped.page.warnings).toEqual([expect.stringMatching(/HTTP 403/)]);
      expect(skipped.cursor).toMatchObject({
        stage: 'instances',
        webinars: [{ id: '89965359174' }],
      });
      const paths: string[] = [];
      const found = await zoomWebinarInstancesPage(
        async (path) => {
          paths.push(path);
          return { webinars: [instances[0]] };
        },
        ctx,
        JSON.parse(JSON.stringify(skipped.cursor)),
      );
      expect(paths).toEqual(['/past_webinars/89965359174/instances']);
      const done = await zoomWebinarInstancesPage(
        async () => ({ participants: [person] }),
        ctx,
        found.cursor,
      );
      expect(done.cursor).toBeNull();
      expect(done.page.activities.map((a) => a.type)).toContain('session_attended');
      // Another series answered, so this was one series, not the grant.
      expect(done.page.stats.walkRefusedAll).toBeUndefined();
    });

    it('skips a refused occurrence and reads the next one in the series', async () => {
      const listed = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar] }),
        ctx,
        null,
      );
      const found = await zoomWebinarInstancesPage(
        async () => ({ webinars: instances }),
        ctx,
        listed.cursor,
      );
      const skipped = await zoomWebinarInstancesPage(refuse, ctx, found.cursor);
      expect(skipped.page.stats.occurrencesRefused).toBe(1);
      expect(skipped.cursor).toMatchObject({
        stage: 'participants',
        instances: [{ uuid: 'new+instance/==' }],
      });
      const done = await zoomWebinarInstancesPage(
        async () => ({ participants: [person] }),
        ctx,
        skipped.cursor,
      );
      expect(done.cursor).toBeNull();
      expect(done.page.stats.walkRefusedAll).toBeUndefined();
    });

    it('walks every series, then marks the cycle when every one of them was refused', async () => {
      const listed = await listTwo();
      const first = await zoomWebinarInstancesPage(refuse, ctx, listed.cursor);
      expect(first.cursor).not.toBeNull();
      expect(first.page.stats.walkRefusedAll).toBeUndefined();
      const last = await zoomWebinarInstancesPage(refuse, ctx, first.cursor);
      expect(last.cursor).toBeNull();
      expect(last.page.stats).toMatchObject({ seriesRefused: 1, walkRefusedAll: 1 });
    });

    it('marks the cycle when instance lists answer but every report is refused', async () => {
      // Separate scopes in Zoom: instances answering says nothing about participants.
      const listed = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar] }),
        ctx,
        null,
      );
      const found = await zoomWebinarInstancesPage(
        async () => ({ webinars: [instances[0]] }),
        ctx,
        listed.cursor,
      );
      const last = await zoomWebinarInstancesPage(refuse, ctx, found.cursor);
      expect(last.cursor).toBeNull();
      expect(last.page.stats).toMatchObject({ occurrencesRefused: 1, walkRefusedAll: 1 });
    });

    it('still refuses the whole walk when the listing itself is refused', async () => {
      await expect(zoomWebinarInstancesPage(refuse, ctx, null)).rejects.toThrow('403');
    });

    it('resumes a checkpoint written before refusals were tracked', async () => {
      const listed = await listTwo();
      const legacy = { ...(listed.cursor as object) };
      const skipped = await zoomWebinarInstancesPage(refuse, ctx, legacy);
      expect(skipped.page.stats.seriesRefused).toBe(1);
    });

    it('fails a backfill that ends with everything refused, and keeps one with a read', async () => {
      const backfill = async (instancesOf: (url: string) => { status: number; body: unknown }) => {
        const connector = createPieceConnector(
          pieceMapping('zoom'),
          fakeRuntime((url) =>
            url.endsWith('/instances')
              ? instancesOf(url)
              : {
                  status: 200,
                  body: { webinars: [webinar, other], registrants: [], participants: [] },
                },
          ),
        );
        let cursor: Parameters<typeof connector.backfill>[1] = null;
        const warnings: string[] = [];
        for (let i = 0; i < 40; i++) {
          const page = await connector.backfill(ctx, cursor);
          warnings.push(...(page.warnings ?? []));
          cursor = page.nextCursor;
          if (!cursor) return warnings;
        }
        throw new Error('The backfill did not finish');
      };
      await expect(backfill(() => ({ status: 403, body: {} }))).rejects.toThrow('403');
      expect(
        await backfill((url) =>
          url.includes(id) ? { status: 403, body: {} } : { status: 200, body: { webinars: [] } },
        ),
      ).toEqual([expect.stringMatching(/HTTP 403/)]);
    });
  });

  it('keeps walking a report past the deduplication bound', async () => {
    const listed = await zoomWebinarInstancesPage(async () => ({ webinars: [webinar] }), ctx, null);
    const found = await zoomWebinarInstancesPage(
      async () => ({ webinars: [instances[0]] }),
      ctx,
      listed.cursor,
    );
    const full = {
      ...(found.cursor as object),
      seen: Array.from({ length: 10_000 }, (_, i) => `registrant:${i}`),
    };
    const out = await zoomWebinarInstancesPage(
      async () => ({ participants: [person], next_page_token: 'more' }),
      ctx,
      full,
    );
    expect(out.page.activities).toHaveLength(2);
    const seen = (out.cursor as { seen: string[] }).seen;
    expect(seen).toHaveLength(10_000);
    expect(seen.at(-1)).toBe('registrant:reg-ada');
    // Long ids reach the byte bound well before the count.
    const near = {
      ...(found.cursor as object),
      seen: Array.from({ length: 2_300 }, (_, i) => `registrant:${i}${'x'.repeat(200)}`),
    };
    const trimmed = await zoomWebinarInstancesPage(
      async () => ({
        participants: Array.from({ length: 300 }, (_, i) => ({
          ...person,
          registrant_id: `${i}${'y'.repeat(200)}`,
        })),
        next_page_token: 'more',
      }),
      ctx,
      near,
    );
    expect(Buffer.byteLength(JSON.stringify(trimmed.cursor), 'utf8')).toBeLessThanOrEqual(
      512 * 1024,
    );
    expect((trimmed.cursor as { seen: string[] }).seen.at(-1)).toContain('y'.repeat(200));
  });

  describe('a pagination token Zoom no longer accepts', () => {
    const later = { ...ctx, now: () => '2026-10-01T00:16:00.000Z' };
    const grace = {
      id: 'zoom-grace',
      registrant_id: 'reg-grace',
      name: 'Grace Hopper',
      join_time: '2026-10-19T10:02:00Z',
    };
    const reportCursor = async () => {
      const listed = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar] }),
        ctx,
        null,
      );
      const found = await zoomWebinarInstancesPage(
        async () => ({ webinars: [instances[0]] }),
        ctx,
        listed.cursor,
      );
      return zoomWebinarInstancesPage(
        async () => ({ participants: [person], next_page_token: 'stale' }),
        ctx,
        found.cursor,
      );
    };

    it('restarts the report from its first page and advances past it', async () => {
      const first = await reportCursor();
      const restarted = await zoomWebinarInstancesPage(
        async (_path, query) => {
          expect(query.next_page_token).toBe('stale');
          throw new PieceHttpError(400);
        },
        later,
        first.cursor,
      );
      expect(restarted.page.activities).toEqual([]);
      expect(restarted.page.stats.pageTokenRestarts).toBe(1);
      expect(restarted.cursor).toMatchObject({
        stage: 'participants',
        next: null,
        pages: 0,
        seen: ['registrant:reg-ada'],
      });
      const queries: Record<string, unknown>[] = [];
      const done = await zoomWebinarInstancesPage(
        async (_path, query) => {
          queries.push(query);
          return { participants: [person, grace] };
        },
        later,
        JSON.parse(JSON.stringify(restarted.cursor)),
      );
      expect(queries[0]?.next_page_token).toBeUndefined();
      // Already read before the restart: not emitted a second time.
      expect(done.page.activities.map((a) => a.identityExternalId)).toEqual([
        'registrant:reg-grace',
        'registrant:reg-grace',
      ]);
      expect(done.cursor).toBeNull();
    });

    it('restarts the webinar listing without doubling what it already listed', async () => {
      const listing = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar], next_page_token: 'stale' }),
        ctx,
        null,
      );
      const restarted = await zoomWebinarInstancesPage(
        async () => {
          throw new PieceHttpError(400);
        },
        later,
        listing.cursor,
      );
      expect(restarted.cursor).toMatchObject({ stage: 'webinars', next: null, pages: 0 });
      const done = await zoomWebinarInstancesPage(
        async () => ({ webinars: [webinar] }),
        later,
        restarted.cursor,
      );
      expect(done.cursor).toMatchObject({ stage: 'instances', webinars: [{ id }] });
      expect((done.cursor as { webinars: unknown[] }).webinars).toHaveLength(1);
    });

    it('restarts a checkpoint written before tokens carried an issue time', async () => {
      const { tokenAt: _old, ...legacy } = (await reportCursor()).cursor as Record<string, unknown>;
      const restarted = await zoomWebinarInstancesPage(
        async () => {
          throw new PieceHttpError(400);
        },
        ctx,
        legacy,
      );
      expect(restarted.cursor).toMatchObject({ stage: 'participants', next: null });
    });

    it('does not mistake a fresh token, a rate limit or a 5xx for an expired one', async () => {
      const first = await reportCursor();
      const refused = new PieceHttpError(400);
      // Zoom keeps a token for 15 minutes, so a fresh one being refused is not
      // expiry. Rethrown, or a stage Zoom cannot page spins without ever failing.
      await expect(
        zoomWebinarInstancesPage(
          async () => {
            throw refused;
          },
          ctx,
          first.cursor,
        ),
      ).rejects.toBe(refused);
      for (const failure of [new PieceHttpError(429), new PieceHttpError(500)]) {
        await expect(
          zoomWebinarInstancesPage(
            async () => {
              throw failure;
            },
            later,
            first.cursor,
          ),
        ).rejects.toBe(failure);
      }
    });
  });

  it('adds one read scope only for opted-in webinars, and rejects a known insufficient grant', () => {
    const setup = pieceMapping('zoom').piece.setup;
    expect(zoomSetupForConfig(setup, {}).auth).toEqual(setup.auth);
    expect(zoomSetupForConfig(setup, ctx.config).auth).toMatchObject({
      scopes: expect.arrayContaining([ZOOM_PAST_INSTANCES_SCOPE]),
    });
    expect(zoomSetupForConfig(setup, { ...ctx.config, product: 'events' }).auth).toMatchObject({
      scopes: ZOOM_EVENTS_SCOPES,
    });
    expect(() =>
      requireWebinarInstanceScope({ ...ctx, credentials: { scope: 'webinar:read:list_webinars' } }),
    ).toThrow('Reconnect Zoom');
    expect(() =>
      requireWebinarInstanceScope({
        ...ctx,
        credentials: { scope: `${ZOOM_PAST_INSTANCES_SCOPE}:admin` },
      }),
    ).not.toThrow();
  });

  it('performs no historical requests for default webinars or Events', async () => {
    const runtime = fakeRuntime(() => {
      throw new Error('Unexpected call');
    });
    for (const config of [{ enabled: true }, { ...ctx.config, product: 'events' }]) {
      const out = await runRecipe(pieceMapping('zoom'), recipe, context(config), null, runtime);
      expect(out.cursor).toBeNull();
    }
    expect(runtime.asked).toHaveLength(0);
  });

  it('refuses a changed selection when resuming a backfill', async () => {
    const runtime = fakeRuntime(() => ({ status: 200, body: { webinars: [webinar] } }));
    const connector = createPieceConnector(pieceMapping('zoom'), runtime);
    const first = await connector.backfill(context({ enabled: true }), null);
    expect(first.nextCursor).not.toBeNull();
    await expect(connector.backfill(ctx, first.nextCursor)).rejects.toThrow(
      'settings/mapping changed',
    );
  });

  it('probes instance permissions on verify, and reports when there is no recurring fixture to probe', async () => {
    const runtime = fakeRuntime((url) => ({
      status: 200,
      body: { webinars: url.endsWith('/instances') ? instances : [webinar] },
    }));
    const verified = await createPieceConnector(pieceMapping('zoom'), runtime).verify(ctx);
    expect(verified).toMatchObject({ ok: true, details: { webinarInstanceAccessChecked: true } });
    expect(runtime.asked.some((c) => c.url?.endsWith('/participants'))).toBe(false);
    const empty = fakeRuntime(() => ({ status: 200, body: { webinars: [] } }));
    expect(await createPieceConnector(pieceMapping('zoom'), empty).verify(ctx)).toMatchObject({
      ok: true,
      details: { webinarInstanceAccessChecked: false },
      message: expect.stringContaining('has not been tested'),
    });
    const denied = fakeRuntime((url) => ({
      status: url.endsWith('/instances') ? 403 : 200,
      body: { webinars: [webinar] },
    }));
    expect((await createPieceConnector(pieceMapping('zoom'), denied).verify(ctx)).ok).toBe(false);
  });

  it('rejects pagination stalls, malformed reports, oversized checkpoints and unknown failures', async () => {
    const first = await zoomWebinarInstancesPage(
      async () => ({ webinars: [webinar], next_page_token: 'same' }),
      ctx,
      null,
    );
    await expect(
      zoomWebinarInstancesPage(
        async () => ({ webinars: [], next_page_token: 'same' }),
        ctx,
        first.cursor,
      ),
    ).rejects.toThrow('did not advance');
    await expect(
      zoomWebinarInstancesPage(async () => ({ webinars: null }), ctx, null),
    ).rejects.toThrow();
    await expect(
      zoomWebinarInstancesPage(async () => ({}), ctx, { junk: 'x'.repeat(512 * 1024) }),
    ).rejects.toThrow('checkpoint limit');
    const listed = await zoomWebinarInstancesPage(async () => ({ webinars: [webinar] }), ctx, null);
    for (const failure of [new PieceHttpError(500), new PieceHttpError(429)]) {
      await expect(
        zoomWebinarInstancesPage(
          async () => {
            throw failure;
          },
          ctx,
          listed.cursor,
        ),
      ).rejects.toBe(failure);
    }
    expect(
      (await zoomWebinarInstancesPage(async () => ({ webinars: [] }), ctx, listed.cursor)).cursor,
    ).toBeNull();
  });
});
