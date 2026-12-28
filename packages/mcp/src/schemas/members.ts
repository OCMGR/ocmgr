import { ActivityWhere, FirstCameVia, LinkVia, ReportedSource } from '@ocmgr/core';
import {
  ACTIVITY_RANGE_ERROR,
  ActivityReadControls,
  ActivityRoutingDraft,
  activityRangeValid,
  EnrichmentObservation,
  MemberFieldGroupSchema,
  ShownToneLabel,
  TagAssignment,
} from '@ocmgr/engine';
import { z } from 'zod';

import {
  ACTIVITY_INCLUDES,
  ActivityView,
  cursor,
  IdentityView,
  limit,
  MEMBER_INCLUDES,
  MEMBER_SORTS,
  MemberSummary,
  memberId,
  OBSERVATION_FIELDS,
  SegmentFilterSchema,
  sourceKind,
} from './shared.js';

// ---------------------------------------------------------------------------
// search_members
// ---------------------------------------------------------------------------

export const SearchMembersInput = z.strictObject({
  query: z
    .string()
    .optional()
    .describe(
      'Match name, handle, company or email by whole or partial words. Omit to list all filter matches.',
    ),
  filters: z
    .strictObject({
      has_notes: z.boolean().optional(),
      source: sourceKind
        .optional()
        .describe('Only members with at least one identity on this source.'),
      connection: z.uuid().optional().describe('The same, for one connection id.'),
      company: z
        .string()
        .optional()
        .describe(
          'Only members whose golden record names this company (substring, case-insensitive).',
        ),
      contributed_since: z.iso
        .datetime()
        .optional()
        .describe(
          'An activity initiated since this instant; excludes reactions, joins, presence and profile updates.',
        ),
      seen_since: z.iso
        .datetime()
        .optional()
        .describe(
          'Latest identity last_seen at or after this instant: profile observation and activity timestamps (including reactions/joins); excludes presence. Use contact.last_visited or list_presence for visits.',
        ),
      team: z
        .union([z.boolean(), z.literal('all')])
        .optional()
        .describe(
          'Omit or false: the community (staff and all-bot members left out). true: staff only (CLI --only-team). "all": everyone, staff included (CLI --team; the web app’s ?team=true).',
        ),
      tags: z
        .array(z.string())
        .optional()
        .describe('Only members carrying at least one of these tags, by name or id.'),
      organisation: z
        .string()
        .optional()
        .describe('Only members in this organisation, by key ("domain:acme.io") or id.'),
    })
    .optional()
    .describe('Narrow the search. Every filter is optional and they combine with AND.'),
  segment: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Segment ID or name. Selects its current materialised filter matches plus manual adds, matching memberCount. ANDs with other filters.',
    ),
  filter: SegmentFilterSchema.optional().describe(
    'Segment filter tree, shared with preview_segment/create_segment; results match preview counts. Use list_segment_fields for vocabulary. Invalid trees return USAGE with the path, e.g. all[1].op. ANDs with query, filters and segment.',
  ),
  show_snoozed: z
    .boolean()
    .optional()
    .describe(
      'With segment, include members whose snoozed_until is in the future. False by default.',
    ),
  segment_status: z
    .string()
    .min(1)
    .optional()
    .describe(
      'With segment, select members having this status key in that segment. Without segment, returns USAGE.',
    ),
  sort: z
    .enum(MEMBER_SORTS)
    .optional()
    .describe(
      'last_seen (default): newest seen first; impact: 90-day contribution weights, no score returned; most_active: 12-week activity (unfiltered order refreshes hourly; displayed counts and histograms are live); name: alphabetical; first_seen: newest earliest-account timestamp first.',
    ),
  include: z
    .array(z.enum(MEMBER_INCLUDES))
    .optional()
    .describe(
      'Optional columns: activity (12-week histogram/total), accounts (one per source account), organisation, tags, segments (current membership), review (open account proposals), title (personal job title), status (requires segment), custom (asserted custom-field values by key). Computed together; request only what you need.',
    ),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const MemberRow = MemberSummary.extend({
  title: z
    .string()
    .optional()
    .describe('Only with include:["title"]. The golden record’s job title — personal data.'),
  organisation: z
    .object({
      id: z.string().describe('The organisation id.'),
      key: z.string().describe('`domain:acme.io` or `github:acme`.'),
      name: z.string().describe('What a person reads.'),
    })
    .optional()
    .describe(
      'Only with include:["organisation"]. Derived from a corporate email domain or a GitHub org, never stated by a source.',
    ),
  accounts: z
    .array(
      z.object({
        identityId: z.string().describe('The identity id, for split and explain.'),
        source: sourceKind.describe('Which source the account is on.'),
        externalId: z
          .string()
          .describe('The account id at the source, with any email address in it masked.'),
        connectionName: z.string().optional(),
      }),
    )
    .optional()
    .describe('Only with include:["accounts"]. One entry per source account on the member.'),
  tags: z.array(z.string()).optional().describe('Only with include:["tags"].'),
  segments: z
    .array(z.string())
    .optional()
    .describe(
      'Only with include:["segments"]. The segments this member is in now — filter membership as well as explicit adds.',
    ),
  activity12w: z
    .array(z.int())
    .optional()
    .describe(
      'Only with include:["activity"]. Exactly twelve weekly event counts, oldest first, including zeroes.',
    ),
  activityCount: z
    .int()
    .optional()
    .describe('Only with include:["activity"]. The sum of those twelve weeks.'),
  pendingReview: z
    .int()
    .optional()
    .describe(
      'Only with include:["review"]. Open review items proposing to attach another account to this person.',
    ),
  team: z
    .boolean()
    .optional()
    .describe('True when a team domain or the "team" tag says this is one of the workspace’s own.'),
  snoozedUntil: z.iso
    .datetime()
    .optional()
    .describe('Only with segment and include status. Hidden until this instant by default.'),
  segmentStatusSetByType: z
    .string()
    .optional()
    .describe('system means automatic; user, operator and api hold a manual status.'),
  segmentStatus: z
    .string()
    .optional()
    .describe('Only with `segment` and include:["status"]. Their status in that segment.'),
  customFields: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Only with include:["custom"]. Custom-field values, by field key — values a caller asserted about this person.',
    ),
});

