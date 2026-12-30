/**
 * Routing's queues:
 *
 * | queue | dedupe | retry | policy |
 * |---|---|---|---|
 * | `route.evaluate` (ws, activity) | activity | 3 | short, 8 |
 * | `route.deliver` (ws, delivery) | `deliveries` unique `(rule, activity)` | 6, 1 m → 1 h | standard, 4; 1 msg/s/channel |
 * | `route.relabel` (ws, member) | member | 2 | short, 2 |
 *
 * Evaluation inserts deliveries and can enrol question outcomes. A busy graph
 * fence defers the match. The short policy coalesces only pending jobs, so an
 * active job can enqueue its successor. Tag and tone changes each have their
 * own key. Posting retries separately.
 *
 * `route.deliver` and `route.relabel` are **system** jobs even though their
 * payloads name a workspace, and that is deliberate rather than an oversight.
 * `defineJob` opens one tenant transaction and holds it for the handler's whole
 * run, which is exactly wrong for a handler whose middle step is a network call
 * to Slack: it would sit on a pooled connection under a 30-second statement
 * timeout for as long as Slack felt like taking. These two open a transaction
 * per step, through `ctx.db.tenant`, so the boundary is the same one — it is
 * just crossed three times instead of once.
 */
import { OAuthClientError } from '@ocmgr/connector-oauth';
import type { MessagePoster } from '@ocmgr/core';
import { movementPaused, schema } from '@ocmgr/db';
import {
  deferWhilePaused,
  defineJob,
  defineSystemJob,
  type JobContext,
  JobDeferredError,
  PAUSE_DEFER_MAX_SECONDS,
  pauseDeferralsField,
} from '@ocmgr/jobs';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  BACKGROUND_FENCE_MAX_DEFERRAL_MS,
  backgroundFenceDelaySeconds,
} from './background-fence.js';
import { ConnectionConfigChangedError, DeliveryNotFoundError } from './errors.js';
import { routingScopeGeneration } from './routing/readiness.js';
import {
  clearReleased,
  connectionCanPost,
  holdForReconnect,
  releasedDeliveries,
} from './routing/reconnect-hold.js';
import { strandedDeliveries } from './routing/recovery.js';
import {
  REPLY_RULE_PAGE_SIZE,
  replyRoutingRuleIds,
  sweepReplyRoutes,
} from './routing/reply-rules.js';
import { ROUTING_DESTINATION_UNCONFIRMED } from './routing/shared.js';
import {
  ChannelPacer,
  deliver,
  deliveryDestination,
  destinationsForMember,
  evaluateActivity,
  refreshDeliveriesForMember,
  skipDelivery,
  sweepSegmentRoutes,
} from './routing.js';

export const RouteEvaluatePayload = z.object({
  workspaceId: z.uuid(),
  activityId: z.uuid(),
  activityTagged: z.boolean().optional(),
  toneWritten: z.boolean().optional(),
  deferredSince: z.iso.datetime().optional(),
});
export type RouteEvaluatePayload = z.infer<typeof RouteEvaluatePayload>;

export const RouteDeliverPayload = z.object({
  workspaceId: z.uuid(),
  deliveryId: z.uuid(),
  ...pauseDeferralsField,
});
export type RouteDeliverPayload = z.infer<typeof RouteDeliverPayload>;

/**
 * `route.segment_sweep`: with no workspace it finds the workspaces that have a
 * live segment rule and sends itself one job each; with one it turns that
 * workspace's unposted segment transitions into deliveries (ADR 0036).
 */
export const RouteSegmentSweepPayload = z.object({
  workspaceId: z.uuid().optional(),
  after: z.uuid().optional(),
});
export type RouteSegmentSweepPayload = z.infer<typeof RouteSegmentSweepPayload>;

/** Every minute: a segment rule's latency is this, and it costs one indexed read when idle. */
export const ROUTE_SEGMENT_SWEEP_CRON = '* * * * *';
export const ROUTE_REPLY_SWEEP_CRON = '*/5 * * * *';
export const RouteReplySweepPayload = RouteSegmentSweepPayload.extend({
  ruleId: z.uuid().optional(),
  ruleAfter: z.uuid().optional(),
  cursor: z.object({ occurredAt: z.iso.datetime(), id: z.uuid() }).optional(),
});

/** Workspaces one discovery pass enqueues before it continues from the last. */
const SEGMENT_SWEEP_BATCH = 200;

