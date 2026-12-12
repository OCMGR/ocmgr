/**
 * A filter value Postgres cannot cast is the caller's typo, not a database
 * failure. `state` is pg-boss's `job_state` enum and an id is a `uuid`, so
 * letting `jobs ls --state dead` and `jobs retry --id abc` reach SQL would
 * return `22P02`, which every surface classifies as `DATABASE` (exit 4,
 * "Postgres is unreachable"). A `ZodError` is `USAGE`, exit 2.
 */
import type { PgBoss } from 'pg-boss';
import { expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { listJobs, type OpsDb, previewDeadLetters, retryDeadLetters } from '../src/ops.js';

const installed = () => vi.fn().mockResolvedValue({ rows: [{ present: true }] });

it('refuses a state pg-boss does not have before asking Postgres', async () => {
  const query = installed();
  await expect(listJobs({ query } as OpsDb, { state: 'dead' })).rejects.toBeInstanceOf(ZodError);
  expect(query).not.toHaveBeenCalled();
});

it('accepts every state pg-boss has', async () => {
  for (const state of ['created', 'retry', 'active', 'completed', 'cancelled', 'failed']) {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ present: true }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(listJobs({ query } as OpsDb, { state })).resolves.toEqual([]);
  }
});

it('refuses a dead-letter id that is not a uuid before asking Postgres', async () => {
  const query = installed();
  await expect(
    previewDeadLetters({ query } as OpsDb, 'retry', { ids: ['not-a-uuid'] }),
  ).rejects.toBeInstanceOf(ZodError);
  await expect(
    retryDeadLetters({ query } as OpsDb, {} as PgBoss, { ids: ['not-a-uuid'] }),
  ).rejects.toBeInstanceOf(ZodError);
  expect(query).not.toHaveBeenCalled();
});
