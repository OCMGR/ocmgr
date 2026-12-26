/**
 * `events.sweep`, `events.publish_drain` and `events.publish` get a recorded
 * event to Outpost without anybody asking.
 *
 * Workspace drains do first attempts and individual children do retries.
 * `events.sweep` discovers workspaces once a minute; their lanes claim and
 * drain the backlog without waiting for another sweep. An earlier version had the
 * publish queue and nothing that ever sent to it, which meant a live install
 * recorded events perfectly and delivered none of them until a person ran
 * `ocmgr events publish` — a webhook feature with a human in the loop.
 *
 * The sweep's cost of admission was migration 0037: a cross-workspace read is
 * exactly what ADR 0004 forbids, so it gets a role that can see eligibility columns of
 * one table and nothing else, in the shape `ocmgr_key_resolver` already
 * established for API keys. Read that migration before changing this.
 *
 * The event queues:
 *
 * | queue | dedupe | retry | policy |
 * |---|---|---|---|
 * | `events.publish` (ws, outbound_event) | `outbound_events.id`, as the `singletonKey` and as Outpost's idempotency key | 8, 10 s → 4 h | short, 8 |
 *
 * Three things about it that are not obvious from that row.
 *
 * **It is a system job, not a tenant job.** Its payload names a workspace, and
 * `defineJob` would open one tenant transaction and hold it for the handler's
 * whole run — which is exactly wrong when the middle step is an HTTP call to
 * another container. `route.deliver` is a system job for the same reason and
 * with the same consequence: the tenant boundary is crossed three times through
 * `ctx.db.tenant` instead of once, which is the same boundary, just narrower.
 *
 * **Eight retries from ten seconds to four hours is Outpost being down, not a
 * destination being down.** Per-destination delivery, backoff and auto-disable
 * are Outpost's entire job (ADR 0017); what this queue is retrying is the hop
 * from us to it, which fails when the `events` profile is restarting or the
 * container has not come up yet. The four-hour ceiling is not reached by eight
 * retries from ten seconds: the n-th wait is 10 s × 2^n to 10 s × 2^(n+1), so
 * the eight waits total roughly 42–85 minutes, plus attempt time. Longer
 * outages need `ocmgr events publish` recovery (test/jobs.test.ts pins the
 * figure https://ocmgr.com/docs/events/operations quotes).
 *
 * **A 4xx is not retried.** Outpost refusing a topic it was not configured with
 * will refuse it identically on the eighth attempt; the row keeps `last_error`,
 * `ocmgr events list --status failed` shows it, and `/v1/ops` counts it.
 * Spending the retry window proving that the same bytes are still the wrong shape is
 * how a real outage gets buried under a configuration mistake.
 */
import { isDatabaseFailoverError, movementPaused } from '@ocmgr/db';
import {
  deferWhilePaused,
  defineSystemJob,
  enqueueBatch,
  type JobContext,
  pauseDeferralsField,
  type SystemJobDefinition,
} from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { BoundaryProbeError, type BoundarySweep } from './boundary.js';
import { HELD_SLICE_MS, processHeldPage } from './held.js';
import {
  adoptPublishOwner,
  claimAutomaticPublish,
  EVENT_PUBLISH_MAX_ATTEMPTS,
  releasePublishOwner,
} from './log.js';
import { mcpRetryDue, publishMcpEvent } from './mcp-delivery.js';
import { closeMcpFailures } from './mcp-once.js';
import { sweepMcpSubscriptions } from './mcp-subscriptions.js';
import type { EventsClient } from './outpost.js';
import { publicationsBackfillJob } from './publications-backfill.js';
import { publishEvent } from './publish.js';
import { publishBatchJob, publishRetryOptions } from './publish-batch.js';

export const EventsPublishPayload = z.object({
  workspaceId: z.uuid(),
  eventId: z.uuid(),
  /** A pause deferral changes queue rows but keeps the publish owner. */
  ownerJobId: z.uuid().optional(),
  /** Transfer a batch claim to this queue row before attempting. */
  adoptOwner: z.boolean().optional(),
  childOwnerJobId: z.uuid().optional(),
  retryOffset: z
    .number()
    .int()
    .min(1)
    .max(EVENT_PUBLISH_MAX_ATTEMPTS - 1)
    .optional(),
  ...pauseDeferralsField,
});
export type EventsPublishPayload = z.infer<typeof EventsPublishPayload>;

