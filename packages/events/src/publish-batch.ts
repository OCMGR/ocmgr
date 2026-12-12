import { isDatabaseFailoverError, readUsageLimit } from '@ocmgr/db';
import {
  capDeferralDelay,
  capDeferralsField,
  defineSystemJob,
  type JobContext,
  type SystemJobDefinition,
} from '@ocmgr/jobs';
import { metricsEnabled, recordMetric } from '@ocmgr/telemetry';
import { z } from 'zod';
import type { EventsPublishPayload, EventsRuntime } from './jobs.js';
import {
  claimPublishBatch,
  claimPublishDrain,
  EVENT_PUBLISH_MAX_ATTEMPTS,
  EVENTS_PUBLISH_BATCH_SIZE,
  ownedPublishDrain,
  ownedPublishState,
  type PublishDrainCursor,
  releasePublishOwner,
  releaseUnattemptedDrain,
} from './log.js';
import { PUBLICATION_CHUNK, publishChunk } from './publish.js';

export { EVENTS_PUBLISH_BATCH_SIZE } from './log.js';
export const EVENTS_DRAIN_SLICE_MS = 10_000;
export const EVENTS_DRAIN_DB_RECOVERIES = 3;
// Older workers accept at most 25 explicit IDs in a durable continuation.
const CONTINUATION_SIZE = 25;
const laneNumber = z.union([z.literal(0), z.literal(1)]);
const drainPayload = z.object({
  workspaceId: z.uuid(),
  lane: laneNumber,
  ownerJobId: z.uuid().optional(),
  dbRecoveries: z.number().int().min(0).max(EVENTS_DRAIN_DB_RECOVERIES).optional(),
});
export const EventsPublishBatchPayload = z
  .object({
    workspaceId: z.uuid(),
    eventIds: z.array(z.uuid()).min(1).max(EVENTS_PUBLISH_BATCH_SIZE).optional(),
    lane: laneNumber.optional(),
    ownerJobId: z.uuid().optional(),
    ...capDeferralsField,
  })
  .refine(
    (p) => (p.eventIds !== undefined) !== (p.lane !== undefined),
    'Specify either eventIds or lane',
  );
export type EventsPublishBatchPayload = z.infer<typeof EventsPublishBatchPayload>;

/** Retain the existing jittered exponential schedule after attempts already spent. */
export function publishRetryOptions(attempts: number) {
  return {
    retryLimit: Math.max(0, EVENT_PUBLISH_MAX_ATTEMPTS - attempts - 1),
    retryDelay: Math.min(14_400, 10 * 2 ** attempts),
    retryBackoff: true,
    retryDelayMax: 14_400,
  };
}
export function publishRetryAt(attempts: number, at: Date, random = Math.random()) {
  return new Date(at.getTime() + Math.min(14_400, 10 * 2 ** (attempts - 1) * (1 + random)) * 1000);
}