export const RouteRelabelPayload = z.object({
  workspaceId: z.uuid(),
  memberId: z.uuid(),
});
export type RouteRelabelPayload = z.infer<typeof RouteRelabelPayload>;

/** A poster for a destination, or the reason there cannot be one. */
export type PosterResult = { poster: MessagePoster } | { skip: string };

/**
 * What the worker supplies that the engine cannot work out for itself: a way to
 * get a poster for a connection, and this instance's public URL.
 *
 * `posterFor` returns a *reason* rather than throwing when a connection cannot
 * post — no credential available, an export importer, a connection somebody
 * deleted since the rule was written. That is a skip, not a failure: the
 * delivery records why and stops, instead of six retries over an hour proving
 * that the credential is still unavailable.
 */
export interface RoutingRuntime {
  hosted?: boolean;
  /** `signal` is the job's, for the credential read: a stopping worker starts no refresh. */
  posterFor(workspaceId: string, connectionId: string, signal?: AbortSignal): Promise<PosterResult>;
  publicUrl?: string;
  /** Shared across jobs so the per-channel second survives the job boundary. */
  pacer?: ChannelPacer;
  /**
   * How `route.segment_sweep` finds the workspaces with a live segment rule:
   * a `db.sweeper` read of five columns of `routing_rules` (migration 0097).
   * Absent in an enqueue-only process, which then sweeps nothing rather than
   * reporting that there is nothing to sweep.
   */
  workspacesWithSegmentRules?: (limit: number, after?: string) => Promise<string[]>;
}

/**
 * The routing jobs, bound to a runtime.
 *
 * A factory rather than module-level constants because the runtime is the
 * process's, not the module's: `ocmgr worker` and `serve --embedded-worker`
 * build one each, and a test builds a third against a recorded poster.
 */
