import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { CircleConfig, CircleCursor, createCircleConnector, scope } from '../src/index.js';
import { communityEvent, memberPresence } from '../src/parse.js';

const now = '2026-10-31T12:00:00.000Z';
const ctx: ConnectorContext<CircleConfig> = {
  connectionId: 'circle',
  ingestRunId: 'run',
  credentials: { token: 'fixture' },
  now: () => now,
  config: CircleConfig.parse({
    communityId: '123',
    monthlyRequestBudget: 100,
    presenceEnabled: true,
  }),
};
const event = {
  id: 5,
  space: { id: 4, community_id: 123 },
  name: 'Private fixture',
  starts_at: '2026-10-31T14:00:00+01:00',
  ends_at: '2026-10-31T15:00:00+01:00',
  location_type: 'virtual',
  url: 'https://example.circle.so/c/events/fixture',
  virtual_location_url: 'https://meet.example/SECRET',
  in_person_location: 'PRIVATE ADDRESS',
  body: 'PRIVATE DESCRIPTION',
  member_email: 'private@example.com',
};

describe('Circle events and member presence', () => {
  it.each([
    ['virtual', 'online'],
    ['live_stream', 'online'],
    ['live_room', 'online'],
    ['in_person', 'in_person'],
    ['tbd', 'unknown'],
    ['future-platform', 'unknown'],
  ])('maps documented venue %s without guessing from meeting links', (location, venue) => {
    const parsed = communityEvent(ctx, { ...event, location_type: location });
    expect(parsed).toEqual({
      externalId: '5',
      threadRef: 'circle:event:5',
      title: 'Private fixture',
      startsAt: '2026-10-31T13:00:00.000Z',
      endsAt: '2026-10-31T14:00:00.000Z',
      timezone: null,
      venue,
      platform: location,
      url: event.url,
      status: 'scheduled',
      cancellationKnown: false,
    });
    expect(JSON.stringify(parsed)).not.toMatch(/SECRET|PRIVATE|private@example/);
  });
  it('retains actorless events but refuses another community and malformed metadata', () => {
    expect(communityEvent(ctx, event)).not.toBeNull();
    expect(() => communityEvent(ctx, { ...event, space: { community_id: 999 } })).toThrow(
      /different community/,
    );
    expect(communityEvent(ctx, { ...event, starts_at: 'bad' })).toBeNull();
    expect(communityEvent(ctx, { ...event, ends_at: 'bad' })?.endsAt).toBeNull();
    expect(communityEvent(ctx, { ...event, name: '' })).toBeNull();
    expect(
      communityEvent(ctx, { ...event, url: 'https://user:secret@example.com' })?.url,
    ).toBeNull();
  });
  it('uses only a known numeric user and the supplied last-seen day, behind explicit opt-in', () => {
    const raw = { user_id: 30, community_id: 123, last_seen_at: '2026-10-31T00:30:00+01:00' };
    expect(memberPresence(ctx, raw)).toEqual({
      externalId: '123:user:30',
      day: '2026-10-30',
      basis: 'last_seen',
      firstAt: '2026-10-30T23:30:00.000Z',
      lastAt: '2026-10-30T23:30:00.000Z',
    });
    expect(
      memberPresence({ ...ctx, config: { ...ctx.config, presenceEnabled: false } }, raw),
    ).toBeNull();
    for (const extra of [
      { user_id: null },
      { last_seen_at: null },
      { last_seen_at: 'invalid' },
      { last_seen_at: '2099-01-01T00:00:00Z' },
    ])
      expect(memberPresence(ctx, { ...raw, ...extra })).toBeNull();
    expect(
      memberPresence(ctx, {
        user_id: 30,
        community_id: 123,
        updated_at: now,
        active: true,
        activity_score: { presence: 10 },
      }),
    ).toBeNull();
    expect(() => memberPresence(ctx, { ...raw, community_id: 999 })).toThrow(/different community/);
  });
  it('projects actorless metadata on the real events page without retaining descriptions or creating an organiser', async () => {
    const connector = createCircleConnector({
      fetch: async () =>
        Response.json({ page: 1, per_page: 100, has_next_page: false, records: [event] }),
    });
    const result = await connector.backfill(
      ctx,
      CircleCursor.parse({ scope: scope(ctx.config), phase: 'events', page: 1 }),
    );
    expect(result.events).toEqual([communityEvent(ctx, event)]);
    expect(result.fragments).toEqual([]);
    expect(result.activities).toEqual([]);
    expect(result.nextCursor?.phase).toBe('attendees');
  });
  it('reuses the member request for opt-in snapshots without emitting contribution activity', async () => {
    let calls = 0;
    const connector = createCircleConnector({
      fetch: async () => {
        calls++;
        return Response.json({
          page: 1,
          per_page: 100,
          has_next_page: false,
          records: [
            {
              id: 2,
              user_id: 30,
              community_id: 123,
              updated_at: now,
              name: 'Fixture',
              last_seen_at: now,
            },
          ],
        });
      },
    });
    const result = await connector.backfill(
      ctx,
      CircleCursor.parse({ scope: scope(ctx.config), phase: 'members', page: 1 }),
    );
    expect(calls).toBe(1);
    expect(result.presence).toHaveLength(1);
    expect(result.activities).toEqual([]);
    expect(result.fragments.some((f) => f.field === 'name')).toBe(true);
  });
  it.each([undefined, 'invalid', '2099-01-01T00:00:00Z'])(
    'warns without stamping a healthy snapshot for unavailable last-seen %s',
    async (lastSeen) => {
      const connector = createCircleConnector({
        fetch: async () =>
          Response.json({
            page: 1,
            per_page: 100,
            has_next_page: false,
            records: [
              {
                id: 2,
                user_id: 30,
                community_id: 123,
                updated_at: now,
                name: 'Valid',
                last_seen_at: now,
              },
              {
                id: 3,
                user_id: 31,
                community_id: 123,
                updated_at: now,
                name: 'Unavailable',
                last_seen_at: lastSeen,
              },
            ],
          }),
      });
      const result = await connector.backfill(
        ctx,
        CircleCursor.parse({ scope: scope(ctx.config), phase: 'members', page: 1 }),
      );
      expect(result.presence).toBeUndefined();
      expect(result.stats.presenceMissing).toBe(1);
      expect(result.warnings).toContain(
        'Circle omitted or returned invalid last-seen data for 1 member(s); presence for this page was not updated.',
      );
      expect(result.fragments.filter((f) => f.field === 'name')).toHaveLength(2);
    },
  );
  it('accepts null visits as unknown and never creates an identity from malformed member data', async () => {
    const connector = createCircleConnector({
      fetch: async () =>
        Response.json({
          page: 1,
          per_page: 100,
          has_next_page: false,
          records: [
            {
              id: 2,
              user_id: 30,
              community_id: 123,
              name: 'Missing update time',
              last_seen_at: now,
            },
            { id: 3, user_id: 31, community_id: 123, updated_at: now, last_seen_at: null },
            { id: 4, user_id: null, community_id: 123, updated_at: now },
          ],
        }),
    });
    const result = await connector.backfill(
      ctx,
      CircleCursor.parse({ scope: scope(ctx.config), phase: 'members', page: 1 }),
    );
    expect(result.fragments.some((f) => f.externalId === '123:user:30')).toBe(false);
    expect(result.presence).toEqual([
      memberPresence(ctx, { user_id: 30, community_id: 123, last_seen_at: now }),
    ]);
    expect(result.stats.presenceMissing).toBeUndefined();
  });
});