export const SearchMembersOutput = z.object({
  members: z
    .array(MemberRow)
    .describe(
      'Matching members, most recently seen first unless `sort` said otherwise. Compact by design: no emails or URLs, and `title` only when asked for.',
    ),
  total: z.int().describe('Exact up to 10,000; above that it is 10,000 and totalCapped is true.'),
  totalCapped: z.boolean().describe('Whether more members match than total reports.'),
  estimatedTotal: z
    .int()
    .optional()
    .describe('Hourly as-of size, only for capped unfiltered All, Community or Team views.'),
  estimatedAt: z.iso
    .datetime()
    .optional()
    .describe('When the hourly size was computed; erasures are reflected at the next refresh.'),
  limit: z.int().describe('The page size that was applied.'),
  sort: z.enum(MEMBER_SORTS).describe('The ordering that was applied.'),
  nextCursor: z
    .string()
    .optional()
    .describe('Present only when more members match; pass it back as `cursor` for the next page.'),
});

// ---------------------------------------------------------------------------
// get_member
// ---------------------------------------------------------------------------

export const MEMBER_FIELD_GROUPS = MemberFieldGroupSchema.options;

export const GetMemberInput = z.strictObject({
  id: memberId,
  fields: z
    .array(MemberFieldGroupSchema)
    .optional()
    .describe(
      'Optional groups: emails (whole addresses; write scope; audited), emails_masked (always masked in emailsMasked), masked_emails (legacy masked addresses in emails), urls (profile links/cross-references), profile (golden record), custom (workspace custom values), provenance (source and selection reason per profile row), gamification (current source-account points and level snapshots), quizResults (latest observed source-account quiz outcomes, capped at 100 with hasMore). Request personal data only when needed.',
    ),
});

