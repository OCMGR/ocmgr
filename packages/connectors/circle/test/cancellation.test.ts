import { expect, it, vi } from 'vitest';
import { CircleClient } from '../src/client.js';
import { CircleConfig } from '../src/config.js';

it.each([429, 403])(
  'preserves HTTP %s when discarded-body cancellation rejects',
  async (status) => {
    const cancel = vi.fn(async () => {
      throw new Error('private cleanup detail');
    });
    const client = new CircleClient(
      {
        connectionId: 'fixture',
        ingestRunId: 'fixture',
        config: CircleConfig.parse({ communityId: '42', monthlyRequestBudget: 1000 }),
        credentials: { token: 'fixture' },
        now: () => '2026-10-10T12:00:00Z',
        deferRateLimits: true,
      },
      {
        fetch: async () =>
          new Response(new ReadableStream({ cancel }), {
            status,
            headers: { 'retry-after': '7' },
          }),
      },
    );
    await expect(client.get('community_members')).rejects.toMatchObject(
      status === 429 ? { retryAfterSeconds: 7 } : { name: 'CircleHttpError', status: 403 },
    );
    expect(cancel).toHaveBeenCalledOnce();
  },
);
