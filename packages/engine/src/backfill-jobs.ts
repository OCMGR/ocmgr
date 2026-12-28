/**
 * A page commits its receipt with the data. If the process dies before it sends
 * the continuation, a retry reads that receipt and sends the same child job id.
 * No open tenant transaction spans the provider request or queue connection.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isOAuthBusyError } from '@ocmgr/connector-oauth';
import {
  type Connector,
  ConnectorCheckpointError,
  ConnectorSetupError,
  connectorPollIntervalMs,
  connectorPollingEnabled,
} from '@ocmgr/core';
import { currentJobAttempt, schema, type TenantDb } from '@ocmgr/db';
import {
  BackfillMaxShare,
  deferWhilePaused,
  defineSystemJob,
  type JobContext,
  pauseDeferralsField,
  workspacePaused,
} from '@ocmgr/jobs';
import { isPieceCapacityError } from '@ocmgr/pieces-host';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BackfillDispatchError, BackfillNotEligible, runBackfill } from './backfill.js';
import { backfillRetryDelay, DeferredBackfillError } from './backfill-retry.js';
import { assertSourceFileToRead } from './connections.js';
import { storedConnectorSettings } from './connector-config.js';
import {
  BackfillJobError,
  ConnectionNeedsReconnectError,
  ConnectionNotFoundError,
  ConnectorError,
  PathOutsideImportRootError,
  RequestRefusedError,
  safeFailureReason,
} from './errors.js';
import { validateExternalCheckpoint } from './piece-checkpoint.js';
import { importRestartRequired } from './run-error.js';

export const BackfillRequest = z.strictObject({
  id: z.uuid(),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      'Read source pages and return real counts, rolling back imported data. Defaults to one page; no job is queued.',
    ),
  pages: z.number().int().min(1).max(100_000).optional(),
  // MCP clients send an untyped null as text; no source has that position.
  cursor: z
    .preprocess((value) => (value === 'null' ? null : value), z.unknown())
    .optional()
    .describe(
      'Leave out to resume from the saved position. Pass null to discard that position and start a new import; records already imported are not added twice. After a completed import, some sources read only what is new.',
    ),
});
export type BackfillRequest = z.infer<typeof BackfillRequest>;
// MCP structured output requires an object at the root.
export const BackfillSubmission = z
  .strictObject({
    status: z.enum(['enqueued', 'no_worker', 'dry_run']),
    report: z.record(z.string(), z.unknown()).optional(),
    job_id: z.uuid().optional(),
    hint: z.string().optional(),
    connection_id: z.uuid().optional(),
  })
  .refine(
    (r) =>
      r.status === 'enqueued'
        ? r.job_id !== undefined && r.hint === undefined && r.connection_id === undefined
        : r.status === 'no_worker'
          ? r.hint !== undefined && r.job_id === undefined && r.connection_id === undefined
          : r.connection_id !== undefined && r.job_id === undefined && r.hint === undefined,
    { message: 'Backfill outcome must carry the field appropriate to its status' },
  );
export type BackfillSubmission = z.infer<typeof BackfillSubmission>;
export const NO_BACKFILL_WORKER = {
  status: 'no_worker' as const,
  hint: 'No worker is live. Run ocmgr ingest <connectionId> at a terminal, or start ocmgr worker.',
};
/*
 * Not strict, unlike the request it carries: a payload is written by whichever
 * release enqueued it and read by whichever worker takes it. During a rolling
 * deploy a strict worker could refuse an unknown flag and dead-letter the
 * payload. Unknown flags are dropped, and every flag here is one whose
 * absence means history:
 * a dropped `poll` makes the rest of that walk a backfill, never a live path.
 */
