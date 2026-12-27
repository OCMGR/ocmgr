import { privacyOutputSchema, type ToolPrivacy } from '../privacy-schema.js';

export type { ToolPrivacy } from '../privacy-schema.js';

import type { ShownToneLabel } from '@ocmgr/engine';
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

import { checkRoutingDestination, connectorForConnection, credentialsFor } from '@ocmgr/connectors';

import { type Actor, filterInstant, type LinkSettings, linkSettingsFrom } from '@ocmgr/core';

import {
  AccessServiceUnavailableError,
  BULK_MEMBER_LIMIT,
  BulkLimitError,
  collectExport,
  connectionForRouting,
  ExportInlineLimitError,
  type listMembers,
  RequestRefusedError,
  type ReviewQueueItem,
  resolveConnectionCredentials,
  type SegmentDefinition,
} from '@ocmgr/engine';

import type { z } from 'zod';

import { ToolAccessError, type ToolContext, ToolLimitError } from '../context.js';
import { registerToolGuidance } from '../guidance.js';
import { inputAliases } from '../input-aliases.js';
import { inputKeyHints } from '../input-key-hints.js';
import type { SegmentDefinitionSchema } from '../schemas.js';

/**
 * The tracked-links switch (ADR 0046) as this caller's reads see it. Reads that
 * exist without links (a member, an organisation, the feed) add their link
 * fields only while it is on, and never refuse because it is off.
 */
export function linkSettingsOf(ctx: ToolContext): LinkSettings {
  return ctx.links?.runtime.settings ?? linkSettingsFrom(process.env);
}

/** MCP tool annotations, as the spec defines them. */
export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  input: I;
  output: O;
  annotations: ToolAnnotations;
  privacy: ToolPrivacy;
  /** Write tools need `OCMGR_MCP_WRITE=1` on stdio or a hosted write scope. */
  write: boolean;
  /** Entire tool requires admin; input-specific restrictions stay in the handler. */
  adminOnly?: boolean;
  /** The CLI command that covers this tool; the parity matrix reads it. */
  cli: string;
  /** The REST route `apps/api` mounts for it; the parity matrix and OpenAPI read it. */
  route: string;
  handler: (ctx: ToolContext, input: z.infer<I>) => Promise<z.infer<O>>;
}

export type AnyToolDefinition = ToolDefinition;

export function defineTool<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  tool.output = privacyOutputSchema(tool.output, tool.privacy);
  registerToolGuidance(tool);
  tool.input = inputKeyHints(inputAliases(tool.name, tool.input), tool.name);
  return tool;
}

/** Local defaults. Override openWorldHint for calls to external services,
 * including work queued for a connector, provider or delivery worker. */
export const READ = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

/**
 * Reversible write tools. Erasure and provider conflict recovery override
 * destructiveHint to true.
 * `destructiveHint` is false here and that is a claim
 * about the data model, not optimism: merges are links, rejections are
 * assertions, fragments are observations, and the observation table refuses
 * UPDATE and DELETE outright.
 */
export const WRITE = (title: string, idempotent: boolean): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: false,
});

export const DEFAULT_INLINE_EXPORT_BYTES = 64_000;

// A served export walks committed tenant pages. Refuse instead of queueing when
// one workspace already has a walk in progress, and leave most of the default
// ten-connection pool available when several workspaces export at once.
const MAX_SERVED_EXPORTS = 4;
let servedExports = 0;
const exportingWorkspaces = new Set<string>();