export function publishBatchJob(
  runtime: EventsRuntime,
  publish: SystemJobDefinition<EventsPublishPayload>,
) {
  const queue = {
    notify: true,
    retryLimit: 8,
    retryDelay: 10,
    retryBackoff: true,
    retryDelayMax: 14_400,
    expireInSeconds: 120,
  };
  const batch = defineSystemJob<EventsPublishBatchPayload>({
    name: 'events.publish_batch',
    schema: EventsPublishBatchPayload,
    queue: { ...queue, policy: 'short' },
    work: { localConcurrency: 2 },
    sendOptions: (p) => ({
      singletonKey: p.eventIds
        ? `${p.workspaceId}:${p.ownerJobId ?? 'new'}:${[...p.eventIds].sort().join(':')}`
        : `${p.workspaceId}:lane:${p.lane}`,
    }),
    run: (payload, ctx) => runBatch(payload, ctx, false),
  });
  const drain: SystemJobDefinition<z.infer<typeof drainPayload>> = defineSystemJob({
    name: 'events.publish_drain',
    schema: drainPayload,
    queue: { ...queue, policy: 'stately' },
    work: {
      localConcurrency: 2,
      // NOTIFY can be consumed while both slots are busy and the burst ready
      // count is cached for 10s. Traces showed ready lanes idle from 11.52s
      // until 41.36s (the 30s notify backstop). Recheck free slots every two
      // seconds: about one indexed fetch a second per idle worker (two slots), and
      // the worst idle gap stays at a fifth of a ten-second slice.
      // Set both: pg-boss requires the notify interval >= the base interval.
      pollingIntervalSeconds: 2,
      notifyPollingIntervalSeconds: 2,
    },
    sendOptions: (p) => ({
      singletonKey: `${p.workspaceId}:lane:${p.lane}`,
      // pg-boss fetches by priority DESC, then created_on (batch timestamps
      // tie). Prefer every ready workspace's first lane, including wakeups
      // and failover re-arms. Lane 1 is extra throughput: it may wait as long
      // as lane-0 jobs remain ready. Stately keys/ownership stay unchanged.
      priority: p.lane === 0 ? 1 : 0,
    }),
    run: async (payload, ctx) => {
      try {
        await runBatch(payload, ctx, true);
      } catch (error) {
        if (
          !ctx.signal?.aborted &&
          isDatabaseFailoverError(error) &&
          (payload.dbRecoveries ?? 0) < EVENTS_DRAIN_DB_RECOVERIES
        ) {
          try {
            const next = await ctx.enqueue(
              drain,
              {
                ...payload,
                // Resume claims made before the DB failed, even though the
                // replacement queue row has a different id.
                ownerJobId: payload.ownerJobId ?? ctx.jobId,
                dbRecoveries: (payload.dbRecoveries ?? 0) + 1,
              },
              { startAfter: 5 },
            );
            if (next !== null) {
              ctx.log('events: re-armed drain after transient database failure', {
                db_recoveries: (payload.dbRecoveries ?? 0) + 1,
              });
              return;
            }
            // A waiting fresh lane does not own these claims. Keep this owner
            // on pg-boss's bounded retry path if the handoff coalesced.
          } catch {
            // The jobs pool can still be unavailable. Preserve the original
            // error and owner for pg-boss retry/expiry and the next sweep.
          }
        }
        throw error;
      }
    },
  });
  async function runBatch(
    payload: EventsPublishBatchPayload,
    ctx: JobContext,
    takeFresh: boolean,
  ): Promise<void> {
    // Dead-letter redrive retains the original job identity through ownerJobId.
    const owner = payload.ownerJobId ?? ctx.jobId;
    const run = <T>(fn: Parameters<typeof ctx.db.tenant<T>>[1]) =>
      ctx.db.tenant(payload.workspaceId, fn);
    const client = runtime.client();
    if (!client) {
      await run(async (tx) => {
        if (payload.eventIds) {
          for (const id of payload.eventIds) await releasePublishOwner(tx, id, owner);
        } else {
          let after: string | undefined;
          for (;;) {
            const owned = await ownedPublishDrain(tx, owner, after);
            for (const row of owned) await releasePublishOwner(tx, row.id, owner);
            if (owned.length < EVENTS_PUBLISH_BATCH_SIZE) break;
            after = owned.at(-1)?.id;
          }
        }
      });
      return;
    }
    let sampledAge = false;
    const started = performance.now();
    const draining = !payload.eventIds;
    const expired = () =>
      !!ctx.signal?.aborted ||
      performance.now() - started >= (draining ? EVENTS_DRAIN_SLICE_MS : 60_000);
    const processPage = async (rows: Awaited<ReturnType<typeof claimPublishBatch>>) => {
      const capped =
        runtime.billingMode === 'polar' &&
        (await run((tx) => readUsageLimit(tx, 'polar', ctx.now())))?.state === 'capped';
      const deferred: string[] = [];
      const remaining: string[] = [];
      const errors: unknown[] = [];
      const chunks = Array.from(
        { length: Math.ceil(rows.length / PUBLICATION_CHUNK) },
        (_, index) => rows.slice(index * PUBLICATION_CHUNK, (index + 1) * PUBLICATION_CHUNK),
      );
      // Only this page overlaps: lanes, their slice and FIFO publication slots
      // are unchanged. Await every chunk before claiming more work or handing
      // off continuations, including when a sibling reports a failure.
      await Promise.all(
        chunks.map(async (chunk) => {
          if (expired()) {
            remaining.push(...chunk.map((row) => row.id));
            return;
          }
          const eligible = chunk.filter((row) => {
            if (row.attempts === 0 && capped && row.topic !== 'member.redacted') {
              deferred.push(row.id);
              return false;
            }
            return true;
          });
          try {
            const first = eligible.filter((row) => row.attempts === 0);
            const outcomes = first.length
              ? await publishChunk(
                  run,
                  payload.workspaceId,
                  first.map((row) => row.id),
                  client,
                  {
                    automaticJobId: owner,
                    sliceExpired: expired,
                    ...(ctx.signal ? { signal: ctx.signal } : {}),
                    now: ctx.now,
                    log: ctx.log,
                    publicUrl: runtime.publicUrl?.(),
                  },
                )
              : new Map();
            for (const row of eligible) {
              try {
                const outcome = outcomes.get(row.id);
                // Successful/terminal sends need no ownership query. Only unfinished
                // first attempts or previously attempted rows need the durable handoff.
                if (
                  outcome &&
                  outcome.status !== 'stopped' &&
                  !(outcome.status === 'failed' && outcome.retryable)
                )
                  continue;
                const state = await run((tx) => ownedPublishState(tx, row.id, owner));
                if (!state) continue;
                if (state.attempts === 0) {
                  remaining.push(row.id);
                  continue;
                }
                const id = await ctx.enqueue(
                  publish,
                  {
                    workspaceId: payload.workspaceId,
                    eventId: row.id,
                    ownerJobId: owner,
                    adoptOwner: true,
                    retryOffset: state.attempts,
                  },
                  { startAfter: publishRetryAt(state.attempts, ctx.now()) },
                );
                if (id === null && (await run((tx) => ownedPublishState(tx, row.id, owner))))
                  throw new Error('event retry handoff coalesced; retry the batch');
              } catch (error) {
                errors.push(error);
              }
            }
          } catch (error) {
            errors.push(error);
          }
        }),
      );
      if (draining && remaining.length) {
        const unattempted = remaining.filter(
          (id) => rows.find((row) => row.id === id)?.attempts === 0,
        );
        await run((tx) => releaseUnattemptedDrain(tx, unattempted, owner));
        for (const id of unattempted) remaining.splice(remaining.indexOf(id), 1);
      }
      for (const [ids, cap] of [
        [deferred, true],
        [remaining, false],
      ] as const) {
        // Parallel chunks can finish in either order. Keep the subset singleton
        // keys stable if a retry follows a partially enqueued continuation.
        if (ids.length > CONTINUATION_SIZE) ids.sort();
        for (let offset = 0; offset < ids.length; offset += CONTINUATION_SIZE) {
          const id = await ctx.enqueue(
            batch,
            {
              workspaceId: payload.workspaceId,
              ...(payload.capDeferrals === undefined ? {} : { capDeferrals: payload.capDeferrals }),
              eventIds: ids.slice(offset, offset + CONTINUATION_SIZE),
              ownerJobId: owner,
              ...(cap ? { capDeferrals: (payload.capDeferrals ?? 0) + 1 } : {}),
            },
            { startAfter: cap ? capDeferralDelay(payload.capDeferrals ?? 0) : 0 },
          );
          if (id === null) errors.push(new Error('event batch continuation coalesced'));
        }
      }
      if (errors.length) throw new AggregateError(errors, 'event batch has unfinished work');
    };
    if (payload.eventIds) {
      const ids = payload.eventIds;
      const rows = await run((tx) => claimPublishBatch(tx, ids, owner));
      rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
      await processPage(rows);
      return;
    }
    // A retry still owns the rows whose handoff failed or whose process died.
    // Visit each at most once this run, even while an acknowledged child waits.
    let after: string | undefined;
    for (;;) {
      const rows = await run((tx) => ownedPublishDrain(tx, owner, after));
      if (!rows.length) break;
      if (expired()) throw new Error('event drain recovery yielded; retry its owner');
      await processPage(rows);
      after = rows.at(-1)?.id;
      if (rows.length < EVENTS_PUBLISH_BATCH_SIZE) break;
    }
    // Queued lanes from before the upgrade keep their original owner for
    // recovery. Only the stately queue takes fresh work for a lane.
    if (payload.lane === undefined) throw new Error('Missing drain lane');
    const wakeup = { workspaceId: payload.workspaceId, lane: payload.lane };
    if (!takeFresh) {
      await ctx.enqueue(drain, wakeup);
      return;
    }
    // Only this fresh walk carries a cursor. Retries and lane wakeups start
    // at the beginning after owned-row recovery, including newly released rows.
    let freshAfter: PublishDrainCursor | undefined;
    for (;;) {
      if (expired()) {
        // A waiting lane already guarantees another pass. Unlike a handoff,
        // coalescing this wakeup is success, not a reason to retry the owner.
        await ctx.enqueue(drain, wakeup);
        return;
      }
      const rows = await run((tx) =>
        claimPublishDrain(tx, owner, EVENTS_PUBLISH_BATCH_SIZE, freshAfter),
      );
      // Reuse the committed claim: telemetry must not add a DB read to draining.
      if (!sampledAge && metricsEnabled() && rows.length) {
        const oldest = Math.min(...rows.map((row) => new Date(row.createdAt).getTime()));
        recordMetric(
          'datum.events.drain.backlog.age',
          Math.max(0, (ctx.now().getTime() - oldest) / 1000),
        );
      }
      sampledAge = true;
      const last = rows.at(-1);
      if (last) freshAfter = { createdAt: last.createdAt, id: last.id };
      await processPage(rows);
      if (!expired() && rows.length < EVENTS_PUBLISH_BATCH_SIZE) return;
    }
  }
  return { publishBatch: batch, publishDrain: drain };
}
