import { expectedFields, SegmentChange } from '@ocmgr/core';
import { SegmentOwner, SegmentRefreshState } from '@ocmgr/engine';
import { z } from 'zod';
import { BulkMemberFilter } from './members.js';

import {
  cursor,
  limit,
  MemberSummary,
  memberId,
  SegmentFilterSchema,
  segmentRef,
  sourceKind,
} from './shared.js';

// ---------------------------------------------------------------------------
// The filter language (ADR 0025)
// ---------------------------------------------------------------------------

export const SegmentDefinitionSchema = z
  .strictObject({
    /*
     * First because it is the one to reach for. All six keys are accepted, and
     * a definition carrying both halves means *both*: they are `all`-ed
     * together, because somebody who narrowed a saved search meant to narrow it
     * (ADR 0025).
     */
    filter: SegmentFilterSchema.optional().describe(
      'The filter language (ADR 0025): a tree over the fields list_segment_fields returns. This is the one to use; the five keys below are what a segment could be saved with before the language existed and are still accepted.',
    ),
    query: z.string().optional().describe('Free text over name, handle, company and email.'),
    source: sourceKind.optional().describe('Only members with an identity on this source.'),
    company: z.string().optional().describe('Only members whose golden record names this company.'),
    seen_since: z.iso.datetime().optional().describe('Only members seen at or after this instant.'),
    tags: z
      .array(z.string())
      .optional()
      .describe('Only members carrying at least one of these tags.'),
  })
  .describe(
    'The saved filter: the same vocabulary search_members takes. A segment is the search somebody kept, plus anyone added to it by hand.',
  );

export const SEGMENT_STATUS_TONES = ['accent', 'healthy', 'danger', 'muted'] as const;

/** One status in a segment's vocabulary (ADR 0036, decision 6). */
export const SegmentStatusDefSchema = z.strictObject({
  filter: SegmentFilterSchema.optional().describe(
    'Set automatically when this member filter matches, first matching status wins. A person-held status is preserved. Cannot reference this segment directly or indirectly.',
  ),
  key: z
    .string()
    .min(1)
    .max(32)
    .describe('What a write names: lower case letters, digits, - and _, e.g. `contacted`.'),
  label: z.string().min(1).max(40).describe('What a person reads, e.g. "Contacted".'),
  tone: z
    .enum(SEGMENT_STATUS_TONES)
    .describe(
      'The colour, from the theme’s four: accent (new, act on it), healthy (done, going well), danger (blocked, lost), muted (parked).',
    ),
});

const segmentStatuses = z
  .array(SegmentStatusDefSchema)
  .max(8)
  .describe(
    'The segment’s status vocabulary: at most eight, in the order a menu offers them. Replaced whole. Once a segment has one, set_segment_member_status refuses a status outside it; a segment with none (the default) takes free text as it always has.',
  );

export const SegmentView = z.object({
  brokenReason: z
    .string()
    .optional()
    .describe(
      'Why a broken saved filter cannot be evaluated, including the archived tag name when relevant.',
    ),
  filterEquivalent: SegmentFilterSchema.optional().describe(
    'Equivalent filter tree for a legacy saved search. Replace definition with {filter: filterEquivalent} using update_segment.',
  ),
  owner: SegmentOwner.nullable().describe(
    'Who created the segment. Null when unknown. Display names or terminal labels.',
  ),
  refresh: SegmentRefreshState,
  referenceLabels: z
    .record(z.string(), z.string())
    .describe(
      'Current display names for the ids in definitions and status filters: tag and segment ids, and custom fields as `contact.custom.<id>`.',
    ),
  automatic_statuses: z.int().describe('Number of statuses with automatic filters.'),
  pinned: z.boolean().describe('Pinned to Home; at most six per workspace.'),
  id: z.string().describe('The segment id.'),
  name: z.string().describe('The segment’s name.'),
  description: z.string().optional().describe('What it is for.'),
  entityType: z.string().describe('What it contains. Only "contact" is real today.'),
  definition: SegmentDefinitionSchema,
  statuses: z
    .array(SegmentStatusDefSchema)
    .describe('The segment’s status vocabulary; empty when it has none (ADR 0036).'),
  explicitCount: z.int().describe('Members added to it by hand or by a push.'),
  createdAt: z.iso.datetime().describe('When it was created.'),
});

/**
 * The four numbers that come off the materialised membership rather than out of
 * a filter run, stated once and used at both addresses.
 *
 * `segment_status` and `list_segments` return the same four for the same
 * segment, out of the same table, in one statement per page — so a row in a
 * list and the segment it opens cannot report different memberships, and
 * neither costs a re-evaluation of anybody's filter.
 */
