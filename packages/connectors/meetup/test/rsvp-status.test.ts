import { expect, it } from 'vitest';
import { createMeetupConnector, MeetupConfig, MeetupCursor } from '../src/index.js';

/**
 * `Event.rsvps` defaults to YES and ATTENDED, but only by default. The
 * connector asks for exactly those statuses, and an answer of any other status
 * that comes back anyway is not recorded as attendance.
 */
const ctx = {
  connectionId: 'meetup',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { accessToken: 'token' },
  config: MeetupConfig.parse({ urlname: 'group', pageSize: 10 }),
};
const node = (id: string, member: string, status?: string) => ({
  node: {
    id,
    updated: '2025-01-01T00:00:00Z',
    ...(status === undefined ? {} : { status }),
    member: { id: member, name: `Member ${member}` },
  },
});

it('asks for yes and attended RSVPs only, and records no other status as attendance', async () => {
  const queries: string[] = [];
  const connector = createMeetupConnector({
    fetch: async (_url, init) => {
      queries.push(JSON.parse(String(init?.body)).query as string);
      return new Response(
        JSON.stringify({
          data: {
            event: {
              id: 'e1',
              title: 'Meetup',
              eventUrl: 'https://m/e1',
              group: { urlname: 'group' },
              rsvps: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [
                  node('r1', '1', 'YES'),
                  node('r2', '2', 'ATTENDED'),
                  node('r3', '3', 'NO'),
                  node('r4', '4', 'WAITLIST'),
                  node('r5', '5'),
                ],
              },
            },
          },
        }),
      );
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
  const rsvpQuery = queries.find((q) => q.includes('rsvps('));
  expect(rsvpQuery).toContain(
    'rsvps(first: $first, after: $after, filter: {rsvpStatus: [YES, ATTENDED]})',
  );
  expect(rsvpQuery).toMatch(/node \{ id updated status member/);
  expect(page.activities.map((a) => a.identityExternalId)).toEqual(['1', '2', '5']);
  expect(page.activities.every((a) => a.type === 'rsvp')).toBe(true);
  expect(page.stats).toMatchObject({ rsvps: 3, skippedRsvps: 0, notAttendingRsvps: 2 });
});
