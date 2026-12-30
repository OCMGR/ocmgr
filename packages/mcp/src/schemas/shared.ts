/**
 * The shapes of every ocmgr MCP tool, in Zod.
 *
 * These are the schemas, not a copy of them: `apps/api` derives the REST
 * request and response bodies and the OpenAPI document from these schemas (AGENTS.md ground rule 4, "schemas once"). Anything added here has to make
 * sense as a JSON body as well as a tool call.
 *
 * Every field carries `.describe()`. That is not decoration: the description is
 * what a model reads before deciding whether to call a tool and what to pass,
 * so an unclear description is a behaviour bug. Two habits follow from it —
 * say what a field *does to the result*, not what type it is, and say plainly
 * when a field returns personal data.
 *
 * **Every tool input is `z.strictObject`, and so is every object nested inside
 * one.** Silently dropping a misspelled field such as `destination_userid`
 * would produce "a routing rule needs a destination" from three layers down,
 * obscuring the typo. Strict turns it into `USAGE` naming the key — a 400 over
 * REST, exit 2 at a terminal, a tool error over MCP — and the three surfaces
 * parse with this same schema. Nesting matters as much as the top level:
 * `filter` and `destination` are where the plausible typos are,
 * and a filter that silently matches everything is worse than one that is
 * refused. `test/strict.test.ts` asserts the property over `TOOLS`, so a tool
 * added with a loose input fails rather than joining quietly.
 *
 * Outputs are deliberately *not* strict. They are what ocmgr sends, not
 * what a stranger sent, and a response gaining a field is not a caller's
 * mistake.
 */
import { GamificationView, QuizResultsView, SourceKind } from '@ocmgr/core';
import { ActivityToneView } from '@ocmgr/engine';

import { z } from 'zod';

export const SOURCE_KINDS = SourceKind.options;

const isBlank = (value: unknown): boolean =>
  Array.isArray(value) ? value.every(isBlank) : typeof value === 'string' && value.trim() === '';

/**
 * Refuse a blank filter on an export. The readers treat one as no filter, so an
 * unset variable in a caller's script would export every row. A segment tree is
 * left to its compiler, which checks each condition's own value.
 */
export function refuseBlankFilters(
  input: object,
  ctx: z.RefinementCtx,
  path: readonly string[] = [],
): void {
  for (const [key, value] of Object.entries(input)) {
    if (isBlank(value))
      ctx.addIssue({
        code: 'custom',
        path: [...path, key],
        message: 'Provide a value, or leave the filter out.',
      });
    else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const tree = ['field', 'all', 'any', 'not'].some((name) => name in value);
      if (!tree) refuseBlankFilters(value, ctx, [...path, key]);
    }
  }
}

export const OBSERVATION_FIELDS = [
  'name',
  'handle',
  'email',
  'commit_email',
  'profile_url',
  'url',
  'xref',
  'xref_mention',
  'avatar_url',
  'avatar_hash',
  'avatar_kind',
  'bio',
  'company',
  'title',
  'location_city',
  'location_country',
  'joined_at',
] as const;

export const MEMBER_SORTS = ['last_seen', 'most_active', 'name', 'first_seen', 'impact'] as const;

export const MEMBER_INCLUDES = [
  'activity',
  'accounts',
  'organisation',
  'tags',
  'segments',
  'review',
  'title',
  'status',
  'custom',
] as const;

export const ACTIVITY_INCLUDES = ['actor', 'status', 'totals', 'daily', 'routing_draft'] as const;

export { ORGANISATION_SORTS } from '@ocmgr/engine';

export const sourceKind = z
  .enum(SOURCE_KINDS)
  .describe(
    'A connector kind: github, slack, discourse, csv, generic (push/webhook), enrichment or self (manual).',
  );

export const memberId = z
  .uuid()
  .describe(
    'A member id as returned by search_members or get_member. Ids of merged members keep working: the survivor is returned instead.',
  );

export const cursor = z
  .string()
  .min(1)
  .describe(
    'The `nextCursor` from a previous page of this same call. Opaque — pass it back unchanged, never construct one.',
  );

export const limit = z
  .int()
  .min(1)
  .max(200)
  .describe('How many rows to return, 1–200. Defaults to 25. Ask for what you will read.');

/**
 * A filter tree, carried as an object and validated by the language's own
 * parser rather than by this schema.
 *
 * Two reasons, and the first is the one that matters to whoever is holding a
 * bad filter. A `z.union` over `{all}` / `{any}` / `{not}` / condition reports
 * one wrong operator as *four* failures — one per branch — and the one somebody
 * needs arrives buried under three complaints that the object has no `all` key.
 * `parseSegmentFilter` walks the tree instead, dispatching on the key that is
 * there, and reports one issue at one path: `all[1].op`. That is the whole
 * argument of `packages/core/src/segment-filter.ts`, and re-stating the grammar
 * here as a union would give the three surfaces a second, worse validator.
 *
 * The second is mechanical: the tree is recursive, and a recursive `z.lazy`
 * cannot be rendered into `/openapi.json` at all — the generator recurses until
 * the stack goes. The document says "an object"; `list_segment_fields` is the
 * machine-readable half, and `https://ocmgr.com/docs/segments/language` is the prose one.
 */
