/**
 * What a tool handler is given: a way to run engine code inside this
 * workspace's transaction, who is calling, and whether writes are allowed.
 *
 * `run` is the only door to the database (AGENTS.md ground rule 3): it is
 * `db.tenant(workspaceId, …)`, so RLS is on, the role is `ocmgr_app`, and
 * a handler cannot reach another workspace even by accident. The `direct`
 * binding runs engine calls in-process.
 */

import { connectorForConnection, credentialsFor } from '@ocmgr/connectors';
import type { Actor } from '@ocmgr/core';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import {
  type BackfillRequest,
  type BackfillSubmission,
  ConnectionNotFoundError,
  connectionForRouting,
  describeAnalytics,
  evaluateJudgment,
  evaluateTone,
  type FeedbackRecord,
  instanceJudgmentUsage,
  type LinkRuntime,
  linkRuntime,
  migrationRuntime,
  type NoteMentionService,
  prepareConnectionWebhook,
  type RevealSurface,
  redactMember,
  resolveHubspotConflict,
  runBackfill,
  runQuery,
  runReport,
  sendSinkTest,
  syncPresence,
  UnknownConnectorError,
  verifySink,
} from '@ocmgr/engine';
import {
  type EventsClient,
  ensureInstanceEventsDeliverySince,
  instanceEventsDeliverySince,
  withEventActor,
} from '@ocmgr/events';
import type { z } from 'zod';
import type { WorkspaceAccess } from './access-schemas.js';
import type { DbStatementsAccess } from './db-statements.js';

/** A holder for one read of the mode; `mode` is filled on first use. */
export interface AgentPrivacyCache {
  mode?: Promise<'standard' | 'masked' | 'pseudonymous'> | undefined;
}

import type { QueueStatusView } from './schemas/operations.js';

/**
 * The queue's state as `get_ops_status` renders it.
 *
 * Derived from the output schema rather than imported from `@ocmgr/jobs`,
 * which this package does not depend on and should not: the tools describe
 * capabilities, and the process that binds them decides where the numbers come
 * from. `QueueSnapshot` satisfies it exactly.
 */
export type QueueStatusReport = z.infer<typeof QueueStatusView>;