/** Collect an export under the served-request admission and file-retention policy. */
export async function collectToolExport(
  ctx: ToolContext,
  chunks: Parameters<typeof collectExport>[0],
  options: Parameters<typeof collectExport>[1],
) {
  const served = ctx.retainExportFile !== undefined;
  const workspace = ctx.workspaceId.toLowerCase();
  if (served && exportingWorkspaces.has(workspace))
    throw new ToolLimitError(
      'RATE_LIMITED',
      'An export is already using this workspace’s export capacity; retry after it finishes.',
    );
  if (served && servedExports >= MAX_SERVED_EXPORTS)
    throw new ToolLimitError(
      'RATE_LIMITED',
      'This server’s export capacity is in use; retry after another export finishes.',
    );
  if (served) {
    servedExports++;
    exportingWorkspaces.add(workspace);
  }
  try {
    return await collectExport(chunks, {
      ...options,
      ...(served ? { spill: ctx.retainExportFile === true } : {}),
    });
  } catch (error) {
    if (error instanceof ExportInlineLimitError)
      throw new ToolLimitError(
        'PAYLOAD_TOO_LARGE',
        'This export is too large for a remote tool response. Narrow the filters or request an authenticated REST attachment with download=1.',
      );
    throw error;
  } finally {
    if (served) {
      servedExports--;
      exportingWorkspaces.delete(workspace);
    }
  }
}

/**
 * A definition as the tools spell it into the shape the engine stores.
 *
 * One place rather than two, because `create_segment` and `update_segment` are
 * the same body at two addresses: the only translation is `seen_since` →
 * `activeSince`, and a second copy of it is how one of them ends up dropping a
 * key the other keeps. The filter goes through untouched — it is checked by
 * `parseSegmentFilter` inside the engine call, which is what makes a bad one a
 * `USAGE` naming its path rather than a segment that matches nobody.
 */
export function segmentDefinitionFor(
  definition: z.infer<typeof SegmentDefinitionSchema>,
): SegmentDefinition {
  return {
    ...(definition.filter !== undefined
      ? { filter: definition.filter as unknown as NonNullable<SegmentDefinition['filter']> }
      : {}),
    ...(definition.query !== undefined ? { query: definition.query } : {}),
    ...(definition.source !== undefined ? { source: definition.source } : {}),
    ...(definition.company !== undefined ? { company: definition.company } : {}),
    ...(definition.seen_since !== undefined ? { activeSince: definition.seen_since } : {}),
    ...(definition.tags !== undefined ? { tags: definition.tags } : {}),
  };
}

/**
 * The other direction: a stored definition, in the spelling the tools take.
 *
 * The engine keeps `activeSince`, and the output schema is the input's strict
 * one, so a definition handed back as stored would fail output validation for
 * every segment saved with a cut-off, including the whole `list_segments` call.
 * `ocmgr segments create --seen-since` stores the flag as typed, so a bare date
 * is widened to the instant it names, as the filter reads it.
 */
export function segmentDefinitionView(
  definition: SegmentDefinition | null | undefined,
): z.infer<typeof SegmentDefinitionSchema> {
  const d = definition ?? {};
  let since = filterInstant(d.activeSince)?.text;
  let filter = d.filter;
  // The CLI and the filter language also admit expanded years; the flat
  // public seen_since field is a four-digit ISO datetime.
  if (since && /^[+-]/.test(since)) {
    const cutoff = { field: 'contact.last_seen', op: 'after', value: since } as const;
    filter = filter ? { all: [filter, cutoff] } : cutoff;
    since = undefined;
  }
  return {
    ...(filter !== undefined
      ? { filter: filter as z.infer<typeof SegmentDefinitionSchema>['filter'] }
      : {}),
    ...(d.query !== undefined ? { query: d.query } : {}),
    ...(d.source !== undefined ? { source: d.source } : {}),
    ...(d.company !== undefined ? { company: d.company } : {}),
    ...(since === undefined ? {} : { seen_since: since }),
    ...(d.tags !== undefined ? { tags: d.tags } : {}),
  };
}

export function reviewItemView(item: ReviewQueueItem) {
  return {
    id: item.id,
    createdAt: item.createdAt,
    rank: item.rank,
    status: item.status,
    score: item.score,
    priority: item.priority,
    tier: item.tier,
    ...(item.rule !== undefined ? { rule: item.rule } : {}),
    anchors: item.anchors,
    forcedReview: item.forcedReview,
    guards: item.guards,
    gate: item.gate,
    evidence: item.evidence,
    signals: item.signals.map((s) => ({
      signal: s.signal,
      ...(s.variant !== undefined ? { variant: s.variant } : {}),
      outcome: s.outcome,
      weight: s.weight,
      anchor: s.anchor,
      evidence: s.evidence,
    })),
    ...(item.judgment === undefined ? {} : { judgment: item.judgment }),
    a: card(item.a),
    b: card(item.b),
    actions: item.actions,
  };
}

