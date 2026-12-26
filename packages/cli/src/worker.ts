import { join } from 'node:path';
import { attentionJob, pollAutomation, trackingJob } from '@ocmgr/engine';
import { createTelemetrySampler, telemetrySamplerOps } from './telemetry-sampler.js';
/**
 * The worker, and the queue handle the API process shares with it.
 *
 * One catalogue, built here, used two ways (AGENTS.md ground rule 6 — one
 * queue, one worker type):
 *
 * - `ocmgr worker` runs it with `work: true`: it creates and reconciles
 *   the queues, registers the cron entries, and polls.
 * - `ocmgr serve` builds the same catalogue with `work: false`, which is
 *   an **enqueue-only** handle. The API process has to be able to `send` — an
 *   ingest through the compatibility layer must be able to ask for routing —
 *   without becoming a second process reconciling the same queue configuration
 *   on every deploy.
 * - `ocmgr serve --embedded-worker` sets `work: true` on the serving
 *   process instead, which is what keeps the base self-host stack one
 *   container.
 *
 * The Slack credential is resolved here rather than inside the engine, because
 * the environment is the process's business: `posterFor` reads
 * `SLACK_BOT_TOKEN` through the connector's own setup descriptor, and returns a
 * *sentence* when it cannot, which ends up on the delivery row and from there
 * on the rule in Settings.
 */

import {
  type CredentialEnv,
  connectionHealthDescriptor,
  connectorForConnection,
  credentialsFor,
  posterFor,
} from '@ocmgr/connectors';
import { linkSettingsFrom } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import {
  ANALYTICS_REFRESH_CRON,
  ATTRIBUTION_SWEEP_CRON,
  analyticsRefreshJob,
  attributionJobs,
  auditErasureRefusal,
  BackfillRequest,
  type BackfillSubmission,
  backfillPageJob,
  ChannelPacer,
  configureEgress,
  connectionForRouting,
  crmClearJobs,
  deferredSegments,
  ENRICHMENT_SWEEP_CRON,
  enqueueBehindKeyRebuilds,
  enrichmentJobs,
  failureSummary,
  GITHUB_REDELIVERY_CRON,
  githubRedeliveryJobs,
  hasLiveActivityTagRule,
  hasLiveRoutingRule,
  hasLiveToneRule,
  INBOUND_SWEEP_CRON,
  inboundJobGroups,
  inboundJobs,
  isPermanentJobError,
  LINK_COMPACT_CRON,
  LINK_ICONS_CRON,
  linkCompactJob,
  linkIconJob,
  MIGRATION_SWEEP_CRON,
  membersWithRecentCards,
  migrationJobs,
  NO_BACKFILL_WORKER,
  OAUTH_SWEEP_CRON,
  ORGANISATION_SET_SWEEP_CRON,
  oauthSweepJob,
  organisationImageJob,
  organisationSetJobs,
  pieceJobs,
  pipelineJobs,
  presenceJobs,
  RETIRED_INBOUND_QUEUES,
  ROUTE_REPLY_SWEEP_CRON,
  ROUTE_SEGMENT_SWEEP_CRON,
  type RouteEvaluatePayload,
  type RoutingRuntime,
  resolveConnectionCredentials,
  routingJobs,
  SEGMENT_SWEEP_CRON,
  type SegmentRefreshPayload,
  SINK_RECEIPT_SWEEP_MINUTE,
  SINK_SWEEP_CRON,
  segmentJobs,
  segmentRuntime,
  sinkJobs,
  validateBackfill,
  workspacesWithLinks,
  workspacesWithSegmentRules,
  workspacesWithSinks,
} from '@ocmgr/engine';
import {
  EVENTS_RETENTION_CRON,
  EVENTS_SWEEP_CRON,
  EVENTS_SWEEP_SEND_OPTIONS,
  enqueuePublicationsBackfill,
  ledgerRetentionJob,
  outboxJob,
  ROUTINE_SWEEP_CRON,
  routineJobs,
} from '@ocmgr/events';
import {
  CANARY_CRON,
  canaryJob,
  createWorker,
  type EnqueueRequest,
  enqueueBatch,
  enqueueRequest,
  Heartbeat,
  type JobDefinition,
  type OpsDb,
  type Worker,
  workerIsLive,
} from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { BILLING_RECONCILE_CRON, type BillingHandles, billingReconcileJob } from './billing.js';
import { BACKUP_CRON, BACKUP_DECISIONS_CRON, backupJobs } from './commands/backup-jobs.js';
import { ExportTtlHours, resolveEgressConfig } from './doctor/env.js';
import { eventsClientFromEnv, eventsJobsFromEnv } from './events.js';
import { Output } from './output.js';
import { withResources } from './resources.js';
import { USAGE_ROLLUP_CRON, USAGE_SYNC_CRON, usageRollupJob, usageSyncJob } from './usage.js';

export interface JobHandles {
  pieceBackfill: ReturnType<typeof backfillPageJob>;
  inbound: ReturnType<typeof inboundJobs>;
  linkIcons: ReturnType<typeof linkIconJob>;
  backfill: ReturnType<typeof backfillPageJob>;
  worker: Worker;
  /**
   * The queues this process's partition works, by name: the catalogue the
   * `consume` predicate below admits. `worker --dry-run` reports it, so it is
   * read from the same predicate rather than kept as a second list.
   */
  consumedQueues: string[];
  /** Local core diagnostic; fleet health reads completed pg-boss rows. */
  heartbeat: Heartbeat;
  /** `route.evaluate`, so ingest can ask for an activity to be routed. */
  jobs: ReturnType<typeof routingJobs>;
  /** `match.identity`, `profile.recompute`, `avatars.hash`. */
  pipeline: ReturnType<typeof pipelineJobs>;
  /** `events.publish` and `events.sweep`: what gets a recorded event to Outpost. */
  events: ReturnType<typeof eventsJobsFromEnv>;
  /** `segment.refresh` and `segment.sweep`. */
  segments: ReturnType<typeof segmentJobs>;
  /** `sync.deliver`, `sync.backfill_page`, `sync.retry` (ADR 0031). */
  sinks: ReturnType<typeof sinkJobs>;
}

export interface BuildWorkerOptions {
  queues?: 'all' | 'core' | 'pieces';
  db: TenantDb;
  connectionString: string;
  /** Create the queues and poll them; `false` gives an enqueue-only handle. */
  work: boolean;
  publicUrl?: string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  env?: NodeJS.ProcessEnv;
  /** Checked process fallback for a served runtime; absent means vault-only. */
  credentialEnv?: CredentialEnv;
  /**
   * Where a poster comes from. Defaults to credentials resolved from the vault
   * and the checked served environment supplied above.
   *
   * The seam exists because "does an ingest end in a Slack message?" is a
   * question about ingest, the queue and the engine, and answering it must not
   * require a Slack. `packages/cli/test/routing-e2e.test.ts` passes a recorder;
   * nothing in the shipped binary passes anything.
   */
  posterFor?: RoutingRuntime['posterFor'];
  connectorFor?: import('@ocmgr/engine').BackfillRuntime['connectorFor'];
  /** Poll interval floor, seconds. Lower makes a test quick. */
  pollingIntervalSeconds?: number;
  /**
   * Polar, on an instance that sells itself (ADR 0018). Absent on every
   * self-host install, and then `billing.reconcile` is not in the catalogue at
   * all — no queue is created for it, so a `ocmgr jobs ls` on a self-host
   * instance does not show a queue that will never have a job in it.
   */
  billing?: BillingHandles | undefined;
}

/** Which worker takes a queue: the pieces partition is `piece.*` and `sync.*`. */
export function isPiecesPartition(name: string): boolean {
  return name.startsWith('piece.') || name.startsWith('sync.');
}

