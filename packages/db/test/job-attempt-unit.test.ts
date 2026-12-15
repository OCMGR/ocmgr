import { expect, it, vi } from 'vitest';
import {
  assertJobAttemptQueueAllowed,
  currentJobAttempt,
  JobAttemptTransactionError,
  StaleJobAttemptError,
  withJobAttempt,
  withJobAttemptTenantTransaction,
  withoutJobAttempt,
} from '../src/job-attempt.js';

const token = {
  schema: 'pgboss',
  name: 'ingest.backfill_page',
  id: '00000000-0000-0000-0000-000000000001',
  retryCount: 3,
  startedOn: '2026-12-15 12:34:56.123456+00',
};

it("detaches a lazy service timer without releasing the page's late callbacks", async () => {
  const seen: unknown[] = [];
  let shared!: ReturnType<typeof setInterval>;
  try {
    await withJobAttempt(
      token,
      () => {},
      async () => {
        // Service creation may be lazy, but all its future ticks are independent
        // of the page that happened to initialize it.
        shared = withoutJobAttempt(() => setInterval(() => seen.push(currentJobAttempt()), 10));
        setTimeout(() => {
          expect(() => currentJobAttempt()?.assert([])).toThrow(StaleJobAttemptError);
          seen.push('late page refused');
        }, 15);
      },
    );
    // The handler has settled. Do not turn its inherited scope into no scope.
    await vi.waitFor(() =>
      expect(seen.filter((value) => value === undefined).length).toBeGreaterThanOrEqual(2),
    );
    expect(seen).toContain('late page refused');
  } finally {
    clearInterval(shared);
  }
});

it('rejects queue work in a tenant callback but allows sibling heartbeat and post-commit work', async () => {
  await withJobAttempt(
    token,
    () => {},
    async () => {
      const heartbeat = Promise.resolve().then(() => assertJobAttemptQueueAllowed());
      await withJobAttemptTenantTransaction(async () => {
        expect(() => assertJobAttemptQueueAllowed()).toThrow(JobAttemptTransactionError);
        await heartbeat;
      });
      expect(() => assertJobAttemptQueueAllowed()).not.toThrow();
    },
  );
});

it('retains the exact immutable claim in late work and isolates concurrent attempts', async () => {
  let late!: () => Promise<string | undefined>;
  const refused = vi.fn();
  const result = await Promise.all(
    [3, 4].map((retryCount) =>
      withJobAttempt({ ...token, retryCount }, refused, async () => {
        await Promise.resolve();
        const attempt = currentJobAttempt();
        expect(attempt?.token.retryCount).toBe(retryCount);
        expect(Object.isFrozen(attempt?.token)).toBe(true);
        if (retryCount === 3) {
          const promise = Promise.resolve().then(() => currentJobAttempt()?.token.startedOn);
          late = () => promise;
        }
        expect(attempt?.query.sql).toContain('for update');
        expect(attempt?.query.params).toContain(token.startedOn);
        expect(() => attempt?.assert([])).toThrow(StaleJobAttemptError);
        expect(() => attempt?.assert([{}])).not.toThrow();
        return attempt?.token.retryCount;
      }),
    ),
  );
  expect(result).toEqual([3, 4]);
  expect(await late()).toBe(token.startedOn);
  expect(currentJobAttempt()).toBeUndefined();
  expect(refused).toHaveBeenCalledTimes(2);
});

it('fails closed on missing fetch metadata or an unsupported queue/schema', () => {
  for (const invalid of [
    { ...token, startedOn: '' },
    { ...token, retryCount: Number.NaN },
    { ...token, schema: 'pgboss; select 1' },
    { ...token, name: 'route.deliver' },
  ])
    expect(() =>
      withJobAttempt(
        invalid,
        () => {},
        () => {},
      ),
    ).toThrow();
});
