import type { Tx } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ACT_JOURNAL_SWEEP_BATCH_SIZE, sweepActJournal } from './act-journal.js';
import { FEEDBACK_SWEEP_BATCH_SIZE, sweepFeedback } from './agent-feedback.js';
import { EPHEMERAL_SWEEP_BATCH_SIZE, sweepEphemeralReferences } from './gateway-ephemeral.js';
import { sweepToolIdempotency } from './idempotency.js';

export const OAUTH_SWEEP_QUEUE = 'oauth.sweep';
export const OAUTH_SWEEP_CRON = '23 * * * *';
export const OAUTH_SWEEP_BATCH_SIZE = 1000;
export const OAUTH_SWEEP_MAX_BATCHES = 20;
/** Independent of the existing OAuth and tool-receipt retention budgets. */
export const ACT_JOURNAL_SWEEP_MAX_BATCHES = 20;

/** ADR 0026: called only through db.sweeper(); RLS also enforces this cutoff. */
export async function sweepOAuthStates(tx: Tx): Promise<number> {
  // One statement, with no ciphertext read or UPDATE privilege. A concurrent
  // delete can reduce the count; remaining rows are eligible next hour.
  // Do not use FOR UPDATE/SKIP LOCKED: it requires an UPDATE grant. Contention
  // is bounded by db.sweeper()'s five-second statement timeout instead.
  const removed = await tx.execute<{ id: string }>(sql`
    delete from oauth_states
    where id in (
      select id from oauth_states
      where expires_at < now() - interval '30 days'
      order by expires_at, id
      limit ${OAUTH_SWEEP_BATCH_SIZE}
    )
    returning id
  `);
  return removed.rows.length;
}

/** ADR 0056: the database function bounds expiry and batch size itself.
 * The sweeper has EXECUTE only, no direct access to this pre-tenant auth table.
 */
export async function sweepTrustedIssuerJtis(tx: Tx): Promise<number> {
  const result = await tx.execute<{ deleted: number }>(
    sql`select public.prune_trusted_issuer_jtis() as deleted`,
  );
  return result.rows[0]?.deleted ?? 0;
}

/** #541: one resolved hold and at most 1,000 receipts per transaction.
 * Lock the hold before its receipts, matching manual recovery. The delete
 * trigger folds every outcome into its permanent summary atomically.
 */
export async function sweepHeldDeliveries(tx: Tx): Promise<number> {
  const result = await tx.execute<{ deleted: number }>(sql`
    with target as materialized (
      select h.id, h.workspace_id from destination_holds h
      where h.resolved_at < now() - interval '30 days'
        and exists (select 1 from destination_held_deliveries d
          where d.hold_id = h.id and d.workspace_id = h.workspace_id)
      order by h.resolved_at, h.id limit 1 for update skip locked
    ), removed as (
      delete from destination_held_deliveries where id in (
        select d.id from destination_held_deliveries d join target h
          on h.id = d.hold_id and h.workspace_id = d.workspace_id
        order by d.state, d.created_at, d.id limit 1000
      ) returning id
    ) select count(*)::integer as deleted from removed
  `);
  return result.rows[0]?.deleted ?? 0;
}

export function oauthSweepJob() {
  return defineSystemJob({
    name: OAUTH_SWEEP_QUEUE,
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      let deleted = 0;
      let batches = 0;
      for (; batches < OAUTH_SWEEP_MAX_BATCHES; ) {
        const count = await ctx.db.sweeper(sweepOAuthStates);
        batches++;
        deleted += count;
        if (count < OAUTH_SWEEP_BATCH_SIZE) break;
      }
      for (let i = 0; i < OAUTH_SWEEP_MAX_BATCHES; i++) {
        if ((await ctx.db.sweeper(sweepToolIdempotency)) < OAUTH_SWEEP_BATCH_SIZE) break;
      }
      for (let i = 0; i < ACT_JOURNAL_SWEEP_MAX_BATCHES; i++) {
        if ((await ctx.db.sweeper(sweepActJournal)) < ACT_JOURNAL_SWEEP_BATCH_SIZE) break;
      }
      for (let i = 0; i < 20; i++) {
        if ((await ctx.db.sweeper(sweepEphemeralReferences)) < EPHEMERAL_SWEEP_BATCH_SIZE) break;
      }
      for (let i = 0; i < OAUTH_SWEEP_MAX_BATCHES; i++) {
        if ((await ctx.db.sweeper(sweepTrustedIssuerJtis)) < OAUTH_SWEEP_BATCH_SIZE) break;
      }
      for (let i = 0; i < OAUTH_SWEEP_MAX_BATCHES; i++) {
        if ((await ctx.db.sweeper(sweepHeldDeliveries)) < OAUTH_SWEEP_BATCH_SIZE) break;
      }
      for (let i = 0; i < OAUTH_SWEEP_MAX_BATCHES; i++) {
        if ((await ctx.db.sweeper(sweepFeedback)) < FEEDBACK_SWEEP_BATCH_SIZE) break;
      }
      ctx.log('OAuth attempt retention sweep', { deleted, batches });
    },
  });
}