export function buildWorker(options: BuildWorkerOptions): JobHandles {
  const env = options.env ?? process.env;
  // The flag, else the environment: `ocmgr worker` is started on Render and
  // Fly with OCMGR_PUBLIC_URL only, and a card without it has no member link.
  const publicUrl = options.publicUrl || env.OCMGR_PUBLIC_URL || undefined;
  const egress = resolveEgressConfig(env);
  configureEgress(egress.policy, egress);
  const credentialEnv = options.credentialEnv ?? {};
  const heartbeat = new Heartbeat();
  const canary = canaryJob(heartbeat);
  const piecesCanary = canaryJob(new Heartbeat(), 'pieces');
  // One pacer for the process: the per-channel second has to survive the job
  // boundary, or four concurrent deliveries to one channel would each think
  // they were the first.
  const pacer = new ChannelPacer();
  const billingMode = env.OCMGR_BILLING === 'polar' ? ('polar' as const) : ('off' as const);
  const resolvePoster: RoutingRuntime['posterFor'] =
    options.posterFor ??
    (async (workspaceId, connectionId, signal) => {
      const row = await options.db.tenant(workspaceId, (tx) =>
        connectionForRouting(tx, connectionId),
      );
      if (row === undefined) {
        return { skip: `connection ${connectionId} is no longer in this workspace` };
      }
      return posterFor(
        row,
        credentialEnv,
        await resolveConnectionCredentials(
          (fn) => options.db.tenant(workspaceId, fn),
          row,
          connectorForConnection,
          signal === undefined ? {} : { signal },
        ),
      );
    });
  const tracking = trackingJob(() => eventsClientFromEnv(env));
  const attention = attentionJob({
    descriptor: connectionHealthDescriptor,
    setup: {
      connectorFor: options.connectorFor ?? connectorForConnection,
      credentialsFor: (connector, stored) => credentialsFor(connector, credentialEnv, stored),
    },
    posterFor: resolvePoster,
    ...(publicUrl ? { publicUrl } : {}),
  });
  const jobs = routingJobs({
    billingMode,
    pacer,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    posterFor: resolvePoster,
    // Which workspaces have a live segment rule (ADR 0036): five columns of
    // `routing_rules` through the sweeper role, never a destination or a name.
    workspacesWithSegmentRules: (limit, after) =>
      options.db.sweeper((tx) => workspacesWithSegmentRules(tx, limit, after)),
  });
  /*
   * The nightly re-read of what Polar believes, so a lost webhook heals itself
   * overnight instead of leaving a paying customer locked out. Only on an
   * instance with billing configured.
   */
  const reconcile =
    options.billing === undefined
      ? null
      : billingReconcileJob(options.billing, (line) => options.log?.(line));
  /*
   * Outbound events (ADR 0017). Always in the catalogue, unlike billing below:
   * the queue costs nothing when nobody sends to it, and an install that turns
   * the `events` profile on later must not need a worker restart before its
   * backlog moves. The handler itself is inert with no `OUTPOST_URL`.
   */
  /*
   * The pipeline's three queues, and the arrow between them and routing's.
   *
   * `match.identity` hands its merged members to `route.relabel` through this
   * callback rather than by importing it, so the dependency runs one way: the
   * pipeline knows there is somebody to tell, and routing knows nothing about
   * matching. The pre-filter is the same one every other merge path uses —
   * `membersWithRecentCards` is one indexed read, so a merge in a workspace
   * that has never routed anything enqueues nothing.
   */
  const pipeline = pipelineJobs({
    relabel: async (tx, ctx, workspaceId, memberIds) => {
      // The job's own transaction, not a second one: see `PipelineRuntime`.
      const targets = await membersWithRecentCards(tx, memberIds);
      await enqueueBatch(
        ctx,
        jobs.relabel,
        targets.map((memberId) => ({ workspaceId, memberId })),
      );
    },
  });
  /*
   * Whether a workspace has a rule that could route anything, asked before an
   * ingest sends `route.evaluate` for each new activity. With none, every job
   * is a read that answers "nothing matched": a tiny-tier Slack import left
   * 1,699 of them queued behind the deliveries that made them (the load test,
   * 2026-11-29). The same index-only read `ocmgr ingest` asks before it opens a
   * queue handle; a rule created after this read routes activity from then on,
   * as it does there.
   */
  const routes = (workspaceId: string) =>
    options.db.tenant(workspaceId, (tx) => hasLiveRoutingRule(tx));
  const onToneEvents = async (
    ctx: import('@ocmgr/jobs').JobContext,
    workspaceId: string,
    ids: readonly string[],
  ) => {
    await enqueueBatch<RouteEvaluatePayload>(
      ctx,
      jobs.evaluate,
      ids.map((activityId) => ({
        workspaceId,
        activityId,
        toneWritten: true,
      })),
    );
  };
  // No parameters, so the statement is named and keeps one plan (ADR 0053).
  // With `limit $1` Postgres planned it again on every delivery: the plan for
  // an unknown limit costs more than the plan for one row, so it never settled.
  const derivedDirty = async (tx: import('@ocmgr/db').TenantTx) =>
    (
      await tx.execute<{ dirty: boolean }>(sql`select exists(
        select from ${schema.members} where ${schema.members.derivedDirtyAt} is not null) as dirty`)
    ).rows[0]?.dirty === true;
  const needsDerived = (workspaceId: string) => options.db.tenant(workspaceId, derivedDirty);
  const enqueueDerived = async (ctx: import('@ocmgr/jobs').JobContext, workspaceId: string) => {
    // The definition supplies the five-second delay for this path and hourly
    // recovery alike; short-policy coalescing retains the first pending job.
    if (await needsDerived(workspaceId)) await ctx.enqueue(pipeline.derived, { workspaceId });
  };
  const backfillRuntime: import('@ocmgr/engine').BackfillRuntime = {
    onToneEvents,
    importRoot: env.OCMGR_IMPORT_DIR ?? join(env.OCMGR_DATA_DIR ?? '/data', 'imports'),
    billingMode,
    connectorFor: options.connectorFor ?? connectorForConnection,
    credentialsFor: (connector) => credentialsFor(connector, credentialEnv),
    onActivityEvents: async (ctx, workspaceId, ids) => {
      if (!(await routes(workspaceId))) return;
      await enqueueBatch(
        ctx,
        jobs.evaluate,
        ids.map((activityId) => ({ workspaceId, activityId })),
      );
    },
    onDerived: enqueueDerived,
    onIdentities: async (ctx, workspaceId, ids) => {
      await enqueueBatch(
        ctx,
        pipeline.matchIdentity,
        ids.map((identityId) => ({ workspaceId, identityId })),
      );
    },
    onRunComplete: async (ctx, workspaceId, connectionId) => {
      await ctx.enqueue(pipeline.avatars, { workspaceId, connectionId });
    },
  };
  const pieceBackfill = backfillPageJob({ ...backfillRuntime, name: 'piece.backfill' });
  const backfill = backfillPageJob({ ...backfillRuntime, forwardPiece: pieceBackfill });
  const migrations = migrationJobs(env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000', billingMode);
  const enrichment = enrichmentJobs(undefined, billingMode);
  const inboundRuntime: import('@ocmgr/engine').InboundRuntime = {
    onToneEvents,
    ...(env.OCMGR_EXPORT_DIR === undefined ? {} : { exportDir: env.OCMGR_EXPORT_DIR }),
    exportTtlHours: ExportTtlHours.parse(env.OCMGR_EXPORT_TTL_HOURS),
    billingMode,
    merge: env.OCMGR_INBOUND_MERGE === 'off' ? 'off' : 'on',
    prepare: async (input) => {
      // Enqueue-only CLI processes never execute native inbound preparation.
      const { nativeInboundPrepare } = await import('@ocmgr/api');
      return nativeInboundPrepare(options.db, credentialEnv)(input);
    },
    inspectDispatch: async (tx, _workspaceId, effects) => ({
      derivedDirty: await derivedDirty(tx),
      routes: effects.activityIds.length > 0 && (await hasLiveRoutingRule(tx)),
    }),
    dispatch: async (ctx, workspaceId, effects) => {
      // Piece polls still use this dispatcher without an inspection snapshot.
      const derived = effects.dispatchInspection
        ? effects.dispatchInspection.derivedDirty
        : await needsDerived(workspaceId);
      const routed =
        effects.activityIds.length > 0 &&
        (effects.dispatchInspection?.routes ?? (await routes(workspaceId)));
      if (ctx.enqueueMany) {
        const requests: EnqueueRequest[] = [];
        if (derived) requests.push(enqueueRequest(pipeline.derived, { workspaceId }));
        if (routed)
          for (const activityId of effects.activityIds)
            requests.push(enqueueRequest(jobs.evaluate, { workspaceId, activityId }));
        for (const identityId of new Set([
          ...effects.identityIds,
          ...(effects.rematchIdentityIds ?? []),
        ]))
          requests.push(enqueueRequest(pipeline.matchIdentity, { workspaceId, identityId }));
        if (effects.identityIds.length)
          requests.push(
            enqueueRequest(pipeline.avatars, { workspaceId, connectionId: effects.connectionId }),
          );
        // Derived/routing/matching share one insert. Avatars retains native
        // send's next-minute throttle retry. Only then may the receipt be marked.
        await ctx.enqueueMany(requests);
        return;
      }
      // Contexts without cross-queue support keep the existing page protocol.
      if (derived) await ctx.enqueue(pipeline.derived, { workspaceId });
      if (routed)
        await enqueueBatch(
          ctx,
          jobs.evaluate,
          effects.activityIds.map((activityId) => ({ workspaceId, activityId })),
        );
      await enqueueBatch(
        ctx,
        pipeline.matchIdentity,
        [...new Set([...effects.identityIds, ...(effects.rematchIdentityIds ?? [])])].map(
          (identityId) => ({ workspaceId, identityId }),
        ),
      );
      if (effects.identityIds.length)
        await ctx.enqueue(pipeline.avatars, { workspaceId, connectionId: effects.connectionId });
    },
  };
  const pieceInbound = inboundJobs({ ...inboundRuntime, name: 'piece.inbound' });
  const inbound = inboundJobs({ ...inboundRuntime, forwardPiece: pieceInbound.process });
  const presence = presenceJobs({
    billingMode,
    connectorFor: options.connectorFor ?? connectorForConnection,
  });
  const pieces = pieceJobs({
    onToneEvents,
    billingMode,
    nativeBackfill: backfill,
    connectorFor: options.connectorFor ?? connectorForConnection,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    dispatch: inboundRuntime.dispatch,
  });
  const events = eventsJobsFromEnv(env, options.db);
  const routines = routineJobs(billingMode, pollAutomation);
  /*
   * The two backups (ADR 0014). Always in the catalogue, like events and unlike
   * billing: an instance with nowhere to write records a `skipped` row and
   * moves on, and an operator who sets OCMGR_BACKUP_S3_URL next month must
   * not need a worker restart before the first dump happens. They take the
   * connection string rather than the tenant handle because a dump spans every
   * workspace and has to read past row-level security, which `ocmgr_app`
   * by design cannot.
   */
  const backups = backupJobs({ connectionString: options.connectionString, env });
  /*
   * Segment membership. Always in the catalogue, like events and
   * backups: `segment.refresh` is enqueued by whatever deferred it, and a
   * workspace with no filter segments never sends one.
   *
   * The sweep's cross-tenant read is the seam its own header explains, and this
   * is where it is filled: `ocmgr_sweeper` and four columns of `segments`,
   * never `definition` (migration 0049), followed by an ordinary tenant
   * transaction per workspace that read names.
   *
   * Whatever `OCMGR_WORKSPACE` says. It is set on every self-host stack,
   * because `doctor --init`'s next steps say to put the first workspace's id
   * there; picking a one-workspace runtime from it would leave a second
   * workspace's relative filters never re-evaluated and its segment rules
   * never seeing anybody leave, with nothing in any log to say so. The variable
   * is the CLI's default `--workspace`, not a statement that only one exists.
   * This process already reads through `ocmgr_sweeper` for events and sinks.
   */
  const segments = segmentJobs(segmentRuntime(options.db));
  const organisationSets = organisationSetJobs(options.db);
  /*
   * Web attribution's resolver (ADR 0046). In the catalogue always, so turning
   * OCMGR_LINKS on is a restart and not a migration of queues; scheduled only
   * while the switch is on, and inert while it is off. Discovery reads which
   * workspaces hold a tracked link through the sweeper's column grant.
   */
  const linksOn = linkSettingsFrom(env).enabled;
  const attribution = attributionJobs({
    env,
    workspacesWithLinks: (limit, after) =>
      options.db.sweeper((tx) => workspacesWithLinks(tx, limit, after)),
  });
  const crmClears = crmClearJobs(options.db);
  const organisationImages = organisationImageJob(options.db);
  /*
   * Tracked-link favicons (ADR 0046): the target host's own icon, fetched here
   * so no browser tells a favicon service where a link goes. Sent per
   * workspace when a link is created, swept hourly while OCMGR_LINKS=on, and
   * inert while it is off; discovery is the attribution sweep's sweeper read.
   */
  const linkIcons = linkIconJob({
    env,
    workspacesWithLinks: (limit, after) =>
      options.db.sweeper((tx) => workspacesWithLinks(tx, limit, after)),
  });
  /*
   * Sinks (ADR 0031). Always in the catalogue, like events and backups: the
   * queues cost nothing when nobody sends to them, and a workspace that creates
   * its first sink next month must not need a worker restart before anything
   * moves. The runtime is the connection-credential seam `pieceJobs` uses, and
   * nothing else — the piece invocation is the sandbox's default, so the
   * credential reaches a subprocess and never this process's environment.
   */
  const sinks = sinkJobs(
    {
      billingMode,
      connectorFor: options.connectorFor ?? connectorForConnection,
      /*
       * How `sync.sweep` learns which workspaces to open a tenant transaction for.
       * `db.sweeper` is the four-column grant `events.sweep` already uses; without
       * this the sweep has no handle and does nothing, which is what an
       * enqueue-only process should do.
       */
      workspacesWithEvents: (limit, after) =>
        options.db.sweeper((tx) => workspacesWithSinks(tx, limit, after)),
    },
    { piecesOnly: options.queues === 'pieces' },
  );
  const oauthSweep = oauthSweepJob();
  const githubRecovery = githubRedeliveryJobs();
  /*
   * Tracked-link retention (ADR 0046): anonymous clicks past 13 months become
   * daily totals, through the sweeper's narrow grant (migration 0236). Always
   * scheduled, whatever OCMGR_LINKS says, because retention is owed to rows an
   * install that switched links off still holds; idle, it is one indexed read.
   */
  const linkCompact = linkCompactJob();
  const analyticsRefresh = analyticsRefreshJob(options.db, {
    enqueueDerived,
    gatewayRotations: {
      publicUrl: publicUrl ?? 'http://localhost:3000',
      ...(env.OCMGR_HOOKDECK_API_KEY ? { apiKey: env.OCMGR_HOOKDECK_API_KEY } : {}),
      connectorFor: options.connectorFor ?? connectorForConnection,
      credentialsFor: (connector, stored) => credentialsFor(connector, credentialEnv, stored),
    },
  });
  const outbox = outboxJob(() => eventsClientFromEnv(env));
  const usageRollup = usageRollupJob({ ...options, env });
  const usageSync = options.billing?.usageClient
    ? usageSyncJob({
        ...options,
        config: options.billing.config,
        client: options.billing.usageClient,
      })
    : null;
  const catalogue: JobDefinition<never>[] = [
    ...(usageSync ? [usageSync] : []),
    usageRollup,
    oauthSweep,
    linkCompact,
    pieceBackfill,
    pieceInbound.process,
    pieces.poll,
    pieces.sweep,
    presence.poll,
    presence.sweep,
    migrations.process,
    migrations.sweep,
    enrichment.process,
    enrichment.sweep,
    inbound.process,
    inbound.sweep,
    githubRecovery.recover,
    githubRecovery.legacyRecover,
    githubRecovery.sweep,
    backfill,
    jobs.evaluate,
    jobs.deliver,
    jobs.relabel,
    jobs.segmentSweep,
    jobs.replySweep,
    pipeline.matchIdentity,
    pipeline.recompute,
    pipeline.derived,
    pipeline.avatars,
    pipeline.judgmentShadow,
    pipeline.keysRebuild,
    routines.sweep,
    routines.deliver,
    events.publish,
    events.publishBatch,
    events.publishDrain,
    events.held,
    events.sweep,
    outbox,
    attention,
    tracking,
    ledgerRetentionJob,
    events.publicationsBackfill,
    events.mcpPublish,
    events.mcpSweep,
    events.mcpReconcile,
    analyticsRefresh,
    segments.refresh,
    segments.sweep,
    organisationImages,
    linkIcons,
    organisationSets.refresh,
    organisationSets.sweep,
    attribution.sweep,
    crmClears.rebuild,
    crmClears.sweep,
    sinks.deliver,
    sinks.backfillPage,
    sinks.retry,
    sinks.sweep,
    backups.nightly,
    backups.decisions,
    canary,
    piecesCanary,
    ...(reconcile === null ? [] : [reconcile]),
  ] as unknown as JobDefinition<never>[];
  /*
   * The partition is the queue's name prefix. `sync.*` joins `piece.*` in the
   * pieces partition because a sink action is a piece invocation with a
   * customer's CRM credential in it (ADR 0028, ADR 0031), and the hosted
   * pieces worker is the one holding no routing, billing or Slack
   * environment. They are named `sync.` rather than `piece.` because a sink is
   * not an ingest and the two are worth telling apart in `ocmgr jobs ls`.
   */
  const consume = (name: string) =>
    options.queues === 'pieces'
      ? isPiecesPartition(name)
      : options.queues === 'core'
        ? !isPiecesPartition(name)
        : true;
  const worker = createWorker({
    db: options.db,
    connectionString: options.connectionString,
    jobs: catalogue,
    retiredQueues: RETIRED_INBOUND_QUEUES,
    onFailure: (error, context) =>
      auditErasureRefusal((fn) => options.db.tenant(context.workspaceId, fn), error, {
        actor: { type: 'system', id: context.jobId },
        surface: 'job',
        path: context.jobName,
      }),
    isPermanent: isPermanentJobError,
    describeFailure: (error) => {
      const { message, ...fields } = failureSummary(error);
      return { message, fields };
    },
    consume,
    schedules: [
      ...(usageSync
        ? [{ job: usageSync as unknown as JobDefinition<never>, cron: USAGE_SYNC_CRON }]
        : []),
      { job: usageRollup as unknown as JobDefinition<never>, cron: USAGE_ROLLUP_CRON },
      { job: oauthSweep as unknown as JobDefinition<never>, cron: OAUTH_SWEEP_CRON },
      { job: linkCompact as unknown as JobDefinition<never>, cron: LINK_COMPACT_CRON },
      { job: presence.sweep as unknown as JobDefinition<never>, cron: '* * * * *' },
      { job: pieces.sweep as unknown as JobDefinition<never>, cron: '* * * * *' },
      { job: migrations.sweep as unknown as JobDefinition<never>, cron: MIGRATION_SWEEP_CRON },
      { job: enrichment.sweep as unknown as JobDefinition<never>, cron: ENRICHMENT_SWEEP_CRON },
      { job: inbound.sweep as unknown as JobDefinition<never>, cron: INBOUND_SWEEP_CRON },
      {
        job: githubRecovery.sweep as unknown as JobDefinition<never>,
        cron: GITHUB_REDELIVERY_CRON,
      },
      { job: canary as unknown as JobDefinition<never>, cron: CANARY_CRON },
      { job: piecesCanary as unknown as JobDefinition<never>, cron: CANARY_CRON },
      /*
       * The minute that turns a recorded event into a delivered one (ADR 0017).
       * Unconditional, like the queue above it: an install that turns the
       * `events` profile on later must not need a worker restart before its
       * backlog moves, and the handler's first line returns on an instance with
       * no `OUTPOST_URL` after checking publication-copy progress.
       */
      { job: tracking as unknown as JobDefinition<never>, cron: '* * * * *' },
      { job: attention as unknown as JobDefinition<never>, cron: '* * * * *' },
      { job: outbox as unknown as JobDefinition<never>, cron: '* * * * *' },
      { job: ledgerRetentionJob as unknown as JobDefinition<never>, cron: EVENTS_RETENTION_CRON },
      { job: routines.sweep as unknown as JobDefinition<never>, cron: ROUTINE_SWEEP_CRON },
      {
        job: events.sweep as unknown as JobDefinition<never>,
        cron: EVENTS_SWEEP_CRON,
        options: EVENTS_SWEEP_SEND_OPTIONS,
      },
      /*
       * The same minute for sinks, and for the same reason (ADR 0031): a sink is
       * a second reader of that log, and until this was registered there was no
       * reader at all — `enqueueSinkDeliveries` had no caller, so an enabled,
       * verified sink recorded every change and delivered none of it. Its period
       * is the feature's latency, and it costs one indexed read a minute on an
       * instance with no sinks.
       */
      {
        job: sinks.sweep as unknown as JobDefinition<never>,
        cron: SINK_SWEEP_CRON,
        payload: { prune: false },
      },
      // Persist retention intent when scheduling, not when a busy worker
      // eventually starts the fan-out. Keep it distinct from an ordinary sweep.
      {
        job: sinks.sweep as unknown as JobDefinition<never>,
        cron: `${SINK_RECEIPT_SWEEP_MINUTE} * * * *`,
        payload: { prune: true },
        options: { key: 'receipt-retention', singletonKey: 'prune:all:' },
      },
      /*
       * A segment rule's minute (ADR 0036): the membership hooks record who
       * entered and left, and this turns the ones a rule is watching into
       * cards. Registered unconditionally, like the sinks' sweep beside it —
       * idle, it is one indexed read.
       */
      {
        job: jobs.replySweep as unknown as JobDefinition<never>,
        cron: ROUTE_REPLY_SWEEP_CRON,
      },
      {
        job: jobs.segmentSweep as unknown as JobDefinition<never>,
        cron: ROUTE_SEGMENT_SWEEP_CRON,
      },
      /*
       * Hourly, seven minutes past. The one thing a hook cannot notice: a
       * filter that says "in the last 30 days" stops matching somebody at
       * midnight with no row changing anywhere.
       */
      { job: organisationImages as unknown as JobDefinition<never>, cron: '37 * * * *' },
      { job: segments.sweep as unknown as JobDefinition<never>, cron: SEGMENT_SWEEP_CRON },
      {
        job: organisationSets.sweep as unknown as JobDefinition<never>,
        cron: ORGANISATION_SET_SWEEP_CRON,
      },
      // New conversions to links, every five minutes, and link favicons due
      // again, hourly; both only while OCMGR_LINKS=on.
      ...(linksOn
        ? [
            {
              job: attribution.sweep as unknown as JobDefinition<never>,
              cron: ATTRIBUTION_SWEEP_CRON,
            },
            { job: linkIcons as unknown as JobDefinition<never>, cron: LINK_ICONS_CRON },
          ]
        : []),
      { job: crmClears.sweep as unknown as JobDefinition<never>, cron: '* * * * *' },
      {
        job: analyticsRefresh as unknown as JobDefinition<never>,
        cron: ANALYTICS_REFRESH_CRON,
      },
      /*
       * 03:00 for the whole database and seventeen minutes past for the
       * decisions (ADR 0014). Registered here rather than in a host's crontab
       * so that the compose stack, Render and a laptop all back up the same
       * way — `serve --embedded-worker` is one container, and this is the only
       * scheduler in it.
       */
      { job: backups.nightly as unknown as JobDefinition<never>, cron: BACKUP_CRON },
      {
        job: backups.decisions as unknown as JobDefinition<never>,
        cron: BACKUP_DECISIONS_CRON,
      },
      ...(reconcile === null
        ? []
        : [
            {
              job: reconcile as unknown as JobDefinition<never>,
              cron: BILLING_RECONCILE_CRON,
            },
          ]),
    ],
    work: options.work,
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.pollingIntervalSeconds !== undefined
      ? { pollingIntervalSeconds: options.pollingIntervalSeconds }
      : {}),
  });
  /*
   * Every workspace whose stored keys are not at the current key version gets
   * a `keys.rebuild` the moment a worker that runs it starts: after an upgrade that moved a key form, after a restore,
   * after the redeploy that follows a rollback. Until then each workspace's
   * matches defer themselves, so this is what makes matching resume without
   * an operator. Only a process that works the queue does it, and a failure
   * here is logged rather than stopping the worker: the first deferred match
   * asks for the same rebuild.
   */
  const startQueues = worker.start;
  const sampler =
    options.work && options.queues !== 'pieces'
      ? createTelemetrySampler(
          options.db,
          telemetrySamplerOps(worker.boss.getDb()),
          catalogue.map((job) => job.name),
          (message) => options.log?.(message),
        )
      : undefined;
  const started: Worker = {
    ...worker,
    boss: worker.boss,
    stop: async () => {
      sampler?.stop();
      await worker.stop();
    },
    start: async () => {
      await startQueues();
      sampler?.start();
      if (!options.work || !consume(pipeline.keysRebuild.name)) return;
      try {
        await enqueuePublicationsBackfill(options.db, worker.enqueue, events.publicationsBackfill);
      } catch (error) {
        options.log?.('events: could not schedule publication backfill', {
          ...failureSummary(error),
        });
      }
      try {
        const kicked = await enqueueBehindKeyRebuilds(options.db, (workspaceId) =>
          worker.enqueue(pipeline.keysRebuild, { workspaceId }),
        );
        if (kicked.enqueued > 0 || kicked.countsDeferred > 0)
          options.log?.('keys: rebuild enqueued', kicked);
      } catch (error) {
        options.log?.('keys: could not check which workspaces need a rebuild', {
          ...failureSummary(error),
        });
      }
    },
  };
  return {
    worker: started,
    consumedQueues: catalogue.map((job) => job.name).filter(consume),
    heartbeat,
    jobs,
    pipeline,
    events,
    segments,
    sinks,
    backfill,
    inbound,
    pieceBackfill,
    linkIcons,
  };
}

