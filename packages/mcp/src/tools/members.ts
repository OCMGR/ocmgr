import {
  ActivitySummaryInput,
  ActivitySummaryOutput,
  AddNoteInput,
  activitySummary,
  activityToCsv,
  activityTotals,
  addIdentityFragment,
  addNoteWithMentions,
  auditEmailReveal,
  DeleteNoteInput,
  DeleteNoteOutput,
  deleteNote,
  EnrichBatchInput,
  EnrichInput,
  EnrichmentRequestResult,
  EnrichResult,
  exportActivityPages,
  exportMemberPages,
  getMemberWithTaggers,
  ListCrmAssertionsInput,
  ListCrmAssertionsOutput,
  ListNotesInput,
  ListNotesOutput,
  listActivity,
  listBusyThreads,
  listCrmAssertions,
  listMemberReviewItems,
  listMembers,
  listNotes,
  type MemberView,
  membersToCsv,
  mutateNote,
  NoteOutput,
  RequestRefusedError,
  renderExport,
  requestEnrichment,
  UpdateNoteInput,
  UpdateNoteOutput,
  updateNoteWithMentions,
} from '@ocmgr/engine';
import { z } from 'zod';
import { ToolAccessError, type ToolContext } from '../context.js';
import {
  AddIdentityFragmentInput,
  AddIdentityFragmentOutput,
  ExportActivityInput,
  ExportActivityOutput,
  ExportMembersInput,
  ExportMembersOutput,
  GetMemberInput,
  GetMemberOutput,
  ListActivityInput,
  ListActivityOutput,
  ListBusyThreadsInput,
  ListBusyThreadsOutput,
  ListMemberReviewInput,
  ListMemberReviewOutput,
  refuseBlankFilters,
  SearchMembersInput,
  SearchMembersOutput,
} from '../schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import {
  activityFilters,
  collectToolExport,
  DEFAULT_INLINE_EXPORT_BYTES,
  defineTool,
  linkSettingsOf,
  memberListOptions,
  READ,
  WRITE,
} from './shared.js';

export const list_crm_assertions = defineTool({
  name: 'list_crm_assertions',
  privacy: TOOL_PRIVACY.list_crm_assertions,
  title: 'Read CRM source assertions',
  description:
    'Read latest HubSpot contact and company facts with provenance. Filter by member to include associated companies. Source properties require includeData and mask addresses by default; unmask=emails requires write scope. Source facts do not override human corrections or derived organization counts.',
  input: ListCrmAssertionsInput,
  output: ListCrmAssertionsOutput,
  annotations: READ('Read CRM assertions'),
  write: false,
  cli: 'ocmgr crm list',
  route: 'GET /v1/crm',
  handler: (ctx, input) => {
    if (input.unmask === 'emails' && !ctx.writeEnabled)
      throw new ToolAccessError('FORBIDDEN', 'unmask=emails needs the write scope');
    return ctx.run((tx) => listCrmAssertions(tx, input));
  },
});