export const segmentCountFields = {
  sentence: z
    .string()
    .describe('The saved filter in words; Added by hand for explicit-only segments.'),
  teamExcluded: z
    .int()
    .nonnegative()
    .describe('Staff in the materialised membership, left out of the community headline.'),
  sizeHistory: z
    .array(z.object({ weekStart: z.iso.date(), memberCount: z.int().nonnegative() }))
    .max(12)
    .describe(
      'Community size at each week end, Monday UTC, oldest first; current week equals memberCount. Weeks before creation are omitted.',
    ),
  usedBy: z
    .object({
      routingRules: z.int().nonnegative(),
      sinks: z.array(
        z.object({ count: z.int().nonnegative(), kind: z.string(), label: z.string() }),
      ),
      reports: z.int().nonnegative(),
    })
    .describe(
      'Non-archived routing rules and sinks referencing this segment, plus reports whose params contain its id. Includes disabled entries.',
    ),
  memberCount: z
    .int()
    .describe(
      'Everyone in it now, from the materialised membership table: the explicit list plus everyone the saved filter matched when it was last walked. `evaluatedAt` says how old that is.',
    ),
  broken: z
    .literal(true)
    .optional()
    .describe(
      'Present when the saved filter no longer compiles (a chain of segments past the expansion bound, or a name that resolves nowhere): the membership is not being kept and the hourly sweep has stopped trying. refresh_segment names what is wrong. It clears as soon as the filter is found to compile again: fix it with update_segment, or fix the segment or field it names, and the next save, hook or refresh_segment brings it back.',
    ),
  evaluatedAt: z.iso
    .datetime()
    .optional()
    .describe(
      'When the whole community was last walked for this segment. Absent means a full evaluation is pending or the filter is broken; incremental hooks may already have populated some members. Read refresh for pending time and committed page progress. Call refresh_segment to complete the walk without a worker.',
    ),
  enteredLast7d: z.int().describe('People who entered the segment in the last seven days.'),
  leftLast7d: z.int().describe('People who left it in the last seven days.'),
} as const;

export const SegmentListView = SegmentView.extend(segmentCountFields);