export const SegmentFilterSchema = z
  .record(z.string(), z.unknown())
  .describe(
    'A filter tree. A node is `{"all": [ … ]}`, `{"any": [ … ]}`, `{"not": … }`, or a condition — `{"field": "contact.tags", "op": "any_of", "value": ["champion"]}`, with a `where` beside an `activity.*` one. Four levels deep and fifty conditions at most. Call list_segment_fields for the fields this workspace actually has and the operators each takes, and preview_segment to see who one would select before saving it. A mistake comes back as USAGE naming the path it is at — `all[1].op` — rather than a segment that quietly matches nobody.',
  );

// ---------------------------------------------------------------------------
// Shared output pieces
// ---------------------------------------------------------------------------

export const MemberSummary = z.object({
  hasAvatar: z.boolean().optional(),
  memberId: z.string().describe('The member id; pass it to get_member, explain_link or activity.'),
  name: z.string().optional().describe('Best known display name, chosen by survivorship.'),
  handle: z.string().optional().describe('Best known handle or username.'),
  sources: z
    .array(sourceKind)
    .describe('Every source this member has an identity on, e.g. ["github", "slack"].'),
  identityCount: z.int().describe('Linked source accounts; carrier rows are not counted.'),
  linkCount: z.int().describe('Open links holding those accounts together.'),
  firstSeen: z.iso
    .datetime()
    .optional()
    .describe('Earliest first-seen across the member’s identities (ISO 8601).'),
  lastSeen: z.iso
    .datetime()
    .optional()
    .describe('Latest last-seen across the member’s identities (ISO 8601).'),
});

export const IdentityView = z.object({
  quizResults: QuizResultsView.optional().describe(
    'Latest observed source quiz results; fields:["quizResults"]. No completion history; null result is unknown, hasMore means truncated.',
  ),
  gamification: GamificationView.optional().describe(
    'Current provider points and level with fetch time; only get_member fields:["gamification"]. Null stats means unavailable, never zero. No earned-history inference.',
  ),
  identityId: z.string().describe('The identity id: one account on one connection.'),
  source: sourceKind.describe('Which source this account is on.'),
  externalId: z
    .string()
    .describe(
      'The account id at the source (a Slack user id, a GitHub login). An id that is itself an email address (`primary_email:ada@acme.io`) is masked (`primary_email:a***@acme.io`) unless the read asked for addresses — get_member with fields:["emails"].',
    ),
  connectionId: z.string().describe('The connection the account was ingested through.'),
  connectionName: z.string().optional(),
  label: z
    .string()
    .describe('`source:externalId`, the form used in evidence lines, masked as `externalId` is.'),
  firstSeen: z.iso.datetime().optional().describe('First activity or profile record seen.'),
  lastSeen: z.iso.datetime().optional().describe('Most recent activity or profile record seen.'),
  carrier: z
    .literal(true)
    .optional()
    .describe(
      'A carrier: holds facts added by hand, an agent or enrichment, not an account. Listed last; never counted.',
    ),
});

export const ActivityView = z.object({
  connectionId: z.string().optional().describe('The source connection that ingested this event.'),
  sourceEventId: z
    .string()
    .optional()
    .describe('The source event id, with embedded email addresses masked.'),
  ingestedAt: z.iso
    .datetime()
    .optional()
    .describe('When this activity was first stored, independent of its source timestamp.'),
  connectionName: z.string().optional(),
  tone: ActivityToneView.nullable(),
  toneCalibrated: z.boolean(),
  tags: z.array(z.string()).describe('Labels on this activity thread.'),
  id: z.string().describe('The activity event id.'),
  memberId: z.string().describe('The member the event belongs to.'),
  identityId: z.string().describe('The account that performed it.'),
  actor: z
    .string()
    .describe('`source:externalId` of that account, with any email address in the id masked.'),
  source: sourceKind.describe('Where it happened.'),
  type: z.string().describe('What kind of event it was, as the connector names it.'),
  occurredAt: z.iso.datetime().describe('When it happened (ISO 8601).'),
  ref: z
    .string()
    .optional()
    .describe('Where to find it: a URL, channel, repo or category — whatever locates it.'),
  url: z.string().optional().describe('`ref` when it is a link somebody can follow.'),
  title: z
    .string()
    .optional()
    .describe(
      'What the thread is called — a pull request’s title, an issue’s, a forum topic’s. A title is metadata the source publishes about a thread. The body never appears here (ADR 0007).',
    ),
  threadRef: z
    .string()
    .optional()
    .describe('The conversation this belongs to, when the connector recorded one.'),
  actorName: z
    .string()
    .optional()
    .describe('Only with include:["actor"]. The handle when no name is known.'),
  actorTitle: z.string().optional().describe('Only with include:["actor"]. Personal data.'),
  actorOrganisation: z.string().optional().describe('Only with include:["actor"].'),
  actorTags: z.array(z.string()).optional().describe('Only with include:["actor"].'),
  team: z.boolean().optional().describe('Only with include:["actor"]. One of the workspace’s own.'),
  firstContribution: z
    .boolean()
    .optional()
    .describe(
      'Only with include:["status"], always true or false. Earliest observed initiated event across current identities, excluding team. History before backfill is unknown.',
    ),
  pendingReview: z
    .int()
    .optional()
    .describe('Only with include:["status"]. Open review items for the actor’s member.'),
  needsReply: z
    .boolean()
    .optional()
    .describe(
      'Only with include:["status"]. A question from outside the team that nothing has landed after, past the workspace’s reply window. False — never absent — when the connector recorded no thread: "we cannot tell" must not read as "nobody answered".',
    ),
});