export const BackfillPagePayload = z
  .object(BackfillRequest.omit({ id: true, dryRun: true }).shape)
  .extend({
    workspaceId: z.uuid(),
    connectionId: z.uuid(),
    /** Original page job whose receipt and deterministic children a redrive must recover. */
    ownerJobId: z.uuid().optional(),
    /** Rate-limit deferrals have their own bounded budget. */
    deferrals: z.number().int().min(0).max(8).default(0),
    /** Internal: retain a new walk across rate waits before its first cursor commits. */
    retryWalkId: z.uuid().optional(),
    /** The deferred attempt a stopped automatic retry is responsible for closing. */
    deferredRunId: z.uuid().optional(),
    /** Only an internal monthly allowance can be superseded by a config edit. */
    budgetHeldAt: z.number().int().positive().optional(),
    /** Internal: automatic polling must stop if disabled after enqueue. */
    scheduled: z.boolean().optional(),
    /** Internal: another importer may have advanced or finished this chain. */
    continuation: z.boolean().optional(),
    /**
     * Internal: this chain's head was an incremental poll — a scheduled run that
     * began its own walk after a completed one — so its continuations are polls
     * too. The run kind comes from what started the walk, never from the
     * connection's history.
     */
    poll: z.literal(true).optional(),
    ...pauseDeferralsField,
  });
export type BackfillPagePayload = z.infer<typeof BackfillPagePayload>;
export interface BackfillRuntime {
  onToneEvents?(ctx: JobContext, workspaceId: string, ids: readonly string[]): Promise<void>;
  importRoot?: string;
  hosted?: boolean;
  name?: string;
  forwardPiece?: import('@ocmgr/jobs').JobDefinition<BackfillPagePayload>;
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  credentialsFor(connector: Connector): Record<string, string>;
  onActivityEvents?(ctx: JobContext, workspaceId: string, ids: readonly string[]): Promise<void>;
  onDerived?(ctx: JobContext, workspaceId: string): Promise<void>;
  onIdentities?(ctx: JobContext, workspaceId: string, ids: readonly string[]): Promise<void>;
  onRunComplete?(ctx: JobContext, workspaceId: string, connectionId: string): Promise<void>;
}

export async function validateBackfill(
  run: <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => Promise<T>,
  input: BackfillRequest,
  connectorFor: BackfillRuntime['connectorFor'],
): Promise<void> {
  const row = await run(
    async (tx) =>
      (
        await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, input.id))
          .limit(1)
      )[0],
  );
  if (row === undefined) throw new ConnectionNotFoundError(input.id);
  // Refused here, before anything is queued, with the repair: a queued page
  // would otherwise fail later where nobody is watching.
  if (row.status === 'disconnected' || row.status === 'needs_reauth')
    throw new ConnectionNeedsReconnectError(
      row.id,
      row.status,
      'backfill',
      typeof row.config.connector === 'string' ? row.config.connector : row.kind,
    );
  assertSourceFileToRead(row.config);
  const connector = connectorFor(row);
  if (connector === undefined) throw new Error('No connector registered for this connection');
  if (connector.runKind === 'webhook')
    throw new RequestRefusedError(
      'USAGE',
      'This source receives pushes or webhook deliveries and has no backfill to run.',
      'Use push_source_data or prepare_connection_webhook.',
    );
  const detail = row.lastVerifyDetail as {
    message?: string;
    details?: { optionalScope?: unknown };
  } | null;
  // One optional part being refused leaves the rest to read (optional-scope.ts).
  if (row.lastVerifyOk === false && detail?.details?.optionalScope !== true) {
    throw new RequestRefusedError(
      'USAGE',
      detail?.message ?? 'The last connection verification failed.',
      'Correct the connection with update_connection, then call verify_connection before run_backfill.',
    );
  }
  connector.configSchema.parse(storedConnectorSettings(row.config));
  const cursor = input.cursor === undefined ? row.backfillCursor : input.cursor;
  await validateExternalCheckpoint(
    run,
    connector,
    row.id,
    row.routingScopeGeneration,
    cursor,
    row.backfillCursor,
  );
}

