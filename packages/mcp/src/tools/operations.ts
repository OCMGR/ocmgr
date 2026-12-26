import {
  CreateWorkspaceInput,
  CreateWorkspaceOutput,
  linkSettingsFrom,
  WORKSPACE_PERSON_HINT,
} from '@ocmgr/core';
import { getUsage, UsageInput, UsageResult } from '@ocmgr/engine';
import { isHostedDelivery, reconcileMcpSubscriptions } from '@ocmgr/events';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { assertSsoOwner } from './sso.js';

/**
 * The ocmgr tool set: what an agent can do with a community's identity
 * graph, and what it deliberately cannot.
 *
 * A tool here is data — name, description, input and output schema,
 * annotations, the engine call, and the CLI command that covers the same
 * ground. `server.ts` turns the list into an MCP server; `parity.ts` turns the
 * same list into the matrix CI checks. Adding a tool without a CLI command
 * fails that test on purpose (ADR 0019).
 *
 * Three rules the descriptions and the shapes enforce:
 *
 * 1. **Data minimisation by default.** Search returns no addresses; `get_member`
 *    needs `fields` before it returns any; the review queue masks them
 *    everywhere by default. Small default projections keep personal data out
 *    of calls that did not ask for it.
 * 2. **Writes preserve history.** A merge is a link, `not_same` is an
 *    assertion, and a fragment is an observation. Permanent member erasure
 *    and provider email clears are explicit exceptions with `destructiveHint`.
 * 3. **Writes are gated.** Hosted calls need a write scope (ADR 0009); local
 *    stdio needs `OCMGR_MCP_WRITE=1`. Compact/full stdio keeps disabled tools
 *    listed, with the reason in the error, so an agent can tell "not permitted
 *    here" from "does not exist".
 */

import {
  CONNECTOR_KINDS,
  ConnectorDescription,
  ConnectorDescriptor,
  describeConnector,
  listConnectors,
} from '@ocmgr/connectors';

import {
  ApiKeyIssuerMembershipError,
  createApiKey,
  listApiKeys,
  planAccess,
  readBillingWorkspace,
  readPlan,
  readWorkspaceFacts,
  revokeApiKey,
} from '@ocmgr/db';

import {
  backupOps,
  classifyError,
  getWorkspaceIdentity,
  getWorkspaceSettings,
  linkHostChoices,
  listAudit,
  RequestRefusedError,
  setupStatus,
  setWorkspaceSettings,
  sinkCounts,
  stats,
  TEAM_TAG,
  workspaceOps,
} from '@ocmgr/engine';

import { eventCounts } from '@ocmgr/events';

import { rotateWorkspace } from '@ocmgr/vault';
import { z } from 'zod';
import {
  CreateApiKeyInput,
  CreateApiKeyOutput,
  GetSetupStatusInput,
  GetSetupStatusOutput,
  ListApiKeysInput,
  ListApiKeysOutput,
  RevokeApiKeyInput,
  RevokeApiKeyOutput,
} from '../admin-schemas.js';
import { RotateWorkspaceKeyInput, RotateWorkspaceKeyOutput } from '../connection-schemas.js';
import { ToolAccessError } from '../context.js';
import { hostedSetupSteps } from '../hosted-guidance.js';

import {
  GetOpsStatusInput,
  GetOpsStatusOutput,
  GetWorkspaceSettingsInput,
  GetWorkspaceSettingsOutput,
  ListAuditInput,
  ListAuditOutput,
  SetWorkspaceSettingsInput,
  SetWorkspaceSettingsOutput,
  WorkspaceStatsInput,
  WorkspaceStatsOutput,
} from '../schemas.js';

import {
  defineTool,
  READ,
  requireConnectionAdmin,
  requireKeyAdmin,
  requireOpsAdmin,
  setupRuntime,
  WRITE,
} from './shared.js';

