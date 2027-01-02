import { expect, it } from 'vitest';
import { z } from 'zod';
import { createMeetupConnector, MeetupConfig, MeetupCursor } from '../src/index.js';

function fixture(pageInfo: unknown = { hasNextPage: false, endCursor: null }) {
  const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const connector = createMeetupConnector({
    sleep: async () => {},
    fetch: async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      requests.push(request);
      const page = (node: unknown) => ({
        edges: [{ node }],
        pageInfo,
      });
      const data = request.query.includes('memberships(')
        ? { groupByUrlname: { memberships: page({ id: '7', name: 'Ada' }) } }
        : request.query.includes('events(')
          ? {
              groupByUrlname: {
                events: page({
                  id: 'old-event',
                  title: 'Old group',
                  dateTime: '2025-01-01T00:00:00Z',
                  eventUrl: 'https://meetup.com/old/events/1',
                  eventHosts: [],
                }),
              },
            }
          : {
              event: {
                id: 'old-event',
                title: 'Old group',
                eventUrl: 'https://meetup.com/old/events/1',
                group: { urlname: 'old' },
                rsvps: page({
                  id: 'r1',
                  updated: '2025-01-01T00:00:00Z',
                  member: { id: '7', name: 'Ada' },
                }),
              },
            };
      return new Response(JSON.stringify({ data }));
    },
  });
  const ctx = {
    connectionId: 'conn',
    ingestRunId: 'run',
    now: () => '2026-01-01T00:00:00Z',
    credentials: { accessToken: 'token' },
    config: MeetupConfig.parse({ urlname: 'old' }),
  };
  return { connector, requests, ctx };
}

it('writes RSVP checkpoints an older worker can read, even after resuming a sparse one', async () => {
  const oldCursor = MeetupCursor.extend({
    events: z.array(
      z.strictObject({
        id: z.string(),
        title: z.string(),
        dateTime: z.string(),
        eventUrl: z.string(),
      }),
    ),
  });
  const { ctx, connector } = fixture({ hasNextPage: true, endCursor: 'next' });
  const scope = JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]);
  const event = {
    id: 'old-event',
    title: 'Old group',
    dateTime: '2025-01-01T00:00:00Z',
    eventUrl: 'https://meetup.com/old/events/1',
  };
  const sparse = { id: 'other', dateTime: null };
  const source = createMeetupConnector({
    fetch: async () =>
      Response.json({
        data: {
          groupByUrlname: {
            events: {
              edges: [event, sparse].map((node) => ({ node })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
  });
  const page = await source.backfill(ctx, MeetupCursor.parse({ scope, stream: 'events' }));
  const saved = oldCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
  expect(saved.events).toEqual([event, { id: 'other', title: '', eventUrl: '', dateTime: '' }]);
  const resumed = await connector.backfill(
    ctx,
    MeetupCursor.parse({
      ...saved,
      events: [{ id: event.id }, sparse],
    }),
  );
  expect(oldCursor.parse(resumed.nextCursor).events[0]).toEqual({
    id: event.id,
    title: '',
    eventUrl: '',
    dateTime: '',
  });
});

it.each(['members', 'events', 'rsvps'] as const)(
  'retains the %s checkpoint when a page does not establish whether it is complete',
  async (stream) => {
    const { ctx } = fixture();
    const cursor = MeetupCursor.parse({
      stream,
      after: 'saved',
      scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
      events: [
        {
          id: 'old-event',
          title: 'Old group',
          dateTime: ctx.now(),
          eventUrl: 'https://meetup.com/old/events/1',
        },
      ],
    });
    for (const info of [
      null,
      { endCursor: 'next' },
      { hasNextPage: 'false', endCursor: 'next' },
      { hasNextPage: true, endCursor: 1 },
    ]) {
      const { connector, requests } = fixture(info);
      await expect(connector.backfill(ctx, cursor)).rejects.toThrow(/incomplete|non-advancing/);
      expect(requests.at(-1)?.variables.after).toBe('saved');
    }
    const next = await fixture({ hasNextPage: true, endCursor: 'next' }).connector.backfill(
      ctx,
      cursor,
    );
    expect(next.nextCursor?.[stream === 'events' ? 'eventAfter' : 'after']).toBe('next');
  },
);

it.each([{ urlname: 'new' }, { baseUrl: 'https://api.meetup.com/other' }])(
  'does not read a previous group event after its source config changes: %j',
  async (edit) => {
    const { connector, requests, ctx } = fixture();
    const members = await connector.backfill(ctx, null);
    const events = await connector.backfill(ctx, MeetupCursor.parse(members.nextCursor));
    const cursor = MeetupCursor.parse(JSON.parse(JSON.stringify(events.nextCursor)));
    expect(cursor).toMatchObject({ stream: 'rsvps', events: [{ id: 'old-event' }] });
    requests.length = 0;
    await expect(
      connector.backfill({ ...ctx, config: { ...ctx.config, ...edit } }, cursor),
    ).rejects.toThrow(/cursor.*scope/i);
    expect(requests).toHaveLength(0);
  },
);

it('accepts an equivalent base URL and changed page size at a stable GraphQL cursor', async () => {
  const { connector, requests, ctx } = fixture();
  const members = await connector.backfill(ctx, null);
  const events = await connector.backfill(ctx, MeetupCursor.parse(members.nextCursor));
  const cursor = MeetupCursor.parse({ ...MeetupCursor.parse(events.nextCursor), after: 'edge:1' });
  const next = await connector.backfill(
    { ...ctx, config: { ...ctx.config, baseUrl: `${ctx.config.baseUrl}/`, pageSize: 1 } },
    cursor,
  );
  expect(requests.at(-1)?.variables).toEqual({ id: 'old-event', first: 1, after: 'edge:1' });
  expect(next.activities[0]?.externalId).toBe('rsvp:r1');
  expect(next.warnings?.join(' ')).not.toContain('legacy');
});

it.each(['members', 'events', 'rsvps'] as const)(
  'restarts an unscoped legacy %s checkpoint once',
  async (stream) => {
    const { connector, requests, ctx } = fixture();
    const changed = { ...ctx, config: { ...ctx.config, urlname: 'new' } };
    const legacy = MeetupCursor.parse({
      stream,
      after: 'old-edge',
      events: [
        { id: 'old-event', title: 'Old', dateTime: ctx.now(), eventUrl: 'https://meetup.com/old' },
      ],
    });
    const first = await connector.backfill(changed, legacy);
    expect(requests[0]?.query).toContain('memberships(');
    expect(requests[0]?.variables).toEqual({ urlname: 'new', first: 50, after: null });
    expect(first.warnings?.join(' ')).toContain('Restarted an unscoped legacy Meetup checkpoint');
    const next = await connector.backfill(changed, MeetupCursor.parse(first.nextCursor));
    expect(requests.at(-1)?.query).toContain('events(');
    expect(next.warnings?.join(' ')).not.toContain('legacy');
  },
);