export function card(c: ReviewQueueItem['a']) {
  return {
    identityId: c.identityId,
    label: c.label,
    source: c.source,
    ...(c.connectionName !== undefined ? { connectionName: c.connectionName } : {}),
    memberId: c.memberId,
    memberSize: c.memberSize,
    ...(c.name !== undefined ? { name: c.name } : {}),
    ...(c.handle !== undefined ? { handle: c.handle } : {}),
    emails: c.emails,
    ...(c.company !== undefined ? { company: c.company } : {}),
    ...(c.title !== undefined ? { title: c.title } : {}),
    ...(c.location !== undefined ? { location: c.location } : {}),
    /*
     * The one field on a review card that is a *link* rather than a value, and
     * it is here for the reason the whole addresses are: this is the screen
     * where somebody decides whether two accounts are one person, and two
     * faces often settle it where the perceptual-hash signal reports only its
     * own verdict. Masking does not touch it — a profile picture a source
     * publishes is not a way to contact anybody — and nothing on this side
     * fetches it. It is a string; whoever renders it makes that request from
     * wherever they are standing.
     */
    ...(c.avatarUrl !== undefined ? { avatarUrl: c.avatarUrl } : {}),
    activity90d: c.activity90d,
    ...(c.firstSeen !== undefined ? { firstSeen: c.firstSeen } : {}),
    ...(c.lastSeen !== undefined ? { lastSeen: c.lastSeen } : {}),
  };
}

/**
 * `search_members` input → the engine's options. Written once because
 * `export_members` applies the same filters, which is what makes "export what
 * is on screen" true rather than approximately true.
 */