export const GetMemberOutput = MemberSummary.extend({
  firstCameVia: FirstCameVia.optional().describe(
    'Their oldest registration, join, form or sign-up with a known source: the tracked link credited, or what the source reported. Only while OCMGR_LINKS=on.',
  ),
  erasedAt: z
    .string()
    .optional()
    .describe('When personal data was erased (ISO 8601); else absent.'),
  requestedMemberId: z
    .string()
    .optional()
    .describe(
      'Original requested ID after a merge; memberId identifies the survivor holding the accounts.',
    ),
  identities: z.array(IdentityView).describe('The source accounts joined into this member.'),
  activityCount: z.int().describe('Activity events recorded across all of the member’s accounts.'),
  contributionCount: z
    .int()
    .describe(
      'Activity excluding badges, membership and account lifecycle events. Reactions count.',
    ),
  emails: z
    .array(z.string())
    .optional()
    .describe(
      'Whole addresses require fields:["emails"] and write scope; fields:["masked_emails"] returns masked addresses.',
    ),
  emailsMasked: z
    .array(z.string())
    .optional()
    .describe('Only with fields:["emails_masked"]. Always masked (j***@domain), never a reveal.'),
  urls: z
    .array(z.string())
    .optional()
    .describe('Only with fields:["urls"]. Profile URLs and cross-references.'),
  profile: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .optional()
    .describe(
      'Only with fields:["profile"]. The golden record, one entry per attribute; addresses masked unless fields includes "emails".',
    ),
  tags: z
    .array(z.string())
    .describe('Tags on this member. A tag is the community’s own label, not the person’s data.'),
  segments: z
    .array(
      z.object({
        id: z.string().describe('The segment id.'),
        name: z.string().describe('What a person reads.'),
        kind: z
          .string()
          .describe(
            '`filter` — the saved filter matches them — or `explicit`, somebody added them.',
          ),
        enteredAt: z.iso.datetime().describe('When they entered the segment.'),
        status: z.string().optional().describe('Source-reported status on explicit membership.'),
      }),
    )
    .describe(
      'Segments the member is in now, from the materialised membership table: saved-filter membership as well as explicit adds, each with the date they entered.',
    ),
  tagAssignments: z
    .array(TagAssignment)
    .describe(
      'Current tag assignments in the same order as tags, with assignment time and actor type. Actor ids and addresses are never returned as names.',
    ),
  segmentNames: z
    .array(z.string())
    .describe('The same segments as bare names, in the same order — what `segments` used to be.'),
  customFields: z
    .array(
      z.object({
        key: z.string().describe('The field’s key: a pushed field id, or a CSV header.'),
        name: z.string().describe('What a person reads.'),
        valueType: z.string().describe('string, url, int, number, date, boolean or enum.'),
        value: z.string().nullable().describe('The value for this member, or null when cleared.'),
      }),
    )
    .optional()
    .describe('Only with fields:["custom"]. Values a caller asserted about this person.'),
  organisations: z
    .array(
      z.object({
        id: z.string().describe('The organisation id.'),
        key: z.string().describe('`domain:acme.io` or `github:acme`.'),
        name: z.string().describe('What a person reads.'),
        kind: z.string().describe('email_domain or github_org — which derivation found it.'),
        members: z.int().describe('How many people are in it.'),
      }),
    )
    .describe(
      'Organisations this member belongs to, derived from non-enrichment corporate email domains and GitHub orgs. Several is normal and correct: a contractor with two work addresses works for two companies.',
    ),
  enrichment: z
    .array(EnrichmentObservation)
    .optional()
    .describe('MCP enrichment server, tool and fetch time; opt in with fields enrichment.'),
  provenance: z
    .array(
      z.object({
        candidates: z
          .array(z.object({ value: z.string(), source: z.string(), selected: z.boolean() }))
          .optional()
          .describe('Linked handles.'),
        field: z
          .string()
          .describe(
            'name, handle, title, company, email, location or links — the Profile card’s rows.',
          ),
        value: z.array(z.string()).describe('Current values; empty after a source clear.'),
        sentence: z.string().optional().describe('Source and selection rule in plain words.'),
        derived: z
          .boolean()
          .optional()
          .describe('True when ocmgr worked the value out rather than being told it.'),
      }),
    )
    .optional()
    .describe('Opt in with fields:["provenance"]. Profile values and their sources.'),
  team: z
    .boolean()
    .describe('True when a team domain or the "team" tag says this is one of the workspace’s own.'),
});

