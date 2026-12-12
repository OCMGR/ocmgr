import { describe, expect, it } from 'vitest';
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
