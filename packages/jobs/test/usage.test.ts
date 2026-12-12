/**
 * What a job does while a workspace is over its usage cap (ADR 0018).
 *
 * A cap is not a blip. It is cleared when somebody raises the limit or when
 * the calendar month turns over — minutes away at best, weeks away at worst —
 * so re-sending every deferred job once a minute for the life of the cap would
 * cost a tenant transaction and a `readUsageLimit` per minute per deferred job
 * for days. The wait grows, and the payload it grows on is carried through
 * untouched, because a deferred backfill page that lost its cursor would
 * re-read the source from the beginning.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineSystemJob, type JobContext, type JobDefinition } from '../src/define.js';

const readUsageLimit = vi.hoisted(() => vi.fn());
vi.mock('@ocmgr/db', () => ({ readUsageLimit }));

const { CAP_DEFER_MAX_SECONDS, capDeferralDelay, deferForUsageCap } = await import(
  '../src/usage.js'
);

const Payload = z.object({
  workspaceId: z.uuid(),
  cursor: z.string(),
  capDeferrals: z.number().int().min(0).optional(),
});
type Payload = z.infer<typeof Payload>;

const job: JobDefinition<Payload> = defineSystemJob({
  name: 'test.deferrable',
  schema: Payload,
  run: async () => {},
});

const WORKSPACE = '00000000-0000-4000-8000-000000000001';

/** Records what was enqueued; nothing here touches Postgres. */
function context(): { ctx: JobContext; sent: { payload: Payload; startAfter: unknown }[] } {
  const sent: { payload: Payload; startAfter: unknown }[] = [];
  const ctx = {
    jobId: 'j',
    jobName: job.name,
    db: { tenant: async (_id: string, fn: (tx: unknown) => unknown) => fn({}) },
    now: () => new Date('2026-09-17T00:00:00Z'),
    log: () => {},
    enqueue: async (_job: unknown, payload: unknown, options?: { startAfter?: unknown }) => {
      sent.push({ payload: payload as Payload, startAfter: options?.startAfter });
      return 'id';
    },
  } as unknown as JobContext;
  return { ctx, sent };
}

describe('the cap deferral schedule', () => {
  it('doubles from a minute to a fifteen-minute ceiling and stays there', () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(capDeferralDelay)).toEqual([
      60,
      120,
      240,
      480,
      CAP_DEFER_MAX_SECONDS,
      CAP_DEFER_MAX_SECONDS,
      CAP_DEFER_MAX_SECONDS,
    ]);
  });

  it('treats a missing or nonsense counter as the first deferral', () => {
    expect(capDeferralDelay(Number.NaN)).toBe(60);
    expect(capDeferralDelay(-3)).toBe(60);
  });
});

describe('deferForUsageCap', () => {
  it('does nothing at all with billing off, whatever the limit says', async () => {
    readUsageLimit.mockResolvedValue({ state: 'capped' });
    const { ctx, sent } = context();
    expect(
      await deferForUsageCap(ctx, job, { workspaceId: WORKSPACE, cursor: 'page-2' }, 'off'),
    ).toBe(false);
    expect(sent).toEqual([]);
  });

  it('lets the job run when the workspace is inside its limit', async () => {
    readUsageLimit.mockResolvedValue({ state: 'ok' });
    const { ctx, sent } = context();
    expect(
      await deferForUsageCap(ctx, job, { workspaceId: WORKSPACE, cursor: 'page-2' }, 'polar'),
    ).toBe(false);
    expect(sent).toEqual([]);
  });

  it('re-sends with a growing wait, the payload intact, and a counter the schema accepts', async () => {
    readUsageLimit.mockResolvedValue({ state: 'capped' });
    const { ctx, sent } = context();
    let payload: Payload = { workspaceId: WORKSPACE, cursor: 'page-2' };
    for (let i = 0; i < 6; i += 1) {
      expect(await deferForUsageCap(ctx, job, payload, 'polar')).toBe(true);
      // The next attempt reads the payload back through the job's own schema,
      // which must preserve the counter so the wait keeps growing.
      payload = job.schema.parse(sent.at(-1)?.payload);
    }
    expect(sent.map((s) => s.startAfter)).toEqual([60, 120, 240, 480, 900, 900]);
    expect(sent.map((s) => s.payload.cursor)).toEqual(Array(6).fill('page-2'));
    expect(sent.map((s) => s.payload.capDeferrals)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
