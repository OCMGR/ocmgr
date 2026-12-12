import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDiscourseConnector, DiscourseConfig } from '../src/index.js';

it('reports only observed last-seen days for real accounts', async () => {
  const paths: string[] = [];
  const connector = createDiscourseConnector({
    fetch: async (input) => {
      paths.push(new URL(String(input)).pathname);
      return new Response(
        JSON.stringify([
          {
            id: 42,
            username: 'quiet',
            created_at: '2025-01-01T00:00:00Z',
            last_seen_at: '2026-09-01T08:00:00Z',
          },
          {
            id: 43,
            username: 'staged',
            staged: true,
            created_at: '2025-01-01T00:00:00Z',
            last_seen_at: '2026-09-01T08:00:00Z',
          },
          { id: 44, username: 'never', created_at: '2025-01-01T00:00:00Z', last_seen_at: null },
          { id: 45, username: 'number', last_seen_at: 0 },
          { id: 46, username: 'array', last_seen_at: ['2026-09-01T08:00:00Z'] },
          { id: 47, username: 'missing' },
        ]),
        { headers: { 'content-type': 'application/json' } },
      );
    },
    sleep: async () => {},
  });
  const page = await connector.backfill(
    {
      connectionId: 'c',
      ingestRunId: 'r',
      config: DiscourseConfig.parse({
        baseUrl: 'https://forum.example.com',
        topics: false,
        posts: false,
        profiles: false,
        linkedAccounts: false,
        presenceEnabled: true,
        pacing: 0,
      }),
      credentials: { apiKey: 'test', apiUsername: 'system' },
      now: () => '2026-09-02T00:00:00Z',
    },
    null,
  );
  assertTransientPrivacy(page);
  expect(paths).toEqual(['/admin/users/list/active.json']);
  expect(page.stats.presenceMissing).toBe(3);
  expect(page.presence).toEqual([
    {
      externalId: '42',
      day: '2026-09-01',
      basis: 'last_seen',
      firstAt: '2026-09-01T08:00:00.000Z',
      lastAt: '2026-09-01T08:00:00.000Z',
    },
  ]);
  expect(page.activities).toEqual([]);
});