// ---------------------------------------------------------------------------
// Tags, segments and custom fields (ADR 0023)
// ---------------------------------------------------------------------------

export const tagRef = z
  .string()
  .min(1)
  .describe('A tag, by name (case-insensitively) or by id. Names are what people use.');

export const segmentRef = z
  .string()
  .min(1)
  .describe('A segment, by name (case-insensitively) or by id.');

// ---------------------------------------------------------------------------
// Unmerge (ADR 0016): listing links, undoing one, splitting an identity out
//
// A merge is a link, so undoing one is removing a link, and the shapes say so
// rather than inventing an "unmerge" object. The one place this surface is
// opinionated is the default ordering of `list_links`: weakest first, because
// the auto-merges worth auditing are the ones the matcher was least sure about
// and a customer reading down the list should be able to stop when they stop
// looking wrong.
// ---------------------------------------------------------------------------

export const linkActor = z.object({
  type: z.string().describe('`system` for the matcher, `user`, `import` or `api`.'),
  id: z
    .string()
    .optional()
    .describe('Which one: an api key id, a user id, an import id. Absent for the matcher.'),
});

export const OpsConnectionView = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.string().describe('`github`, `slack`, `slack-export`, `discourse`, `csv`.'),
  status: z.string().describe('`active`, `paused` or `error`.'),
  lastEventAt: z.iso
    .datetime()
    .nullable()
    .describe('The newest activity this connection has ever carried.'),
  lastSuccessAt: z.iso.datetime().nullable().describe('When an ingest last finished cleanly.'),
  lastRun: z
    .object({
      kind: z.string(),
      status: z
        .string()
        .describe('`running`, `deferred` (waiting to retry), `succeeded` or `failed`.'),
      startedAt: z.iso.datetime(),
      finishedAt: z.iso.datetime().nullable(),
      error: z.string().nullable(),
    })
    .nullable()
    .describe('The most recent run, whatever its outcome. `null` when it has never been ingested.'),
});

// ---------------------------------------------------------------------------
// Organisations
// ---------------------------------------------------------------------------

export const organisationRef = z
  .string()
  .min(1)
  .describe('An organisation, by key ("domain:acme.io", "github:acme") or by id.');

// ---------------------------------------------------------------------------
// Routing to Slack
// ---------------------------------------------------------------------------

export const routingRuleRef = z
  .string()
  .min(1)
  .describe('A routing rule, by name (case-insensitively) or by id.');

export const DeliveryView = z.object({
  destinationName: z
    .string()
    .optional()
    .describe('Stored channel label with #, or the teammate’s display name.'),
  id: z.string().describe('The delivery id.'),
  ruleId: z.string().describe('The rule that asked for it.'),
  ruleName: z.string().describe('That rule’s name.'),
  activityId: z
    .string()
    .optional()
    .describe('The activity event it is about. Absent on a segment rule’s card.'),
  segment: z
    .object({
      id: z.string().describe('The segment.'),
      memberId: z.string().describe('Who moved.'),
      transition: z.enum(['entered', 'left']).describe('Which way.'),
      eventId: z.string().describe('The transition event it was about.'),
    })
    .optional()
    .describe('On a segment rule’s card: who entered or left which segment (ADR 0036).'),
  status: z
    .string()
    .describe(
      'pending, sent, failed, or skipped. `skipped` means the rule cannot post as configured and trying again will not help.',
    ),
  attempts: z.int().describe('Posts attempted, including the one in flight.'),
  channelId: z
    .string()
    .describe(
      'The conversation it went to. Empty on a DM whose conversation has not been opened yet.',
    ),
  channelName: z.string().optional().describe('That channel’s or person’s name, when known.'),
  userId: z
    .string()
    .optional()
    .describe('The person it is addressed to, when the rule names one rather than a channel.'),
  postedConnectionId: z
    .uuid()
    .optional()
    .describe(
      'The Slack or Teams connection that recorded the posting receipt. Older receipts may omit it.',
    ),
  slackTs: z
    .string()
    .optional()
    .describe(
      'Slack timestamp or Teams message ID after posting. It is also the handle for editing the message later, when the person it names turns out to be somebody we already knew.',
    ),
  error: z.string().optional().describe('Why the last attempt did not work.'),
  postedAt: z.iso.datetime().optional().describe('When it was posted.'),
  createdAt: z.iso.datetime().describe('When the rule matched.'),
  updatedAt: z.iso.datetime().describe('When it last changed.'),
});

export const PreviewScopeVersion = z.string().regex(/^[a-f0-9]{64}$/);