export const EVENTS_SWEEP_DB_RECOVERIES = 3;
export const EventsSweepPayload = z
  .object({
    dbRecoveries: z.number().int().min(0).max(EVENTS_SWEEP_DB_RECOVERIES).optional(),
  })
  .loose();
export type EventsSweepPayload = z.infer<typeof EventsSweepPayload>;

/**
 * Every minute, not every five.
 *
 * The sweep is not a safety net behind a fast path — it *is* the path from a
 * committed event to Outpost, because nothing else enqueues one. So its period
 * is the feature's latency, and "your webhook arrives within five minutes" is
 * not a webhook. A minute is: one loose index scan returning workspace ids,
 * independent of backlog depth.
 */
export const EVENTS_SWEEP_CRON = '* * * * *';
export const EVENTS_SWEEP_QUEUE = 'events.sweep';
/** Cron and re-arm share job_i4's five-second slot, including completed jobs. */
export const EVENTS_SWEEP_SEND_OPTIONS = {
  singletonKey: 'events.sweep:scheduled',
  singletonSeconds: 5,
} as const;

/** Legacy event-page size, retained for callers comparing the old sweep with drains. */
export const EVENTS_SWEEP_BATCH = 1000;

/**
 * What the process supplies that the package cannot work out: a client, or the
 * honest absence of one.
 *
 * `client` returning `null` is the supported shape rather than a fault — an
 * instance with no `OUTPOST_URL` has no Outpost, and a job that arrived anyway
 * (a queue drained after the profile was turned off) completes rather than
 * failing through eight retries to reach a container nobody is running.
 * The row stays unpublished, which is true, and `GET /v1/events` still answers.
 */
export interface EventsRuntime {
  hosted?: boolean;
  client(): EventsClient | null;
  /** Probe availability, freeze workspace cutoffs and relabel a bounded historical batch. */
  prepare?(): Promise<boolean>;
  /**
   * Candidate workspaces from one loose-index seek per workspace, including
   * false positives with only owned/stopped/history rows. Exact eligibility
   * belongs to the tenant drain. The process binds this through db.eventSweep().
   *
   * Absent on a process that only enqueues; the sweep then does nothing, which
   * is correct — a handle that cannot see the backlog must not report that
   * there isn't one.
   */
  pending?(): Promise<{ workspaceId: string }[]>;
  /** Upgrade maintenance is independent of whether Outpost is configured. */
  publicationBackfillPending?(): Promise<boolean>;
  heldPending?(): Promise<{ workspaceId: string; holdId: string }[]>;
  discoverHeld?(): Promise<void>;
  /**
   * Release unfinished nonterminal rows whose owning publish job stopped
   * claiming them for three hours, preserving attempts, so `pending`
   * offers them again. Absent where `pending` is.
   */
  reclaim?(): Promise<number>;
  /** `OCMGR_PUBLIC_URL`, for the Common Room payloads' link fields. */
  publicUrl?(): string | undefined;
  /**
   * Disable every workspace's enabled destinations outside the delivery egress
   * boundary (`sweepDeliveryBoundary`), or `null` when there is nothing to
   * enforce. Run by the first sweep a process handles, and again by each later
   * one until a walk completes. Each call walks for at most
   * `budgetMs` from `after` and says in `next` where the next should resume
   *. Absent where `pending` is.
   */
  boundary?(slice: { after?: string; budgetMs: number }): Promise<BoundarySweep | null>;
  /**
   * The safe summary of a failure for a log line — the engine's
   * `failureSummary`, which the process supplies because this package cannot
   * depend on the engine. Without it only the error's class is logged: an SDK
   * or driver message can carry a URL, a credential or a query.
   */
  describeFailure?(error: unknown): Record<string, unknown>;
}

/** How many disabled destinations a sweep names in its log line. */
const BOUNDARY_LOGGED = 20;

/**
 * How long one sweep spends walking the delivery boundary. The
 * sweep expires at 120 s, so a walk over thousands of workspaces is done a
 * quarter of that at a time, from where the last slice stopped, after the
 * sweep's publishing is enqueued, and the sweep re-arms itself
 * in five seconds while there is more.
 */
