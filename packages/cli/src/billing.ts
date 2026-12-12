/**
 * Billing, as a process sees it (ADR 0018): the wiring `serve` and `worker`
 * need, and the nightly job that makes a lost webhook stop mattering.
 *
 * Three things live here rather than anywhere more obvious, and each for the
 * same reason: this is the layer that has both an environment and a pool.
 * `packages/auth`'s billing module knows Polar and no database; `packages/db`'s
 * knows the columns and no vendor; `apps/api`'s knows routes and is handed both.
 * The reconcile job needs all four — env, pool, Polar and the queue — so it is
 * here, beside `worker.ts`, which is the only file that builds a job catalogue.
 */
import type { BillingConfig, BillingPolar, PolarLike, PolarUsageLike } from '@ocmgr/auth';
import { type BillingWriter, createBillingWriter } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import type pg from 'pg';
import { z } from 'zod';

export interface BillingHandles {
  config: BillingPolar;
  writer: BillingWriter;
  client: PolarLike;
  usageClient?: PolarUsageLike;
}

/**
 * The billing wiring for this process, or `null` when there is none.
 *
 * `null` is the answer on every self-host install and is not a failure: it is
 * `OCMGR_BILLING` unset or `off`. A `polar` mode that is *misconfigured*
 * is also `null`, with a sentence handed to `warn` — because an instance whose
 * Polar token is missing should still serve the graph it already has, and the
 * place a broken environment is meant to be discovered is `ocmgr doctor`.
 * What it must not do is start with a gate whose state it cannot determine.
 */
export async function openBilling(
  pool: pg.Pool,
  env: NodeJS.ProcessEnv = process.env,
  warn?: (message: string) => void,
): Promise<BillingHandles | null> {
  const { billingConfigProblem, billingFromEnv, createPolarClient } = await import('@ocmgr/auth');
  const problem = billingConfigProblem(env);
  if (problem !== null) {
    warn?.(`billing: off — ${problem}`);
    return null;
  }
  const config: BillingConfig = billingFromEnv(env);
  if (config.mode !== 'polar') return null;
  const client = createPolarClient(config);
  return {
    config,
    writer: createBillingWriter(pool, {
      mode: 'polar',
      log: (message, fields) =>
        warn?.(`${message}: ${fields?.workspace_id ?? 'unknown workspace'}`),
    }),
    client,
    usageClient: client,
  };
}

/**
 * Nightly, at a minute nobody else uses.
 *
 * Not on the hour, and not at midnight: a job that runs when every other cron
 * in the world runs is a job that competes with the backup for the same
 * connection pool. Any time in the small hours does, so it is an arbitrary one
 * written down once.
 */
export const BILLING_RECONCILE_CRON = '17 3 * * *';
export const BILLING_RECONCILE_QUEUE = 'billing.reconcile';

export interface ReconcileReport {
  /** Subscriptions Polar returned for our product. */
  seen: number;
  /** Workspaces whose columns were written. */
  written: number;
  /** Subscriptions whose customer names no workspace here. */
  unknown: number;
}

/**
 * Ask Polar what it believes, and write it down.
 *
 * The whole self-healing story, and it is deliberately a *pull*. Webhooks are
 * the fast path and they are not a reliable one: a delivery can be lost while a
 * container is restarting, a signature secret can be rotated at the wrong
 * moment, and Polar's retries eventually stop. So once a night the truth is
 * re-read from the vendor and applied, and the failure mode of the fast path
 * becomes "the banner is a few hours late" rather than "this customer's
 * workspace is locked and nobody knows why".
 *
 * It reads Polar's list rather than our own rows, which is what lets it heal
 * the case a "refresh what we know about" job cannot reach: a workspace whose
 * *first* webhook was the one that was lost has no customer id here at all, and
 * would never be asked about.
 *
 * No `polar_events` row is written. That table is the webhook's idempotency
 * ledger, keyed on a delivery id this job does not have; a reconcile is not a
 * delivery and inventing an id for one would make a future duplicate delivery
 * look already-applied.
 */
export async function reconcileBilling(handles: BillingHandles): Promise<ReconcileReport> {
  // Heal stored family plans even if today's Polar request subsequently fails.
  // Every fresh subscription answer is mirrored again by writePlan atomically.
  await handles.writer.mirrorFamilies();
  const { listSubscriptions, planFromSubscription, workspaceOfSubscription, readProductAllowance } =
    await import('@ocmgr/auth');
  const subscriptions = await listSubscriptions(handles.client, handles.config);
  const allowances = new Map<string, number | null>();
  for (const id of [handles.config.productStarter, handles.config.productPro])
    allowances.set(id, await readProductAllowance(handles.client, id, handles.config));
  let written = 0;
  let unknown = 0;
  for (const subscription of subscriptions) {
    const workspaceId = workspaceOfSubscription(subscription);
    if (workspaceId === null) {
      unknown += 1;
      continue;
    }
    const ok = await handles.writer.writePlan(workspaceId, {
      ...planFromSubscription(subscription, handles.config),
      includedEvents: allowances.get(String(subscription.productId)) ?? null,
    });
    if (ok) written += 1;
    else unknown += 1;
  }
  return { seen: subscriptions.length, written, unknown };
}

/**
 * The nightly job, for the worker's catalogue.
 *
 * A *system* job: it has no workspace, because it is the thing that discovers
 * which workspaces there are to have an opinion about. `retryLimit: 2` and no
 * backoff, because a Polar outage at 03:17 is a reason to try again tomorrow
 * rather than to hammer a vendor for an hour — the answer does not go stale in
 * a day and the webhook path is still live.
 */
export function billingReconcileJob(handles: BillingHandles, log?: (line: string) => void) {
  return defineSystemJob({
    name: BILLING_RECONCILE_QUEUE,
    schema: z.object({}).loose(),
    queue: { policy: 'singleton', retryLimit: 2, retryDelay: 300, expireInSeconds: 600 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const report = await reconcileBilling(handles);
      ctx.log('billing reconciled', { ...report });
      log?.(
        `billing: reconciled ${report.seen} subscription(s), ${report.written} written, ${report.unknown} unmatched`,
      );
    },
  });
}
