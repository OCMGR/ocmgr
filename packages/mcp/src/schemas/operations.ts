import { expectedFields } from '@ocmgr/core';
import {
  AgentPrivacyMode,
  AuditKind,
  EnrichmentCaps,
  InstanceJudgmentUsage,
  MAX_LOGO_UPLOAD_BYTES,
  MAX_REPLY_SLA_HOURS,
  PublicationsBackfillStatus,
  PulseSummary,
  RevealSurface,
  StatsOptions,
} from '@ocmgr/engine';

import { z } from 'zod';

import { SinkOpsView } from '../sink-schemas.js';
import { ActivityView, cursor, limit, linkActor, OpsConnectionView } from './shared.js';

// ---------------------------------------------------------------------------
// The audit trail, the connections, and the workspace's counts
// ---------------------------------------------------------------------------

export const AuditView = z.object({
  before: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe('Previous values on settings changes.'),
  after: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe('New values on settings changes.'),
  id: z.string().describe('The audit event id.'),
  action: z
    .string()
    .describe(
      'For example `link.added`, `link.removed`, `member.merged`, `member.emails_revealed`, `identity.split`, `review.decided`, `review.reopened`.',
    ),
  actor: linkActor
    .extend({
      via: z.record(z.string(), z.unknown()).optional(),
      clientId: z.string().optional().describe('Authenticated OAuth client that made the request.'),
      clientName: z
        .string()
        .optional()
        .describe('Registered client name at the time of the write.'),
      name: z.string().optional().describe('Current workspace user display name, when available.'),
    })
    .describe('Who did it.'),
  members: z
    .array(z.object({ memberId: z.uuid(), name: z.string().optional() }))
    .optional()
    .describe('The current members this row is about; merged ids follow their survivor.'),
  movedTo: z
    .object({ memberId: z.uuid(), name: z.string().optional() })
    .optional()
    .describe(
      'On `identity.split`: the member the account went to; a merged id follows its survivor.',
    ),
  subjects: z
    .record(z.string(), z.unknown())
    .describe('The ids it touched: `{linkId, survivor, loser, moved: [...]}` and so on.'),
  reason: z.string().optional().describe('The reason recorded at the time.'),
  groupId: z
    .uuid()
    .optional()
    .describe('The group this event belongs to. Pass it to undo_bulk_action to reverse the group.'),
  undoOf: z
    .string()
    .optional()
    .describe('Set when this event reversed another one; that one’s id.'),
  undone: z
    .literal(true)
    .optional()
    .describe('On `link.added`: this merge has since been undone or split.'),
  createdAt: z.iso.datetime().describe('When (ISO 8601).'),
  surface: RevealSurface.optional().describe('The calling surface for an email reveal.'),
  accounts: z
    .array(
      z.object({
        identityId: z.string().describe('The account (identity) id.'),
        label: z.string().describe('`source:externalId`, masked as the review queue masks it.'),
        memberId: z.string().describe('The member the account belongs to now.'),
        name: z.string().optional().describe('That member’s current display name.'),
      }),
    )
    .optional()
    .describe(
      'On `link.added` and `link.removed`: the two accounts the merge joined or separated, and whose they are now.',
    ),
});