export const add_note = defineTool({
  name: 'add_note',
  privacy: TOOL_PRIVACY.add_note,
  title: 'Add a note',
  description:
    'Append a note to a member, a segment or an organisation (`targetType`: member, segment or organisation; `targetId` is its id). Supply a stable requestId unless event_id or idempotency_key supplies retry safety. With mentions omitted, @name and @email resolve to workspace users as on edits; list_workspace_users supplies explicit mention IDs. Notes never affect identity matching. Pass the event’s data.event_id as event_id for actions responding to an event; Datum derives the retry key. Add idempotency_key only to separate workflows for the same event/tool. With event_id or idempotency_key, completed retries return the first result even if text changes, with replayed: true (and input_differed: true when it differed). With requestId alone, an identical retry returns the same note without a replayed flag; changed content or target returns CONFLICT.',
  input: AddNoteInput,
  output: NoteOutput,
  annotations: { ...WRITE('Add a note', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr notes add',
  route: 'POST /v1/notes',
  handler: (ctx, input) => addNoteWithMentions(ctx.run, input, ctx.actor, ctx.noteMentions),
});

export const list_notes = defineTool({
  name: 'list_notes',
  privacy: TOOL_PRIVACY.list_notes,
  title: 'Read notes',
  description:
    'Read the notes on one member, segment or organisation, newest first. Contains user-authored text.',
  input: ListNotesInput,
  output: ListNotesOutput,
  annotations: READ('Read notes'),
  write: false,
  cli: 'ocmgr notes list',
  route: 'GET /v1/notes',
  handler: (ctx, input) => ctx.run((tx) => listNotes(tx, input)),
});

export const enrich_member = defineTool({
  name: 'enrich_member',
  privacy: TOOL_PRIVACY.enrich_member,
  title: 'Enrich a member',
  description:
    'Request a BYO provider lookup. Requires a strong key and an owner-set monthly cap. Manual requests bypass activity eligibility, never the cap. A running worker processes the durable request; use get_enrichment_usage for provider configuration. Returns not_configured when no provider has credentials, no_cap when all configured caps are zero or exhausted, and ineligible when the member has no strong lookup key; these outcomes queue nothing.',
  input: EnrichInput,
  output: EnrichResult.extend({
    dryRun: z.boolean().optional(),
    projected: EnrichmentRequestResult.shape.projected.optional(),
  }),
  annotations: { ...WRITE('Enrich a member', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr enrich',
  route: 'POST /v1/members/{id}/enrich',
  handler: async (ctx, input) => {
    const result = await requestEnrichment(ctx.run, input);
    const member = result.results[0];
    if (!member) throw new Error('Enrichment request returned no member');
    return { ...member, dryRun: result.dryRun, projected: result.projected };
  },
});

export const enrich_members = defineTool({
  name: 'enrich_members',
  privacy: TOOL_PRIVACY.enrich_members,
  title: 'Enrich a bounded batch',
  description:
    'Queue at most limit eligible members using the same oldest-first selection as enrich --all --limit. dryRun reports possible provider calls and queue outcomes without writing or contacting providers.',
  input: EnrichBatchInput,
  output: EnrichmentRequestResult,
  annotations: { ...WRITE('Enrich a bounded batch', false), openWorldHint: true },
  write: true,
  cli: 'ocmgr enrich',
  route: 'POST /v1/enrichment/batch',
  handler: (ctx, input) => requestEnrichment(ctx.run, input),
});

export const search_members = defineTool({
  name: 'search_members',
  privacy: TOOL_PRIVACY.search_members,
  title: 'Search members',
  description:
    'Search names/handles by substring, companies by whole words, and email by whole trimmed address, ignoring case. Use contact.email_domain for domains. Pseudonymous agents cannot use text search, contact.name/contact.handle/contact.search conditions or name sorting. Returns names, handles, sources, first/last seen and account/link counts; no emails or profile URLs (request through get_member). seen_since includes profile observations and activity, including reactions/joins, but excludes presence; use contact.last_visited or list_presence for visits. contributed_since requires initiated activity, excluding reactions/joins. Defaults to newest last_seen; paginate with nextCursor. total is exact up to 10,000, then capped with totalCapped:true. Unfiltered capped views may include hourly estimatedTotal and estimatedAt; never use total to stop pagination.',
  input: SearchMembersInput,
  output: SearchMembersOutput,
  annotations: READ('Search members'),
  write: false,
  cli: 'ocmgr members search',
  route: 'GET /v1/members',
  handler: (ctx, input) => ctx.run((tx) => listMembers(tx, memberListOptions(input))),
});

/** Names the workspace users who added a member's tags. `taggers` is in the order of `tagAssignments`. */
async function withTaggerNames(
  ctx: ToolContext,
  member: MemberView,
  taggers: readonly (string | null)[],
): Promise<MemberView> {
  const ids = [...new Set(taggers.filter((id) => id !== null))];
  if (ids.length === 0) return member;
  // Names come from the sign-in database. The member is already read, and an
  // address reveal already audited, so a failure there costs the names only.
  let names: Map<string, string> | undefined;
  try {
    names = await ctx.auditActorNames?.(ids);
  } catch {
    return member;
  }
  if (!names?.size) return member;
  return {
    ...member,
    tagAssignments: member.tagAssignments.map((assignment, index) => {
      const name = names.get(taggers[index] ?? '')?.trim();
      // Somebody who signed up with their address as their name stays unnamed.
      return name && assignment.addedBy && !name.includes('@')
        ? { ...assignment, addedBy: { ...assignment.addedBy, name } }
        : assignment;
    }),
  };
}

export const get_member = defineTool({
  name: 'get_member',
  privacy: TOOL_PRIVACY.get_member,
  title: 'Get a member',
  description:
    'Follow an account through merges/splits; requestedMemberId keeps the supplied ID. Defaults: name, handle, sources, accounts, dates, counts. fields:["provenance"] includes linked handles. fields:["emails_masked"] (alias masked_emails) masks addresses. Whole addresses require fields:["emails"] and write scope. Reveals are audited once per actor/member/surface per 15 minutes.',
  input: GetMemberInput,
  output: GetMemberOutput,
  annotations: READ('Get a member'),
  write: false,
  cli: 'ocmgr members show',
  route: 'GET /v1/members/{id}',
  handler: (ctx, input) => {
    if (input.fields?.includes('emails') && !ctx.writeEnabled)
      throw new ToolAccessError('FORBIDDEN', 'fields=emails needs the write scope');
    return ctx
      .run(async (tx) => {
        const read = await getMemberWithTaggers(tx, input.id, {
          ...(input.fields !== undefined ? { fields: input.fields } : {}),
          links: linkSettingsOf(ctx),
        });
        if (input.fields?.includes('emails'))
          await auditEmailReveal(tx, [read.member.memberId], ctx.actor, ctx.surface ?? 'mcp');
        return read;
      })
      .then(({ member, taggers }) => withTaggerNames(ctx, member, taggers));
  },
});

export const list_member_review = defineTool({
  name: 'list_member_review',
  privacy: TOOL_PRIVACY.list_member_review,
  title: 'Review items for one member',
  description:
    'The matcher’s open proposals with one foot in this person: "there is a Discourse account that is 87% likely to be them". It is what the "+1 to review" chip on the members table counts and what the pending row on a member’s accounts card shows. Each item carries the id you pass to resolve_review_item, so this is how an agent goes from "who has unresolved accounts" to deciding them.',
  input: ListMemberReviewInput,
  output: ListMemberReviewOutput,
  annotations: READ('Review items for one member'),
  write: false,
  cli: 'ocmgr members review',
  route: 'GET /v1/members/{id}/review',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      listMemberReviewItems(tx, input.member_id, {
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
    ),
});

export const list_busy_threads = defineTool({
  name: 'list_busy_threads',
  privacy: TOOL_PRIVACY.list_busy_threads,
  title: 'Busiest threads',
  description:
    'Threads ranked by observed replies, then distinct participants. Replies are contributions after the earliest stored contribution in each connection/thread; passive events never count as replies, and event registrations and attendance are not part of a thread. Set initiated_by_member=false to include passive participants and threads. Staff are excluded by default. No message text is read or returned. The activity filters narrow the contributions counted; incomplete source history can undercount replies.',
  input: ListBusyThreadsInput,
  output: ListBusyThreadsOutput,
  annotations: READ('Busiest threads'),
  write: false,
  cli: 'ocmgr activity threads',
  route: 'GET /v1/activity/threads',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      listBusyThreads(tx, {
        ...(input.member_id === undefined ? {} : { memberId: input.member_id }),
        ...(input.since === undefined ? {} : { since: input.since }),
        ...(input.until === undefined ? {} : { until: input.until }),
        ...(input.filters?.source === undefined ? {} : { source: input.filters.source }),
        ...(input.filters?.type === undefined ? {} : { type: input.filters.type }),
        ...(input.filters?.team === undefined ? {} : { team: input.filters.team }),
        ...(input.filters?.initiated_by_member === undefined
          ? {}
          : { initiatedByMember: input.filters.initiated_by_member }),
        ...activityFilters(input.filters),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      }),
    ),
});

export const get_activity_summary = defineTool({
  name: 'get_activity_summary',
  privacy: TOOL_PRIVACY.get_activity_summary,
  title: 'Summarise member activity',
  description:
    'Complete per-source counts and weekly or UTC daily buckets for one member, without fetching event pages or message text. Merged ids are followed and erased activity is excluded. Includes staff and all event types by default. Use is_contribution to filter events.',
  input: ActivitySummaryInput,
  output: ActivitySummaryOutput,
  annotations: READ('Summarise member activity'),
  write: false,
  cli: 'ocmgr activity summary',
  route: 'GET /v1/activity/summary',
  handler: (ctx, input) => ctx.run((tx) => activitySummary(tx, input)),
});

export const list_activity = defineTool({
  name: 'list_activity',
  privacy: TOOL_PRIVACY.list_activity,
  title: 'List activity',
  description:
    'What people have been doing: one member’s activity or the whole workspace’s, newest or oldest first. Filter first contributions or exclude handled threads; request daily for local calendar counts. Include routing_draft for create_routing_rule inputs with correctly translated activity versus actor tags and a list of conditions that cannot be carried over. Each event says who (which account), where (source and a reference such as a channel, repo or URL), what kind of event, and when. Message and post text is never returned, so this answers "who is active, where" and not "what did they say". While OCMGR_LINKS=on, a conversion credited to a tracked link carries attribution; link clicks are never activity.',
  input: ListActivityInput,
  output: ListActivityOutput,
  annotations: READ('List activity'),
  write: false,
  cli: 'ocmgr activity',
  route: 'GET /v1/activity',
  handler: (ctx, input) =>
    ctx.run(async (tx) => {
      const page = await listActivity(tx, {
        ...(input.sort === undefined ? {} : { sort: input.sort }),
        ...(input.tz === undefined ? {} : { tz: input.tz }),
        ...(input.days === undefined ? {} : { days: input.days }),
        ...(input.member_id !== undefined ? { memberId: input.member_id } : {}),
        ...(input.filters?.source !== undefined ? { source: input.filters.source } : {}),
        ...(input.filters?.type !== undefined ? { type: input.filters.type } : {}),
        ...(input.filters?.team !== undefined ? { team: input.filters.team } : {}),
        ...(input.filters?.initiated_by_member !== undefined
          ? { initiatedByMember: input.filters.initiated_by_member }
          : {}),
        ...activityFilters(input.filters),
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.until !== undefined ? { until: input.until } : {}),
        ...(input.include !== undefined
          ? { include: input.include.filter((i) => i !== 'totals') }
          : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        links: linkSettingsOf(ctx),
      });
      if (input.include?.includes('totals') !== true) return page;
      // The header counts what the feed shows: the same filters, not the workspace.
      const totals = await activityTotals(tx, {
        ...(input.member_id !== undefined ? { memberId: input.member_id } : {}),
        ...(input.filters?.source !== undefined ? { source: input.filters.source } : {}),
        ...(input.filters?.type !== undefined ? { type: input.filters.type } : {}),
        ...(input.filters?.team !== undefined ? { team: input.filters.team } : {}),
        ...(input.filters?.initiated_by_member !== undefined
          ? { initiatedByMember: input.filters.initiated_by_member }
          : {}),
        ...activityFilters(input.filters),
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.until !== undefined ? { until: input.until } : {}),
      });
      return { ...page, ...totals };
    }),
});

export const add_identity_fragment = defineTool({
  name: 'add_identity_fragment',
  privacy: TOOL_PRIVACY.add_identity_fragment,
  title: 'Add a fact about a member',
  description:
    'Record one fact about a member that no connector supplies — a job title heard on a call, an address an enrichment provider returned. It is stored as an observation on a dedicated identity for that source and pinned to the member, so the provenance survives every later merge or split and the fact never becomes indistinguishable from the community’s own data. The source must be "manual", "enrichment:<provider>" or "api:<client>": a fragment may not claim to have come from Slack or GitHub. Repeating the same fragment writes nothing new. Set verified only when the source actually proved the value — a verified email can merge two people on its own.',
  input: AddIdentityFragmentInput,
  output: AddIdentityFragmentOutput,
  annotations: WRITE('Add a fact about a member', true),
  write: true,
  cli: 'ocmgr members add-fragment',
  route: 'POST /v1/members/{id}/fragments',
  handler: (ctx, input) => {
    // `min(1)` lets "  " through, and ingest drops a value that trims to
    // nothing — after the fragment's identity is made and pinned to the
    // member, which then carries an empty account with no facts on it.
    if (input.fragment.value.trim() === '')
      throw new RequestRefusedError('USAGE', 'a fragment needs a value');
    return ctx.run((tx) =>
      addIdentityFragment(tx, {
        memberId: input.member_id,
        source: input.fragment.source,
        field: input.fragment.field,
        value: input.fragment.value,
        ...(input.fragment.verified !== undefined ? { verified: input.fragment.verified } : {}),
        ...(input.fragment.observed_at !== undefined
          ? { observedAt: input.fragment.observed_at }
          : {}),
        actor: ctx.actor,
      }),
    );
  },
});

export const export_activity = defineTool({
  name: 'export_activity',
  privacy: TOOL_PRIVACY.export_activity,
  title: 'Export activity',
  description:
    'Export all activity matching the list_activity filters as CSV or JSON. Names and metadata only, never message text. Requires admin. Small exports are inline. REST attachments stream the whole export, and the CLI writes it to a file. Local MCP has no admin access, so it refuses this tool. Hosted MCP refuses an oversized envelope.',
  input: ExportActivityInput.superRefine(refuseBlankFilters),
  output: ExportActivityOutput,
  annotations: READ('Export activity'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr activity export',
  route: 'GET /v1/export/activity',
  handler: async (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError(
        'FORBIDDEN',
        'export_activity needs the admin scope because it exports names.',
      );
    const pages = exportActivityPages(ctx.run, {
      ...(input.member_id === undefined ? {} : { memberId: input.member_id }),
      ...(input.since === undefined ? {} : { since: input.since }),
      ...(input.until === undefined ? {} : { until: input.until }),
      ...(input.filters?.source === undefined ? {} : { source: input.filters.source }),
      ...(input.filters?.type === undefined ? {} : { type: input.filters.type }),
      ...(input.filters?.team === undefined ? {} : { team: input.filters.team }),
      ...(input.filters?.initiated_by_member === undefined
        ? {}
        : { initiatedByMember: input.filters.initiated_by_member }),
      ...activityFilters(input.filters),
    });
    const format = input.format ?? 'csv';
    // Committed pages keep the database transaction bounded. Local callers and
    // explicit REST downloads may spill; remote envelopes stop at the inline cap.
    const { rows, ...result } = await collectToolExport(
      ctx,
      renderExport(pages, {
        format,
        workspaceId: ctx.workspaceId,
        subject: 'activity',
        key: 'events',
        csv: activityToCsv,
      }),
      {
        format,
        subject: 'activity',
        inlineBytes: ctx.inlineExportBytes ?? DEFAULT_INLINE_EXPORT_BYTES,
        ...(ctx.exportDir === undefined ? {} : { dir: ctx.exportDir }),
      },
    );
    return { format, events: rows, ...result };
  },
});

export const export_members = defineTool({
  name: 'export_members',
  privacy: TOOL_PRIVACY.export_members,
  title: 'Export members',
  description:
    'Export the members matching a filter as CSV (one row per member, for a spreadsheet) or JSON (the full golden records with their identities). Small exports come back inline. REST attachments stream the whole export; local MCP may return a private server path. Hosted MCP refuses an oversized envelope, so narrow its filters or use the authenticated REST download. Requires write scope and records one count-only member.emails_revealed audit per non-empty export. The export contains personal data — names, handles and email addresses — so filter it to what is actually needed.',
  input: ExportMembersInput.superRefine(refuseBlankFilters),
  output: ExportMembersOutput,
  annotations: WRITE('Export members', false),
  write: true,
  cli: 'ocmgr export',
  route: 'GET /v1/export',
  handler: async (ctx, input) => {
    if (!ctx.writeEnabled)
      throw new ToolAccessError('FORBIDDEN', 'Exporting member emails needs the write scope');
    const format = input.format ?? 'csv';
    async function* auditedChunks() {
      let memberCount = 0;
      for await (const chunk of renderExport(
        exportMemberPages(ctx.run, memberListOptions({ filters: input.filter ?? {} })),
        { format, workspaceId: ctx.workspaceId, subject: 'members', csv: membersToCsv },
      )) {
        memberCount += chunk.rows;
        yield chunk;
      }
      // Complete the receipt before returning content or a file path. Keeping
      // this inside collection also removes a spilled file if auditing fails.
      await ctx.run((tx) => auditEmailReveal(tx, { memberCount }, ctx.actor, ctx.surface ?? 'mcp'));
    }
    const { rows, ...result } = await collectToolExport(ctx, auditedChunks(), {
      format,
      subject: 'members',
      inlineBytes: ctx.inlineExportBytes ?? DEFAULT_INLINE_EXPORT_BYTES,
      ...(ctx.exportDir === undefined ? {} : { dir: ctx.exportDir }),
    });
    return { format, members: rows, ...result };
  },
});

export const update_note = defineTool({
  name: 'update_note',
  privacy: TOOL_PRIVACY.update_note,
  title: 'Edit your note',
  description:
    'Edit a note as its original author, retaining a revision. An API key can edit only notes it wrote. Only newly mentioned teammates are notified.',
  input: UpdateNoteInput,
  output: UpdateNoteOutput,
  annotations: { ...WRITE('Edit your note', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr notes update',
  route: 'PATCH /v1/notes/{note_id}',
  handler: (ctx, input) => updateNoteWithMentions(ctx.run, input, ctx.actor, ctx.noteMentions),
});
export const delete_note = defineTool({
  name: 'delete_note',
  privacy: TOOL_PRIVACY.delete_note,
  title: 'Delete your note',
  description:
    'Soft-delete a note as its original author. An API key can delete only notes it wrote. The row and revisions remain for audit and erasure.',
  input: DeleteNoteInput,
  output: DeleteNoteOutput,
  annotations: WRITE('Delete your note', true),
  write: true,
  cli: 'ocmgr notes delete',
  route: 'DELETE /v1/notes/{note_id}',
  handler: (ctx, input) =>
    mutateNote(ctx.run, input.dry_run, (tx) => deleteNote(tx, input, ctx.actor)),
});
