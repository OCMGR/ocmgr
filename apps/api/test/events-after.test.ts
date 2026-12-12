/**
 * `GET /v1/events?after=…` is the polling read: oldest first, everything recorded
 * after a position. The REST binding must pass `after` through, or a poller
 * would receive the newest page every time.
 */
import { recordEvent } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const member = (n: number) => `018f0000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;

describe.skipIf(databaseUrl() === null)('GET /v1/events?after', () => {
  let h: ApiHarness;
  const ids: string[] = [];
  beforeAll(async () => {
    h = await apiHarness();
    // Three transactions, so three places in the log; times out of order.
    for (const [n, at] of [
      [1, '2026-09-01T12:30:00Z'],
      [2, '2026-09-01T12:00:00Z'],
      [3, '2026-09-01T12:15:00Z'],
    ] as const) {
      const event = await h.t.db.tenant(h.workspaceId, (tx) =>
        recordEvent(tx, {
          topic: 'member.merged',
          data: { member_id: member(n), merged_member_ids: [member(n + 10)], method: 'review' },
          occurredAt: new Date(at),
        }),
      );
      ids.push(event.id);
    }
  });
  afterAll(async () => {
    await h?.t.close();
  });

  type Page = { events: { id: string; position: string }[]; nextCursor?: string };

  it('pages oldest first in recording order, and continues from a position', async () => {
    const first = await h.json<Page>('/v1/events?after=0&limit=2', { token: h.readToken });
    expect(first.events.map((e) => e.id)).toEqual(ids.slice(0, 2));
    expect(first.nextCursor).toBe(first.events[1]?.position);
    const rest = await h.json<Page>(
      `/v1/events?after=${encodeURIComponent(first.nextCursor ?? '')}`,
      { token: h.readToken },
    );
    expect(rest.events.map((e) => e.id)).toEqual(ids.slice(2));
    expect(rest.nextCursor).toBeUndefined();
    const newest = await h.json<Page>('/v1/events', { token: h.readToken });
    expect(newest.events.map((e) => e.id)).toEqual([...ids].reverse());
  });
});