export const ListAuditInput = z.strictObject({
  kind: AuditKind.optional(),
  action: z
    .union([
      z.enum([
        'link.added',
        'link.removed',
        'member.merged',
        'members.merged',
        'member.split',
        'identity.split',
        'review.decided',
        'review.reopened',
        'member.emails_revealed',
        'member.write_refused',
      ]),
      z.string(),
    ])
    .optional()
    .describe(
      'Only this action. member.write_refused is the UI’s Erasure refusals filter. Other recorded action names are also accepted.',
    ),
  actor_type: z
    .enum(['system', 'user', 'import', 'api', 'operator', 'scim'])
    .optional()
    .describe('Only what this kind of actor did. `system` is the pipeline.'),
  since: z.iso.datetime().optional().describe('Only events at or after this instant.'),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListAuditOutput = z.object({
  events: z.array(AuditView).describe('The trail, newest first.'),
  total: z.int().describe('How many match the filters in total.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const WorkspaceStatsInput = StatsOptions;

export const WorkspaceStatsOutput = z.object({
  pulse: PulseSummary.extend({
    recentEvents: z
      .array(ActivityView)
      .describe(
        'Six latest events in the same window, including actor names but never message bodies.',
      ),
  })
    .optional()
    .describe(
      'Only with pulse=true: adaptive activity, approximate profile areas, sources and latest events; team excluded.',
    ),
  connections: z.int().describe('How many sources are configured.'),
  organisations: z
    .int()
    .describe(
      'Derived from non-enrichment corporate email domains and GitHub orgs; excludes freemail. Matches list_organisations total.',
    ),
  identities: z.object({
    total: z.int().describe('Source accounts in the workspace.'),
    bySource: z
      .record(z.string(), z.int())
      .describe(
        'Accounts by configured source kind. Manual, API and enrichment provenance accounts appear under provenance instead.',
      ),
    provenance: z
      .int()
      .describe(
        'Accounts on provenance connections, which no source line shows. `total` is `provenance` plus the sum of `bySource`.',
      ),
    accounts: z
      .int()
      .describe('`total` without carrier rows (facts added by hand, an agent or enrichment).'),
  }),
  observations: z.int().describe('Profile facts recorded across every account.'),
  activityEvents: z.int().describe('Activity rows; they hold no message text (ADR 0007).'),
  members: z.object({
    active: z
      .int()
      .describe(
        'Active people, excluding members tombstoned by erasure when their only account belonged to the erased person.',
      ),
    tombstone: z.int().describe('Members merged into another; their ids still resolve.'),
    multiIdentity: z.int().describe('People holding multiple accounts.'),
    community: z
      .int()
      .describe(
        'Active community members. The count excludes staff and members whose accounts are all classified as bots.',
      ),
    bySource: z
      .record(z.string(), z.int())
      .describe(
        'Community members with an account on each source kind, leaving out provenance. Counts the same set as search_members(source, team:false), without its 10,000 total cap; identities.bySource counts accounts.',
      ),
  }),
  links: z.object({
    open: z.int().describe('Merges currently standing.'),
    byMethod: z.record(z.string(), z.int()).describe('Broken down by how each was decided.'),
  }),
  review: z.object({
    open: z.int().describe('Pairs waiting for a person.'),
    byStatus: z.record(z.string(), z.int()).describe('Every review item by status.'),
  }),
  /** The hosted read-only switch. Paying and cancelling are on another site, for a person. */
  hosting: z
    .object({
      hosted: z
        .boolean()
        .describe('False on a self-hosted instance, where nothing is ever stopped.'),
      status: z
        .enum(['active', 'past_due', 'canceled'])
        .nullable()
        .describe('The hosted subscription. Null when self-hosted, or before a state has arrived.'),
      state: z
        .enum(['open', 'grace', 'read_only'])
        .describe(
          'open: unrestricted, also until endsAt once somebody has cancelled. grace: a payment failed or the subscription has ended; unrestricted until readOnlyAt. read_only: writes return 402; reads, search and export continue.',
        ),
      writes: z
        .boolean()
        .describe(
          'Whether writes are allowed. false means PAYMENT_REQUIRED on every write surface; nothing is deleted, and paying restores writes.',
        ),
      readOnlyAt: z.string().nullable().describe('When writes stop, or stopped.'),
      endsAt: z
        .string()
        .nullable()
        .describe('When a cancelled subscription that still works will end. Null otherwise.'),
      message: z.string().nullable().describe('Why, in one sentence. Null when open.'),
      manageUrl: z.string().nullable().describe('Where a person manages payment.'),
    })
    .describe(
      'Check before diagnosing a failed write: 402 means the hosted subscription has ended. A person must resolve it at manageUrl; retrying will not help.',
    ),
  trackedLinks: z
    .object({
      enabled: z.boolean().describe('OCMGR_LINKS.'),
      hosts: z
        .array(z.object({ host: z.string(), kind: z.enum(['pool', 'custom', 'instance']) }))
        .describe('Hosts a new link may use; empty while off.'),
    })
    .describe('Tracked links on this instance (ADR 0046).'),
});

// ---------------------------------------------------------------------------
// Operations (ADR 0003)
//
// The one read that is about the *installation* rather than about the
// community: is the queue moving, has each source been heard from, are the
// routed cards actually reaching Slack. Two halves that come from two places —
// the queue is instance-wide and the connections are this workspace's — and
// they are one call because nobody diagnosing a stalled pipeline knows in
// advance which half is at fault.
// ---------------------------------------------------------------------------

export const GetOpsStatusInput = z.strictObject({});

export const QueueStateView = z.object({
  queue: z.string().describe('The queue name, e.g. `route.deliver`.'),
  state: z
    .string()
    .describe('pg-boss’s own word: `created`, `retry` or `active`. Finished jobs are not counted.'),
  jobs: z.int().describe('Jobs in this queue in this state.'),
  oldestSeconds: z
    .number()
    .nullable()
    .describe('Age of the oldest of them, in seconds. Depth is normal; age is the alarm.'),
});

const DeadLetterCounts = z.object({
  total: z.int().describe('Unresolved dead letters, including those older than 24 hours.'),
  last24Hours: z
    .int()
    .describe('Of that total, dead letters created in the last 24 hours; excludes settled jobs.'),
  oldestSeconds: z.number().describe('Age in seconds of the oldest unresolved dead letter.'),
});

export const DeadLetterQueueView = DeadLetterCounts.extend({
  queue: z
    .string()
    .nullable()
    .describe('Original queue name; null when a legacy job has no source queue.'),
  connections: z
    .array(
      DeadLetterCounts.extend({
        connectionId: z
          .guid()
          .describe(
            'Connection UUID explicitly named by the job in the caller’s workspace. Look up its name and kind in this report’s connections array.',
          ),
      }),
    )
    .describe(
      'Counts for explicitly named connections in this workspace only. Jobs without a valid connection UUID and jobs from other workspaces remain in queue totals only. No job payloads or error output.',
    ),
});

export const QueueStatusView = z.object({
  installed: z
    .boolean()
    .describe(
      'False when pg-boss has never run against this database — an instance that has never started a worker, which is a supported way to run this rather than a fault.',
    ),
  status: z
    .string()
    .describe(
      '`ok`; `queue_stuck` when a canary is over 15 minutes old, the oldest runnable job is over half an hour old or too many jobs have been active over an hour, which is the alert; or `queue_failing` when workers are running and their work is not succeeding (see `failingQueues`), a canary has missed two runs, or unresolved dead letters are over 24 hours old. This warning pages nobody; reasons include the dead-letter count and oldest age in seconds.',
    ),
  reasons: z.array(z.string()).describe('Which condition tripped; empty when `ok`.'),
  canaryAgeSeconds: z
    .number()
    .nullable()
    .describe(
      'Seconds since a worker last completed the five-minute canary. This is what distinguishes "nothing has happened" from "nothing can happen": a quiet workspace has an empty queue either way. `null` means it has never run.',
    ),
  piecesCanaryAgeSeconds: z
    .number()
    .nullable()
    .describe(
      'The same for the pieces partition’s canary. A canary proves a worker takes jobs, not that the jobs it takes succeed; `failingQueues` is the other half. `null` means it has never run, which is normal on an install without a pieces worker.',
    ),
  oldestRunnableSeconds: z
    .number()
    .nullable()
    .describe(
      'How long the oldest job that could run *right now* has been waiting. Over half an hour means nothing is working the queue.',
    ),
  longActiveJobs: z
    .int()
    .describe('Jobs that have been `active` for over an hour: a worker that went away mid-job.'),
  deadLetters: z
    .int()
    .describe('Jobs that exhausted their retries. `ocmgr jobs ls --dead` lists them.'),
  deadLettersByQueue: z
    .array(DeadLetterQueueView)
    .describe(
      'Unresolved dead letters by original queue across the instance, with total, last-24-hour count and oldest age. Connection breakdowns are restricted to this workspace.',
    ),
  failingQueues: z
    .array(
      z.object({
        queue: z.string().describe('The queue the dead letters came from.'),
        deadLetters: z.int().describe('Its dead letters in the last hour.'),
        keys: z
          .int()
          .describe(
            'Distinct singleton keys among them. On `piece.poll` a key is one connection, so this is how many connections are failing.',
          ),
        completed: z
          .int()
          .describe('Jobs it completed in the same hour; fewer than `deadLetters`.'),
      }),
    )
    .describe(
      'Queues with at least three dead letters in the last hour and fewer completions than dead letters. Empty on a quiet instance, and when one bad connection sits among healthy ones. It lags the failure: a poll takes about a quarter of an hour to exhaust its retries.',
    ),
  states: z.array(QueueStateView).describe('Depth by queue and state; only the unfinished ones.'),
});

export const GetOpsStatusOutput = z.object({
  publicationsBackfill: PublicationsBackfillStatus.describe(
    'Release A publication-copy progress for this workspace. Complete means the durable walk reached its end; contended means recent pages rolled back on busy rows and the cursor has not moved since busySince. Publishing still uses legacy columns.',
  ),
  keys: z
    .object({
      version: z.int().describe('The blocking-key version this release writes.'),
      behind: z
        .boolean()
        .describe(
          'Some stored key was written by another version (an upgrade that moved a key form, a restore, a rollback). Matching in this workspace waits, job by job, until the `keys.rebuild` job has rewritten them; nothing auto-links on stale keys meanwhile.',
        ),
      staleKeys: z.int().describe('Key rows still to rewrite: the rebuild’s remaining work.'),
      totalKeys: z.int(),
      unkeyableIdentities: z
        .int()
        .describe(
          'Accounts a key writer (an ingest, the key-version walk, an erasure) could not fully key, accumulated: a value the normaliser failed on or the database refused. They are written with the keys that could be derived, so they never hold the workspace behind.',
        ),
      unkeyableIdentityIds: z
        .array(z.string())
        .describe('The first twenty of those accounts, by identity id. Ids only, never a value.'),
    })
    .describe(
      'This workspace’s stored blocking keys against the version this release writes. While `behind`, watch `staleKeys` fall and the `keys.rebuild` queue in `queue`.',
    ),
  instanceJudgment: InstanceJudgmentUsage.nullable().describe(
    'Instance totals across workspaces for this UTC month; no workspace identities or payloads. Only for the instance operator at a terminal (`ocmgr jobs status`); null over REST and hosted MCP. A stdio server refuses get_ops_status, which needs admin.',
  ),
  usage: z.object({
    lastRollupAt: z.string().nullable(),
  }),
  dataCheck: z
    .object({
      checkedAt: z.iso.datetime(),
      broken: z
        .record(z.string(), z.int())
        .describe(
          'Rules the stored data breaks, each with how many rows break it. Empty, with `unfinished` empty too, is the good answer. Anything else is a fault in Datum, not in a source: run `ocmgr db check` for the ids and report it.',
        ),
      unfinished: z
        .array(z.string())
        .describe(
          'Rules without a result, including rules added after the last check, timeouts and pending key rebuilds.',
        ),
    })
    .nullable()
    .describe(
      'The last daily check that what this workspace stores still adds up: accounts on live members, records that match their accounts, lists that match their filters. Null before the first one.',
    ),
  queue: QueueStatusView.nullable().describe(
    'The instance’s queue. Null on hosted surfaces and when this process has no queue handle.',
  ),
  connections: z
    .array(OpsConnectionView)
    .describe('Every connection, with when it last heard anything and how its last run ended.'),
  routing: z
    .object({
      rules: z.int(),
      enabledRules: z.int(),
      pending: z.int().describe('Deliveries decided on and not yet posted.'),
      sent: z.int(),
      skipped: z
        .int()
        .describe(
          'Deliveries a rule could not make: a missing scope, a channel, an uninvited bot.',
        ),
      failed: z.int().describe('Deliveries that spent every attempt.'),
      lastPostedAt: z.iso
        .datetime()
        .nullable()
        .describe('The newest card actually posted — what "routing works" looks like.'),
    })
    .describe('Routing seen from the graph rather than from the queue.'),
  events: z
    .object({
      total: z.int().describe('Events recorded for this workspace, ever.'),
      unpublished: z
        .int()
        .describe('Unpublished history held for explicit replay; excluded from pending.'),
      oldestWaitingOccurredAt: z.iso
        .datetime()
        .nullable()
        .describe(
          'Earliest occurrence time among all events still waiting, including failed publications and history held for replay. Use as the explicit replay cutoff; null when nothing waits.',
        ),
      oldestWaitingSeconds: z
        .int()
        .nullable()
        .describe(
          'Age in seconds since the oldest pending or unpublished event was recorded; null when nothing waits.',
        ),
      pending: z
        .int()
        .describe('Recorded and not yet published. Normal in small numbers; a backlog is not.'),
      failed: z
        .int()
        .describe('Unpublished, with a reason on the row. `ocmgr events list --status failed`.'),
      oldestPendingSeconds: z
        .int()
        .nullable()
        .describe(
          'How old the oldest pending event is, excluding history held for replay. This is the number that distinguishes a worker chewing through a backfill from nothing having published since Tuesday.',
        ),
      delivery: z
        .object({ ok: z.boolean(), detail: z.string().optional() })
        .nullable()
        .describe(
          '`null` when this instance has no delivery service, which is not a failure — every event is still recorded and GET /v1/events answers. Hosted surfaces also return null. Otherwise the delivery service’s own health endpoint.',
        ),
    })
    .describe(
      'Outbound events (ADR 0017): the log’s backlog, and whether the delivery service is reachable.',
    ),
  sinks: SinkOpsView.describe(
    'Sinks (ADR 0031) seen from the graph: how many are live, and what they have not managed to write. A sink delivery is a record in somebody else’s CRM, so a backlog here is a customer’s CRM going stale rather than a queue getting deep.',
  ),
  backups: z
    .object({
      known: z
        .boolean()
        .describe(
          'False on hosted surfaces or when this instance cannot see its own backup history — migrations older than `ops.backup_runs`, or a role that may not read it. "Cannot tell" and "has never happened" are different news.',
        ),
      ageHours: z
        .int()
        .nullable()
        .describe(
          'Hours since a backup last *succeeded*. `null` means none ever has, which on an instance that has been up for a week is the single most important number on this report.',
        ),
      last: z
        .object({
          kind: z.string().describe('`full` nightly, or the hourly `decisions` mini-dump.'),
          status: z
            .string()
            .describe(
              '`ok`, `failed`, or `skipped` — the last of which is an instance with nowhere to write, not an error.',
            ),
          at: z.iso.datetime(),
          file: z.string().nullable(),
          bytes: z.int().nullable(),
          target: z
            .string()
            .nullable()
            .describe('The bucket key it reached, or the directory it stayed in.'),
          offMachine: z
            .boolean()
            .describe(
              'Whether the copy left this machine *and* was read back with a HEAD. False means the only copy is on the same disk as the database, which is not a backup.',
            ),
          encrypted: z.boolean(),
          error: z.string().nullable(),
        })
        .nullable()
        .describe('The newest run of either kind, whether it worked or not.'),
      lastRestoreTest: z
        .object({
          kind: z.string(),
          status: z.string(),
          at: z.iso.datetime(),
          file: z.string().nullable(),
          bytes: z.int().nullable(),
          target: z.string().nullable(),
          offMachine: z.boolean(),
          encrypted: z.boolean(),
          error: z.string().nullable(),
          checks: z
            .unknown()
            .describe(
              'What the restore proved, check by check: migrations, row counts, RLS, a tenant read.',
            ),
        })
        .nullable()
        .describe(
          'The last time a dump was actually restored and compared against its manifest. A backup nobody has restored is not a backup, so `null` here is a finding.',
        ),
    })
    .describe(
      'Backups (ADR 0014), instance-wide rather than per-workspace: a dump covers every tenant at once.',
    ),
  judgment: z
    .object({
      provider: z.string().describe('`off`, or the judgment provider this workspace uses.'),
      month: z.string().describe('The UTC month the counts are for.'),
      calls: z.number().describe('Provider calls this month. A call carries up to fifteen pairs.'),
      refunded: z
        .number()
        .describe(
          'Units given back this month, already taken off `calls`: calls the provider never answered (the request never left, the connection failed, or it timed out before a response) or answered with a 5xx. A call it answered keeps its charge.',
        ),
      cap: z
        .number()
        .describe(
          'The instance monthly call allowance per workspace and purpose. Zero is off in practice.',
        ),
      remaining: z.number(),
      hasKey: z.boolean().describe('Whether the instance key is set, never what it is.'),
      lastCallAt: z.string().nullable(),
    })
    .describe(
      'The instance judgment provider (ADR 0035). A workspace over its cap silently stops getting judgments, which is by design and looks exactly like one that never had any — so it is reported here.',
    ),
});

// ---------------------------------------------------------------------------
// Workspace settings
//
// Two settings, both of which change what a number on a screen means, which is
// why they are a capability rather than a config file: "18,402 people" is the
// community without the team in it, and "needs a reply" is a promise about how
// long is too long. Somebody has to be able to see and change both without
// shell access to the box.
// ---------------------------------------------------------------------------

export const GetWorkspaceSettingsInput = z.strictObject({});

export const WorkspaceLogoView = z
  .strictObject({
    source: z
      .enum(['upload', 'connection'])
      .nullable()
      .describe(
        'The logo shown: one somebody uploaded, one found on a connected source, or null for initials.',
      ),
    foundFrom: z
      .string()
      .nullable()
      .describe(
        'The connector whose logo is shown, or would be shown if the upload were removed. Sources are asked in the order they were connected.',
      ),
  })
  .describe('The workspace’s logo.');

export const WorkspaceSettingsView = z.object({
  logo: WorkspaceLogoView,
  requireTwoFactor: z.boolean(),
  ssoDefaultRole: z.enum(['member', 'viewer']),
  agent_privacy: AgentPrivacyMode,
  judgmentEnabled: z
    .boolean()
    .describe(
      'Allow instance judgment and thread tone for this workspace. Default true; false sends nothing.',
    ),
  toneEvaluatedAt: z.string().nullable(),
  enrichmentCaps: EnrichmentCaps,
  teamDomains: z
    .array(z.string())
    .describe(
      'The workspace’s own email domains. Anybody with a *verified* address on one of them is team. `workspace_stats.members.community` leaves them out, and `team: false` leaves them out of the members list, the activity feed and an organisation’s people. Member search and export default to community only; team: "all" includes staff. Organisation detail headline counts always exclude staff.',
    ),
  replySlaHours: z
    .int()
    .describe(
      'How many hours a question from outside the team may sit before the Activity feed marks it "needs a reply". Four by default — long enough that a morning post is not flagged before the next timezone wakes up.',
    ),
  teamTag: z
    .string()
    .describe(
      'The reserved tag name that makes somebody team however they signed up: the contractor on gmail, the founder whose GitHub is personal. Apply it with tag_member like any other tag.',
    ),
  eventsIncludePersonalData: z
    .boolean()
    .describe(
      'Whether outbound event payloads may carry email addresses, profile URLs, avatar URLs and city and country alongside the ids and the display name. False by default: a webhook body ends up in the subscriber’s request log, queue, retry store and vendor’s delivery log, none of which an erasure request can reach. Turning it on is retroactive for nothing — an event already recorded keeps the payload it was recorded with.',
    ),
});

export const GetWorkspaceSettingsOutput = WorkspaceSettingsView.extend({
  workspaceLimit: z
    .object({ used: z.number().int(), max: z.number().int().positive() })
    .nullable()
    .describe(
      'Instance workspace count and limit; null without admin scope and on hosted surfaces. Terminal operators retain access.',
    ),
  workspaceId: z.uuid().describe('UUID of the connected workspace.'),
  workspaceName: z.string().describe('Display name of the connected workspace.'),
  mcpUrl: z
    .url()
    .nullable()
    .describe(
      'Canonical MCP address for this workspace; null when the local runtime has no public URL configured.',
    ),
});

/** `MAX_LOGO_UPLOAD_BYTES` once encoded. */
export const MAX_LOGO_BASE64 = Math.ceil(MAX_LOGO_UPLOAD_BYTES / 3) * 4;

const LegacyWorkspaceSettingsInput = z.strictObject({
  logo: z
    .string()
    .max(MAX_LOGO_BASE64)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Send the image file as base64, without a data: prefix.')
    .nullable()
    .optional()
    .describe(
      'A PNG, JPEG, GIF or WebP image as base64, up to 8 MB, shown before any logo found on a source. Null removes it, and the one from a connected source or the initials show again. A hosted MCP request is limited to 1 MB; use REST or the CLI for a larger file.',
    ),
  requireTwoFactor: z.boolean().optional(),
  ssoDefaultRole: z.enum(['member', 'viewer']).optional(),
  agent_privacy: AgentPrivacyMode.optional(),
  judgment: z
    .strictObject({ enabled: z.boolean() })
    .optional()
    .describe(
      'Owner opt-out for both judgment and tone. Audited; default enabled when the instance has a key.',
    ),
  enrichment_caps: EnrichmentCaps.optional(),
  team_domains: z
    .array(z.string())
    .optional()
    .describe(
      'Replaces the list — pass every domain you want, not just the new one, and [] to clear it. Write them bare: acme.io, not @acme.io and not an address.',
    ),
  reply_sla_hours: z
    .int()
    .min(1)
    .max(MAX_REPLY_SLA_HOURS)
    .optional()
    .describe(
      `Hours before an unanswered question is flagged: from 1 to ${MAX_REPLY_SLA_HOURS} (a year).`,
    ),
  events_include_personal_data: z
    .boolean()
    .optional()
    .describe(
      'Let outbound events carry email addresses, profile URLs, avatar URLs and city and country. Off by default; read the field’s description on the settings output before turning it on, and prefer leaving it off and having subscribers call GET /v1/members/{id} with a key you can revoke.',
    ),
});

export const WORKSPACE_SETTING_ALIASES = {
  teamDomains: 'team_domains',
  replySlaHours: 'reply_sla_hours',
  enrichmentCaps: 'enrichment_caps',
  eventsIncludePersonalData: 'events_include_personal_data',
} as const;

const SetWorkspaceSettingsInputFields = LegacyWorkspaceSettingsInput.extend({
  teamDomains: LegacyWorkspaceSettingsInput.shape.team_domains,
  replySlaHours: LegacyWorkspaceSettingsInput.shape.reply_sla_hours,
  enrichmentCaps: LegacyWorkspaceSettingsInput.shape.enrichment_caps,
  eventsIncludePersonalData: LegacyWorkspaceSettingsInput.shape.events_include_personal_data,
  judgmentEnabled: WorkspaceSettingsView.shape.judgmentEnabled.optional(),
});
export const SetWorkspaceSettingsInput = SetWorkspaceSettingsInputFields.extend({
  expected: expectedFields(
    {
      ...SetWorkspaceSettingsInputFields.shape,
      // Legacy windows can exceed the current write limit. An owner must
      // still be able to guard the old value while reducing it.
      replySlaHours: WorkspaceSettingsView.shape.replySlaHours,
      reply_sla_hours: WorkspaceSettingsView.shape.replySlaHours,
    },
    'requireTwoFactor',
    'ssoDefaultRole',
    'agent_privacy',
    'judgment',
    'judgmentEnabled',
    'enrichmentCaps',
    'enrichment_caps',
    'teamDomains',
    'team_domains',
    'replySlaHours',
    'reply_sla_hours',
    'eventsIncludePersonalData',
    'events_include_personal_data',
  ),
})
  .superRefine((value, ctx) => {
    for (const [alias, key] of Object.entries(WORKSPACE_SETTING_ALIASES)) {
      const input = value as Record<string, unknown>;
      if (
        input[alias] !== undefined &&
        input[key] !== undefined &&
        JSON.stringify(input[alias]) !== JSON.stringify(input[key])
      )
        ctx.addIssue({
          code: 'custom',
          path: [alias],
          message: `${alias} and ${key} must agree; supply one spelling.`,
        });
    }
    if (
      value.judgmentEnabled !== undefined &&
      value.judgment !== undefined &&
      value.judgmentEnabled !== value.judgment.enabled
    )
      ctx.addIssue({
        code: 'custom',
        path: ['judgmentEnabled'],
        message: 'judgmentEnabled and judgment.enabled must agree; supply one spelling.',
      });
  })
  .overwrite((value) => {
    const { expected, ...rest } = value;
    const normalized: Record<string, unknown> = rest;
    for (const [alias, key] of Object.entries(WORKSPACE_SETTING_ALIASES)) {
      if (normalized[alias] !== undefined) normalized[key] = normalized[alias];
      delete normalized[alias];
    }
    if (value.judgmentEnabled !== undefined)
      normalized.judgment = { enabled: value.judgmentEnabled };
    delete normalized.judgmentEnabled;
    const parsed = LegacyWorkspaceSettingsInput.safeParse(normalized);
    return parsed.success ? { ...parsed.data, ...(expected ? { expected } : {}) } : value;
  });

export const SetWorkspaceSettingsOutput = WorkspaceSettingsView;
