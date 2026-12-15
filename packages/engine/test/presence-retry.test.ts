import { createDiscourseConnector } from '@ocmgr/connector-discourse';
import { schema, type TenantDb } from '@ocmgr/db';
import { IngestFenceBusyError, ingestTransaction } from '../src/ingest-transaction.js';

vi.mock('../src/ingest-transaction.js', async (actual) => ({
  ...(await actual<typeof import('../src/ingest-transaction.js')>()),
  ingestTransaction: vi.fn(),
}));
vi.mock('../src/oauth.js', () => ({ resolveConnectionCredentials: vi.fn(async () => ({})) }));
vi.mock('@ocmgr/vault', () => ({ lockWorkspace: vi.fn() }));
vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  readUsageLimit: vi.fn(async () => null),
}));

import { describe, expect, it, vi } from 'vitest';
import { presenceJobs, presenceRetryDelayMs } from '../src/presence-jobs.js';

describe('presence retry delay', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  it.each([
    [null, 300_000],
    [ago(0), 300_000],
    [ago(-60_000), 300_000],
    [ago(10 * 60_000), 300_000],
    [ago(2 * 3_600_000), 3_600_000],
    [ago(30 * 3_600_000), 15 * 3_600_000],
    [ago(48 * 3_600_000), 86_400_000],
    [ago(30 * 86_400_000), 86_400_000],
  ] as const)('after failing since %s waits %i ms', (since, delay) => {
    expect(presenceRetryDelayMs(since, now)).toBe(delay);
  });
});

it('leaves retries to the sweep and serializes automatic polls per source', () => {
  const { poll } = presenceJobs({ connectorFor: () => undefined });
  const payload = { workspaceId: 'workspace', connectionId: 'connection' };
  expect(poll.queue).toMatchObject({ policy: 'singleton', retryLimit: 0, expireInSeconds: 900 });
  expect(poll.work).toMatchObject({ localConcurrency: 1, groupConcurrency: 1 });
  expect(poll.sendOptions?.(payload)).toMatchObject({
    singletonKey: 'workspace:connection',
    group: { id: 'workspace:connection' },
  });
});

it('completes automatic fence-busy presence polls without changing health or the checkpoint', async () => {
  const now = new Date('2026-12-15T12:00:00Z');
  const connectionId = 'connection';
  const source = { enabled: true, mode: 'discourse', cursor: null, revision: 3 };
  const connection = {
    id: connectionId,
    kind: 'discourse',
    status: 'active',
    config: { connector: 'discourse', baseUrl: 'https://forum.example.com' },
  };
  const set = vi.fn((_patch: { nextPollAt: Date }) => ({ where: vi.fn() }));
  const tx = {
    select: (fields?: { source?: unknown; id?: unknown }) => ({
      from: (table: unknown) => {
        const rows =
          table === schema.connections
            ? [connection]
            : fields?.id
              ? [{ id: connectionId }]
              : fields?.source
                ? [{ source, pollClock: '2026-12-15 00:00:00.123456+00' }]
                : [source];
        const query = Promise.resolve(rows);
        return { where: () => Object.assign(query, { for: () => query }) };
      },
    }),
    update: () => ({ set }),
  };
  const db = { tenant: vi.fn(async (_ws, run) => run(tx)) } as unknown as TenantDb;
  const connector = {
    ...createDiscourseConnector(),
    backfill: vi.fn(async () => ({
      fragments: [],
      activities: [],
      presence: [],
      stats: {},
      nextCursor: null,
    })),
  };
  vi.mocked(ingestTransaction).mockRejectedValue(new IngestFenceBusyError());
  const ctx = {
    db,
    now: () => now,
    log: vi.fn(),
    enqueue: vi.fn(),
    jobId: 'presence',
    jobName: 'presence.poll',
  };
  await expect(
    presenceJobs({ connectorFor: () => connector }).poll.run(
      { workspaceId: 'workspace', connectionId },
      ctx,
    ),
  ).resolves.toBeUndefined();
  expect(set).toHaveBeenCalledExactlyOnceWith({ nextPollAt: expect.any(Date) });
  const patch = set.mock.calls[0]?.[0] as unknown as { nextPollAt: Date };
  expect(patch.nextPollAt.getTime() - now.getTime()).toBeGreaterThanOrEqual(1000);
  expect(patch.nextPollAt.getTime() - now.getTime()).toBeLessThanOrEqual(5000);
  expect(ctx.log).toHaveBeenCalledWith('presence: poll deferred', { connection_id: connectionId });
});