/** Deterministic UUID: retrying a committed page cannot schedule two children. */
function childId(parent: string, kind: string): string {
  const bytes = createHash('sha256')
    .update(parent)
    .update(':')
    .update(kind)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
async function receipts(db: TenantDb, payload: BackfillPagePayload, ...jobIds: string[]) {
  const runs = schema.ingestRuns;
  return db.tenant(payload.workspaceId, (tx) =>
    tx
      .select({
        runId: runs.id,
        jobId: runs.queuedPageId,
        checkpoint: runs.pageCheckpoint,
        kind: runs.kind,
      })
      .from(runs)
      .where(and(eq(runs.connectionId, payload.connectionId), inArray(runs.queuedPageId, jobIds)))
      .limit(jobIds.length),
  );
}

async function closeStoppedAttempt(db: TenantDb, payload: BackfillPagePayload) {
  if (!payload.retryWalkId || (!payload.scheduled && !payload.deferredRunId)) return;
  const runs = schema.ingestRuns;
  const walk = payload.retryWalkId.toLowerCase();
  // Legacy retries identify a walk, not an attempt. Its single run is
  // unambiguous. A continuation can share another import's walk.
  if (!payload.deferredRunId && payload.continuation) return;
  const owner = payload.deferredRunId
    ? eq(runs.id, payload.deferredRunId)
    : and(
        // The first run's id is the group id. Use the group's indexed walk
        // key rather than scanning this source's entire ingest history.
        sql`${runs.id} = (select (array_agg(id))[1] from ingest_run_groups
          where workspace_id = ${payload.workspaceId}::uuid and connection_id = ${payload.connectionId}::uuid
            and group_key in (${`backfill:walk:${walk}`}, ${`poll:walk:${walk}`}, ${`import:walk:${walk}`})
          having count(*) = 1)`,
        sql`not exists (select 1 from ingest_runs sibling
          where sibling.workspace_id = ${runs.workspaceId} and sibling.connection_id = ${runs.connectionId}
            and sibling.history_group_id = ${runs.historyGroupId} and sibling.id <> ${runs.id})`,
      );
  await db.tenant(payload.workspaceId, (tx) =>
    tx
      .update(runs)
      // Preserve the attempt's finish time. A later attempt in the same walk
      // can still be waiting when a stopped retry is delivered out of order.
      .set({ status: 'succeeded' })
      .where(and(eq(runs.connectionId, payload.connectionId), eq(runs.status, 'deferred'), owner)),
  );
}

export function backfillPageJob(runtime: BackfillRuntime) {
  const job = defineSystemJob<BackfillPagePayload>({
    name: runtime.name ?? 'ingest.backfill_page',
    schema: BackfillPagePayload,
    queue: {
      policy: 'singleton',
      retryLimit: 8,
      retryDelay: 5,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 900,
      // Fenced by the runner across tenant writes, queue dispatch and native
      // settlement. Refresh every 15s; a dead attempt releases at the monitor.
      heartbeatSeconds: 30,
    },
    /*
     * Four pages at once per queue across workers (the `backfill` send group):
     * ingest.backfill_page and piece.backfill each have four slots. Which
     * ready page takes a free slot is chosen by workspace share and slot time
     * (`@ocmgr/jobs` backfill-fair-share), so one workspace's long pages or many
     * connections cannot hold every slot while another's walk waits.
     */
    work: {
      localConcurrency: 4,
      groupConcurrency: 4,
      backfillMaxShare: BackfillMaxShare.parse(
        globalThis.process.env.OCMGR_BACKFILL_MAX_SHARE || undefined,
      ),
    },
    sendOptions: (p) => ({
      singletonKey: `${p.workspaceId.toLowerCase()}:${p.connectionId.toLowerCase()}`,
      group: { id: 'backfill' },
    }),
    run: async ({ budgetHeldAt: _previousHold, ownerJobId, ...payload }, ctx) => {
      const pageId = ownerJobId ?? ctx.jobId;
      // A pg-boss retry retains the original head payload even if its page
      // committed before dispatch failed. Its receipt still owes dispatch and
      // a continuation; a later sweep cannot recover those effects for it.
      const dispatchId = childId(pageId, 'pending-dispatch');
      const savedRuns = await receipts(ctx.db, payload, pageId, dispatchId);
      let committed = savedRuns.find((run) => run.jobId === pageId.toLowerCase());
      let dispatched = false;
      // Every new wait earns its own reason. Never pass a consumed budget
      // marker to a pause, HTTP, or worker-capacity retry.
      // A scheduled poll's head has nothing to resume: the sweep reserved the
      // source's next poll and will send another head then. Re-queueing it
      // would add one endless chain per poll interval for the life of the
      // pause, each a full walk once it lifts.
      const scheduledHead =
        payload.scheduled === true &&
        payload.continuation !== true &&
        payload.cursor === undefined &&
        payload.retryWalkId === undefined &&
        payload.deferredRunId === undefined &&
        committed === undefined;
      // Older workers stamped ownerJobId onto deferred heads before any
      // page existed. Retire those chains even if the pause has since lifted;
      // the sweep owns their replacement, and there is no receipt to resume.
      if (scheduledHead && (payload.capDeferrals ?? 0) > 0) return;
      if (
        scheduledHead
          ? await workspacePaused(ctx, payload.workspaceId, runtime.hosted)
          : await deferWhilePaused(ctx, job, { ...payload, ownerJobId: pageId }, runtime.hosted)
      )
        return;
      if (committed?.checkpoint == null) {
        const pending = savedRuns.find((run) => run.jobId === dispatchId);
        if (pending?.checkpoint) {
          const effects = pending.checkpoint;
          await runtime.onDerived?.(ctx, payload.workspaceId);
          if (effects.activityIds.length)
            await runtime.onActivityEvents?.(ctx, payload.workspaceId, effects.activityIds);
          const identities = [
            ...new Set([...effects.identityIds, ...(effects.rematchIdentityIds ?? [])]),
          ];
          if (identities.length) await runtime.onIdentities?.(ctx, payload.workspaceId, identities);
          // Another worker can finish replay or advance the original run while dispatch is in flight.
          await ctx.db.tenant(payload.workspaceId, (tx) =>
            tx
              .update(schema.ingestRuns)
              .set({ queuedPageId: null, pageCheckpoint: null })
              .where(
                and(
                  eq(schema.ingestRuns.id, pending.runId),
                  eq(schema.ingestRuns.queuedPageId, dispatchId),
                  eq(schema.ingestRuns.pageCheckpoint, effects),
                ),
              ),
          );
        }

        const row = await ctx.db.tenant(
          payload.workspaceId,
          async (tx) =>
            (
              await tx
                .select()
                .from(schema.connections)
                .where(eq(schema.connections.id, payload.connectionId))
                .limit(1)
            )[0],
        );
        if (row === undefined) throw new ConnectionNotFoundError(payload.connectionId);
        if (runtime.forwardPiece && String(row.config.connector).startsWith('piece:')) {
          await ctx.enqueue(runtime.forwardPiece, payload, { id: childId(pageId, 'piece') });
          return;
        }
        const connector = runtime.connectorFor(row);
        if (connector === undefined) throw new Error('No connector registered for this connection');
        // Only the scheduler's pages are automatic. A page somebody queued
        // (`run_backfill`, `ingest --enqueue`) is the same explicit walk
        // `ocmgr ingest` runs at a terminal, which a pause does not stop.
        if (
          payload.scheduled &&
          (['paused', 'disconnected', 'needs_reauth'].includes(row.status) ||
            !connectorPollingEnabled(connector, row.config))
        ) {
          await closeStoppedAttempt(ctx.db, payload);
          return;
        }
        // The sweep owns retries for an already broken connection, one attempt every six hours.
        // A later attempt may see `error` because this job's first attempt put it there.
        const abandonOnFailure =
          scheduledHead &&
          row.status === 'error' &&
          (currentJobAttempt()?.token.retryCount ?? 0) === 0;
        let pollSnapshot: { clock: string; config: Record<string, unknown> } | undefined;
        try {
          await runBackfill(
            ctx.db,
            payload.workspaceId,
            payload.connectionId,
            connector,
            runtime.credentialsFor(connector),
            {
              ...(runtime.importRoot === undefined ? {} : { importRoot: runtime.importRoot }),
              onActivityEvents: async (ids) => {
                await runtime.onActivityEvents?.(ctx, payload.workspaceId, ids);
              },
              onDerived: async () => {
                await runtime.onDerived?.(ctx, payload.workspaceId);
              },
              onIdentities: async (ids) => {
                await runtime.onIdentities?.(ctx, payload.workspaceId, ids);
              },
              onToneEvents: async (ids) => {
                await runtime.onToneEvents?.(ctx, payload.workspaceId, ids);
              },
              // A queued page has no caller to read the report's warnings.
              log: ctx.log,
              ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
              pages: 1,
              onPollScheduleRead: (snapshot) => {
                pollSnapshot = snapshot;
              },
              queuedPageId: pageId,
              queuedDispatchId: dispatchId,
              now: () => ctx.now(),
              queuedWalkId: payload.retryWalkId ?? pageId,
              rateLimitDeferralsRemaining: Math.max(0, 8 - payload.deferrals),
              ...(payload.continuation ? { continuation: true } : {}),
              ...(payload.scheduled ? { scheduled: true } : {}),
              ...(payload.poll ? { kind: 'poll' as const } : {}),
              ...(payload.cursor === undefined ? {} : { cursor: payload.cursor }),
            },
          );
        } catch (error) {
          if (error instanceof BackfillDispatchError) throw error.cause;
          if (error instanceof BackfillNotEligible) {
            await closeStoppedAttempt(ctx.db, payload);
            return;
          }
          // The failed run and the source's status already say what to fix, and
          // neither a retry nor a dead letter adds to that. The connector's own
          // error arrives wrapped.
          const setup = error instanceof ConnectorError ? error.cause : error;
          // The same position is refused every time; only a restart recovers.
          const refusedPosition =
            setup instanceof ConnectorCheckpointError && importRestartRequired(setup.message);
          // One the caller named can be refused before a run is recorded, so the
          // failed job has to say it.
          if (refusedPosition && payload.cursor != null && !payload.continuation)
            throw new BackfillJobError(error, { permanent: true });
          if (
            error instanceof PathOutsideImportRootError ||
            (setup instanceof ConnectorSetupError && setup.permanent) ||
            refusedPosition
          )
            return;
          const delay =
            error instanceof DeferredBackfillError
              ? error.retryAfterSeconds
              : backfillRetryDelay(error, ctx.now().getTime());
          // Only vendor refusals consume the eight deferrals. Local capacity
          // and a workspace's next budget period have their own schedules.
          const providerDeferral =
            error instanceof DeferredBackfillError
              ? error.providerDeferral
              : !isPieceCapacityError(error) && !isOAuthBusyError(error);
          if (delay !== null && (!providerDeferral || payload.deferrals < 8)) {
            const resetAt = error instanceof DeferredBackfillError ? error.resetAt : undefined;
            const retryAt = new Date(resetAt ?? ctx.now().getTime() + delay * 1000);
            const heldAt =
              resetAt === undefined ? undefined : pollSnapshot?.config.monthlyRequestBudget;
            try {
              // Publish the deterministic child first. An edit before publication is
              // visible to the check below; an edit after it can release the child.
              await ctx.enqueue(
                job,
                {
                  ...payload,
                  ...(typeof heldAt === 'number' ? { budgetHeldAt: heldAt } : {}),
                  deferrals: payload.deferrals + (providerDeferral ? 1 : 0),
                  retryWalkId: payload.retryWalkId ?? pageId,
                  ...(error instanceof DeferredBackfillError
                    ? { deferredRunId: error.ingestRunId }
                    : {}),
                },
                { id: childId(pageId, 'retry'), startAfter: retryAt },
              );
            } catch (schedulingError) {
              // This was a real scheduling failure, not a provider failure. If
              // pg-boss exhausts retries, the source must not say it is waiting
              // for a child job that never existed. Do not blame its credentials.
              if (error instanceof DeferredBackfillError) {
                await ctx.db
                  .tenant(payload.workspaceId, (tx) =>
                    tx
                      .update(schema.ingestRuns)
                      .set({
                        status: 'failed',
                        error: safeFailureReason(schedulingError),
                        finishedAt: ctx.now(),
                      })
                      .where(
                        and(
                          eq(schema.ingestRuns.id, error.ingestRunId),
                          eq(schema.ingestRuns.connectionId, payload.connectionId),
                          eq(schema.ingestRuns.status, 'deferred'),
                        ),
                      ),
                  )
                  .catch((recordError: unknown) => {
                    throw new BackfillJobError(recordError);
                  });
              }
              throw new BackfillJobError(schedulingError);
            }
            // The child is published, so the deferral has happened: a failure from
            // here on must not fail the run or retry this page, or the page would
            // run twice. Both steps are best effort. An allowance raise leaves its
            // own release marker for the minute sweep, and a poll that runs early
            // meets the same budget and defers again.
            try {
              if (pollSnapshot && connector.polling) {
                const snapshot = pollSnapshot;
                const allowance = await ctx.db.tenant(payload.workspaceId, async (tx) => {
                  const [current] = await tx
                    .select({ config: schema.connections.config })
                    .from(schema.connections)
                    .where(eq(schema.connections.id, payload.connectionId))
                    .for('share');
                  if (!current || !isDeepStrictEqual(current.config, snapshot.config))
                    return current?.config.monthlyRequestBudget;
                  // A same-config save or credential rotation also wakes the source.
                  await tx
                    .update(schema.pieceStates)
                    .set({
                      nextPollAt: new Date(retryAt.getTime() + connectorPollIntervalMs(connector)),
                    })
                    .where(
                      and(
                        eq(schema.pieceStates.connectionId, payload.connectionId),
                        sql`${schema.pieceStates.nextPollAt} = ${snapshot.clock}::timestamptz`,
                      ),
                    );
                  return undefined;
                });
                if (
                  typeof heldAt === 'number' &&
                  typeof allowance === 'number' &&
                  allowance > heldAt
                )
                  await ctx.releaseBudgetHolds?.(
                    job.name,
                    payload.workspaceId,
                    payload.connectionId,
                    allowance,
                  );
              }
            } catch (followUpError) {
              ctx.log('backfill deferral follow-up failed', {
                connectionId: payload.connectionId,
                error: safeFailureReason(followUpError),
              });
            }
            return;
          }
          // Provider exceptions can contain request credentials.
          throw new BackfillJobError(error, { permanent: abandonOnFailure });
        }
        dispatched = true;
        [committed] = await receipts(ctx.db, payload, pageId);
      }
      const saved = committed?.checkpoint;
      if (saved == null) throw new Error('Backfill page committed without its receipt');
      // Fresh pages dispatch after every sub-batch. A retry of a completed
      // page recovers all dispatches from the final whole-page receipt.
      if (!dispatched) {
        await runtime.onDerived?.(ctx, payload.workspaceId);
        await runtime.onActivityEvents?.(ctx, payload.workspaceId, saved.activityIds);
        await runtime.onIdentities?.(ctx, payload.workspaceId, [
          ...new Set([...saved.identityIds, ...(saved.rematchIdentityIds ?? [])]),
        ]);
      }
      if (saved.identityIds.length > 0)
        await runtime.onRunComplete?.(ctx, payload.workspaceId, payload.connectionId);
      if (saved.nextCursor !== null && (payload.pages === undefined || payload.pages > 1)) {
        await ctx.enqueue(
          job,
          {
            workspaceId: payload.workspaceId,
            connectionId: payload.connectionId,
            cursor: saved.nextCursor,
            continuation: true,
            deferrals: 0,
            ...(payload.scheduled === undefined ? {} : { scheduled: payload.scheduled }),
            ...(committed?.kind === 'poll' ? { poll: true as const } : {}),
            ...(payload.pages === undefined ? {} : { pages: payload.pages - 1 }),
          },
          { id: childId(pageId, 'next') },
        );
      }
    },
  });
  return job;
}