/**
 * Ask a worker to fetch a workspace's new link favicons (`images.link_icons`).
 * Sent after a link is created, never awaited by the create itself; with links
 * off or no live core worker it sends nothing, and the hourly sweep is the net.
 */
export async function submitLinkIcons(options: {
  db: TenantDb;
  connectionString: string;
  ops: OpsDb;
  workspaceId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (!linkSettingsFrom(options.env ?? process.env).enabled) return;
  if (!(await workerIsLive(options.ops, { partition: 'core' }))) return;
  const handles = buildWorker({
    db: options.db,
    connectionString: options.connectionString,
    work: false,
  });
  return withResources(async (defer) => {
    defer(() => handles.worker.stop());
    await handles.worker.start();
    await handles.worker.enqueue(handles.linkIcons, { workspaceId: options.workspaceId });
  });
}

/**
 * Send `segment.refresh` for every segment this workspace's last write deferred
 * (`deferredSegments`), on an enqueue-only handle the caller already holds.
 * Called after the write commits, so the job cannot start before the row it
 * walks is visible.
 */
async function enqueueDeferredSegments(
  handles: Pick<JobHandles, 'worker' | 'segments'>,
  workspaceId: string,
  ids: string[],
): Promise<void> {
  await enqueueBatch<SegmentRefreshPayload>(
    handles.worker,
    handles.segments.refresh,
    ids.map((segmentId) => ({ workspaceId, segmentId })),
  );
}

/**
 * A served or terminal write deferred one or more segments past the inline
 * bound (a filter saved on a community over `INLINE_MEMBER_LIMIT`, a team-domain
 * change): ask a worker to walk them now rather than at the next hourly sweep.
 *
 * `queued: false` with the deferred ids when no core worker is alive: the
 * segments stay marked, which is the durable half, and the caller decides what
 * to tell the person (the CLI points at `ocmgr segments refresh`).
 */
export async function submitSegmentRefresh(options: {
  db: TenantDb;
  connectionString: string;
  ops: OpsDb;
  workspaceId: string;
  segmentId?: string | undefined;
}): Promise<{ queued: boolean; segmentIds: string[] }> {
  // Ask the database first: most writes defer nothing, and those never reach pg-boss.
  const due = await options.db.tenant(options.workspaceId, (tx) =>
    deferredSegments(tx, options.segmentId),
  );
  if (due.length === 0) return { queued: false, segmentIds: [] };
  if (!(await workerIsLive(options.ops, { partition: 'core' })))
    return { queued: false, segmentIds: due };
  const handles = buildWorker({
    db: options.db,
    connectionString: options.connectionString,
    work: false,
  });
  return withResources(async (defer) => {
    defer(() => handles.worker.stop());
    await handles.worker.start();
    await enqueueDeferredSegments(handles, options.workspaceId, due);
    return { queued: true, segmentIds: due };
  });
}

/** Group hints must not prevent a receipt from reaching the queue. */
async function inboundGroupOptions(
  db: TenantDb,
  workspaceId: string,
  id: string,
  warn: (message: string) => void = (message) => new Output(false).note(message),
) {
  try {
    const [payload] = await db.tenant(workspaceId, (tx) => inboundJobGroups(tx, [id]));
    if (payload?.groupId) return { group: { id: payload.groupId } };
  } catch (err) {
    warn(
      `inbound: could not look up the delivery group (${failureSummary(err).message}). Queuing without a group.`,
    );
  }
  return {};
}

/** A committed delivery remains recoverable by the minute sweep if notification fails. */
export async function submitInbound(options: {
  db: TenantDb;
  connectionString: string;
  ops: OpsDb;
  workspaceId: string;
  id: string;
  warn?: (message: string) => void;
}): Promise<void> {
  // This is core intake; its handler forwards pieces to piece.inbound.
  if (!(await workerIsLive(options.ops, { partition: 'core' }))) return;
  const handles = buildWorker({
    db: options.db,
    connectionString: options.connectionString,
    work: false,
  });
  return withResources(async (defer) => {
    defer(() => handles.worker.stop());
    await handles.worker.start();
    const group = await inboundGroupOptions(
      options.db,
      options.workspaceId,
      options.id,
      options.warn,
    );
    await handles.worker.enqueue(
      handles.inbound.process,
      { workspaceId: options.workspaceId, id: options.id },
      group,
    );
  });
}

/**
 * Ask a worker to walk a sink's members (`sync.backfill_page`, ADR 0031).
 *
 * The same shape as `submitBackfill` above and for the same three reasons: the
 * handle is enqueue-only, it is opened per request so an idle workspace holds
 * no pool, and it asks whether a worker is *alive* before it asks the queue for
 * anything. The partition is `pieces`, because that is where a sink runs — on a
 * hosted instance, the worker that holds no routing, billing or Slack
 * credentials — so a `core`-only worker is correctly reported as no worker at
 * all rather than accepting a job nothing will take.
 *
 * `queued: false` is a real answer rather than a failure. The cursor has
 * already moved; what has not happened is the walk, and the hint names the
 * command that does it.
 */
export async function submitSinkBackfill(options: {
  db: TenantDb;
  connectionString: string;
  ops: OpsDb;
  workspaceId: string;
  sinkId: string;
}): Promise<{ queued: boolean; hint?: string }> {
  if (!(await workerIsLive(options.ops, { partition: 'pieces' }))) {
    return {
      queued: false,
      hint: 'No pieces worker has a fresh completed canary. Start `ocmgr worker --queues pieces` (or --queues all), wait for its five-minute canary, then run the backfill again.',
    };
  }
  const handles = buildWorker({
    db: options.db,
    connectionString: options.connectionString,
    work: false,
  });
  return withResources(async (defer) => {
    defer(() => handles.worker.stop());
    await handles.worker.start();
    await handles.worker.enqueue(handles.sinks.backfillPage, {
      workspaceId: options.workspaceId,
      sinkId: options.sinkId,
    });
    return { queued: true };
  });
}

/** One request owns its enqueue-only handle; idle workspaces retain no pools. */
export async function submitBackfill(options: {
  db: TenantDb;
  connectionString: string;
  ops: OpsDb;
  workspaceId: string;
  input: import('@ocmgr/engine').BackfillRequest;
  dryRun?: boolean;
}): Promise<BackfillSubmission> {
  const input = BackfillRequest.parse(options.input);
  await validateBackfill(
    (fn) => options.db.tenant(options.workspaceId, fn),
    input,
    connectorForConnection,
  );
  if (options.dryRun) return { status: 'dry_run', connection_id: input.id };
  const piece = await options.db.tenant(options.workspaceId, async (tx) => {
    const [row] = await tx
      .select({ config: schema.connections.config })
      .from(schema.connections)
      .where(eq(schema.connections.id, input.id));
    return String(row?.config.connector).startsWith('piece:');
  });
  const partition = piece ? 'pieces' : 'core';
  if (!(await workerIsLive(options.ops, { partition }))) {
    return {
      ...NO_BACKFILL_WORKER,
      hint: `No ${partition} worker has a fresh completed canary. Start ocmgr worker --queues ${partition} (or --queues all), wait for its five-minute canary, then retry; or run ocmgr ingest ${input.id} at a terminal.`,
    };
  }
  const handles = buildWorker({
    db: options.db,
    connectionString: options.connectionString,
    work: false,
  });
  return withResources(async (defer) => {
    defer(() => handles.worker.stop());
    await handles.worker.start();
    const jobId = await handles.worker.enqueue(piece ? handles.pieceBackfill : handles.backfill, {
      workspaceId: options.workspaceId,
      connectionId: input.id,
      deferrals: 0,
      ...(input.pages === undefined ? {} : { pages: input.pages }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (jobId === null) throw new Error('Backfill queue did not accept the request');
    return { status: 'enqueued', job_id: jobId };
  });
}

/**
 * The other half of the queue handle: the one an *ingest* holds.
 *
 * `runBackfill` reports, after each page commits, the activity rows it inserted
 * and the identities it created. Something has to turn those into
 * `route.evaluate` and `match.identity` jobs, and the thing that ingests is a
 * CLI process rather than a worker — so the handle is built here, enqueue-only,
 * and closed when the command ends.
 *
 * Four properties, in the order they matter:
 *
 * 1. **It costs nothing on an instance that cannot use it.** Two questions are
 *    asked once, before any pg-boss connection exists: does this workspace have
 *    a live routing rule, and *is there a worker* (`workerIsLive`, which reads
 *    the canary out of the job table). If the answer to both is no, the handle
 *    goes inert and never installs a schema. Ingest is the command run most
 *    often and by every test; it should not pay for features nobody switched
 *    on.
 * 2. **A queue with no worker is worse than no queue**, which is the reason
 *    for the second question. An instance
 *    upgrading from an older release has `serve` in its own compose file with
 *    no `--embedded-worker`: enqueuing matching there would mean an ingest that
 *    silently stopped matching. Instead nothing is enqueued and `ocmgr
 *    match` stays exactly as it was.
 * 3. **It never fails an ingest.** A queue that cannot be reached is a routing
 *    or a matching problem, not an ingest problem: the rows are committed
 *    either way, the warning says so, and `ocmgr match` and
 *    `unroutedActivityIds` are the recovery paths. The alternative is losing a
 *    page of ingested activity because Slack routing was misconfigured.
 * 4. **Only new rows.** `runBackfill` passes the ids the inserts *returned*, so
 *    a re-ingest of the same page enqueues nothing — and both jobs are
 *    idempotent besides.
 */
export interface IngestRouter {
  /** Hand `runBackfill` this: the activity rows a page inserted. */
  onActivityEvents(activityIds: readonly string[], toneWritten?: boolean): Promise<void>;
  /** And this: the identities a page created, each worth one `match.identity`. */
  onIdentities(identityIds: readonly string[]): Promise<void>;
  /** Ask for `profile.derived`; false when no worker will run it, so the caller drains inline. */
  onDerived(): Promise<boolean>;
  /**
   * Called once when the run is over, to ask for the new accounts' avatars.
   *
   * After the matching jobs rather than before, which is the one ordering
   * compromise here: `avatar_band` is a blocking key, so an account matched
   * before its avatar is hashed is matched on one key fewer. That costs recall
   * on that key and nothing else — blocking widens the candidate set, it does
   * not score a pair — and the next `ocmgr match` recovers it. Doing it
   * the other way round would mean holding every ingested account until an
   * unrelated network pass finished.
   */
  onRunComplete(connectionId: string): Promise<void>;
  /** Jobs enqueued so far, for the command's own report. */
  readonly enqueued: number;
  close(): Promise<void>;
}

export interface IngestRouterOptions {
  db: TenantDb;
  connectionString: string;
  workspaceId: string;
  publicUrl?: string;
  /** Warnings only; the queue's own log goes nowhere useful from a CLI run. */
  warn?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  /** A pool that can read `pgboss.job`, for the "is anybody working?" question. */
  ops?: { query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }> };
}

export function createIngestRouter(options: IngestRouterOptions): IngestRouter {
  let handles: JobHandles | null = null;
  /** `null` until the first page; then true (wired) or false (nothing to do). */
  let active: boolean | null = null;
  /** Whether a worker is actually running, which decides the matching half. */
  let worker = false;
  let count = 0;

  const start = async (): Promise<boolean> => {
    const [live, live_worker] = await Promise.all([
      options.db.tenant(options.workspaceId, (tx) => hasLiveRoutingRule(tx)),
      options.ops === undefined
        ? Promise.resolve(false)
        : workerIsLive(options.ops, { partition: 'core' }),
    ]);
    worker = live_worker;
    // Routing needs a rule *and* somebody to deliver it; matching needs only a
    // worker. Either is reason enough to open the handle.
    if (!live && !worker) return false;
    const built = buildWorker({
      db: options.db,
      connectionString: options.connectionString,
      // Enqueue-only: exactly one process reconciles the queue configuration,
      // and it is the worker, not whoever happened to run an ingest.
      work: false,
      ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    try {
      await built.worker.start();
    } catch (error) {
      // Queue setup can fail after pg-boss opens its pool. The router becomes
      // inert on failure, so close that partial handle before losing it.
      await built.worker.stop().catch(() => undefined);
      throw error;
    }
    handles = built;
    return true;
  };

  /** Open the handle if it is not open, and report whether there is one. */
  const ready = async (): Promise<JobHandles | null> => {
    if (active === false) return null;
    if (active === null) active = await start();
    return active ? handles : null;
  };

  /** One failure makes the handle inert: a hundred identical warnings help nobody. */
  const failed = (err: unknown, sentence: string): void => {
    active = false;
    options.warn?.(`${sentence} (${err instanceof Error ? err.message : String(err)})`);
  };

  return {
    get enqueued() {
      return count;
    },
    async onActivityEvents(activityIds, toneWritten = false): Promise<void> {
      if (activityIds.length === 0) return;
      try {
        const h = await ready();
        if (h === null) return;
        await enqueueBatch<RouteEvaluatePayload>(
          h.worker,
          h.jobs.evaluate,
          activityIds.map((activityId) => ({
            workspaceId: options.workspaceId,
            activityId,
            ...(toneWritten ? { toneWritten: true } : {}),
          })),
          () => {
            count += 1;
          },
        );
      } catch (err) {
        failed(
          err,
          `routing: could not enqueue ${activityIds.length} events. The activity is ingested; nothing was routed.`,
        );
      }
    },
    async onDerived(): Promise<boolean> {
      try {
        const h = await ready();
        // With no live worker no orphan job is sent: the caller drains the
        // durable flags itself, as `ocmgr match` stands in for match.identity.
        if (h === null || !worker) return false;
        // Share the definition's five-second debounce with the worker path.
        await h.worker.enqueue(h.pipeline.derived, { workspaceId: options.workspaceId });
        count += 1;
        return true;
      } catch (err) {
        failed(err, 'profiles: could not enqueue derived work; this run refreshes it inline.');
        return false;
      }
    },
    async onIdentities(identityIds): Promise<void> {
      if (identityIds.length === 0) return;
      try {
        const h = await ready();
        // No worker means no matching job: see property 2 above. The accounts
        // are ingested and `ocmgr match` does what it always did.
        if (h === null || !worker) return;
        await enqueueBatch(
          h.worker,
          h.pipeline.matchIdentity,
          identityIds.map((identityId) => ({ workspaceId: options.workspaceId, identityId })),
          () => {
            count += 1;
          },
        );
      } catch (err) {
        failed(
          err,
          `matching: could not enqueue ${identityIds.length} accounts. They are ingested; run \`ocmgr match\` to match them.`,
        );
      }
    },
    async onRunComplete(connectionId): Promise<void> {
      try {
        const h = await ready();
        if (h === null || !worker) return;
        await h.worker.enqueue(h.pipeline.avatars, {
          workspaceId: options.workspaceId,
          connectionId,
        });
        count += 1;
      } catch (err) {
        failed(
          err,
          'avatars: could not enqueue the hashing pass. Run `ocmgr avatars hash` to catch up.',
        );
      }
    },
    async close(): Promise<void> {
      await handles?.worker.stop();
      handles = null;
    },
  };
}

/**
 * The other arrow that nothing drew: a merge → `route.relabel`.
 *
 * `route.relabel` was written, tested and scheduled on a queue, and no code
 * anywhere sent one — so a card that said "ada-l" an hour before somebody
 * accepted a merge went on saying it forever, which is the product's own stale
 * answer left on display in the customer's channel. This is the handle the
 * merge and split paths hold, and it is deliberately the same shape as
 * `createIngestRouter`:
 *
 * 1. **It asks the database before it asks the queue.** `membersWithRecentCards`
 *    is one indexed read; a workspace that has never routed anything gets
 *    `[]` and never opens a pg-boss connection. That matters because *every*
 *    merge goes through here, including a `match --all` that merges ten
 *    thousand people.
 * 2. **It never fails the write.** The merge has already committed. A queue
 *    that cannot be reached means some cards keep an old name, which is a
 *    smaller harm than a review decision that failed after it was made.
 * 3. **It is bounded.** Only members whose cards were posted inside
 *    `RELABEL_WINDOW_DAYS` are worth an edit, and that is the same window the
 *    job itself uses when it looks for messages.
 */
export interface RelabelRouter {
  /**
   * These people's cards may now be wrong. Called after the write commits.
   *
   * The workspace is an argument rather than a property because `serve` holds
   * one of these for a whole process and serves every workspace on the
   * instance; the single-workspace callers close over their own.
   */
  toneWritten(workspaceId: string, eventIds: readonly string[]): Promise<void>;
  activityTagged(workspaceId: string, eventId: string): Promise<void>;
  membersChanged(workspaceId: string, memberIds: readonly string[]): Promise<void>;
  /**
   * A webhook receipt committed: queue its processing on this router's one
   * handle, if a core worker is alive. `submitInbound` does the same with a
   * handle per call, which is right for a terminal and wrong for `serve`,
   * where it started a pg-boss client and created every queue in the
   * catalogue for each delivery, inside the request. Never throws: the
   * delivery is stored and the minute sweep queues whatever this misses.
   * Needs `ops` in the options; without it the liveness check is skipped.
   * A supplied group skips its tenant lookup; null means explicitly ungrouped.
   */
  inboundReceived(workspaceId: string, id: string, group?: string | null): Promise<void>;
  /**
   * A write committed that deferred segments (`deferredSegments`): send their
   * `segment.refresh` on this router's one handle, if a core worker is alive.
   * Never throws: the segments stay marked and the hourly sweep walks them.
   */
  segmentsDeferred(workspaceId: string, segmentId?: string): Promise<void>;
  /** Durable failure marker, even with no live worker; the API retries failed writes. */
  githubIntakeFailed(failedAt: string): Promise<void>;
  /** Relabel and routing jobs enqueued so far, for the command's own report. */
  readonly enqueued: number;
  close(): Promise<void>;
}

export interface RelabelRouterOptions {
  db: TenantDb;
  connectionString: string;
  publicUrl?: string;
  warn?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Where `inboundReceived` asks whether a core worker is alive. */
  ops?: OpsDb;
  /** Test seams: the handle's factory and the clock the retry pause reads. */
  buildWorker?: (options: BuildWorkerOptions) => JobHandles;
  now?: () => number;
}

/**
 * How long a router that just failed leaves the queue alone: doubling from the
 * first to the last, then staying there until a call succeeds.
 */
export const RELABEL_RETRY_MS = { first: 5_000, max: 60_000 } as const;

/**
 * How long `inboundReceived` trusts a "a core worker is alive" answer. The
 * evidence is a canary completed in the last fifteen minutes, so asking again
 * for every receipt bought two statements and nothing else (ADR 0053). Only a
 * yes is remembered: a no is asked again by the next receipt.
 */
export const WORKER_LIVE_MEMO_MS = 15_000;

export function createRelabelRouter(options: RelabelRouterOptions): RelabelRouter {
  const build = options.buildWorker ?? buildWorker;
  const now = options.now ?? Date.now;
  let handles: JobHandles | null = null;
  let count = 0;
  /*
   * A failure pauses the router; it does not end it. `serve` and a stdio
   * `ocmgr mcp` hold one of these for the life of the process, and every
   * workspace on the instance shares it, so the latch this replaced turned one
   * Postgres failover, one pool connect timeout or one slow pg-boss start into
   * no relabels and no tag- or tone-triggered routing anywhere until somebody
   * restarted the process — with a single warning, hours earlier, as the only
   * trace. Now a failure warns, skips the queue for a pause that doubles up to
   * `RELABEL_RETRY_MS.max` (so an outage costs one warning a minute and one
   * slow request per pause, not one per write), and the next call after the
   * pause tries again. The write that called is never failed either way.
   */
  let pause = 0;
  let resumeAt = 0;
  /** The one enqueue-only handle, opened on first use and shared by both callers. */
  let opening: Promise<JobHandles> | null = null;
  let workerLiveUntil = 0;
  const coreWorkerIsLive = async (ops: OpsDb): Promise<boolean> => {
    if (now() < workerLiveUntil) return true;
    if (!(await workerIsLive(ops, { partition: 'core' }))) return false;
    workerLiveUntil = now() + WORKER_LIVE_MEMO_MS;
    return true;
  };
  const open = (): Promise<JobHandles> => {
    if (handles !== null) return Promise.resolve(handles);
    opening ??= (async () => {
      const built = build({
        db: options.db,
        connectionString: options.connectionString,
        work: false,
        ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
      });
      try {
        await built.worker.start();
      } catch (err) {
        // A start that failed partway has a pool open; the next attempt builds
        // a new handle, so this one is closed rather than left behind per retry.
        await built.worker.stop().catch(() => undefined);
        throw err;
      }
      handles = built;
      return built;
    })().finally(() => {
      opening = null;
    });
    return opening;
  };

  /** Run one enqueue unless the router is pausing; never throw to the writer. */
  const attempt = async (sentence: (detail: string) => string, work: () => Promise<void>) => {
    if (now() < resumeAt) return;
    try {
      await work();
      pause = 0;
    } catch (err) {
      // Concurrent calls that shared one failed start already paused the router.
      if (now() < resumeAt) return;
      pause = pause === 0 ? RELABEL_RETRY_MS.first : Math.min(pause * 2, RELABEL_RETRY_MS.max);
      resumeAt = now() + pause;
      options.warn?.(
        `${sentence(err instanceof Error ? err.message : String(err))} Trying the queue again in ${Math.round(pause / 1000)}s.`,
      );
    }
  };

  return {
    get enqueued() {
      return count;
    },
    /*
     * A thread was tagged (ADR 0037): re-offer its root to routing, on this
     * router's one lazy handle. Asked of the database first, like a merge, and
     * narrower than ingest's question: only a rule that routes on activity tags
     * can answer differently because of a tag, so a workspace without one never
     * reaches pg-boss — and one with one does not start and stop a queue client
     * per tag, which is what a bulk "Tag" on fifty rows would otherwise cost.
     */
    async toneWritten(workspaceId, eventIds): Promise<void> {
      if (!eventIds.length) return;
      await attempt(
        (detail) => `routing: could not enqueue tone changes (${detail}). The labels were saved.`,
        async () => {
          if (!(await options.db.tenant(workspaceId, hasLiveToneRule))) return;
          const h = await open();
          await enqueueBatch<RouteEvaluatePayload>(
            h.worker,
            h.jobs.evaluate,
            eventIds.map((activityId) => ({
              workspaceId,
              activityId,
              toneWritten: true,
            })),
            () => {
              count += 1;
            },
          );
        },
      );
    },
    async activityTagged(workspaceId, eventId): Promise<void> {
      await attempt(
        (detail) =>
          `routing: could not enqueue the tagged thread for routing (${detail}). The tag was saved; nothing was routed.`,
        async () => {
          const wanted = await options.db.tenant(workspaceId, (tx) => hasLiveActivityTagRule(tx));
          if (!wanted) return;
          const h = await open();
          await h.worker.enqueue<RouteEvaluatePayload>(h.jobs.evaluate, {
            workspaceId,
            activityId: eventId,
            activityTagged: true,
          });
          count += 1;
        },
      );
    },
    async membersChanged(workspaceId, memberIds): Promise<void> {
      if (memberIds.length === 0) return;
      await attempt(
        (detail) =>
          `routing: could not ask for the posted cards to be relabelled (${detail}). The change was saved; some cards may still name the old account.`,
        async () => {
          const targets: string[] = await options.db.tenant(workspaceId, (tx) =>
            membersWithRecentCards(tx, memberIds),
          );
          if (targets.length === 0) return;
          const h = await open();
          await enqueueBatch(
            h.worker,
            h.jobs.relabel,
            targets.map((memberId) => ({ workspaceId, memberId })),
            () => {
              count += 1;
            },
          );
        },
      );
    },
    async inboundReceived(workspaceId, id, suppliedGroup): Promise<void> {
      await attempt(
        (detail) =>
          `inbound: could not queue a delivery for processing (${detail}). It is stored; the minute sweep will queue it.`,
        async () => {
          if (options.ops && !(await coreWorkerIsLive(options.ops))) return;
          const h = await open();
          // null means the receipt checked and has no group; undefined preserves
          // the lookup for older callers (push, compat, MCP and terminal paths).
          const group =
            suppliedGroup === undefined
              ? await inboundGroupOptions(options.db, workspaceId, id, options.warn)
              : suppliedGroup === null
                ? {}
                : { group: { id: suppliedGroup } };
          await h.worker.enqueue(h.inbound.process, { workspaceId, id }, group);
        },
      );
    },
    async segmentsDeferred(workspaceId, segmentId): Promise<void> {
      await attempt(
        (detail) =>
          `segments: could not queue a refresh (${detail}). The change was saved; the hourly sweep will walk the segment.`,
        async () => {
          // The database first: most saves defer nothing and never reach pg-boss.
          const due = await options.db.tenant(workspaceId, (tx) => deferredSegments(tx, segmentId));
          if (due.length === 0) return;
          if (options.ops && !(await coreWorkerIsLive(options.ops))) return;
          const h = await open();
          await enqueueDeferredSegments(h, workspaceId, due);
          count += due.length;
        },
      );
    },
    async githubIntakeFailed(failedAt): Promise<void> {
      // Do not require a live worker: this job IS the durable outage marker.
      // Let the API notifier retry failures rather than swallowing them here.
      const h = await open();
      await h.worker.enqueue(githubRedeliveryJobs().sweep, { failedAt }, { startAfter: 60 });
    },
    async close(): Promise<void> {
      await opening?.catch(() => undefined);
      await handles?.worker.stop();
      handles = null;
    },
  };
}

/**
 * Ask for the posted cards about these people to be re-rendered, once.
 *
 * The one-shot form, for a command that does a single merge and exits. It
 * opens nothing unless there is something to do: `membersChanged` asks the
 * database first, and a workspace with no recent cards never reaches pg-boss.
 */
export async function relabelAfterChange(options: {
  db: TenantDb;
  connectionString: string;
  workspaceId: string;
  memberIds: readonly (string | undefined)[];
  warn?: (message: string) => void;
}): Promise<number> {
  const ids = [...new Set(options.memberIds.filter((id): id is string => typeof id === 'string'))];
  if (ids.length === 0) return 0;
  const router = createRelabelRouter({
    db: options.db,
    connectionString: options.connectionString,
    ...(options.warn !== undefined ? { warn: options.warn } : {}),
  });
  try {
    await router.membersChanged(options.workspaceId, ids);
    return router.enqueued;
  } finally {
    await router.close();
  }
}
