import { expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { mapPieceResult } from '../src/connector.js';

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
