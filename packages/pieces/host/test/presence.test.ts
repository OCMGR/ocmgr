import { expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { mapPieceResult, pieceEvents } from '../src/connector.js';

it('records identified community pageviews separately and discards anonymous and unrelated browsing', () => {
  const event = {
    uuid: 'e1',
    event: '$pageview',
    distinct_id: 'member-1',
    timestamp: '2026-09-01T10:00:00Z',
    properties: {
      $is_identified: true,
      $current_url: 'https://forum.example.com/topic?private=secret',
    },
  };
  const ctx = {
    connectionId: 'c',
    ingestRunId: 'r',
    credentials: {},
    config: { enabled: true, presenceEnabled: true, presenceHost: 'forum.example.com' },
    now: () => '2026-09-02T00:00:00Z',
  };
  const page = mapPieceResult(
    pieceMapping('posthog'),
    'events',
    [
      event,
      {
        ...event,
        properties: { $is_identified: false, $current_url: 'https://forum.example.com' },
      },
      { ...event, properties: { $is_identified: true, $current_url: 'https://other.example.com' } },
    ],
    ctx,
  );
  expect(page.fragments).toEqual([]);
  expect(page.activities).toEqual([]);
  expect(page.presence).toEqual([
    {
      externalId: 'id:member-1',
      day: '2026-09-01',
      basis: 'event',
      firstAt: '2026-09-01T10:00:00.000Z',
      lastAt: '2026-09-01T10:00:00.000Z',
    },
  ]);
  expect(JSON.stringify(page)).not.toContain('private');
  expect(
    mapPieceResult(pieceMapping('posthog'), 'events', [event], {
      ...ctx,
      config: { enabled: true },
    }).presence,
  ).toEqual([]);
});

it('reads a time with no zone as UTC, wherever the process runs', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  try {
    const page = mapPieceResult(
      pieceMapping('posthog'),
      'events',
      [
        {
          uuid: 'e1',
          event: '$pageview',
          distinct_id: 'member-1',
          timestamp: '2026-09-01 20:00:00',
          properties: { $is_identified: true, $current_url: 'https://forum.example.com' },
        },
      ],
      {
        connectionId: 'c',
        ingestRunId: 'r',
        credentials: {},
        config: { enabled: true, presenceEnabled: true, presenceHost: 'forum.example.com' },
        now: () => '2026-09-03T00:00:00Z',
      },
    );
    expect(page.presence).toMatchObject([
      { day: '2026-09-01', firstAt: '2026-09-01T20:00:00.000Z' },
    ]);
    const [event] = pieceEvents(pieceMapping('calendly'), 'scheduled_events', [
      {
        uri: 'https://api.calendly.com/scheduled_events/AAA',
        name: 'Office hours',
        start_time: '2026-09-01T20:00:00',
        end_time: '2026-09-01T21:00:00',
        status: 'active',
      },
    ]);
    expect(event).toMatchObject({
      startsAt: '2026-09-01T20:00:00.000Z',
      endsAt: '2026-09-01T21:00:00.000Z',
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
