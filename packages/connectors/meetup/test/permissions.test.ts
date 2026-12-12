import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createMeetupConnector, MeetupConfig, MeetupCursor } from '../src/index.js';

const ctx = {
  connectionId: 'meetup',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { accessToken: 'token' },
  config: MeetupConfig.parse({ urlname: 'group' }),
};
it('verify rejects a token that can read self but cannot read memberships', async () => {
  const connector = createMeetupConnector({
    sleep: async () => {},
    fetch: async (_url, init) =>
      new Response(
        String(init?.body).includes('self {')
          ? '{"data":{"self":{"id":"7","name":"Ada"}}}'
          : '{"data":{"groupByUrlname":{"id":"1","name":"Group","urlname":"group","memberships":null}}}',
      ),
  });
  const result = await connector.verify(ctx);
  expect(result.ok).toBe(false);
  expect(result.message).toContain('membership access');
});
it('rejects a non-advancing GraphQL cursor', async () => {
  const connector = createMeetupConnector({
    sleep: async () => {},
    fetch: async () =>
      new Response(
        '{"data":{"groupByUrlname":{"memberships":{"edges":[],"pageInfo":{"hasNextPage":true,"endCursor":"same"}}}}}',
      ),
  });
  await expect(
    connector.backfill(
      ctx,
      MeetupCursor.parse({
        scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
        after: 'same',
      }),
    ),
  ).rejects.toThrow('non-advancing');
});
it('an RSVP without a timestamp contributes the member but no invented activity', async () => {
  const connector = createMeetupConnector({
    sleep: async () => {},
    fetch: async () =>
      new Response(
        '{"data":{"event":{"id":"1","title":"Event","eventUrl":"https://meetup.com/events/1","group":{"urlname":"group"},"rsvps":{"edges":[{"node":{"id":"rsvp","member":{"id":"7","name":"Ada"}}}],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}',
      ),
  });
  const page = await connector.backfill(
    ctx,
    MeetupCursor.parse({
      scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
      stream: 'rsvps',
      events: [
        { id: '1', title: 'Event', dateTime: ctx.now(), eventUrl: 'https://meetup.com/events/1' },
      ],
    }),
  );
  assertTransientPrivacy(page);
  expect(page.fragments.some((f) => f.externalId === '7')).toBe(true);
  expect(page.activities).toEqual([]);
  expect(page.warnings?.length).toBe(1);
});

it.each([
  ['other', 'other'],
  ['group', 'other'],
  ['group', 'group'],
])(
  'checks RSVP ownership before collection and on the returned page (%s, %s)',
  async (first, second) => {
    const queries: string[] = [];
    const connector = createMeetupConnector({
      fetch: async (_input, init) => {
        const { query } = JSON.parse(String(init?.body));
        queries.push(query);
        return Response.json({
          data: {
            event: {
              id: '1',
              group: { urlname: queries.length === 1 ? first : second },
              title: 'Current',
              eventUrl: 'https://meetup.com/group/events/1',
              rsvps: {
                edges: [
                  { node: { id: 'r', updated: ctx.now(), member: { id: '8', name: 'Ada' } } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      },
    });
    const page = await connector.backfill(
      ctx,
      MeetupCursor.parse({
        scope: JSON.stringify([ctx.config.baseUrl, 'group']),
        stream: 'rsvps',
        events: [
          { id: '1', title: 'Old', eventUrl: 'https://meetup.com/old', dateTime: ctx.now() },
        ],
      }),
    );
    expect(queries.filter((q) => q.includes('rsvps('))).toHaveLength(first === 'group' ? 1 : 0);
    if (second === 'group') expect(page.activities[0]?.payload.title).toBe('Current');
    else expect(page).toMatchObject({ activities: [], fragments: [], nextCursor: null });
  },
);
