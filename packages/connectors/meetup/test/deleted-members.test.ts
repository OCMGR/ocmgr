import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createMeetupConnector, MeetupConfig, MeetupCursor } from '../src/index.js';

/**
 * A deleted Meetup account keeps its RSVP edge and its `eventHosts` slot, with
 * `member: null` or an empty id. Failing the page over one strands the
 * backfill: the cursor never advances past it, so every live member beside it
 * is lost on every retry, for ever.
 */
const ctx = {
  connectionId: 'meetup',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { accessToken: 'token' },
  config: MeetupConfig.parse({ urlname: 'group', pageSize: 2 }),
};
const responding = (data: unknown) =>
  createMeetupConnector({ fetch: async () => new Response(JSON.stringify({ data })) });

it('skips an RSVP whose member is gone and still emits the live one beside it', async () => {
  const connector = responding({
    event: {
      id: 'e1',
      title: 'Meetup',
      eventUrl: 'https://m/e1',
      group: { urlname: 'group' },
      rsvps: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: [
          { node: { id: 'r1', updated: '2025-01-01T00:00:00Z', member: null } },
          {
            node: {
              id: 'r2',
              updated: '2025-01-02T00:00:00Z',
              member: { id: '5', name: 'Ada Lovelace' },
            },
          },
        ],
      },
    },
  });
  const page = await connector.backfill(
    ctx,
    MeetupCursor.parse({
      scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
      stream: 'rsvps',
      events: [
        { id: 'e1', title: 'Meetup', dateTime: '2025-01-01T00:00:00Z', eventUrl: 'https://m/e1' },
      ],
    }),
  );
  assertTransientPrivacy(page);
  expect(page.fragments.map((f) => f.externalId)).toEqual(['5', '5']);
  expect(page.activities.map((a) => a.identityExternalId)).toEqual(['5']);
  expect(page.stats).toMatchObject({ rsvps: 1, skippedRsvps: 1 });
  expect(page.warnings?.join(' ')).toContain('no usable member');
});

it('accepts an event start without seconds and keeps its offset when checking the cutoff', async () => {
  const node = {
    id: 'e1',
    title: 'Meetup',
    dateTime: '2026-02-20T09:10-07:00',
    eventUrl: 'https://m/e1',
    eventHosts: [{ member: { id: '5', name: 'Ada' } }],
  };
  const connector = responding({
    groupByUrlname: {
      events: { edges: [{ node }], pageInfo: { hasNextPage: false, endCursor: null } },
    },
  });
  const cursor = MeetupCursor.parse({
    scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
    stream: 'events',
  });
  const read = (at: string) => connector.backfill({ ...ctx, now: () => at }, cursor);
  expect((await read('2026-02-20T16:09:59Z')).activities).toEqual([]);
  expect((await read('2026-02-20T16:10:00Z')).activities).toMatchObject([
    { externalId: 'host:e1:5', occurredAt: '2026-02-20T16:10:00.000Z' },
  ]);
});

it('skips an event host with no member id and still hosts the event beside it', async () => {
  const connector = responding({
    groupByUrlname: {
      events: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: [
          {
            node: {
              id: 'e1',
              title: 'Meetup',
              dateTime: '2025-01-01T00:00:00Z',
              eventUrl: 'https://m/e1',
              eventHosts: [
                { name: 'Gone', member: null },
                { name: 'Ada Lovelace', member: { id: '5', name: 'Ada Lovelace' } },
              ],
            },
          },
        ],
      },
    },
  });
  const page = await connector.backfill(
    ctx,
    MeetupCursor.parse({
      scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
      stream: 'events',
    }),
  );
  assertTransientPrivacy(page);
  expect(new Set(page.fragments.map((f) => f.externalId))).toEqual(new Set(['5']));
  expect(page.activities.map((a) => a.externalId)).toEqual(['host:e1:5']);
  expect(page.stats).toMatchObject({ skippedHosts: 1 });
});

it('skips a membership edge with no member and keeps paging', async () => {
  const connector = responding({
    groupByUrlname: {
      memberships: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: [
          { node: { id: '', name: 'Gone' } },
          { node: null },
          { node: { id: '5', name: 'Ada Lovelace' } },
        ],
      },
    },
  });
  const page = await connector.backfill(ctx, null);
  assertTransientPrivacy(page);
  expect(new Set(page.fragments.map((f) => f.externalId))).toEqual(new Set(['5']));
  expect(page.stats).toMatchObject({ members: 1, skippedMembers: 2 });
  expect(page.nextCursor).toMatchObject({ stream: 'events' });
});