export class ToolAccessError extends Error {
  constructor(
    readonly code: 'FORBIDDEN' | 'NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}
/** A caller-safe served-tool resource refusal using API-only error codes. */
export class ToolLimitError extends Error {
  constructor(
    readonly code: 'PAYLOAD_TOO_LARGE' | 'RATE_LIMITED',
    message: string,
  ) {
    super(message);
  }
}
/** A nested hosted operation exhausted its existing principal rate budget. */
export class ExploreRateLimitError extends Error {}

export interface ApiKeyCapabilities {
  notificationEmail?: string;
  /** Bound only for an authenticated person; never API keys or stdio. */
  createWorkspace?: (
    input: import('@ocmgr/core').WorkspaceCreation,
  ) => Promise<import('@ocmgr/core').CreatedWorkspace>;
  enterpriseClientAccess?: (
    dryRun: boolean,
  ) => import('./enterprise-client-schemas.js').EnterpriseClientAccess;
  trustedIssuerAccess?: (
    dryRun: boolean,
  ) => import('./trusted-issuer-schemas.js').TrustedIssuerAccess;
  ssoAccess?: import('./sso-schemas.js').SsoAccess;
  scimAccess?: import('./scim-schemas.js').ScimAccess;
  auditActorNames?(ids: string[]): Promise<Map<string, string>>;
  workspaceAccess?: WorkspaceAccess;
  /** Only an authenticated admin session or an explicitly enabled local operator. */
  apiKeyIssuer?: { userId?: string; email?: string };
  apiKeyCreatorEmails?(ids: string[]): Promise<Map<string, string>>;
}
export interface ToolContext extends ApiKeyCapabilities {
  /** Parent-only gateway runtime; never exposed to QuickJS. */
  gateway?: { db: TenantDb };
  /** ADR 0047: hosted/stdio MCP, explore on any surface, or REST with an agent-purpose key. */
  agentChannel?: boolean;
  /** REST admitted a paired reporter without general write scope. */
  workflowReportOnly?: boolean;
  /** A signed-in visitor of the live demo's workspace, who may read its runs and tests. */
  demo?: boolean;
  /** Restriction only. Includes OAuth and sandbox reads in the demo workspace. */
  demoVisitor?: boolean;
  /**
   * The workspace's agent privacy mode, read at most once per holder: one per
   * hosted MCP or REST request and one per explore run. Never set on stdio's
   * long-lived context, so a settings change reaches its next call.
   */
  agentPrivacy?: AgentPrivacyCache;
  /** Connected through the hosted MCP endpoint, rather than local stdio. */
  hosted?: boolean;
  /**
   * A direct terminal context whose instance operator holds DATABASE_URL.
   * Served REST and hosted MCP contexts never receive this capability,
   * regardless of their workspace role.
   */
  instanceOperator?: true;
  /** Recheck hosted read authorization and input-specific admin gates per explore operation. */
  exploreAccess?(required?: 'write'): Promise<{ adminEnabled: boolean; writeEnabled: boolean }>;
  /**
   * Instance-wide judgment totals. Present only for an instance
   * operator — a stdio server somebody started at their own terminal against
   * their own DATABASE_URL — and absent on every hosted REST or MCP request, so
   * a workspace admin never reads aggregates about other tenants.
   *
   * Its one reader is `get_ops_status`, which needs `adminEnabled`, and a stdio
   * server never has that: the totals reach a person through `ocmgr jobs
   * status` alone.
   */
  instanceJudgmentUsage?(): ReturnType<typeof instanceJudgmentUsage>;
  /** Connector secret fallbacks; absent means vault credentials only. */
  credentialEnv?: NodeJS.ProcessEnv;
  noteMentions?: NoteMentionService;
  /**
   * Email the instance operator about a feedback submission, after it is
   * stored. Absent when `OCMGR_FEEDBACK_EMAIL` or the mailer is not set up;
   * the submission is then stored only. Resolves whether a mail went out.
   */
  feedbackNotify?(record: FeedbackRecord, workspaceId: string): Promise<boolean>;
  reportRun?(
    input: Parameters<typeof runReport>[2],
    privacy?: Parameters<typeof runReport>[3],
  ): ReturnType<typeof runReport>;
  analyticsQuery?(
    input: Parameters<typeof runQuery>[2],
    privacy?: Parameters<typeof runQuery>[3],
  ): ReturnType<typeof runQuery>;
  analyticsDescribe?(privacy?: {
    agentPseudonymous?: boolean;
  }): ReturnType<typeof describeAnalytics>;
  presenceSync?(connectionId: string): ReturnType<typeof syncPresence>;
  /**
   * The two sink calls that talk to somebody else's system (ADR 0031).
   *
   * They are capabilities rather than `ctx.run` calls because both span a
   * network round trip: `verifySink` asks a CRM whether `ocmgr_member_id`
   * exists and creates it, and `sendSinkTest` upserts one real record. Neither
   * may be held inside a tenant transaction while it waits, so both take the
   * `TenantDb` and open their own — which is a handle the tools deliberately do
   * not have. Absent is a supported shape: a binding that cannot reach the
   * pieces sandbox says so rather than pretending the CRM agreed.
   */
  /**
   * The calibration run (ADR 0035), for the same reason the two sink calls are
   * capabilities: it makes network requests to a third party and must not be
   * held inside a tenant transaction while it waits. Absent is a supported
   * shape — a binding with no judgment runtime says so rather than pretending
   * a provider answered.
   */
  toneEval?(input: Parameters<typeof evaluateTone>[2]): ReturnType<typeof evaluateTone>;
  judgmentEval?(input: Parameters<typeof evaluateJudgment>[2]): ReturnType<typeof evaluateJudgment>;
  sinkResolveHubspotConflict?(
    input: Parameters<typeof resolveHubspotConflict>[2],
  ): ReturnType<typeof resolveHubspotConflict>;
  /** Opens the existing restricted redactor transaction, never an app-role transaction. */
  memberRedact?(
    input: Pick<Parameters<typeof redactMember>[2], 'memberId' | 'reason' | 'expectedScopeVersion'>,
  ): ReturnType<typeof redactMember>;
  sinkVerify?(sinkId: string): ReturnType<typeof verifySink>;
  sinkTest?(
    sinkId: string,
    subjectRef: string,
    idempotencyKey?: string,
    eventId?: string,
  ): ReturnType<typeof sendSinkTest>;
  /**
   * Ask a worker to walk this sink's members (`sync.backfill_page`).
   *
   * Injected for `enqueueBackfill`'s reason: the process that binds the tools
   * holds the queue handle, and `packages/mcp` must not learn to talk to
   * pg-boss. With none, `backfill_sink` still moves the cursor and reports
   * `queued: false` with the command that does move it — a backfill that
   * silently never started is the failure this reports its way out of.
   */
  enqueueSinkBackfill?(sinkId: string): Promise<{ queued: boolean; hint?: string }>;
  migration?: ReturnType<typeof migrationRuntime>;
  webhook?(
    id: string,
    dryRun: boolean,
    rotateDeliveryToken?: boolean,
    finishPendingRotationOnly?: boolean,
  ): ReturnType<typeof prepareConnectionWebhook>;
  publicUrl?: string;
  /** Authenticated name for manual routing cards. */
  cardSenderName?: string;
  enqueueInbound?(id: string): Promise<void>;
  previewBackfill?(input: BackfillRequest): Promise<BackfillSubmission>;
  enqueueBackfill?(input: BackfillRequest): Promise<BackfillSubmission>;
  /**
   * Tracked links (ADR 0046). A slug is unique across the instance, so a link
   * write asks the sweeper's column-scoped read who holds a slug before its own
   * tenant transaction opens; that needs the handle, not only `run`. The
   * runtime also carries the OCMGR_LINKS switch every link tool checks first.
   */
  links?: {
    db: TenantDb;
    runtime: LinkRuntime;
    /** The instance operator (a stdio server at a terminal), who alone may restore a takedown. */
    operator?: boolean;
  };
  /**
   * Ask a worker to fetch this workspace's new link favicons
   * (`images.link_icons`, ADR 0046) after a link is created. Injected for
   * `enqueueInbound`'s reason; absent, the hourly sweep fetches them instead.
   */
  enqueueLinkIcons?(): Promise<void>;
  /**
   * Ask a worker to walk the segments a write just deferred (`segment.refresh`)
   * instead of leaving them for the hourly sweep: a filter saved on a community
   * over `INLINE_MEMBER_LIMIT`, or a team-domain change. Called after the write
   * commits. Injected for `enqueueInbound`'s reason; absent, or with no live
   * worker, the segments stay marked and the sweep walks them.
   */
  enqueueSegmentRefresh?(segmentId?: string): Promise<void>;
  workspaceId: string;
  /** Who the writes are attributed to; `{type: 'api', id: <client>}` over MCP. */
  actor: Actor;
  /** Transport attribution for automatic read audits; direct/stdio defaults to MCP. */
  surface?: RevealSurface;
  /** Requires `OCMGR_MCP_WRITE=1` on stdio or a write scope on hosted calls. */
  writeEnabled: boolean;
  /**
   * Whether this caller may override a person's *pinned* merge. `write` is not
   * enough: a pin protects a person's decision from the matcher, and an
   * integration key must not be able to sweep it away. Over REST it is the
   * `admin` scope; over stdio MCP it is false, so an agent cannot undo a pin.
   */
  adminEnabled: boolean;
  /** Run engine code in this workspace's transaction. */
  run<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T>;
  /**
   * These people's identities changed, so the cards already posted about them
   * may name an account that is no longer the whole story.
   *
   * Optional, and absent is a supported shape rather than a fault: a process
   * with no queue handle at all (a `serve` on an instance that has never
   * routed anything) has nowhere to send a `route.relabel`, and a merge must
   * not fail because of that. Whoever supplies it decides how — the CLI and
   * `serve` both hold an enqueue-only handle that opens lazily.
   */
  activityTagged?(eventId: string): Promise<void>;
  relabel?(memberIds: readonly string[]): Promise<void>;
  /**
   * The instance's queue, for `get_ops_status`.
   *
   * Injected rather than imported: `packages/mcp` describes capabilities and
   * must not learn how to talk to pg-boss, and the process that binds it — the
   * CLI, or `serve` — already holds the pool the read goes through. A context
   * with none reports `queue: null`, which is the honest answer for a surface
   * that genuinely cannot see the queue. Counts are instance-wide; the supplied
   * workspace limits which connection identifiers may accompany them. Hosted ops
   * withholds this entire instance snapshot.
   */
  queueOps?(workspaceId: string): Promise<QueueStatusReport | null>;
  /** Instance login pool capability, supplied beside queueOps; never a tenant handle. */
  dbStatements?: DbStatementsAccess;
  /**
   * This instance's Outpost, or the honest absence of one (ADR 0017).
   *
   * Injected for the same reason `queueOps` is: `packages/mcp` describes
   * capabilities and must not learn to talk to another container, and the
   * process that binds the tools already reads the environment. Returning
   * `null` is the normal shape rather than a fault — the `events` compose
   * profile is optional, and `list_events` answers on every instance because it
   * reads our own table. The destination tools say `configured: false` and
   * point at polling instead of pretending an empty list is an answer.
   */
  eventsClient?(): EventsClient | null;
  /** Register/read instance availability after a successful probe; exposes only a timestamp. */
  eventsAvailableSince?(): Promise<Date | string | undefined>;
  /** A preview may read an existing registration but must never create one. */
  readEventsAvailableSince?(): Promise<string | undefined>;
  /**
   * A hosted instance, whose subscription can stop writes. `workspace_stats.hosting`
   * reports it. Injected because `packages/mcp` reads no environment.
   */
  managed?: boolean;
  /** Where `export_members` writes an export too large to return inline. */
  exportDir?: string;
  /** Remote connector paths must stay beneath this directory; local operators leave it unset. */
  importRoot?: string;
  /** Above this many bytes an export becomes a file. Default 64,000. */
  inlineExportBytes?: number;
  /** Defined on served requests: only an explicit REST attachment may retain a spill file. */
  retainExportFile?: boolean;
  /** Directory the `ocmgr://docs/*` resources are read from. */
  docsDir?: string;
}

export interface DirectContextOptions extends ApiKeyCapabilities {
  /** Agent channels follow workspace privacy; sessions, integration keys and ordinary CLI do not. */
  agentChannel?: boolean;
  /** REST admitted a paired reporter without general write scope. */
  workflowReportOnly?: boolean;
  demoVisitor?: boolean;
  /** See ToolContext.demo. */
  demo?: boolean;
  /** Per-request mode cache; see ToolContext.agentPrivacy. */
  agentPrivacy?: AgentPrivacyCache;
  exploreAccess?: ToolContext['exploreAccess'];
  /** The caller holds direct instance-operator access; see ToolContext.instanceOperator. */
  instanceOperator?: boolean;
  /** Connector secret fallbacks; absent means vault credentials only. */
  credentialEnv?: NodeJS.ProcessEnv;
  noteMentions?: NoteMentionService;
  /**
   * Email the instance operator about a feedback submission, after it is
   * stored. Absent when `OCMGR_FEEDBACK_EMAIL` or the mailer is not set up;
   * the submission is then stored only. Resolves whether a mail went out.
   */
  feedbackNotify?(record: FeedbackRecord, workspaceId: string): Promise<boolean>;
  publicUrl?: string;
  /** Authenticated name for manual routing cards. */
  cardSenderName?: string;
  enqueueSinkBackfill?(
    workspaceId: string,
    sinkId: string,
  ): Promise<{ queued: boolean; hint?: string }>;
  enqueueInbound?(id: string): Promise<void>;
  enqueueBackfill?(input: BackfillRequest): Promise<BackfillSubmission>;
  enqueueLinkIcons?(): Promise<void>;
  enqueueSegmentRefresh?(segmentId?: string): Promise<void>;
  db: TenantDb;
  workspaceId: string;
  writeEnabled?: boolean;
  adminEnabled?: boolean;
  actor?: Actor;
  surface?: RevealSurface;
  managed?: boolean;
  exportDir?: string;
  /** Remote connector paths must stay beneath this directory; local operators leave it unset. */
  importRoot?: string;
  inlineExportBytes?: number;
  /** Defined on served requests; local stdio keeps its existing server-file behavior. */
  retainExportFile?: boolean;
  docsDir?: string;
  activityTagged?(eventId: string): Promise<void>;
  relabel?(memberIds: readonly string[]): Promise<void>;
  queueOps?(workspaceId: string): Promise<QueueStatusReport | null>;
  /** Instance login pool capability, supplied beside queueOps; never a tenant handle. */
  dbStatements?: DbStatementsAccess;
  eventsClient?(): EventsClient | null;
}

/** Bind the engine in-process: one pool, one workspace, one transaction per call. */
export function directContext(options: DirectContextOptions): ToolContext {
  const database = options.db;
  const actor = options.actor ?? { type: 'api' as const, id: 'mcp' };
  // Include engine operations which open their own transactions, not only ctx.run.
  options = {
    ...options,
    db: {
      ...database,
      tenant: (workspaceId, fn) => withEventActor(actor, () => database.tenant(workspaceId, fn)),
      redactor: (workspaceId, fn) =>
        withEventActor(actor, () => database.redactor(workspaceId, fn)),
      erasure: (workspaceId, redact, finish) =>
        withEventActor(actor, () => database.erasure(workspaceId, redact, finish)),
    },
  };
  /*
   * The actor travels with the runtime, not just with the tenant transaction.
   *
   * `verifySink` and `sendSinkTest` open their own transactions — they span a
   * network round trip and cannot be held inside one — so `ctx.run` is not on
   * the path, and the audit row each writes would otherwise name nobody. Over
   * the hosted endpoint this is the person who connected the agent (ADR 0009),
   * which is the entire reason that endpoint is OAuth.
   */
  const sinkRuntime = {
    connectorFor: connectorForConnection,
    actor: options.actor ?? { type: 'api' as const, id: 'mcp' },
  };
  return {
    ...(options.exploreAccess ? { exploreAccess: options.exploreAccess } : {}),
    ...(options.activityTagged ? { activityTagged: options.activityTagged } : {}),
    credentialEnv: options.credentialEnv ?? {},
    previewBackfill: async (input) => {
      const row = await options.db.tenant(options.workspaceId, (tx) =>
        connectionForRouting(tx, input.id),
      );
      if (!row) throw new ConnectionNotFoundError(input.id);
      const connector = connectorForConnection(row);
      if (!connector) throw new UnknownConnectorError(row.id, row.kind);
      const report = await runBackfill(
        options.db,
        options.workspaceId,
        row.id,
        connector,
        credentialsFor(connector, options.credentialEnv ?? {}, {}),
        {
          dryRun: true,
          pages: input.pages ?? 1,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          ...(options.importRoot === undefined ? {} : { importRoot: options.importRoot }),
        },
      );
      return { status: 'dry_run', connection_id: row.id, report: { ...report } };
    },
    reportRun: (input, privacy) =>
      runReport(options.db, options.workspaceId, input, privacy, actor),
    analyticsQuery: (input, privacy) => runQuery(options.db, options.workspaceId, input, privacy),
    analyticsDescribe: (privacy) => describeAnalytics(options.db, options.workspaceId, privacy),
    presenceSync: (id) =>
      syncPresence(options.db, options.workspaceId, id, { connectorFor: connectorForConnection }),
    toneEval: (input) =>
      evaluateTone(options.db, options.workspaceId, input, {
        connectorFor: connectorForConnection,
        credentialsFor: (connector) => credentialsFor(connector, options.credentialEnv ?? {}),
        ...(options.importRoot === undefined ? {} : { importRoot: options.importRoot }),
      }),
    judgmentEval: (input) => evaluateJudgment(options.db, options.workspaceId, input),
    sinkResolveHubspotConflict: (input) =>
      resolveHubspotConflict(options.db, options.workspaceId, input, sinkRuntime),
    memberRedact: (input) =>
      redactMember(options.db, options.workspaceId, {
        ...input,
        actor: options.actor ?? { type: 'api', id: 'mcp' },
      }),
    sinkVerify: (sinkId) => verifySink(options.db, options.workspaceId, sinkId, sinkRuntime),
    sinkTest: (sinkId, subjectRef, idempotencyKey, eventId) =>
      sendSinkTest(options.db, options.workspaceId, sinkId, subjectRef, {
        ...sinkRuntime,
        hosted: options.managed ?? false,
        ...(eventId === undefined ? {} : { event_id: eventId }),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }),
    ...(options.enqueueSinkBackfill === undefined
      ? {}
      : {
          enqueueSinkBackfill: (sinkId: string) =>
            (
              options.enqueueSinkBackfill as NonNullable<
                DirectContextOptions['enqueueSinkBackfill']
              >
            )(options.workspaceId, sinkId),
        }),
    migration: migrationRuntime(
      options.db,
      options.workspaceId,
      options.publicUrl ?? 'http://localhost:3000',
    ),
    webhook: (id, dryRun, rotateDeliveryToken, finishPendingRotationOnly) =>
      prepareConnectionWebhook(options.db, options.workspaceId, id, {
        publicUrl: options.publicUrl ?? 'http://localhost:3000',
        ...(process.env.OCMGR_HOOKDECK_API_KEY
          ? { apiKey: process.env.OCMGR_HOOKDECK_API_KEY }
          : {}),
        ...(process.env.OCMGR_HOOKDECK_CONNECTION_RATE
          ? { deliveryRate: process.env.OCMGR_HOOKDECK_CONNECTION_RATE }
          : {}),
        ...(process.env.OCMGR_HOOKDECK_CONNECTION_RATES
          ? { deliveryRates: process.env.OCMGR_HOOKDECK_CONNECTION_RATES }
          : {}),
        ...(process.env.OCMGR_HOOKDECK_CELL_RATE
          ? { cellRate: process.env.OCMGR_HOOKDECK_CELL_RATE }
          : {}),
        dryRun,
        ...(rotateDeliveryToken === undefined ? {} : { rotateDeliveryToken }),
        ...(finishPendingRotationOnly === undefined ? {} : { finishPendingRotationOnly }),
        actor: options.actor ?? { type: 'api', id: 'mcp' },
        connectorFor: connectorForConnection,
        credentialsFor: (connector, stored) =>
          credentialsFor(connector, options.credentialEnv ?? {}, stored),
      }),
    ...(options.noteMentions === undefined ? {} : { noteMentions: options.noteMentions }),
    ...(options.feedbackNotify === undefined ? {} : { feedbackNotify: options.feedbackNotify }),
    ...(options.notificationEmail ? { notificationEmail: options.notificationEmail } : {}),
    agentChannel: options.agentChannel ?? false,
    workflowReportOnly: options.workflowReportOnly ?? false,
    ...(options.demoVisitor ? { demoVisitor: true } : {}),
    ...(options.demo ? { demo: true } : {}),
    ...(options.agentPrivacy === undefined ? {} : { agentPrivacy: options.agentPrivacy }),
    workspaceId: options.workspaceId,
    ...(options.enqueueInbound === undefined ? {} : { enqueueInbound: options.enqueueInbound }),
    ...(options.enqueueBackfill === undefined ? {} : { enqueueBackfill: options.enqueueBackfill }),
    ...(options.enqueueLinkIcons === undefined
      ? {}
      : { enqueueLinkIcons: options.enqueueLinkIcons }),
    ...(options.enqueueSegmentRefresh === undefined
      ? {}
      : { enqueueSegmentRefresh: options.enqueueSegmentRefresh }),
    ...(options.scimAccess ? { scimAccess: options.scimAccess } : {}),
    ...(options.createWorkspace ? { createWorkspace: options.createWorkspace } : {}),
    ...(options.enterpriseClientAccess
      ? { enterpriseClientAccess: options.enterpriseClientAccess }
      : {}),
    ...(options.trustedIssuerAccess ? { trustedIssuerAccess: options.trustedIssuerAccess } : {}),
    ...(options.ssoAccess ? { ssoAccess: options.ssoAccess } : {}),
    ...(options.workspaceAccess ? { workspaceAccess: options.workspaceAccess } : {}),
    ...(options.apiKeyIssuer === undefined ? {} : { apiKeyIssuer: options.apiKeyIssuer }),
    ...(options.auditActorNames === undefined ? {} : { auditActorNames: options.auditActorNames }),
    ...(options.apiKeyCreatorEmails === undefined
      ? {}
      : { apiKeyCreatorEmails: options.apiKeyCreatorEmails }),
    ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
    ...(options.cardSenderName ? { cardSenderName: options.cardSenderName } : {}),
    actor: options.actor ?? { type: 'api', id: 'mcp' },
    surface: options.surface ?? 'mcp',
    writeEnabled: options.writeEnabled ?? false,
    adminEnabled: options.adminEnabled ?? false,
    ...(options.instanceOperator === true ? { instanceOperator: true as const } : {}),
    run: (fn) => options.db.tenant(options.workspaceId, fn),
    gateway: { db: options.db },
    links: {
      db: options.db,
      runtime: linkRuntime(options.db),
      ...(options.instanceOperator === true ? { operator: true } : {}),
    },
    ...(options.instanceOperator === true
      ? { instanceJudgmentUsage: () => instanceJudgmentUsage(options.db) }
      : {}),
    ...(options.managed !== undefined ? { managed: options.managed } : {}),
    ...(options.importRoot !== undefined ? { importRoot: options.importRoot } : {}),
    ...(options.exportDir !== undefined ? { exportDir: options.exportDir } : {}),
    ...(options.inlineExportBytes !== undefined
      ? { inlineExportBytes: options.inlineExportBytes }
      : {}),
    ...(options.retainExportFile !== undefined
      ? { retainExportFile: options.retainExportFile }
      : {}),
    ...(options.docsDir !== undefined ? { docsDir: options.docsDir } : {}),
    ...(options.relabel !== undefined ? { relabel: options.relabel } : {}),
    ...(options.dbStatements ? { dbStatements: options.dbStatements } : {}),
    ...(options.queueOps !== undefined ? { queueOps: options.queueOps } : {}),
    ...(options.eventsClient !== undefined ? { eventsClient: options.eventsClient } : {}),
    eventsAvailableSince: () => ensureInstanceEventsDeliverySince(options.db),
    readEventsAvailableSince: () => instanceEventsDeliverySince(options.db),
  };
}