// ---------------------------------------------------------------------------
// list_member_review
// ---------------------------------------------------------------------------

export const ListMemberReviewInput = z.strictObject({
  member_id: memberId,
  status: z
    .enum(['open', 'skipped', 'accepted', 'rejected', 'linked', 'stale'])
    .optional()
    .describe('Which items to return; defaults to the two that are still waiting.'),
  limit: limit.optional(),
});

export const ListMemberReviewOutput = z.object({
  memberId: z.string().describe('The member, after following merges.'),
  items: z
    .array(
      z.object({
        id: z.string().describe('The review item id; pass it to resolve_review_item.'),
        status: z.string().describe('open, skipped, accepted, rejected, linked or stale.'),
        score: z.number().describe('How confident the matcher is, 0–1.'),
        /* The side that is *not* this member: what is being proposed. */
        candidateIdentityId: z.string().describe('The account being proposed for this person.'),
        candidateLabel: z
          .string()
          .describe(
            '`source:externalId` of that account, with any email address in the id masked.',
          ),
        candidateSource: sourceKind.describe('Which source it is on.'),
        candidateMemberId: z.string().describe('The member that account belongs to today.'),
        mineIdentityId: z.string().describe('The account on this member’s side of the pair.'),
        createdAt: z.iso.datetime().describe('When the matcher proposed it.'),
      }),
    )
    .describe(
      'Review items with one foot in this member, newest first. This is what the "+1 to review" chip counts and what the pending-account row on the member page shows.',
    ),
  total: z.int().describe('How many items match.'),
});

// ---------------------------------------------------------------------------
// list_activity
// ---------------------------------------------------------------------------