export const get_usage = defineTool({
  name: 'get_usage',
  privacy: TOOL_PRIVACY.get_usage,
  title: 'Read data movement usage',
  description:
    'Daily incoming and outgoing event counts for this calendar month and last, with free backfill separate. Hosted includes the allowance, owner cap and estimated overage events. Workspace counts stay local; family adds this month’s combined billable counts and per-workspace split, and cap state uses the billing parent’s allowance and cap. Counts refresh twice daily; reads never consume usage. Over stdio MCP billing is always off (ADR 0018), so billing reads off there whatever OCMGR_BILLING says; ocmgr usage at the same terminal does read it.',
  input: UsageInput,
  output: UsageResult,
  annotations: READ('Read data movement usage'),
  write: false,
  cli: 'ocmgr usage',
  route: 'GET /v1/usage',
  handler: (ctx) => ctx.run((tx) => getUsage(tx, ctx.billingMode ?? 'off')),
});

export const get_setup_status = defineTool({
  name: 'get_setup_status',
  privacy: TOOL_PRIVACY.get_setup_status,
  title: 'Get setup status',
  description:
    'Connection readiness, last verification and import, missing inputs and remaining human steps. Never returns credentials.',
  input: GetSetupStatusInput,
  output: GetSetupStatusOutput,
  annotations: READ('Get setup status'),
  write: false,
  cli: 'ocmgr setup status',
  route: 'GET /v1/setup',
  handler: async (ctx) => {
    const status = await ctx.run((tx) => setupStatus(tx, setupRuntime(ctx)));
    if (ctx.hosted)
      for (const connection of status.connections) {
        if (connection.humanSteps.length)
          connection.humanSteps = hostedSetupSteps(
            connection.kind,
            connection.humanSteps,
            ctx.publicUrl,
            connection.id,
          );
      }
    return status;
  },
});

