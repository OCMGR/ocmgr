import { describe, expect, it } from 'vitest';
import { ingestUsageEvent, type PolarUsageLike } from '../src/billing.js';

describe('family usage events', () => {
  it('shares a customer without sharing workspace/day/meter idempotency keys', async () => {
    const parent = '10000000-0000-4000-8000-000000000001';
    const child = '10000000-0000-4000-8000-000000000002';
    const events: unknown[] = [];
    const client = {
      events: {
        ingest: async (input: { events: unknown[] }) => {
          events.push(...input.events);
          return { inserted: 1, duplicates: 0 };
        },
      },
    } as PolarUsageLike;
    for (const workspaceId of [parent, child])
      for (const metric of ['events_in', 'events_out'] as const) {
        await ingestUsageEvent(client, {
          workspaceId,
          billingWorkspaceId: parent,
          day: '2026-12-03',
          metric,
          count: 7,
        });
      }
    expect(events).toEqual(
      [parent, child].flatMap((id) =>
        ['events_in', 'events_out'].map((metric) => ({
          name: metric,
          externalId: `${id}:2026-12-03:${metric}`,
          externalCustomerId: parent,
          timestamp: new Date('2026-12-03T00:00:00Z'),
          metadata: { count: 7 },
        })),
      ),
    );
  });
});