const ActivityReadInput = z.strictObject({
  member_id: memberId
    .optional()
    .describe(
      'One member’s activity. Omit to read the whole workspace’s. Merged ids are followed.',
    ),
  filters: z
    .strictObject({
      tone: z
        .array(ShownToneLabel)
        .max(5)
        .optional()
        .describe(
          'Any of these tones. A label under 0.5 confidence is `unclear` and is selected only by `unclear`, never by its raw label.',
        ),
      segment: z.string().min(1).optional().describe('Current segment membership, by id or name.'),
      actor_tags: z
        .array(z.string().min(1))
        .optional()
        .describe('Actor tags, any-of by name or id; distinct from activity tags.'),
      tags: z
        .array(z.string().min(1))
        .optional()
        .describe('Activity thread tags, any-of by name or id; distinct from actor_tags.'),
      exclude_activity_tags: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(20)
        .optional()
        .describe(
          'Exclude threads with any active tag by name (case-insensitive) or id. Unknown tags exclude nothing.',
        ),
      is_contribution: ActivityWhere.unwrap().shape.is_contribution,
      first_contribution: z
        .boolean()
        .optional()
        .describe(
          'First observed contribution across the member’s current identities: a post, reply or other event started by the member, never a reaction, star, fork or account event (as Home counts first-time contributors). Team and erased history excluded. false selects everything else.',
        ),
      source: sourceKind.optional().describe('Only events from this source.'),
      type: z
        .string()
        .optional()
        .describe('Only this event type, as the connector names it: message, commit, post, ….'),
      team: z
        .boolean()
        .optional()
        .describe(
          'false drops the workspace’s own staff from the feed, which is what the community’s activity means; true is the team’s own activity alone; omit it for everybody.',
        ),
      initiated_by_member: z
        .boolean()
        .optional()
        .describe(
          'true drops reactions, likes, stars, forks and account-state events — the things somebody did *to* somebody else’s thing — leaving what people started.',
        ),
      organisation: z
        .string()
        .optional()
        .describe(
          'Only the activity of people in this organisation, by key ("domain:acme.io", "github:acme") or id.',
        ),
      needs_reply: z
        .boolean()
        .optional()
        .describe(
          'true is only the questions nobody has answered: the root of a thread, from outside the team, somewhere a person can go and answer it, of a question type (message, topic, issue, discussion, …), older than the workspace’s reply window, with nothing landed after it — exactly the rows `needsReply` marks with include:["status"]. false is everything else.',
        ),
      title: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Only events whose thread **title** contains this, case-insensitively — a pull request’s, an issue’s, a topic’s. Titles only: message text is not stored (ADR 0007), so there is nothing else to search, and this never matches what somebody said.',
        ),
    })
    .optional()
    .describe('Narrow the stream; combines with AND.'),
  ...ActivityReadControls.shape,
  include: z
    .array(z.enum(ACTIVITY_INCLUDES))
    .optional()
    .describe(
      'Extra columns, each one grouped query for the whole page: "actor" (the person’s name, title, organisation and tags), "status" (pending review items, and whether a question has gone unanswered past the workspace’s reply window), "totals" (the header’s two counts), and "daily" (zero-filled local calendar days, ignoring since/until, needs_reply, first_contribution and exclude_activity_tags). Status also includes firstContribution.',
    ),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListActivityInput = ActivityReadInput.refine(activityRangeValid, ACTIVITY_RANGE_ERROR);

export const ListActivityOutput = z.object({
  routingDraft: ActivityRoutingDraft.optional().describe(
    'Only with include:["routing_draft"]. Equivalent create_routing_rule inputs, unsupported conditions and required destination inputs; nothing is saved.',
  ),
  daily: z
    .array(z.object({ date: z.iso.date(), count: z.int().nonnegative() }))
    .optional()
    .describe(
      'Only with include:["daily"]. Exactly days local dates, oldest first, zero-filled, ending today in tz.',
    ),
  events: z
    .array(
      ActivityView.extend({
        attribution: LinkVia.optional().describe(
          'On a conversion a tracked link is credited with: the link and the basis (exact false means inferred from the member’s own click). Only while OCMGR_LINKS=on.',
        ),
        reportedSource: ReportedSource.optional().describe(
          'Where the source said a conversion came from, when no tracked link is credited: UTMs, a referrer host or an ad network. Only while OCMGR_LINKS=on.',
        ),
      }),
    )
    .describe(
      'Events in the requested sort order (newest by default). Message text is never included — Datum does not store it (ADR 0007).',
    ),
  limit: z.int().describe('The page size that was applied.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
  total: z
    .int()
    .optional()
    .describe(
      'Only with include:["totals"]. Every event matching all supplied filters, including passive events. Not the 30-day contributions header.',
    ),
  last28Days: z
    .int()
    .optional()
    .describe('Only with include:["totals"]. How many of them landed in the last 28 days.'),
});

// ---------------------------------------------------------------------------
// add_identity_fragment
// ---------------------------------------------------------------------------

export const AddIdentityFragmentInput = z.strictObject({
  member_id: memberId.describe('The member the fact is about.'),
  fragment: z
    .strictObject({
      source: z
        .string()
        .regex(/^(manual|enrichment:[a-z0-9][a-z0-9._-]*|api:[a-z0-9][a-z0-9._-]*)$/)
        .describe(
          'Where the fact came from: "manual" (a person asserted it), "enrichment:<provider>" (e.g. enrichment:pdl) or "api:<client>". A fragment may never claim to come from a connector source such as slack or github — only a connector may say that.',
        ),
      field: z
        .enum(OBSERVATION_FIELDS)
        .describe(
          'Which attribute this is: name, handle, email, company, title, location_city, ….',
        ),
      value: z.string().min(1).describe('The value, as it should be recorded.'),
      verified: z
        .boolean()
        .optional()
        .describe(
          'Only true when the source actually proved the value (a confirmed address, an OAuth-verified account). A verified email is strong enough to merge people on its own, so do not set it on hearsay.',
        ),
      observed_at: z.iso
        .datetime()
        .optional()
        .describe('When the fact was true at the source (ISO 8601). Defaults to now.'),
    })
    .describe('The fact to record, with its provenance.'),
});

export const AddIdentityFragmentOutput = z.object({
  previousValue: z
    .unknown()
    .describe('The profile value before this correction, or null when absent.'),
  memberId: z.string().describe('The member the fragment now belongs to.'),
  requestedMemberId: z
    .string()
    .optional()
    .describe('The id you passed, when a merge has moved its accounts to memberId.'),
  identityId: z
    .string()
    .describe('The identity the observation was written to: one per member per source label.'),
  connectionId: z.string().describe('The connection that carries this source’s provenance.'),
  ingestRunId: z.string().describe('The ingest run the observation was recorded under.'),
  source: z.string().describe('The source label recorded.'),
  field: z.string().describe('The attribute recorded.'),
  observationsWritten: z
    .int()
    .describe('0 when the member already carried this exact value — the call was a safe repeat.'),
  linked: z
    .boolean()
    .describe('True when this call created the identity and pinned it to the member.'),
  linkId: z.string().optional().describe('The pinning link, when one was created.'),
  profilesRebuilt: z.int().describe('Member golden records recomputed as a result.'),
});

// ---------------------------------------------------------------------------
// export_members
// ---------------------------------------------------------------------------

export const ExportMembersInput = z.strictObject({
  filter: z
    .strictObject({
      has_notes: z.boolean().optional(),
      query: z.string().optional().describe('Free text over name, handle, company and email.'),
      source: sourceKind.optional().describe('Only members with an identity on this source.'),
      connection: z.uuid().optional().describe('Only members with an account on this connection.'),
      company: z
        .string()
        .optional()
        .describe('Only members whose golden record names this company.'),
      contributed_since: z.iso
        .datetime()
        .optional()
        .describe(
          'An activity initiated since this instant; excludes reactions, joins, presence and profile updates.',
        ),
      seen_since: z.iso
        .datetime()
        .optional()
        .describe(
          'Latest identity last_seen at or after this instant: profile observation and activity timestamps (including reactions/joins); excludes presence. Use contact.last_visited or list_presence for visits.',
        ),
      team: z
        .union([z.boolean(), z.literal('all')])
        .optional()
        .describe(
          'Omit or false: the community only. true: staff only (CLI --only-team). "all": everyone, staff included (CLI --team).',
        ),
      tags: z.array(z.string()).optional().describe('Only members carrying one of these tags.'),
      organisation: z
        .string()
        .optional()
        .describe('Only members in this organisation, by key or id.'),
      segment: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Only the people in this segment now, by id or by name: the set its `memberCount` counts.',
        ),
      filter: SegmentFilterSchema.optional().describe(
        'A filter tree in the segment language, compiled by the same compiler preview_segment uses. An invalid tree is refused as USAGE naming the path.',
      ),
      show_snoozed: z
        .boolean()
        .optional()
        .describe(
          'With segment, include members whose snoozed_until is in the future. False by default.',
        ),
      segment_status: z
        .string()
        .min(1)
        .optional()
        .describe(
          'With `segment`: only the people whose status in that segment is this key — the same narrowing search_members takes, so an export is what the table showed. Refused as USAGE without `segment`.',
        ),
      member_ids: z
        .array(memberId)
        .min(1)
        .max(500)
        .optional()
        .describe(
          'Only these members — an explicit selection, at most 500. Combines with the rest by AND.',
        ),
    })
    .optional()
    .describe(
      'Which members to export — the same filters the Members screen applies, so an export matches what was on screen.',
    ),
  format: z
    .enum(['csv', 'json'])
    .optional()
    .describe(
      'csv for a spreadsheet (one row per member), json for the full records. Defaults to csv.',
    ),
});

// A search or export may omit every restriction. A bulk write must select
// members deliberately: the reader ignores blank text and empty tag lists.
export const BulkMemberFilter = ExportMembersInput.shape.filter
  .unwrap()
  .omit({ member_ids: true })
  .superRefine((filter, ctx) => {
    const selectors = Object.entries(filter);
    // `show_snoozed` narrows nothing by itself, and `team: false` is the
    // default: either one alone is still the whole community.
    const narrows = ([key, value]: [string, unknown]) =>
      value !== undefined && key !== 'show_snoozed' && !(key === 'team' && value === false);
    if (!selectors.some(narrows)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Give a member filter or use all: true to select the whole community.',
      });
    }
    for (const [key, value] of selectors) {
      if (typeof value === 'string' && !value.trim())
        ctx.addIssue({ code: 'custom', path: [key], message: 'Provide a non-blank selection.' });
    }
    if (filter.tags && !filter.tags.some((tag) => tag.trim()))
      ctx.addIssue({ code: 'custom', path: ['tags'], message: 'Provide at least one tag.' });
  })
  .optional()
  .describe(
    'Select up to 10,000 search matches. Supply a non-empty filter with non-blank selectors. Use all: true instead of an empty filter to select the whole community.',
  );

