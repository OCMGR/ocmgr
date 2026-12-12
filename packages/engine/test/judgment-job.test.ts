import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { JudgmentError } from '@ocmgr/judgment';
import { afterEach, expect, it, vi } from 'vitest';
import * as judgments from '../src/judgment.js';
import * as keyVersion from '../src/key-version.js';
import * as match from '../src/match.js';
import {
  JUDGMENT_SHADOW_BATCH,
  JUDGMENT_SHADOW_MAX_JOBS,
  JudgmentShadowPayload,
  pipelineJobs,
} from '../src/pipeline-jobs.js';

afterEach(() => vi.restoreAllMocks());

it('logs the shadow breaker opening once without logging provider content', async () => {
  const log = vi.fn();
  const ctx: JobContext = {
    jobId: 'test',
    jobName: 'judgment.shadow',
    db: {} as TenantDb,
    now: () => new Date('2026-09-23T00:00:00Z'),
    log,
    enqueue: async () => null,
  };
  vi.spyOn(judgments, 'runShadowJudgments').mockImplementation(async (_db, _ws, _pairs, opts) => {
    // The engine suite exercises the real three-failure breaker. Here the
    // callback must reach the job logger, with only the fixed failure kind.
    const error = new JudgmentError('network');
    error.message = 'private provider content';
    opts?.onBreak?.(error);
    return null;
  });
  await pipelineJobs().judgmentShadow.run({ workspaceId: 'test', pairs: [] }, ctx);
  expect(log).toHaveBeenCalledExactlyOnceWith('pipeline: judgment circuit breaker opened', {
    kind: 'network',
  });
});

it('logs what a shadow pass reused beside what it judged', async () => {
  const log = vi.fn();
  const ctx: JobContext = {
    jobId: 'test',
    jobName: 'judgment.shadow',
    db: {} as TenantDb,
    now: () => new Date('2026-09-23T00:00:00Z'),
    log,
    enqueue: async () => null,
  };
  vi.spyOn(judgments, 'runShadowJudgments').mockResolvedValue({
    provider: 'jev',
    model: 'jev-1.13.0',
    models: ['jev-1.13.0'],
    pairs: 15,
    reused: 11,
    judged: 4,
    calls: 1,
    failures: 0,
    breakerOpen: false,
    unasked: 0,
  });
  await pipelineJobs().judgmentShadow.run({ workspaceId: 'test', pairs: [] }, ctx);
  expect(log).toHaveBeenCalledExactlyOnceWith('pipeline: judgments recorded', {
    pairs: 15,
    reused: 11,
    judged: 4,
    calls: 1,
    failures: 0,
    breaker_open: false,
  });
});

/**
 * One identity's neighbourhood cannot fan out past a fixed number of jobs:
 * four hundred pairs needing an answer is twenty jobs of fifteen, and the
 * rest wait for the next match.
 */
it('enqueues at most twenty shadow jobs of fifteen for one identity', async () => {
  const pairs = Array.from({ length: 400 }, () => ({
    a: crypto.randomUUID(),
    b: crypto.randomUUID(),
    breakdown: { signals: [] } as never,
  }));
  // No database here: that the job takes no vault fence around the match is
  // match-vault-lock-order.test.ts's, and that it defers a workspace whose
  // keys are behind is key-version.test.ts's.
  vi.spyOn(keyVersion, 'keysBehind').mockResolvedValue(false);
  vi.spyOn(match, 'matchIdentities').mockImplementation(async (_tx, _scope, options) => {
    options?.onJudgmentPairs?.(pairs);
    return { mergedMembers: [], review: { created: 0 }, links: { total: 0 } } as never;
  });
  const limits: number[] = [];
  vi.spyOn(judgments, 'pendingShadowPairs').mockImplementation(async (_tx, handed, options) => {
    limits.push(options.limit);
    return handed.slice(0, options.limit);
  });
  const sent: unknown[] = [];
  const ctx: JobContext = {
    jobId: 'test',
    jobName: 'match.identity',
    db: {} as TenantDb,
    now: () => new Date('2026-09-23T00:00:00Z'),
    log: vi.fn(),
    enqueue: async (job, payload) => {
      if (job.name === 'judgment.shadow') sent.push(payload);
      return null;
    },
  };
  await pipelineJobs().matchIdentity.run(
    {} as never,
    { workspaceId: crypto.randomUUID(), identityId: crypto.randomUUID() },
    ctx,
  );
  expect(limits).toEqual([JUDGMENT_SHADOW_BATCH * JUDGMENT_SHADOW_MAX_JOBS]);
  expect(sent).toHaveLength(JUDGMENT_SHADOW_MAX_JOBS);
  for (const payload of sent) {
    // Every one of them is a payload the queue will accept: fifteen at most.
    expect(JudgmentShadowPayload.parse(payload).pairs).toHaveLength(JUDGMENT_SHADOW_BATCH);
  }
});

it('enqueues nothing when every grey pair is already answered', async () => {
  vi.spyOn(keyVersion, 'keysBehind').mockResolvedValue(false);
  vi.spyOn(match, 'matchIdentities').mockImplementation(async (_tx, _scope, options) => {
    options?.onJudgmentPairs?.([
      { a: crypto.randomUUID(), b: crypto.randomUUID(), breakdown: { signals: [] } as never },
    ]);
    return { mergedMembers: [], review: { created: 0 }, links: { total: 0 } } as never;
  });
  vi.spyOn(judgments, 'pendingShadowPairs').mockResolvedValue([]);
  const enqueue = vi.fn(async () => null);
  await pipelineJobs().matchIdentity.run(
    {} as never,
    { workspaceId: crypto.randomUUID(), identityId: crypto.randomUUID() },
    {
      jobId: 'test',
      jobName: 'match.identity',
      db: {} as TenantDb,
      now: () => new Date('2026-09-23T00:00:00Z'),
      log: vi.fn(),
      enqueue,
    },
  );
  expect(enqueue).not.toHaveBeenCalled();
});