export const ListSegmentsInput = z.strictObject({
  pinned: z.boolean().optional(),
  query: z.string().optional().describe('Case-insensitive substring of the segment name.'),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListSegmentsOutput = z.object({
  segments: z.array(SegmentListView).describe('The workspace’s segments, by name.'),
  total: z.int().describe('How many segments match, before the limit.'),
  limit: z.int().describe('The page size used.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const CreateSegmentInput = z
  .strictObject({
    filter: SegmentFilterSchema.optional().describe(
      'The same filter tree as preview_segment and search_members. Use either filter or definition, not both.',
    ),
    name: z.string().min(1).describe('The segment’s name. An existing name returns that segment.'),
    description: z.string().optional().describe('What it is for.'),
    definition: SegmentDefinitionSchema.optional().describe(
      'The saved filter. Omit for a segment whose membership is only what somebody adds to it.',
    ),
    statuses: segmentStatuses.optional(),
  })
  .refine((input) => input.filter === undefined || input.definition === undefined, {
    message:
      'Use filter or definition, not both. A legacy definition nests the tree under definition.filter.',
  });

export const AddToSegmentInput = z
  .strictObject({
    segment: segmentRef,
    connection_id: z.uuid().optional().describe('Add this CSV connection, at most 10,000 people.'),
    member_ids: z.array(memberId).min(1).max(10_000).optional(),
    filter: BulkMemberFilter,
    all: z.boolean().optional().describe('Select the whole community, at most 10,000 people.'),
    dry_run: z
      .boolean()
      .optional()
      .describe('Return the real selection and changes, then roll back every write.'),
  })
  .refine(
    (v) =>
      [
        v.member_ids !== undefined,
        v.filter !== undefined,
        v.all === true,
        v.connection_id !== undefined,
      ].filter(Boolean).length === 1,
    {
      message: 'Give member_ids, filter, all:true, or connection_id, exactly one.',
    },
  );

export const AddToSegmentOutput = z.object({
  dryRun: z.boolean().optional(),
  selected: z.int().optional(),
  segmentId: z.string().describe('The segment id.'),
  name: z.string().describe('The segment’s name.'),
  added: z.int().describe('Members added by this call.'),
  alreadyPresent: z
    .int()
    .describe('Members that were already in it; adding twice is not an error.'),
  memberIds: z.array(z.string()).describe('The members, after following merges.'),
});

export const RemoveFromSegmentInput = z.strictObject({
  segment: segmentRef.describe('The segment, by name or id.'),
  member_ids: z
    .array(memberId)
    .min(1)
    .describe(
      'The members to remove from the explicit list — at most 500 in one call, each with an audit row.',
    ),
});

export const RemoveFromSegmentOutput = z.object({
  segmentId: z.string().describe('The segment id.'),
  name: z.string().describe('The segment’s name.'),
  removed: z.int().describe('Explicit memberships removed.'),
  stillMatched: z
    .array(z.uuid())
    .describe('Requested members who remain because the filter matches.'),
  notMember: z
    .array(z.uuid())
    .describe('Requested members who had neither manual nor filter membership.'),
});

export const SegmentStatusInput = z.strictObject({
  segment: segmentRef.describe('The segment, by name or id.'),
});

export const SegmentStatusOutput = SegmentListView.extend({
  noteCount: z.int().nonnegative().describe('Visible notes on this segment.'),
  statusCounts: z
    .record(z.string(), z.int())
    .describe('Community count per status, excluding snoozed people, as in the member table.'),
  snoozedCount: z
    .int()
    .describe(
      'Community members currently snoozed. memberCount includes them; the default member search excludes them.',
    ),
  filterCount: z
    .int()
    .describe('How many of those came from the filter rather than an explicit add.'),
});

/** The three groups a field belongs to. Restated here for the reason `SOURCE_KINDS` is. */
export const SEGMENT_FIELD_GROUPS = ['contact', 'activity', 'organisation'] as const;

export const SegmentFieldDescriptorView = z.object({
  id: z
    .string()
    .describe('What a condition’s `field` names, e.g. `contact.company`, `activity.count`.'),
  group: z
    .enum(SEGMENT_FIELD_GROUPS)
    .describe('The person, what the person did, or who the person works for.'),
  label: z.string().describe('What a person reads.'),
  type: z
    .string()
    .describe('text, number, date, boolean, enum or list — which is what decides the operators.'),
  operators: z
    .array(z.string())
    .describe(
      'Every operator this field takes. Anything else is refused at the call that saved it.',
    ),
  values: z
    .array(z.string())
    .optional()
    .describe('The permitted values, when the field is an enum.'),
  description: z.string().describe('What the field means, and what it does not.'),
  example: z
    .record(z.string(), z.unknown())
    .describe('One condition using this field, ready to drop into a filter.'),
});

export const CreateSegmentOutput = SegmentStatusOutput.extend({
  created: z
    .boolean()
    .describe(
      'False when the name already exists; supplied definition, description and statuses were not applied. Use update_segment to change them.',
    ),
});

export const ListSegmentFieldsInput = z.strictObject({
  group: z
    .enum(SEGMENT_FIELD_GROUPS)
    .optional()
    .describe('Only fields in this group. Omit for the whole vocabulary.'),
});

export const ListSegmentFieldsOutput = z.object({
  activityWhere: z
    .record(z.string(), z.unknown())
    .describe(
      'JSON Schema for the optional where on activity conditions, including source, types, channel, within_last_days, is_contribution, initiated_by_member and needs_reply.',
    ),
  activityTypes: z
    .array(
      z.object({
        source: z.string(),
        types: z.array(z.string()),
        lifecycleTypes: z
          .array(z.string())
          .describe(
            'Observed badge, membership and account lifecycle types, excluded by is_contribution:true.',
          ),
      }),
    )
    .describe(
      'Event type identifiers actually observed per source in this workspace. Use these exact strings in where.types.',
    ),
  fields: z
    .array(SegmentFieldDescriptorView)
    .describe(
      'The closed vocabulary a filter may name, plus one entry per custom field this workspace has defined. It is the whole of it: revenue, funding, tech stack and the rest of the enrichment class are deliberately absent, because none of them is a thing this graph holds and a field that compiled to a column nobody fills would be a filter that silently matched nobody.',
    ),
});

export const PreviewSegmentInput = z.strictObject({
  filter: SegmentFilterSchema.describe(
    'The filter to try. An empty object previews manual-only membership: zero matches. Nothing is saved.',
  ),
  team: z
    .boolean()
    .optional()
    .describe('Include staff in the preview. Defaults to false, matching saved headline counts.'),
});

export const PreviewSegmentOutput = z.object({
  sentence: z.string().describe('The filter in words, shared with saved segments and the editor.'),
  teamExcluded: z
    .int()
    .nonnegative()
    .optional()
    .describe('Matching staff left out of the count; absent with team:true.'),
  count: z.int().describe('How many members the filter selects, right now, in total.'),
  sample: z
    .array(
      MemberSummary.extend({
        organisation: z.object({ id: z.uuid(), key: z.string(), name: z.string() }).optional(),
      }),
    )
    .describe(
      'Up to ten of them, most recently seen first — enough to tell whether it is the right people. No addresses: a preview is a read like any other.',
    ),
});

const UpdateSegmentInputFields = z.strictObject({
  filter: SegmentFilterSchema.optional().describe(
    'The same filter tree as preview_segment and search_members. Use either filter or definition, not both.',
  ),
  append_status: SegmentStatusDefSchema.optional().describe(
    'Append one status atomically, keeping the existing vocabulary and automatic filters. Mutually exclusive with statuses.',
  ),
  pinned: z.boolean().optional().describe('Pin or unpin on Home. At most six segments.'),
  segment: segmentRef.describe('The segment to change, by name or id.'),
  name: z.string().min(1).optional().describe('Rename it. Its id and its history are kept.'),
  description: z.string().optional().describe('What it is for.'),
  definition: SegmentDefinitionSchema.optional().describe(
    'The saved filter, **replaced whole** rather than merged — send the definition you want the segment to have. `{}` clears it, which leaves a segment whose members are only the ones somebody added. A definition that actually changed re-walks the membership, so people enter and leave as a result of this call.',
  ),
  statuses: segmentStatuses
    .optional()
    .describe(
      'The status vocabulary, replaced whole; `[]` clears it. Statuses already set on people are kept.',
    ),
});
export const UpdateSegmentInput = UpdateSegmentInputFields.extend({
  expected: expectedFields(
    UpdateSegmentInputFields.shape,
    'name',
    'description',
    'definition',
    'filter',
    'statuses',
    'pinned',
  ),
})
  .refine((input) => input.statuses === undefined || input.append_status === undefined, {
    message: 'Use statuses or append_status, not both.',
  })
  .refine((input) => input.filter === undefined || input.definition === undefined, {
    message:
      'Use filter or definition, not both. A legacy definition nests the tree under definition.filter.',
  });

export const SegmentHistoryInput = z.strictObject({
  direction: z
    .enum(['entered', 'left', 'status'])
    .optional()
    .describe('Only this direction; omitted returns all directions.'),
  include: z
    .array(z.enum(['title', 'organisation']))
    .optional()
    .describe('Optional person subtitles; no email addresses.'),
  segment: segmentRef.describe('The segment, by name or id.'),
  since: z
    .union([z.iso.date(), z.iso.datetime()])
    .optional()
    .describe('Only transitions at or after this timestamp or date (midnight UTC).'),
  limit: z.int().min(1).max(500).optional().describe('Page size; 50 by default, 500 at most.'),
  cursor: z
    .string()
    .optional()
    .describe('Pass back a previous page’s `nextCursor` for the next one.'),
});

export const SegmentHistoryOutput = z.object({
  totals: z
    .object({ entered: z.int(), left: z.int() })
    .describe(
      'Community movements in the entire since-window, ignoring direction, limit and cursor; staff and promotions are excluded.',
    ),
  segmentId: z.string().describe('The segment id.'),
  transitions: z
    .array(
      z.object({
        memberId: z.string().describe('Who moved.'),
        change: SegmentChange.optional().describe(
          'Explanation recorded when membership moved; absent for legacy or unestablished causes.',
        ),
        sizeAfter: z
          .int()
          .min(0)
          .optional()
          .describe('Community size immediately after this move; absent on legacy rows.'),
        name: z.string().optional().describe('Their name, when the golden record has one.'),
        title: z.string().optional().describe('Job title, only when requested with include.'),
        organisation: z
          .object({ id: z.uuid(), name: z.string() })
          .optional()
          .describe('Primary derived organisation, only when requested with include.'),
        kind: z
          .string()
          .describe(
            '`filter` — the saved filter matched them — or `explicit`, somebody added them.',
          ),
        direction: z
          .enum(['entered', 'left', 'status'])
          .describe('Which way. One membership becomes two transitions if it has closed.'),
        at: z.iso.datetime().describe('When it happened.'),
        reason: z
          .record(z.string(), z.unknown())
          .nullable()
          .optional()
          .describe(
            'Which hook or job moved them, and the `definition_version` the filter was on — so "why is this person in here?" still has an answer after the filter is rewritten. Not an audit row: nobody *decided* that somebody’s last commit aged past thirty days.',
          ),
      }),
    )
    .describe('Arrivals and departures, newest first.'),
  limit: z.int().describe('The page size that was applied.'),
  nextCursor: z.string().optional().describe('Present only when more transitions exist.'),
});

export const RefreshSegmentInput = z.strictObject({
  segment: segmentRef.describe('The segment, by name or id.'),
});

export const RefreshSegmentOutput = z.object({
  segmentId: z.string().describe('The segment id.'),
  status: z
    .literal('walked')
    .describe(
      'Every page was evaluated in this call, including without a worker. Automatic refreshes deferred by saves expose progress through segment_status.',
    ),
  memberCount: z.int().describe('Community memberships after the completed walk.'),
  evaluatedAt: z.iso.datetime().describe('When the walk finished.'),
  entered: z
    .int()
    .describe('Community members the walk moved in; the team is left out, as in memberCount.'),
  left: z
    .int()
    .describe('Community members the walk moved out; the team is left out, as in memberCount.'),
});