export const BOUNDARY_SLICE_MS = 30_000;

// One seek in the pending index skips a workspace's entire ordinary backlog.
async function nextMcpWorkspace(ctx: JobContext, after?: string) {
  return ctx.db.sweeper(async (tx) => {
    const result = await tx.execute<{ id: string }>(sql`
      select workspace_id as id from mcp_event_deliveries
      where published_at is null and failed_at is null
        ${after ? sql`and workspace_id > ${after}::uuid` : sql``}
      order by workspace_id limit 1`);
    return result.rows[0]?.id;
  });
}

// Seek erasures by topic, then deliveries by (workspace_id, event_id, principal).
// A principal beyond the page in any one event cannot make the combined page.
export function pausedMcpDeliveriesQuery(now: Date, afterPrincipal: string, limit: number) {
  return sql`
    select principal, event_id, attempts, n::int from (
      select d.*, dense_rank() over (order by principal) as group_number,
        row_number() over (partition by principal order by last_attempt_at nulls first, event_id) as n
      from outbound_events e cross join lateral (
        select event_id, principal, attempts, last_attempt_at from mcp_event_deliveries
        where workspace_id = e.workspace_id and event_id = e.id and principal > ${afterPrincipal}
          and published_at is null and failed_at is null and ${mcpRetryDue(now)}
        order by principal limit ${limit}
      ) d
      where e.topic = 'member.redacted'
    ) ranked where group_number <= ${limit} and n <= 10 order by principal, n`;
}