export function routingJobs(runtime: RoutingRuntime) {
  const pacer = runtime.pacer ?? new ChannelPacer();
  const publicUrl = runtime.publicUrl;

  const deliverJob = defineSystemJob({
    name: 'route.deliver',
    schema: RouteDeliverPayload,
    // Six retries, jittered, from about a minute up to an hour. pg-boss's
    // backoff is `retryDelay * (2^n/2 + 2^n/2 * random)`, so the first wait is
    // 30–60s and the last is capped at the hour.
    queue: {
      retryLimit: 6,
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 120,
    },
    work: { localConcurrency: 4 },
    run: async (payload, ctx: JobContext) => {
      const destination = await ctx.db
        .tenant(payload.workspaceId, (tx) => deliveryDestination(tx, payload.deliveryId))
        .catch((error: unknown) => {
          // pg-boss sends commit independently. A rolled-back producer (or a
          // worker beating its commit) can leave a job with no visible row.
          if (error instanceof DeliveryNotFoundError) return null;
          throw error;
        });
      if (destination === null || destination.status !== 'pending') return;
      const connectionId = destination.connectionId;
      if (connectionId === null) {
        await ctx.db.tenant(payload.workspaceId, (tx) =>
          skipDelivery(tx, payload.deliveryId, ROUTING_DESTINATION_UNCONFIRMED, ctx.now(), null),
        );
        return;
      }
      // An active pause retry is still looking after this card. Otherwise the
      // stranded-delivery sweep re-offers it and eventually skips it as stale.
      if (
        await deferWhilePaused(ctx, deliverJob, payload, runtime.hosted, (tx) =>
          tx
            .update(schema.deliveries)
            .set({ updatedAt: ctx.now() })
            .where(
              and(
                eq(schema.deliveries.id, payload.deliveryId),
                eq(schema.deliveries.status, 'pending'),
              ),
            ),
        )
      )
        return;
      // A connection that cannot authenticate holds the card, no attempt
      // spent, and the job completes: reconnecting releases it
      // (routing/reconnect-hold.ts). Throwing here would dead-letter the job and
      // strand the row `pending` with nothing to enqueue it again.
      const hold = () =>
        ctx.db.tenant(payload.workspaceId, (tx) =>
          holdForReconnect(tx, payload.deliveryId, connectionId, ctx.now()),
        );
      if (await hold()) {
        ctx.log('routing: held until the connection is reconnected', {
          delivery_id: payload.deliveryId,
        });
        return;
      }
      const scopeGeneration = await ctx.db.tenant(payload.workspaceId, (tx) =>
        routingScopeGeneration(tx, connectionId),
      );
      let poster: Awaited<ReturnType<RoutingRuntime['posterFor']>>;
      try {
        poster = await runtime.posterFor(payload.workspaceId, connectionId, ctx.signal);
      } catch (error) {
        // The grant failed after the status read (revoked, expired): the token
        // client has marked the connection, so the same hold applies.
        if (
          error instanceof OAuthClientError &&
          error.reason !== 'provider' &&
          error.reason !== 'busy' &&
          (await hold())
        ) {
          ctx.log('routing: held until the connection is reconnected', {
            delivery_id: payload.deliveryId,
          });
          return;
        }
        throw error;
      }
      if ('skip' in poster) {
        await ctx.db.tenant(payload.workspaceId, (tx) =>
          skipDelivery(tx, payload.deliveryId, poster.skip, ctx.now(), connectionId),
        );
        ctx.log('routing: delivery skipped before any attempt', {
          delivery_id: payload.deliveryId,
          reason: poster.skip,
        });
        return;
      }
      const outcome = await deliver(ctx.db, payload.workspaceId, payload.deliveryId, {
        poster: poster.poster,
        connectionId,
        scopeGeneration,
        pacer,
        now: ctx.now,
        log: ctx.log,
        ...(publicUrl !== undefined ? { publicUrl } : {}),
      });
      if (outcome.status === 'retry_after') {
        // Slack named a wait. pg-boss's backoff cannot take a number the vendor
        // chose, so the job re-sends itself with `startAfter` and returns
        // *successfully* — burning one of six retries on a wait we were asked
        // to make would spend the retry budget on politeness. What bounds the
        // loop is `deliveries.attempts`, which `deliver` has already bumped.
        await ctx.enqueue(deliverJob, payload, { startAfter: outcome.seconds });
        ctx.log('routing: rate limited, retrying later', {
          delivery_id: payload.deliveryId,
          seconds: outcome.seconds,
        });
        return;
      }
      if (outcome.status === 'sent' && outcome.outdated !== undefined)
        await ctx.enqueue(relabel, {
          workspaceId: payload.workspaceId,
          memberId: outcome.outdated,
        });
      // A retryable failure is thrown, so pg-boss counts the attempt and
      // eventually dead-letters it. A skip is not: it is the final answer.
      if (outcome.status === 'failed') throw new Error(outcome.reason);
    },
  });

  const evaluate = defineJob({
    name: 'route.evaluate',
    schema: RouteEvaluatePayload,
    queue: { policy: 'short', retryLimit: 3, retryDelay: 5, retryBackoff: true },
    // Leave the tenant transaction before deferring. Eight waiting jobs
    // could otherwise tie up most of the pool.
    work: { localConcurrency: 8 },
    sendOptions: (payload) => ({
      singletonKey: payload.toneWritten
        ? `tone:${payload.activityId}`
        : payload.activityTagged
          ? `tag:${payload.activityId}`
          : payload.activityId,
    }),
    run: async (tx, payload, ctx: JobContext) => {
      const now = ctx.now();
      const result = await evaluateActivity(tx, payload.activityId, {
        tryFence:
          !payload.deferredSince ||
          now.getTime() - Date.parse(payload.deferredSince) < BACKGROUND_FENCE_MAX_DEFERRAL_MS,
        activityTagged: payload.activityTagged === true,
        toneWritten: payload.toneWritten === true,
      });
      if (result.busy)
        throw new JobDeferredError(async () => {
          await ctx.enqueue<RouteEvaluatePayload>(
            evaluate,
            { ...payload, deferredSince: payload.deferredSince ?? now.toISOString() },
            { startAfter: backgroundFenceDelaySeconds() },
          );
        });
      if (result.matched.length === 0) return;
      ctx.log('routing: matched', {
        activity_id: payload.activityId,
        rules: result.matched.length,
        created: result.created.length,
        replays: result.existing,
      });
      for (const created of result.created) {
        await ctx.enqueue(deliverJob, {
          workspaceId: payload.workspaceId,
          deliveryId: created.deliveryId,
        });
      }
    },
  });

  /**
   * Edit the cards already posted about a member, after the graph changed its
   * mind about who they are.
   *
   * Coalesced on the member: a bulk-accept that merges forty pairs should send
   * one edit pass per person, not one per link.
   */
  const relabel = defineSystemJob({
    name: 'route.relabel',
    schema: RouteRelabelPayload,
    queue: { policy: 'short', retryLimit: 5, retryDelay: 30, retryBackoff: true },
    work: { localConcurrency: 2 },
    sendOptions: (payload) => ({ singletonKey: payload.memberId }),
    run: async (payload, ctx: JobContext) => {
      if (
        runtime.hosted === true &&
        (await ctx.db.tenant(payload.workspaceId, (tx) => movementPaused(tx, true, ctx.now())))
      ) {
        await ctx.enqueue(relabel, payload, { startAfter: PAUSE_DEFER_MAX_SECONDS });
        return;
      }
      const connectionIds = await ctx.db.tenant(payload.workspaceId, (tx) =>
        destinationsForMember(tx, payload.memberId),
      );
      let retry = false;
      let unedited = false;
      /** Members whose cards still say something else, by a change during the edit. */
      const others = new Set<string>();
      for (const connectionId of connectionIds) {
        // An edit through a connection that cannot authenticate waits for the
        // next merge after the reconnect, rather than failing the job.
        if (
          !(await ctx.db.tenant(payload.workspaceId, (tx) => connectionCanPost(tx, connectionId)))
        )
          continue;
        let poster: Awaited<ReturnType<RoutingRuntime['posterFor']>>;
        try {
          poster = await runtime.posterFor(payload.workspaceId, connectionId, ctx.signal);
        } catch (error) {
          if (error instanceof ConnectionConfigChangedError) {
            retry = true;
            continue;
          }
          if (error instanceof OAuthClientError) {
            if (error.reason === 'provider' || error.reason === 'busy') retry = true;
            continue;
          }
          throw error;
        }
        // A connection that cannot post is not an error here. An edit is a
        // courtesy — the card is already correct about what happened, only
        // stale about who — and a merge must not fail because Slack is busy.
        if ('skip' in poster) continue;
        const result = await refreshDeliveriesForMember(
          ctx.db,
          payload.workspaceId,
          payload.memberId,
          {
            poster: poster.poster,
            connectionId,
            pacer,
            now: ctx.now,
            log: ctx.log,
            ...(publicUrl !== undefined ? { publicUrl } : {}),
          },
        );
        if (result.edited > 0 || result.failed > 0) {
          ctx.log('routing: relabelled posted cards', { member_id: payload.memberId, ...result });
        }
        for (const owner of result.stale ?? [])
          if (owner === payload.memberId) unedited = true;
          else others.add(owner);
      }
      // A card that moved on belongs to that member's own pass now.
      for (const memberId of others)
        await ctx.enqueue(relabel, { ...payload, memberId }, { startAfter: 30 });
      // A provider outage or replaced config is temporary. Re-send without
      // spending bounded job retries, so the edit survives until it can run.
      // That pass covers every connection, so the queue need not try as well.
      if (retry) await ctx.enqueue(relabel, payload, { startAfter: 60 });
      // Slack was busy or gave no answer. The queue tries again a few times:
      // editing a card twice to the same thing changes nothing.
      else if (unedited) throw new Error('some posted cards could not be edited');
    },
  });

  /**
   * A segment's arrivals and departures, posted (ADR 0036, decision 9).
   *
   * The third reader of the transitions the membership hooks record, beside
   * destinations and sinks, and it reaches Slack through the same queue every
   * activity card does: this makes delivery rows, `route.deliver` posts them.
   * A singleton with no retries, as `sync.sweep` is — two workers must not
   * both sweep one backlog, and the cron tries again in a minute anyway.
   */
  const segmentSweep = defineSystemJob({
    name: 'route.segment_sweep',
    schema: RouteSegmentSweepPayload,
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    sendOptions: (payload) => ({
      singletonKey: payload.workspaceId ?? `all:${payload.after ?? ''}`,
    }),
    run: async (payload, ctx: JobContext) => {
      if (payload.workspaceId === undefined) {
        const workspaces = await runtime.workspacesWithSegmentRules?.(
          SEGMENT_SWEEP_BATCH,
          payload.after,
        );
        if (workspaces === undefined) return;
        for (const workspaceId of workspaces) await ctx.enqueue(segmentSweep, { workspaceId });
        if (workspaces.length === SEGMENT_SWEEP_BATCH) {
          await ctx.enqueue(segmentSweep, { after: workspaces.at(-1) });
        }
        return;
      }
      const workspaceId = payload.workspaceId;
      // Cards a reconnect released (routing/reconnect-hold.ts): enqueued, then
      // unmarked, so a lost send leaves them marked for the next minute.
      const released = await ctx.db.tenant(workspaceId, (tx) => releasedDeliveries(tx, ctx.now()));
      for (const deliveryId of released) await ctx.enqueue(deliverJob, { workspaceId, deliveryId });
      if (released.length > 0) {
        await ctx.db.tenant(workspaceId, (tx) => clearReleased(tx, released));
        ctx.log('routing: posting cards a reconnect released', { deliveries: released.length });
      }
      /*
       * Enqueue is NOT transactional: pg-boss uses a separate connection.
       * A send failure rolls these rows back; a rollback after a successful
       * send leaves an orphan job, which route.deliver completes as a no-op.
       * A worker may also beat this commit. The recovery sweep is the durable
       * guarantee: a committed row with no remaining job is offered again
       * after the quiet window, whether the cause was a crash or early fetch.
       */
      const created = await ctx.db.tenant(workspaceId, async (tx) => {
        const rows = await sweepSegmentRoutes(tx, { now: ctx.now() });
        for (const row of rows)
          await ctx.enqueue(deliverJob, { workspaceId, deliveryId: row.deliveryId });
        return rows;
      });
      if (created.length > 0) {
        ctx.log('routing: segment transitions to post', { deliveries: created.length });
      }
      // The backstop for every other way a card is stranded pending
      // (routing/recovery.ts): bounded, age-limited, team DM gate applied.
      const recovered = await ctx.db.tenant(workspaceId, async (tx) => {
        const ids = await strandedDeliveries(tx, ctx.now());
        for (const deliveryId of ids) await ctx.enqueue(deliverJob, { workspaceId, deliveryId });
        return ids;
      });
      if (recovered.length > 0) {
        ctx.log('routing: re-offering stranded cards', { deliveries: recovered.length });
      }
    },
  });

  const replySweep = defineSystemJob({
    name: 'route.reply_sweep',
    schema: RouteReplySweepPayload,
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    sendOptions: (payload) => ({
      singletonKey: [
        payload.workspaceId ?? 'all',
        payload.after ?? '',
        payload.ruleId ?? '',
        payload.ruleAfter ?? '',
        payload.cursor?.occurredAt ?? '',
        payload.cursor?.id ?? '',
      ].join(':'),
    }),
    run: async (payload, ctx: JobContext) => {
      if (!payload.workspaceId) {
        // Reuse the restricted discovery grant: it sees live rule workspace
        // ids only, never filter JSON or credentials across tenants.
        const workspaces = await runtime.workspacesWithSegmentRules?.(
          SEGMENT_SWEEP_BATCH,
          payload.after,
        );
        if (!workspaces) return;
        for (const workspaceId of workspaces) await ctx.enqueue(replySweep, { workspaceId });
        if (workspaces.length === SEGMENT_SWEEP_BATCH)
          await ctx.enqueue(replySweep, { after: workspaces.at(-1) });
        return;
      }
      const workspaceId = payload.workspaceId;
      if (!payload.ruleId) {
        const ids = await ctx.db.tenant(workspaceId, (tx) =>
          replyRoutingRuleIds(tx, payload.ruleAfter),
        );
        for (const ruleId of ids) await ctx.enqueue(replySweep, { workspaceId, ruleId });
        if (ids.length === REPLY_RULE_PAGE_SIZE)
          await ctx.enqueue(replySweep, { workspaceId, ruleAfter: ids.at(-1) });
        return;
      }
      const ruleId = payload.ruleId;
      const page = await ctx.db.tenant(workspaceId, async (tx) => {
        const result = await sweepReplyRoutes(tx, ruleId, {
          now: ctx.now(),
          ...(payload.cursor ? { after: payload.cursor } : {}),
        });
        for (const row of result.created)
          await ctx.enqueue(deliverJob, { workspaceId, deliveryId: row.deliveryId });
        return result;
      });
      // Durable deliveries are recovered by segment_sweep if a send is lost.
      // A lost continuation is retried by the next five-minute cron walk.
      if (page.nextCursor)
        await ctx.enqueue(replySweep, { workspaceId, ruleId, cursor: page.nextCursor });
    },
  });

  return { evaluate, deliver: deliverJob, relabel, segmentSweep, replySweep };
}