export function memberListOptions(input: {
  query?: string | undefined;
  filters?:
    | {
        /*
         * `export_members` puts the free-text search *inside* the filter object
         * while `search_members` has it beside one, so both spellings are read
         * here. Reading only the top-level spelling would silently export every
         * member in the workspace for a search narrowed to one company.
         */
        query?: string | undefined;
        source?: string | undefined;
        connection?: string | undefined;
        company?: string | undefined;
        seen_since?: string | undefined;
        contributed_since?: string | undefined;
        team?: boolean | 'all' | undefined;
        tags?: string[] | undefined;
        organisation?: string | undefined;
        /* `export_members` carries these two inside its filter object, the way
         * a segment definition carries `filter` beside its legacy keys. */
        segment?: string | undefined;
        show_snoozed?: boolean | undefined;
        segment_status?: string | undefined;
        filter?: Record<string, unknown> | undefined;
        member_ids?: string[] | undefined;
        has_notes?: boolean | undefined;
      }
    | undefined;
  /* `search_members` carries them beside `filters`, at the top level. */
  segment?: string | undefined;
  show_snoozed?: boolean | undefined;
  segment_status?: string | undefined;
  filter?: Record<string, unknown> | undefined;
  sort?: string | undefined;
  include?: readonly string[] | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}) {
  const f = input.filters ?? {};
  const query = input.query ?? f.query;
  const segment = input.segment ?? f.segment;
  const showSnoozed = input.show_snoozed ?? f.show_snoozed;
  const segmentStatus = input.segment_status ?? f.segment_status;
  const tree = input.filter ?? f.filter;
  return {
    ...(segment !== undefined ? { segment } : {}),
    ...(tree !== undefined ? { filter: tree } : {}),
    ...(f.member_ids !== undefined ? { memberIds: f.member_ids } : {}),
    ...(f.has_notes === undefined ? {} : { hasNotes: f.has_notes }),
    ...(showSnoozed !== undefined ? { showSnoozed } : {}),
    ...(segmentStatus !== undefined ? { segmentStatus } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(f.source !== undefined
      ? {
          source: f.source as Parameters<typeof listMembers>[1] extends { source?: infer S }
            ? S
            : never,
        }
      : {}),
    ...(f.connection !== undefined ? { connection: f.connection } : {}),
    ...(f.company !== undefined ? { company: f.company } : {}),
    ...(f.seen_since !== undefined ? { seenSince: f.seen_since } : {}),
    ...(f.contributed_since !== undefined ? { contributedSince: f.contributed_since } : {}),
    ...(f.team === 'all' ? {} : { team: f.team ?? false }),
    ...(f.tags !== undefined ? { tags: f.tags } : {}),
    ...(f.organisation !== undefined ? { organisation: f.organisation } : {}),
    ...(input.sort !== undefined ? { sort: input.sort as 'last_seen' } : {}),
    ...(input.include !== undefined ? { include: input.include as 'tags'[] } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
  };
}

/** Shared `list_activity` filters for the page and its totals. */
export function activityFilters(
  filters:
    | {
        tone?: ShownToneLabel[] | undefined;
        segment?: string | undefined;
        actor_tags?: string[] | undefined;
        tags?: string[] | undefined;
        organisation?: string | undefined;
        needs_reply?: boolean | undefined;
        is_contribution?: boolean | undefined;
        first_contribution?: boolean | undefined;
        exclude_activity_tags?: string[] | undefined;
        title?: string | undefined;
      }
    | undefined,
) {
  return {
    ...(filters?.is_contribution === undefined ? {} : { isContribution: filters.is_contribution }),
    ...(filters?.first_contribution === undefined
      ? {}
      : { firstContribution: filters.first_contribution }),
    ...(filters?.exclude_activity_tags === undefined
      ? {}
      : { excludeActivityTags: filters.exclude_activity_tags }),
    ...(filters?.tone === undefined ? {} : { tone: filters.tone }),
    ...(filters?.segment === undefined ? {} : { segment: filters.segment }),
    ...(filters?.actor_tags === undefined ? {} : { actorTags: filters.actor_tags }),
    ...(filters?.tags === undefined ? {} : { tags: filters.tags }),
    ...(filters?.organisation !== undefined ? { organisation: filters.organisation } : {}),
    ...(filters?.needs_reply !== undefined ? { needsReply: filters.needs_reply } : {}),
    ...(filters?.title !== undefined ? { title: filters.title } : {}),
  };
}

/**
 * The cap every bulk member write takes over this surface (ADR 0036): 500 in
 * one call, refused with the count before anything is read. The engine's own
 * `tagMembers` checks the same number; `add_to_segment` and
 * `remove_from_segment` are also what a Common Room push reaches, which may
 * name more and is not a person with an action bar, so the cap is here.
 */
export function requireBulkCap(tool: string, ids: readonly string[]): void {
  if (ids.length > BULK_MEMBER_LIMIT) throw new BulkLimitError(ids.length, BULK_MEMBER_LIMIT, tool);
}

/** `list_organisations` input → the engine's options; shared with the export. */
export function organisationListOptions(input: {
  filter?: unknown;
  query?: string | undefined;
  filters?:
    | {
        min_members?: number | undefined;
        corporate_only?: boolean | undefined;
        tags?: string[] | undefined;
        team?: boolean | undefined;
      }
    | undefined;
  sort?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}) {
  const f = input.filters ?? {};
  return {
    ...(input.filter !== undefined ? { filter: input.filter } : {}),
    /*
     * Staff out by default (ADR 0036, decision 7), the way every headline
     * count in the product is. `true` is the materialised row — everybody —
     * which the engine spells as no team option at all.
     */
    ...(f.team === true ? {} : { team: false }),
    ...(input.query !== undefined ? { query: input.query } : {}),
    minMembers: f.min_members ?? 2,
    corporateOnly: f.corporate_only ?? true,
    ...(f.tags !== undefined ? { tags: f.tags } : {}),
    ...(input.sort !== undefined ? { sort: input.sort as 'members' } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
  };
}

/**
 * Routing writes need `admin`, not `write`.
 *
 * A routing rule makes ocmgr post into a customer's Slack, and a `member` role
 * — which holds `write` — is documented as not reaching the settings. Same shape as the pinned-merge and
 * workspace-settings rules: the tool decides what `admin` means so the three
 * surfaces cannot drift on it. Over stdio MCP `adminEnabled` is false, so an
 * agent reads rules and a person changes them; the terminal path is
 * `ocmgr routing rule create`, which already holds DATABASE_URL.
 */
/**
 * The queue is the *instance's*, not a workspace's.
 *
 * Every other read here is scoped to one community by RLS; queue depth is not
 * scoped to anything, because a job's payload names a workspace and the table
 * does not. So the ops read is `admin` — the scope that already means "you are
 * operating this installation" — rather than `read`, which means "you may see
 * this community". The workspace half would be fine at `read`; splitting the
 * call in two to say so would leave somebody diagnosing a stalled pipeline
 * holding half an answer.
 */
export function requireOpsAdmin(ctx: ToolContext, tool: string): void {
  if (ctx.adminEnabled) return;
  throw new ToolAccessError(
    'FORBIDDEN',
    `${tool} needs the admin scope: this capability belongs to the instance rather than to this workspace. Use a key or session with admin, or the corresponding CLI command at a terminal.`,
  );
}

/**
 * `evaluate_judgment` spends the instance provider allowance, and its
 * answer is the go/no-go for ever letting a model near the gate. That is an
 * owner's decision rather than an integration's, so it takes `admin` — and it
 * takes it here, in the tool, so the CLI, the route and MCP cannot drift apart
 * about who may run it.
 */
export function requireJudgmentAdmin(ctx: ToolContext, tool: string): void {
  if (ctx.adminEnabled) return;
  throw new ToolAccessError(
    'FORBIDDEN',
    `${tool} needs the admin scope: it spends the instance judgment-provider allowance, and reading the calibration table is the decision an owner makes before anything acts on a judgment.`,
  );
}

export const NO_JUDGMENT_RUNTIME =
  'This surface cannot reach a judgment provider: it holds no runtime for one. Run `ocmgr judgment eval` at a terminal, or use a binding that supplies it.';

/**
 * The portal is where destinations are *created*, which is the same kind of
 * decision a routing rule is: it decides what leaves this instance and where it
 * goes. So it takes `admin` rather than the `write` that would otherwise follow
 * from the tool's flag, and it takes it here so the three surfaces agree.
 */
export function requireDestinationsAdmin(ctx: ToolContext, tool: string): void {
  if (ctx.adminEnabled) return;
  if (tool === 'send_member_to_agent')
    throw new ToolAccessError(
      'FORBIDDEN',
      `${tool} needs the admin scope: it starts a run on somebody's agent, on their plan, about a community member. Use a key or session with admin, or \`ocmgr members send-agent\` at a terminal.`,
    );
  if (tool === 'send_organisation_to_agent')
    throw new ToolAccessError(
      'FORBIDDEN',
      `${tool} needs the admin scope: it starts a run on somebody's agent, on their plan, about an organisation in the community. Use a key or session with admin, or \`ocmgr organisations send-agent\` at a terminal.`,
    );
  throw new ToolAccessError(
    'FORBIDDEN',
    `${tool} needs the admin scope: the destination portal can change where this community's events are sent, and the URL it mints is a credential. Use a key or session with admin, or \`ocmgr events portal\` at a terminal.`,
  );
}

/**
 * Undoing several hundred merges at once needs `admin`, not `write`.
 *
 * A single undo is `write` because it is one decision about one pair that
 * somebody can look at and reverse. A bulk undo changes how many people this
 * community has, in one call, and the `member` role — which holds `write` — is
 * documented as not reaching decisions of that size. Same shape as the pinned
 * merge and the routing rules: the tool decides what `admin` means so the three
 * surfaces cannot drift on it.
 */
export function requireBulkAdmin(ctx: ToolContext, tool: string): void {
  if (ctx.adminEnabled) return;
  throw new ToolAccessError(
    'FORBIDDEN',
    `${tool} needs the admin scope: it undoes every merge a filter selects in one action, which changes how many people this community has. Use a key or session with admin, or \`ocmgr merge bulk-undo\` at a terminal. Nothing was written.`,
  );
}

/**
 * A sink writes into a system this instance does not own (ADR 0031).
 *
 * `admin`, not the `write` the tool's flag implies, and the same argument the
 * routing rules make one screen up: `write` belongs to the `member` role, and
 * "which records exist in the company CRM" is not a decision that role reaches.
 * It lives in the tool so the three surfaces cannot drift on what it means.
 */
export function requireSinkAdmin(ctx: ToolContext, tool: string): void {
  if (ctx.adminEnabled) return;
  /*
   * `ToolAccessError`, not a bare `Error`, as the migration controls above do
   * it. A bare one is classified as `internal` \u2014 a 500 telling the caller to
   * report a bug in ocmgr, and a line in the log saying something is unhandled
   * \u2014 when what happened is that their credential is not allowed to write into
   * somebody's CRM. The REST bindings also carry `scope: 'admin'`, so the
   * refusal is normally made at the door; this is what the other two surfaces
   * and any binding that forgets get.
   */
  throw new ToolAccessError(
    'FORBIDDEN',
    `${tool} needs the admin scope: a sink writes records into somebody\u2019s CRM or warehouse, which is state in a system Datum does not own. Use a key or session with admin, or \`ocmgr sink \u2026\` at a terminal. Nothing was written.`,
  );
}

/**
 * The honest refusal when a binding has no way to reach the pieces sandbox.
 *
 * `verify_sink` and `send_sink_test` both cross a network, so they are
 * capabilities on the context rather than `ctx.run` calls. A binding without
 * them must say so rather than answering as though the CRM agreed.
 */
export const NO_SINK_RUNTIME =
  'This surface cannot reach the pieces sandbox, so it cannot talk to the far side of a sink. Run `ocmgr sink verify` or `ocmgr sink test` at a terminal, or use an instance whose API process binds the sink runtime.';

/**
 * Who a sink is created by, in the three kinds `sinks.created_by_type` holds.
 *
 * `import` is the fourth `Actor` kind and is not one of them: an import creates
 * observations, never a sink. Narrowed here rather than widened there, so the
 * column keeps meaning "a person, a key, or the instance itself".
 */
export function sinkActor(actor: Actor): {
  type: 'user' | 'api' | 'system' | 'operator';
  id?: string;
} {
  const type = actor.type === 'import' || actor.type === 'scim' ? 'system' : actor.type;
  return { type, ...(actor.id !== undefined ? { id: actor.id } : {}) };
}

/** The tools' `segment_id` to the engine's `segmentId`. One place, two callers. */
export function sinkFilterFor(filter: {
  segment_id?: string | undefined;
  segmentId?: string | undefined;
  filter?: unknown;
}): {
  segmentId?: string;
  filter?: unknown;
} {
  const segmentId = filter.segment_id ?? filter.segmentId;
  return {
    ...(segmentId !== undefined ? { segmentId } : {}),
    ...(filter.filter !== undefined ? { filter: filter.filter } : {}),
  };
}

export function requireRoutingAdmin(ctx: ToolContext, tool: string): void {
  if (ctx.adminEnabled) return;
  throw new ToolAccessError(
    'FORBIDDEN',
    `${tool} needs the admin scope: a routing rule makes ocmgr post into Slack or Microsoft Teams, which is the one thing here that writes somewhere other people can see. Use a key or session with admin, or \`ocmgr routing rule …\` at a terminal. Nothing was written.`,
  );
}

/**
 * The cards already posted about these people may now be wrong.
 *
 * Called after a merge, an unmerge or a split — never before, and never inside
 * the transaction that made the change. A relabel is a courtesy: the card is
 * already correct about what happened and only stale about who, so nothing
 * here may fail the write that prompted it, and a context with no queue handle
 * (a `serve` on an instance that has never routed) simply has nowhere to send
 * it.
 */
export async function relabelCards(
  ctx: ToolContext,
  memberIds: (string | undefined)[],
): Promise<void> {
  if (ctx.relabel === undefined) return;
  const ids = [...new Set(memberIds.filter((id): id is string => typeof id === 'string'))];
  if (ids.length === 0) return;
  await ctx.relabel(ids);
}

/** Browser starts keep the account that requested them, including on the canonical instance host. */
export function bindBrowserConnectStep(
  ctx: ToolContext,
  step: { human_url: string; what_to_say: string },
) {
  if (ctx.surface !== 'web' || ctx.actor.type !== 'user' || !ctx.actor.id) return step;
  const url = new URL(step.human_url);
  url.searchParams.set('expected_workspace', ctx.workspaceId);
  url.searchParams.set('expected_user', ctx.actor.id);
  return { ...step, human_url: url.href };
}

/** Tools about people need somebody signed in, which a local server never has. */
export function signInUnavailable(ctx: ToolContext): RequestRefusedError {
  return new RequestRefusedError(
    'CONFIG',
    ctx.hosted || ctx.surface !== 'mcp'
      ? 'Workspace sign-in is unavailable on this instance.'
      : 'A local MCP server has no signed-in person. Use the hosted MCP address, or Settings in the browser.',
  );
}

export function requireConnectionAdmin(ctx: ToolContext): void {
  if (!ctx.adminEnabled)
    throw new ToolAccessError(
      'FORBIDDEN',
      'This connection operation needs the admin scope. Ask a workspace owner, or use the CLI at a terminal.',
    );
}

export async function routingChecker(ctx: ToolContext, connectionId?: string) {
  const row =
    connectionId === undefined
      ? undefined
      : await ctx.run((tx) => connectionForRouting(tx, connectionId));
  const stored =
    row === undefined
      ? undefined
      : await resolveConnectionCredentials(ctx.run, row, connectorForConnection);
  return async (current: { id: string; kind: string; config: Record<string, unknown> }) => {
    if (
      !row ||
      !stored ||
      current.id !== row.id ||
      JSON.stringify(current.config) !== JSON.stringify(row.config)
    )
      throw new RequestRefusedError(
        'CONFLICT',
        'The routing destination changed. Retry the operation.',
      );
    return checkRoutingDestination(current, ctx.credentialEnv ?? {}, stored);
  };
}

export function requireKeyAdmin(ctx: ToolContext): void {
  if (!ctx.adminEnabled && ctx.apiKeyIssuer === undefined)
    throw new ToolAccessError(
      'FORBIDDEN',
      'API-key administration needs admin scope or local stdio with OCMGR_MCP_WRITE=1.',
    );
}

export const setupRuntime = (ctx: ToolContext) => ({
  ...(ctx.importRoot === undefined ? {} : { importRoot: ctx.importRoot }),
  connectorFor: connectorForConnection,
  credentialsFor: (
    connector: Parameters<typeof credentialsFor>[0],
    stored: Record<string, string>,
  ) => credentialsFor(connector, ctx.credentialEnv ?? {}, stored),
  publicUrl: ctx.publicUrl ?? 'http://localhost:3000',
});

const ACCESS_CODES = ['FORBIDDEN', 'CONFIG', 'CONFLICT', 'NOT_FOUND', 'USAGE'] as const;
/**
 * A refusal from the sign-in service (SSO, SCIM, trusted issuers, gateway
 * clients), as one every surface can render. Its CONFIG means the workspace's
 * own setup is not right yet, such as a TXT record not found, so the caller
 * can fix it: CONFIG here is only for what the instance operator must set.
 */
export function accessRefusal(error: unknown): unknown {
  if (!(error instanceof Error) || !('code' in error)) return error;
  if (error.code === 'CONNECTOR') return new AccessServiceUnavailableError(error.message);
  const code = ACCESS_CODES.find((known) => known === error.code);
  if (code === undefined) return error;
  return new RequestRefusedError(
    code === 'CONFIG' ? 'USAGE' : code,
    error.message,
    'hint' in error && typeof error.hint === 'string' ? error.hint : undefined,
  );
}

export function requireMigrationAdmin(ctx: ToolContext) {
  if (!ctx.adminEnabled)
    throw new ToolAccessError('FORBIDDEN', 'Migration controls require admin authorization.');
}

export function migrationOperator(ctx: ToolContext) {
  if (!ctx.migration)
    throw new RequestRefusedError('CONFIG', 'Migration runtime is not configured.');
  return ctx.migration;
}
