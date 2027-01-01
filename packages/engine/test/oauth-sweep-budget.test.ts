import { randomUUID } from 'node:crypto';
import type { TenantDb, Tx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { describe, expect, it, vi } from 'vitest';
import { ACT_JOURNAL_SWEEP_BATCH_SIZE, sweepActJournal } from '../src/act-journal.js';
import { sweepFeedback } from '../src/agent-feedback.js';
import { sweepEphemeralReferences } from '../src/gateway-ephemeral.js';
import { sweepToolIdempotency } from '../src/idempotency.js';
import {
  ACT_JOURNAL_SWEEP_MAX_BATCHES,
  OAUTH_SWEEP_BATCH_SIZE,
  OAUTH_SWEEP_MAX_BATCHES,
  oauthSweepJob,
  sweepHeldDeliveries,
  sweepOAuthStates,
  sweepTrustedIssuerJtis,
} from '../src/oauth-jobs.js';

type Sweep = (tx: Tx) => Promise<number>;

function context(result: (sweep: Sweep) => number) {
  const sweeper = vi.fn(async (sweep: Sweep) => result(sweep));
  const ctx: JobContext = {
    db: { sweeper } as unknown as TenantDb,
    jobId: randomUUID(),
    jobName: 'oauth.sweep',
    now: () => new Date(),
    enqueue: vi.fn(),
    log: vi.fn(),
  };
  const batches = (sweep: Sweep) => sweeper.mock.calls.filter(([fn]) => fn === sweep).length;
  return { ctx, sweeper, batches };
}

describe('OAuth sweep job budget', () => {
  it.each([0, 1000])(
    'stops each table at a short batch or its invocation cap (batch result %s)',
    async (count) => {
      const { ctx, sweeper, batches } = context(() => count);
      const job = oauthSweepJob();
      expect(job.tenant).toBe(false);
      expect(job.schema.safeParse({ workspaceId: randomUUID() }).success).toBe(false);
      expect(job.queue).toEqual({ policy: 'singleton', retryLimit: 0, expireInSeconds: 300 });
      expect(job.work).toEqual({ localConcurrency: 1 });
      await job.run({}, ctx);
      expect(OAUTH_SWEEP_BATCH_SIZE).toBe(1000);
      expect(OAUTH_SWEEP_MAX_BATCHES).toBe(20);
      expect(ACT_JOURNAL_SWEEP_BATCH_SIZE).toBe(1000);
      expect(ACT_JOURNAL_SWEEP_MAX_BATCHES).toBe(20);
      // Keep the existing two families' budgets; the journal has a separate cap.
      expect(batches(sweepOAuthStates)).toBe(count === 0 ? 1 : 20);
      expect(batches(sweepToolIdempotency)).toBe(count === 0 ? 1 : 20);
      expect(batches(sweepEphemeralReferences)).toBe(count === 0 ? 1 : 20);
      expect(batches(sweepActJournal)).toBe(count === 0 ? 1 : 20);
      expect(batches(sweepTrustedIssuerJtis)).toBe(count === 0 ? 1 : 20);
      expect(batches(sweepHeldDeliveries)).toBe(count === 0 ? 1 : 20);
      expect(batches(sweepFeedback)).toBe(count === 0 ? 1 : 20);
      expect(sweeper).toHaveBeenCalledTimes(count === 0 ? 7 : 140);
      expect(ctx.log).toHaveBeenCalledWith('OAuth attempt retention sweep', {
        deleted: count === 0 ? 0 : 20_000,
        batches: count === 0 ? 1 : 20,
      });
    },
  );

  it.each([
    ['attempts', sweepOAuthStates],
    ['receipts', sweepToolIdempotency],
    ['journal', sweepActJournal],
    ['ephemeral', sweepEphemeralReferences],
    ['issuer jtis', sweepTrustedIssuerJtis],
    ['held deliveries', sweepHeldDeliveries],
    ['feedback', sweepFeedback],
  ] as const)('caps a full %s backlog independently of the other tables', async (_name, full) => {
    const { ctx, sweeper, batches } = context((sweep) => (sweep === full ? 1000 : 0));
    await oauthSweepJob().run({}, ctx);
    for (const sweep of [
      sweepOAuthStates,
      sweepHeldDeliveries,
      sweepToolIdempotency,
      sweepActJournal,
      sweepEphemeralReferences,
      sweepTrustedIssuerJtis,
      sweepFeedback,
    ]) {
      expect(batches(sweep)).toBe(sweep === full ? 20 : 1);
    }
    expect(sweeper).toHaveBeenCalledTimes(26);
  });

  it('stops the journal after a non-empty short batch', async () => {
    let remaining = 1001;
    const { ctx, batches } = context((sweep) => {
      if (sweep !== sweepActJournal) return 0;
      const count = Math.min(remaining, 1000);
      remaining -= count;
      return count;
    });
    await oauthSweepJob().run({}, ctx);
    expect(remaining).toBe(0);
    expect(batches(sweepActJournal)).toBe(2);
    expect(batches(sweepOAuthStates)).toBe(1);
    expect(batches(sweepToolIdempotency)).toBe(1);
  });
});