export const ExportActivityInput = ActivityReadInput.omit({
  limit: true,
  cursor: true,
  include: true,
  sort: true,
  tz: true,
  days: true,
})
  .extend({
    format: z.enum(['csv', 'json']).optional(),
  })
  .refine(activityRangeValid, ACTIVITY_RANGE_ERROR);

export const ExportMembersOutput = z.object({
  format: z.string().describe('The format produced.'),
  members: z.int().describe('How many members are in the export.'),
  bytes: z.int().describe('Size of the export.'),
  content: z
    .string()
    .optional()
    .describe(
      'The export itself, when it was small enough to return inline. Contains personal data: names, handles and email addresses.',
    ),
  path: z
    .string()
    .optional()
    .describe(
      'For local MCP only, the private server file used when content was too large to return inline.',
    ),
  truncated: z
    .boolean()
    .describe('True when a local export was written to a file rather than returned inline.'),
});

export const ExportActivityOutput = ExportMembersOutput.omit({ members: true }).extend({
  events: z.int(),
});

export const ListBusyThreadsInput = ActivityReadInput.omit({
  include: true,
  sort: true,
  tz: true,
  days: true,
})
  .extend({
    filters: ActivityReadInput.shape.filters
      .unwrap()
      .extend({
        team: z
          .boolean()
          .optional()
          .describe(
            'false or omitted selects community activity; true selects team-only activity. Everyone is not supported for busiest threads.',
          ),
      })
      .optional(),
  })
  .refine(activityRangeValid, ACTIVITY_RANGE_ERROR);
export const ListBusyThreadsOutput = z.object({
  threads: z.array(
    z.object({
      connectionId: z.uuid(),
      threadRef: z.string(),
      tone: ShownToneLabel.nullable().describe(
        'The latest judged label; `unclear` when it is under 0.5 confidence. Null when unjudged.',
      ),
      negative: z.int().nonnegative(),
      source: sourceKind,
      ref: z.string().optional(),
      replies: z.int(),
      participants: z.int(),
      lastActivityAt: z.iso.datetime(),
      title: z
        .string()
        .optional()
        .describe(
          "The thread root's title, else the title a thread fact gives it (a Tightknit post); absent when neither has one. Never message text.",
        ),
      needsReply: z
        .boolean()
        .describe(
          'The thread root currently needs a reply, using the same rule as needs_reply=true.',
        ),
      answered: z
        .boolean()
        .describe(
          'A thread fact says an answer was chosen. It does not change needs-reply: who is waiting is decided by replies, as before.',
        ),
    }),
  ),
  limit: z.int(),
  nextCursor: z.string().optional(),
});