export const create_api_key = defineTool({
  name: 'create_api_key',
  privacy: TOOL_PRIVACY.create_api_key,
  title: 'Create API key',
  description:
    'Issue a key and return its token once. Refused for every hosted MCP API-key or OAuth-token caller: a key cannot mint a key. Sign in and use Settings → Access, or ocmgr apikey create at a terminal. Available over local stdio only with OCMGR_MCP_WRITE=1 under the operator’s DATABASE_URL.',
  input: CreateApiKeyInput,
  output: CreateApiKeyOutput,
  annotations: WRITE('Create API key', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr apikey create',
  route: 'POST /v1/api-keys',
  handler: async (ctx, input) => {
    if (ctx.apiKeyIssuer === undefined)
      throw new ToolAccessError(
        'FORBIDDEN',
        'a key cannot issue another key; sign in and use Settings → Access, or ocmgr apikey create at a terminal.',
      );
    requireKeyAdmin(ctx);
    const key = await ctx
      .run((tx) =>
        createApiKey(tx, {
          ...input,
          createdBy: {
            type: ctx.actor.type,
            ...(ctx.actor.id === undefined ? {} : { id: ctx.actor.id }),
          },
          createdByUserId: ctx.apiKeyIssuer?.userId ?? null,
        }),
      )
      .catch((error: unknown) => {
        if (error instanceof ApiKeyIssuerMembershipError)
          throw new ToolAccessError('FORBIDDEN', error.message);
        throw error;
      });
    return {
      id: key.id,
      name: key.name,
      prefix: key.prefix,
      scopes: key.scopes,
      purpose: key.purpose,
      token: key.token,
      createdAt: key.createdAt.toISOString(),
      createdBy: ctx.apiKeyIssuer.email ?? null,
    };
  },
});

export const list_api_keys = defineTool({
  name: 'list_api_keys',
  privacy: TOOL_PRIVACY.list_api_keys,
  title: 'List API keys',
  description:
    'List this workspace’s key prefixes, scopes, issuer and usage dates. Admin only; never returns a token or hash.',
  input: ListApiKeysInput,
  output: ListApiKeysOutput,
  annotations: READ('List API keys'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr apikey list',
  route: 'GET /v1/api-keys',
  handler: async (ctx) => {
    requireKeyAdmin(ctx);
    const keys = await ctx.run(listApiKeys);
    const emails = await ctx.apiKeyCreatorEmails?.(
      keys.flatMap((key) => (key.createdByUserId ? [key.createdByUserId] : [])),
    );
    return {
      keys: keys.map((key) => ({
        id: key.id,
        name: key.name,
        prefix: key.prefix,
        scopes: key.scopes,
        purpose: key.purpose,
        createdAt: key.createdAt.toISOString(),
        createdBy: key.createdByUserId ? (emails?.get(key.createdByUserId) ?? null) : null,
        lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
        revokedAt: key.revokedAt?.toISOString() ?? null,
      })),
    };
  },
});

export const revoke_api_key = defineTool({
  name: 'revoke_api_key',
  privacy: TOOL_PRIVACY.revoke_api_key,
  title: 'Revoke API key',
  description:
    'Stop a workspace key while retaining its issuance record. Admin only. Repeated revocation is a no-op.',
  input: RevokeApiKeyInput,
  output: RevokeApiKeyOutput,
  annotations: { ...WRITE('Revoke API key', true), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr apikey revoke',
  route: 'DELETE /v1/api-keys/{id}',
  handler: async (ctx, input) => {
    requireKeyAdmin(ctx);
    // Compared with the listed ids, which Postgres prints in lowercase: an
    // upper-case uuid (which `z.uuid()` accepts) is still that key, not
    // NOT_FOUND for a key that stays live. `ocmgr apikey revoke` folds the same way.
    const id = input.id.toLowerCase();
    const result = await ctx.run(async (tx) => {
      if (!(await listApiKeys(tx)).some((key) => key.id === id))
        throw new ToolAccessError('NOT_FOUND', 'No API key in this workspace has that ID.');
      return { id, ...(await revokeApiKey(tx, id, new Date(), ctx.actor)) };
    });
    try {
      const client = ctx.eventsClient?.();
      if (client?.deleteMcpDestination)
        await reconcileMcpSubscriptions(ctx.run, ctx.workspaceId, client);
    } catch {
      console.warn('MCP subscription cleanup failed after key revocation; the sweep will retry');
    }
    return result;
  },
});

export const rotate_workspace_key = defineTool({
  name: 'rotate_workspace_key',
  privacy: TOOL_PRIVACY.rotate_workspace_key,
  title: 'Rotate this workspace encryption key',
  description:
    'Generate a new workspace data-encryption key and re-encrypt every vault value atomically. Requires admin. The configured master key wraps the new key; no plaintext is returned.',
  input: RotateWorkspaceKeyInput,
  output: RotateWorkspaceKeyOutput,
  annotations: WRITE('Rotate this workspace encryption key', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr keys rotate-workspace',
  route: 'POST /v1/admin/keys/rotate-workspace',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => rotateWorkspace(tx, undefined, input.dry_run));
  },
});

export const list_audit = // -------------------------------------------------------------------------
  // What the workspace is doing: the trail, the sources, the counts
  // -------------------------------------------------------------------------

  defineTool({
    name: 'list_audit',
    privacy: TOOL_PRIVACY.list_audit,
    title: 'Read the audit trail',
    description:
      'Read workspace history newest first, with actors, accounts and reasons. Viewers see workspace history without other people’s identities or access events. kind selects merges, undone, splits or erasure-refusals; action selects an exact recorded action. actor_type filters the author kind, including operator for terminal changes; since filters time.',
    input: ListAuditInput,
    output: ListAuditOutput,
    annotations: READ('Read the audit trail'),
    write: false,
    cli: 'ocmgr audit list',
    route: 'GET /v1/audit',
    handler: async (ctx, input) => {
      const viewer = await ctx.workspaceAccess?.historyActor?.();
      const result = await ctx.run((tx) =>
        listAudit(tx, {
          ...(viewer ? { viewer } : {}),
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.action !== undefined ? { action: input.action } : {}),
          ...(input.actor_type !== undefined ? { actorType: input.actor_type } : {}),
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        }),
      );
      const names = await ctx.auditActorNames?.(
        result.events.flatMap((row) =>
          row.actor.type === 'user' && row.actor.id ? [row.actor.id] : [],
        ),
      );
      return {
        ...result,
        events: result.events.map((row) => ({
          ...row,
          actor: {
            ...row.actor,
            ...(row.actor.id && names?.has(row.actor.id) ? { name: names.get(row.actor.id) } : {}),
          },
        })),
      };
    },
  });

export const list_connectors = defineTool({
  name: 'list_connectors',
  privacy: TOOL_PRIVACY.list_connectors,
  title: 'List connector kinds',
  description: 'Connector kinds, direction and availability. No secrets.',
  input: z.strictObject({}),
  output: z.object({ connectors: z.array(ConnectorDescriptor) }),
  annotations: READ('List connector kinds'),
  write: false,
  cli: 'ocmgr connection kinds',
  route: 'GET /v1/connectors',
  handler: async () => listConnectors(),
});

export const describe_connector = defineTool({
  name: 'describe_connector',
  privacy: TOOL_PRIVACY.describe_connector,
  title: 'Describe connector setup',
  description:
    'Setup inputs, secret names and human steps for a connector kind, with the public callback URL and the verification to run next. Never reads credentials or environment values.',
  input: z.strictObject({ kind: z.string().min(1).describe('Registered connector kind.') }),
  output: ConnectorDescription,
  annotations: READ('Describe connector setup'),
  write: false,
  cli: 'ocmgr connection setup',
  route: 'GET /v1/connectors/{kind}',
  handler: async (ctx, input) => {
    // The caller's typo, refused as `ocmgr connection setup` refuses it: USAGE
    // with the kinds there are. `UnknownConnectorError` is a stored connection
    // whose kind this build cannot run — CONFIG, a 500 over REST — and would
    // name a connection called "new" that does not exist.
    const result = CONNECTOR_KINDS.includes(input.kind)
      ? describeConnector(input.kind, ctx.publicUrl ?? 'http://localhost:3000')
      : undefined;
    if (!result)
      throw new RequestRefusedError(
        'USAGE',
        `unknown connector kind ${input.kind}`,
        `Known kinds: ${CONNECTOR_KINDS.join(', ')}. \`list_connectors\` describes each.`,
      );
    return ctx.hosted
      ? { ...result, humanSteps: hostedSetupSteps(input.kind, result.humanSteps, ctx.publicUrl) }
      : result;
  },
});

export const get_workspace_settings = // -------------------------------------------------------------------------
  // Workspace settings, and organisations
  // -------------------------------------------------------------------------

  defineTool({
    name: 'get_workspace_settings',
    privacy: TOOL_PRIVACY.get_workspace_settings,
    title: 'Read the workspace settings',
    description:
      'Identify the connected workspace by name, id and MCP URL. Instance workspaceLimit is withheld without admin scope and on hosted instances. The two settings that change what every other number means: the workspace’s own email domains (anybody with a verified address on one is "team", and team members are left out of the community counts and the default filters), and how many hours a question may sit before the activity feed calls it unanswered. The reserved "team" tag identifies staff even when the workspace has no team domains.',
    input: GetWorkspaceSettingsInput,
    output: GetWorkspaceSettingsOutput,
    annotations: READ('Read the workspace settings'),
    write: false,
    cli: 'ocmgr workspace settings show',
    route: 'GET /v1/settings',
    handler: (ctx) =>
      ctx.run(async (tx) => {
        return {
          ...(await getWorkspaceSettings(tx, ctx.billingMode)),
          ...(await getWorkspaceIdentity(tx, ctx.publicUrl)),
          ...(await readWorkspaceFacts(
            tx,
            process.env,
            ctx.adminEnabled === true && !isHostedDelivery(ctx.billingMode),
          )),
          teamTag: TEAM_TAG,
        };
      }),
  });

export const set_workspace_settings = defineTool({
  name: 'set_workspace_settings',
  privacy: TOOL_PRIVACY.set_workspace_settings,
  title: 'Change the workspace settings',
  description:
    'Set the workspace’s own email domains, and the reply window. `team_domains` **replaces** the list rather than adding to it, so send every domain you want kept — an add-only setter is one where removing a domain is impossible. Domains are bare: acme.io, never @acme.io and never an address. Somebody who does not have a work address on one of them — a contractor, a founder whose GitHub is personal — is made team with the reserved "team" tag instead.',
  input: SetWorkspaceSettingsInput,
  output: SetWorkspaceSettingsOutput,
  annotations: WRITE('Change the workspace settings', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr workspace settings set',
  route: 'PATCH /v1/settings',
  handler: async (ctx, input) => {
    /*
     * `write` is not enough. These two settings decide who counts as the
     * community and how long a question may sit, so changing them moves every
     * headline number on every screen at once — and a `member` role, which
     * holds `write`, is documented as not reaching the settings. Same shape as
     * the pinned-merge rule: the tool decides what `admin` means so the three
     * surfaces cannot drift on it. Over stdio MCP `adminEnabled` is false, so
     * an agent reads the settings and a person changes them; the terminal path
     * is `ocmgr workspace settings set`, which already holds DATABASE_URL.
     */
    if (!ctx.adminEnabled) {
      throw new ToolAccessError(
        'FORBIDDEN',
        'set_workspace_settings needs the admin scope: team domains and the reply window change what every count in the workspace means. Use a key or session with admin, or `ocmgr workspace settings set` at a terminal. Nothing was written.',
      );
    }
    if (input.ssoDefaultRole !== undefined || input.requireTwoFactor !== undefined)
      await assertSsoOwner(ctx);
    const usageCapEvents =
      input.usage_cap_events !== undefined ? input.usage_cap_events : input.usageCapEvents;
    const usageAlertFraction =
      input.usage_alert_fraction !== undefined
        ? input.usage_alert_fraction
        : input.usageAlertFraction;
    const enrichmentCaps =
      input.enrichment_caps !== undefined ? input.enrichment_caps : input.enrichmentCaps;
    const teamDomains = input.team_domains !== undefined ? input.team_domains : input.teamDomains;
    const replySlaHours =
      input.reply_sla_hours !== undefined ? input.reply_sla_hours : input.replySlaHours;
    const eventsIncludePersonalData =
      input.events_include_personal_data !== undefined
        ? input.events_include_personal_data
        : input.eventsIncludePersonalData;
    const saved = await ctx.run(async (tx) => ({
      ...(await setWorkspaceSettings(
        tx,
        {
          ...(input.requireTwoFactor !== undefined
            ? { requireTwoFactor: input.requireTwoFactor }
            : {}),
          ...(input.ssoDefaultRole !== undefined ? { ssoDefaultRole: input.ssoDefaultRole } : {}),
          ...(usageCapEvents !== undefined ? { usageCapEvents: usageCapEvents } : {}),
          ...(usageAlertFraction !== undefined ? { usageAlertFraction: usageAlertFraction } : {}),
          ...(input.judgment !== undefined ? { judgmentEnabled: input.judgment.enabled } : {}),
          ...(enrichmentCaps !== undefined ? { enrichmentCaps: enrichmentCaps } : {}),
          ...(teamDomains !== undefined ? { teamDomains: teamDomains } : {}),
          ...(replySlaHours !== undefined ? { replySlaHours: replySlaHours } : {}),
          ...(eventsIncludePersonalData !== undefined
            ? { eventsIncludePersonalData: eventsIncludePersonalData }
            : {}),
          // The audited settings (the personal-data switch, team domains, the
          // reply window, caps, judgment) name whoever changed them rather
          // than "somebody with admin".
          actor: ctx.actor,
          agentChannel: ctx.agentChannel === true,
          ...(input.agent_privacy === undefined ? {} : { agentPrivacy: input.agent_privacy }),
        },
        ctx.billingMode,
      )),
      teamTag: TEAM_TAG,
    }));
    // Team and needs_reply filters both depend on workspace settings.
    // Ask a worker for the deferred walk once the change has committed.
    if (teamDomains !== undefined || replySlaHours !== undefined)
      await ctx.enqueueSegmentRefresh?.().catch(() => undefined);
    return saved;
  },
});

export const workspace_stats = defineTool({
  name: 'workspace_stats',
  privacy: TOOL_PRIVACY.workspace_stats,
  title: 'Count everything',
  description:
    'Graph counts: accounts by source, members including those with multiple accounts, merges by method, and reviews by status. Check after ingestion or for a dashboard.',
  input: WorkspaceStatsInput,
  output: WorkspaceStatsOutput,
  annotations: READ('Count everything'),
  write: false,
  cli: 'ocmgr stats',
  route: 'GET /v1/stats',
  handler: async (ctx, input) => {
    const links = ctx.links?.runtime.settings ?? linkSettingsFrom(process.env);
    const { counts, plan, hosts, billingWorkspace } = await ctx.run(async (tx) => ({
      counts: await stats(tx, input),
      plan: await readPlan(tx),
      billingWorkspace: ctx.billingMode === 'polar' ? await readBillingWorkspace(tx) : null,
      hosts: await linkHostChoices(tx, links),
    }));
    /*
     * The plan is read in the same transaction as the counts and reported
     * beside them, because "why did that write fail" and "how big is this
     * community" are the two questions an agent opens with and a 402 is only
     * explicable with the first answer to hand. `mode: 'off'` — every
     * self-hosted instance — reports the columns and says nothing enforces
     * them, which is the honest reading of a status nothing gates.
     */
    const mode = ctx.billingMode ?? 'off';
    const access = planAccess(plan);
    return {
      ...counts,
      billing: {
        mode,
        ...(mode === 'polar' ? { tier: plan.tier, billingWorkspace } : {}),
        status: plan.status,
        endsAt: plan.endsAt?.toISOString() ?? null,
        state: mode === 'off' ? ('open' as const) : access.state,
        writes: mode === 'off' ? true : access.writes,
      },
      // Whether the web app shows Links, and what its domain picker offers.
      trackedLinks: { enabled: links.enabled, hosts },
    };
  },
});

export const get_ops_status = // Installation health
  // -------------------------------------------------------------------------

  defineTool({
    name: 'get_ops_status',
    privacy: TOOL_PRIVACY.get_ops_status,
    title: 'Is the pipeline moving?',
    description:
      'Hosted instances return workspace figures only: queue, delivery health and instance judgment are null, and backups are unknown. Self-hosted installations retain installation health: the job queue (depth by queue and state, how old the oldest runnable job is, dead letters, and how long ago a worker last completed the five-minute canary), every connection with when it last heard anything and how its last ingest ended, and routing counted from the graph. Reach for it when somebody says "nothing has updated since Tuesday": an empty queue with a stale canary is an instance with no worker, a deep queue with a fresh canary is a busy one, and a wall of skipped deliveries is a rule that cannot post. It needs the admin scope because the queue belongs to the instance rather than to any one workspace, and it returns no job payloads — a `route.deliver` payload names a delivery, and a delivery names a person. `instanceJudgment` (this month’s judgment and tone calls summed across every workspace) is filled in only for the instance operator at a terminal — `ocmgr jobs status` — and is null over REST and the hosted MCP endpoint, where it would tell one workspace about the others. A stdio server holds no admin scope, so it refuses this tool altogether.',
    input: GetOpsStatusInput,
    output: GetOpsStatusOutput,
    annotations: { ...READ('Is the pipeline moving?'), openWorldHint: true },
    write: false,
    adminOnly: true,
    cli: 'ocmgr jobs status',
    route: 'GET /v1/ops',
    handler: async (ctx) => {
      requireOpsAdmin(ctx, 'get_ops_status');
      const hosted = isHostedDelivery(ctx.billingMode);
      const workspace = await ctx.run((tx) => workspaceOps(tx));
      // `null` rather than an invented "ok": a surface that cannot see the
      // queue must not report that the queue is fine.
      const queue =
        hosted || ctx.queueOps === undefined ? null : await ctx.queueOps(ctx.workspaceId);
      /*
       * Outbound events (ADR 0017). Two numbers and an age, because a backlog
       * of unpublished events is exactly the sort of thing that is invisible
       * until somebody asks why their warehouse is a day behind — and the
       * `oldestPendingSeconds` is the one that distinguishes "the worker is
       * chewing through a backfill" from "nothing has published since Tuesday".
       *
       * `outpost` is `null` when this instance has none, which is not a
       * failure: every event is still recorded, and `GET /v1/events` answers.
       */
      const events = await ctx.run((tx) => eventCounts(tx));
      /*
       * A misconfigured delivery service (a URL with no key) is reported as a
       * failed health check rather than thrown, as `ocmgr jobs status` reports
       * it: this is the triage read, and refusing to say
       * anything about the queue, the backups and the sinks because one block
       * cannot be read leaves an operator with nothing.
       */
      let delivery: { ok: boolean; detail?: string } | null;
      try {
        const client = hosted ? null : (ctx.eventsClient?.() ?? null);
        delivery = client === null ? null : await client.health();
      } catch (err) {
        const { message, hint } = classifyError(err);
        delivery = { ok: false, detail: hint === undefined ? message : `${message}. ${hint}` };
      }
      /*
       * Backups (ADR 0014). Instance-wide like the queue, and here for the
       * same reason: "when did this last back up, and has anybody restored
       * one" is a question about the installation, and the admin scope this
       * tool already needs is who has to answer it.
       */
      const backups = hosted
        ? { known: false, ageHours: null, last: null, lastRestoreTest: null }
        : await ctx.run((tx) => backupOps(tx));
      /*
       * Sinks (ADR 0031), read the same way routing is: from the graph rather
       * than from the queue. `skipped` is the number that matters here — a
       * sink delivery the far side refused in a way another attempt cannot fix
       * is a mapping or an account that is wrong and will stay wrong, and it
       * is invisible until somebody asks why the CRM stopped moving.
       */
      const sinks = await ctx.run((tx) => sinkCounts(tx));
      const instanceJudgment = hosted ? null : ((await ctx.instanceJudgmentUsage?.()) ?? null);
      return {
        queue,
        events: { ...events, delivery },
        backups,
        sinks,
        ...workspace,
        instanceJudgment,
      };
    },
  });

export const create_workspace = defineTool({
  name: 'create_workspace',
  privacy: TOOL_PRIVACY.create_workspace,
  title: 'Create workspace',
  description:
    'Create an empty workspace on this instance owned by the calling person. Owners only; shares the current workspace’s billing plan and obeys OCMGR_MAX_WORKSPACES. API keys and local stdio cannot create workspaces. Nothing else is copied, including SSO. Writes remain subject to the current plan.',
  input: CreateWorkspaceInput,
  output: CreateWorkspaceOutput,
  annotations: WRITE('Create workspace', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr workspace create',
  route: 'POST /v1/workspaces',
  handler: async (ctx, input) => {
    if (!ctx.createWorkspace)
      throw new RequestRefusedError(
        'FORBIDDEN',
        'Workspace creation requires a person.',
        WORKSPACE_PERSON_HINT,
      );
    if (!ctx.adminEnabled)
      throw new RequestRefusedError(
        'FORBIDDEN',
        'Only workspace owners can create another workspace.',
      );
    return ctx.createWorkspace(input);
  },
});