export function eventsJobs(runtime: EventsRuntime) {
  const publicationsBackfill = publicationsBackfillJob();
  /** Whether this process has completed one walk of the delivery boundary. */
  let boundaryWalked = false;
  /** Where the walk in progress resumes: the last workspace it asked about. */
  let boundaryAfter: string | undefined;
  const describeFailure = (err: unknown): Record<string, unknown> =>
    runtime.describeFailure?.(err) ?? {
      error_class: err instanceof Error ? err.constructor.name : typeof err,
    };
  const publish = defineSystemJob({
    name: 'events.publish',
    schema: EventsPublishPayload,
    // pg-boss's jittered exponential backoff: `retryDelay * (2^(n+1)/2 +
    // 2^(n+1)/2 * random)` for retry_count n from 0, so the first wait is
    // 10–20 s, the eighth 21–43 min, and none reaches the 4 h cap.
    queue: {
      // Retry children coalesce while waiting; ownership/adoption prevents a
      // competing child from sending after the first child has taken the row.
      policy: 'short',
      retryLimit: EVENT_PUBLISH_MAX_ATTEMPTS - 1,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 14_400,
      expireInSeconds: 120,
    },
    work: { localConcurrency: 8 },
    // One pending publish per event. See the queue policy above.
    sendOptions: (payload) => ({
      singletonKey: payload.eventId,
      ...(payload.retryOffset === undefined ? {} : publishRetryOptions(payload.retryOffset)),
    }),
    run: async (payload, ctx: JobContext) => {
      // The owner survives pause deferrals, which enqueue a different queue row.
      // A late duplicate sweep cannot claim an event already owned by a retry.
      const ownerJobId = payload.adoptOwner
        ? (payload.childOwnerJobId ?? ctx.jobId)
        : (payload.ownerJobId ?? ctx.jobId);
      if (
        payload.adoptOwner &&
        (!payload.ownerJobId ||
          !(await ctx.db.tenant(payload.workspaceId, (tx) =>
            adoptPublishOwner(tx, payload.eventId, payload.ownerJobId as string, ownerJobId),
          )))
      )
        return;
      const client = runtime.client();
      if (client === null) {
        // This owner will not run again. An unattempted row becomes sweepable
        // again when delivery returns; an attempted one keeps explicit
        // recovery, which a still-recorded owner would refuse.
        await ctx.db.tenant(payload.workspaceId, (tx) =>
          releasePublishOwner(tx, payload.eventId, ownerJobId),
        );
        ctx.log('events: no delivery service configured, leaving the event unpublished', {
          event_id: payload.eventId,
        });
        return;
      }
      const claimed = await ctx.db.tenant(payload.workspaceId, (tx) =>
        claimAutomaticPublish(tx, payload.eventId, ownerJobId),
      );
      if (claimed === undefined) return;
      // Remove pause waits from the global sweep before deferring: a paused
      // tenant must not occupy the oldest page forever and starve other tenants.
      const deferralContext: JobContext = {
        ...ctx,
        async enqueue(job, next, options) {
          const id = await ctx.enqueue(job, next, options);
          // A late sweep duplicate can occupy the short queue's waiting slot.
          // It will reject our ownership; keep this owner retryable until a
          // deferred child carrying its ownerJobId has actually been enqueued.
          if (id === null) throw new Error('event pause deferral was coalesced; retry its owner');
          return id;
        },
      };
      if (
        claimed.topic !== 'member.redacted' &&
        (await deferWhilePaused(
          deferralContext,
          publish,
          {
            ...payload,
            ownerJobId,
            adoptOwner: false,
            ...(payload.retryOffset !== undefined && claimed.attempts > 0
              ? { retryOffset: claimed.attempts }
              : {}),
          },
          runtime.hosted,
        ))
      )
        return;
      const outcome = await publishEvent(
        (fn) => ctx.db.tenant(payload.workspaceId, fn),
        payload.workspaceId,
        payload.eventId,
        client,
        {
          automaticJobId: ownerJobId,
          now: ctx.now,
          log: ctx.log,
          publicUrl: runtime.publicUrl?.(),
        },
      );
      if (outcome.status === 'failed') {
        if (!outcome.retryable) {
          ctx.log('events: the delivery service refused this event and will refuse it again', {
            event_id: payload.eventId,
            error: outcome.error,
          });
          return;
        }
        // Throwing is how pg-boss is told to retry; the reason is already on
        // the row, so the message here is for the log rather than the record.
        throw new Error(
          `publishing ${payload.eventId} to the delivery service failed: ${outcome.error}`,
        );
      }
      if (outcome.status === 'not_found') {
        ctx.log('events: no such event in this workspace', { event_id: payload.eventId });
      }
    },
  });

  const held = defineSystemJob({
    name: 'events.held',
    schema: z.object({ workspaceId: z.uuid(), holdId: z.uuid() }),
    queue: {
      policy: 'stately',
      retryLimit: 8,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 120,
    },
    work: { localConcurrency: 2 },
    sendOptions: (p) => ({ singletonKey: `${p.workspaceId}:${p.holdId}` }),
    run: async (p, ctx: JobContext) => {
      const client = runtime.client();
      if (!client) return;
      // Pages back to back for one slice: a re-enqueue per page costs at
      // least a second of pg-boss latency, longer than a page takes.
      const started = performance.now();
      const sliceExpired = () => performance.now() - started >= HELD_SLICE_MS;
      let more: boolean;
      let pages = 0;
      do {
        more = await processHeldPage(
          (fn) => ctx.db.tenant(p.workspaceId, fn),
          client,
          p.workspaceId,
          p.holdId,
          ctx.now,
          runtime.publicUrl?.(),
          { signal: ctx.signal, hosted: runtime.hosted, sliceExpired },
        );
        pages++;
      } while (more && !ctx.signal?.aborted && !sliceExpired());
      if (more && !ctx.signal?.aborted) await ctx.enqueue(held, p, { startAfter: 1 });
      ctx.log('events: held delivery page processed', { hold_id: p.holdId, more, pages });
    },
  });

  const { publishBatch, publishDrain } = publishBatchJob(runtime, publish);

  /**
   * The thing that makes a recorded event a published one without a person.
   *
   * Until this existed the answer to "when does my webhook fire?" was "when
   * somebody runs `ocmgr events publish`", which is not an answer. It is a
   * *system* job because the whole point is that it has no workspace: it asks
   * which workspaces have a backlog and enqueues tenant batches afterwards.
   *
   * Two operational properties:
   *
   * **Publication expansion runs without Outpost.** The maintenance check runs
   * first; delivery discovery still returns immediately when Outpost is absent.
   *
   * **One sweep per five-second slot.** Cron and re-arm share a throttled
   * key, including completed jobs. Transient DB failures get up to three
   * five-second re-arms; cron remains the backstop if enqueue also fails.
   * A sweep outlasting its slot can still accumulate queued sweeps.
   * Workspace lanes drain their own backlogs without another sweep.
   * History preparation and boundary walks also re-arm this job.
   */
  const sweep: SystemJobDefinition<EventsSweepPayload> = defineSystemJob({
    name: EVENTS_SWEEP_QUEUE,
    schema: EventsSweepPayload,
    // Keep the installed policy. Only scheduled sends are throttled; direct
    // enqueue callers retain their immediate, unthrottled behavior.
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (payload, ctx: JobContext) => {
      try {
        await runSweep(ctx);
      } catch (error) {
        if (
          !ctx.signal?.aborted &&
          isDatabaseFailoverError(error) &&
          (payload.dbRecoveries ?? 0) < EVENTS_SWEEP_DB_RECOVERIES
        ) {
          try {
            await ctx.enqueue(
              sweep,
              { dbRecoveries: (payload.dbRecoveries ?? 0) + 1 },
              {
                ...EVENTS_SWEEP_SEND_OPTIONS,
                startAfter: 5,
                singletonNextSlot: true,
              },
            );
          } catch {
            // A failed enqueue cannot replace the cron backstop. Keep the
            // original failure visible; do not loop against an unavailable DB.
          }
        }
        throw error;
      }
    },
  });

  async function runSweep(ctx: JobContext): Promise<void> {
    if (await runtime.publicationBackfillPending?.()) await ctx.enqueue(publicationsBackfill, {});
    if (runtime.client() === null || runtime.pending === undefined) return;
    const moreHistory = (await runtime.prepare?.()) ?? false;
    const reclaimed = (await runtime.reclaim?.()) ?? 0;
    if (reclaimed > 0) ctx.log('events: reclaimed from dead publish owners', { reclaimed });
    const workspaces = new Set((await runtime.pending()).map((row) => row.workspaceId));
    // Always offer both lanes, including the first successful sweep after
    // failures. A missing drain is recreated immediately; an already queued
    // lane coalesces in pg-boss. No process-local success cache or queue read
    // can hide a broken chain, including after another worker's failure.
    await enqueueBatch(
      ctx,
      publishDrain,
      [...workspaces].flatMap((workspaceId) =>
        ([0, 1] as const).map((lane) => ({ workspaceId, lane })),
      ),
    );
    // The window is an outbox: a crashed enable cannot strand a decision.
    // Auto-disables are discovered without paging destination attempt histories.
    try {
      await runtime.discoverHeld?.();
      const heldWindows = (await runtime.heldPending?.()) ?? [];
      await enqueueBatch(ctx, held, heldWindows);
    } catch (error) {
      ctx.log('events: held destination discovery will retry', describeFailure(error));
    }
    /*
     * Then the delivery boundary, after this sweep's publishing is enqueued
     * rather than before it: a slice can take its whole budget,
     * and the backlog must not wait for it. That order is safe because each
     * publish checks its own workspace's destinations first.
     */
    if (runtime.client()?.upsertMcpDestination) await ctx.enqueue(mcpSweep, {});
    const walkMore = await walkBoundarySlice(ctx);
    if (workspaces.size === 0 && !moreHistory && !walkMore) return;
    ctx.log('events: swept', { workspaces: workspaces.size, lanes: workspaces.size * 2 });
    if (moreHistory || walkMore) {
      // Drains sustain backlog progress. Only bounded preparation/boundary
      // walks need another sweep. If cron already took this slot (even if
      // completed), pg-boss tries the next slot. Null means it too is covered.
      await ctx.enqueue(
        sweep,
        {},
        {
          ...EVENTS_SWEEP_SEND_OPTIONS,
          startAfter: 5,
          singletonNextSlot: true,
        },
      );
    }
  }

  /**
   * Once per process: every workspace's destinations outside the delivery
   * boundary, disabled. The per-publish check cannot reach a
   * destination whose retries the delivery service scheduled before an
   * upgrade to deny, or one created with its own admin key for a workspace
   * that is not publishing. The walk goes a slice per sweep, resuming where
   * the last stopped, so it neither outlives the sweep nor holds up
   * publishing. A slice that fails is logged and tried again by
   * the next sweep from the same place; publishing goes on, because each
   * publish still checks its own workspace first. A workspace created behind
   * the cursor while a walk is in progress is not visited by this walk: it
   * has no destinations from before the upgrade, and its own publishes check
   * it. Returns whether the walk has more to do.
   */
  async function walkBoundarySlice(ctx: JobContext): Promise<boolean> {
    if (boundaryWalked || runtime.boundary === undefined) return false;
    try {
      const walked = await runtime.boundary({
        ...(boundaryAfter !== undefined ? { after: boundaryAfter } : {}),
        budgetMs: BOUNDARY_SLICE_MS,
      });
      boundaryAfter = walked?.next;
      const walkMore = boundaryAfter !== undefined;
      boundaryWalked = !walkMore;
      if (walked !== null)
        ctx.log(
          walkMore
            ? 'events: delivery boundary enforced across a slice of workspaces; the next sweep continues'
            : 'events: delivery boundary enforced across workspaces',
          {
            workspaces: walked.workspaces,
            tenants: walked.tenants,
            disabled: walked.uncovered.length,
            destinations: walked.uncovered
              .slice(0, BOUNDARY_LOGGED)
              .map((d) => `${d.workspaceId}/${d.destinationId} (${d.type})`),
          },
        );
      return walkMore;
    } catch (err) {
      ctx.log('events: delivery boundary walk failed; the next sweep tries again', {
        ...describeFailure(err),
        // Ours, and the one thing an operator must do: the summary replaces an
        // unclassified error's message, so the hint is carried on its own.
        ...(err instanceof BoundaryProbeError ? { hint: err.message } : {}),
      });
      return false;
    }
  }

  const mcpPublish = defineSystemJob({
    name: 'events.mcp_publish',
    schema: z.object({ workspaceId: z.uuid(), eventId: z.uuid(), principal: z.string() }),
    queue: {
      policy: 'exclusive',
      retryLimit: 8,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 120,
    },
    work: { localConcurrency: 4 },
    sendOptions: (p) => ({ singletonKey: `${p.eventId}:${p.principal}` }),
    run: async (p, ctx: JobContext) => {
      const client = runtime.client();
      if (!client) return;
      await publishMcpEvent(
        (fn) => ctx.db.tenant(p.workspaceId, fn),
        p.workspaceId,
        p.eventId,
        p.principal,
        client,
        runtime.publicUrl?.() ?? 'http://localhost:3000',
        ctx.now(),
        runtime.hosted,
      );
    },
  });
  async function sweepPausedMcp(ctx: JobContext, first: string, afterPrincipal = '') {
    const pending = [];
    let remaining = 100;
    let full = false;
    let id: string | undefined = first;
    for (let i = 0; id && i < 100; i++) {
      const workspaceId = id;
      const rows = await ctx.db.tenant(workspaceId, async (tx) => {
        const result = await tx.execute<{
          principal: string;
          event_id: string;
          attempts: number;
          n: number;
        }>(pausedMcpDeliveriesQuery(ctx.now(), afterPrincipal, remaining));
        for (const row of result.rows)
          if (row.attempts >= 9) await closeMcpFailures(tx, row.principal, ctx.now(), row.event_id);
        return result.rows;
      });
      for (const row of rows) {
        if (row.n === 1) remaining--;
        full ||= row.n === 10;
        if (row.attempts < 9)
          pending.push({ workspaceId, principal: row.principal, eventId: row.event_id });
      }
      if (!remaining) {
        afterPrincipal = rows.at(-1)?.principal ?? '';
        break;
      }
      afterPrincipal = '';
      id = await nextMcpWorkspace(ctx, workspaceId);
    }
    await enqueueBatch(ctx, mcpPublish, pending);
    await ctx.enqueue(mcpReconcile, {});
    // Continue an ordinary-only workspace page at the normal sweep cadence.
    if (id || full)
      await ctx.enqueue(mcpSweep, id ? { afterWorkspace: id, afterPrincipal } : {}, {
        startAfter: pending.length ? 5 : 60,
      });
  }
  const mcpSweep: SystemJobDefinition<{
    afterWorkspace?: string | undefined;
    afterPrincipal?: string | undefined;
  }> = defineSystemJob({
    name: 'events.mcp_sweep',
    schema: z.object({
      afterWorkspace: z.uuid().optional(),
      afterPrincipal: z.string().optional(),
    }),
    queue: { policy: 'stately', retryLimit: 0, expireInSeconds: 120 },
    sendOptions: () => ({ singletonKey: 'mcp-sweep' }),
    work: { localConcurrency: 1 },
    run: async (payload, ctx: JobContext) => {
      const client = runtime.client();
      if (!client?.deleteMcpDestination) return;
      await ctx.db.sweeper((tx) =>
        tx.execute(sql`
        delete from mcp_event_deliveries where (workspace_id, event_id, principal) in (
          select workspace_id, event_id, principal from mcp_event_deliveries
          where coalesce(published_at, failed_at) < now() - interval '30 days'
          order by coalesce(published_at, failed_at) limit 1000)`),
      );
      if (runtime.hosted) {
        const first = payload.afterWorkspace ?? (await nextMcpWorkspace(ctx));
        if (first && (await ctx.db.tenant(first, (tx) => movementPaused(tx, true, ctx.now()))))
          return sweepPausedMcp(ctx, first, payload.afterPrincipal);
      }
      // Keyset rotation across principal/workspace pairs, at most ten events each.
      // The cursor travels with the job, so a different worker continues the walk.
      const groups = await ctx.db.sweeper(
        async (tx) =>
          (
            await tx.execute<{ workspaceId: string; principal: string }>(sql`
        select distinct workspace_id as "workspaceId", principal from mcp_event_deliveries
        where published_at is null and failed_at is null
          and (${payload.afterWorkspace ?? null}::uuid is null or
            (workspace_id, principal) > (${payload.afterWorkspace ?? null}::uuid, ${payload.afterPrincipal ?? ''}))
        order by workspace_id, principal limit 100`)
          ).rows,
      );
      const pending = [];
      let full = false;
      for (const group of groups) {
        await ctx.db.tenant(group.workspaceId, (tx) =>
          closeMcpFailures(tx, group.principal, ctx.now()),
        );
        const rows = await ctx.db.tenant(
          group.workspaceId,
          async (tx) =>
            (
              await tx.execute<{ workspaceId: string; eventId: string; principal: string }>(sql`
          select workspace_id as "workspaceId", event_id as "eventId", principal
          from mcp_event_deliveries where principal = ${group.principal}
            and published_at is null and failed_at is null and attempts < 9
            and ${mcpRetryDue(ctx.now())}
          order by exists (
            select 1 from outbound_events e where e.id = event_id and e.topic = 'member.created'
              and e.created_at > ${ctx.now()}::timestamptz - interval '5 minutes'
              and exists (select 1 from identities i where i.member_id = (e.payload->>'member_id')::uuid
                and i.initial_matched_at is null)
          ), last_attempt_at nulls first, event_id limit 10`)
            ).rows,
        );
        full ||= rows.length === 10;
        pending.push(...rows);
      }
      await enqueueBatch(ctx, mcpPublish, pending);
      await ctx.enqueue(mcpReconcile, {});
      if (groups.length === 100 || full) {
        const last = groups.at(-1);
        await ctx.enqueue(
          mcpSweep,
          groups.length === 100 && last
            ? { afterWorkspace: last.workspaceId, afterPrincipal: last.principal }
            : {},
          { startAfter: 5 },
        );
      }
    },
  });
  const mcpReconcile: SystemJobDefinition<{ after?: string | undefined }> = defineSystemJob({
    name: 'events.mcp_reconcile',
    schema: z.object({ after: z.uuid().optional() }),
    queue: { policy: 'stately', retryLimit: 0, expireInSeconds: 120 },
    sendOptions: () => ({ singletonKey: 'mcp-reconcile' }),
    work: { localConcurrency: 1 },
    run: async (payload, ctx: JobContext) => {
      const client = runtime.client();
      if (!client?.deleteMcpDestination) return;
      const after = await sweepMcpSubscriptions(
        ctx.db,
        client,
        payload.after,
        (workspaceId) => ctx.log('events: MCP subscription cleanup will retry', { workspaceId }),
        runtime.publicUrl?.() ?? 'http://localhost:3000',
        runtime.hosted,
      );
      if (after) await ctx.enqueue(mcpReconcile, { after }, { startAfter: 5 });
    },
  });
  return {
    publish,
    publishBatch,
    publishDrain,
    held,
    sweep,
    mcpPublish,
    mcpSweep,
    mcpReconcile,
    publicationsBackfill,
  };
}

export type EventsJobs = ReturnType<typeof eventsJobs>;
