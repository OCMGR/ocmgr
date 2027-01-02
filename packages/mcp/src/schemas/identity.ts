import { EmailUnmask } from '@ocmgr/engine';
import { z } from 'zod';

import {
  cursor,
  IdentityView,
  limit,
  linkActor,
  memberId,
  PreviewScopeVersion,
  sourceKind,
} from './shared.js';

// ---------------------------------------------------------------------------
// get_review_queue
// ---------------------------------------------------------------------------

export const ReviewCard = z.object({
  hasAvatar: z.boolean().optional().describe('A private stored thumbnail is available.'),
  identityId: z.string().describe('The identity on this side of the pair.'),
  label: z
    .string()
    .describe(
      '`source:externalId` for this side; an email address in the id is masked unless `unmask: "emails"` was asked for.',
    ),
  source: sourceKind.describe('Which source this side comes from.'),
  connectionName: z.string().optional().describe('That connection’s display name.'),
  memberId: z.string().describe('The member this side belongs to today.'),
  memberSize: z
    .int()
    .describe('How many accounts that member already holds. Facts added by hand are not accounts.'),
  name: z.string().optional().describe('Name as this source has it.'),
  handle: z.string().optional().describe('Handle as this source has it.'),
  emails: z
    .array(z.string())
    .describe(
      'Masked addresses (j***@domain): enough to compare domains, not to contact anyone. Full addresses only when `unmask: "emails"` was asked for.',
    ),
  company: z.string().optional().describe('Company as this source has it.'),
  title: z.string().optional().describe('Job title as this source has it.'),
  location: z.string().optional().describe('City and country as this source has it.'),
  avatarUrl: z
    .string()
    .optional()
    .describe(
      'Observed source avatar URL, retained as evidence. The UI uses hasAvatar and the authenticated stored-thumbnail route; it never hotlinks this URL',
    ),
  activity90d: z.int().describe('Events in the last 90 days: how alive this account is.'),
  firstSeen: z.iso.datetime().optional().describe('First seen on this source.'),
  lastSeen: z.iso.datetime().optional().describe('Last seen on this source.'),
});

export const ReviewSignal = z.object({
  signal: z.string().describe('Which signal fired: email, handle, name, avatar, location, ….'),
  variant: z.string().optional().describe('How it fired: equal, similar, hamming<=4, city, ….'),
  outcome: z.enum(['agree', 'disagree']).describe('Whether it argued for or against one person.'),
  weight: z
    .number()
    .describe(
      'Log-odds it contributed, after rarity scaling. Positive argues for the same person.',
    ),
  anchor: z
    .boolean()
    .describe('Whether this agreement is strong enough to count as an anchor for auto-linking.'),
  evidence: z.array(z.string()).describe('The values compared, with emails masked.'),
});

export const ReviewItemView = z.object({
  createdAt: z.iso.datetime().describe('When this pair entered the review queue.'),
  id: z.string().describe('The review item id; pass it to resolve_review_item.'),
  rank: z
    .int()
    .describe(
      "One-based priority position in the filtered queue, including the page offset. Sorting a page by judgment keeps each item's priority rank.",
    ),
  status: z.string().describe('open, skipped, accepted, rejected, linked or stale.'),
  score: z.number().describe('Probability the two sides are the same person, 0–1.'),
  priority: z.number().describe('score × recent activity: the queue order.'),
  tier: z.string().describe('deterministic (a rule matched) or probabilistic (weighted signals).'),
  rule: z
    .string()
    .optional()
    .describe('Which deterministic rule matched, when tier is deterministic.'),
  anchors: z
    .array(z.string())
    .describe('Signals whose agreement satisfied the anchor requirement.'),
  forcedReview: z
    .array(z.string())
    .describe('Why an otherwise auto-linkable pair was held back for a human.'),
  guards: z
    .array(z.string())
    .describe('Deterministic rules that matched but were blocked, and by what.'),
  gate: z
    .array(z.string())
    .describe('Gate rules that moved the decision away from what the score alone implied.'),
  evidence: z.array(z.string()).describe('One line per fact behind the score; emails masked.'),
  signals: z.array(ReviewSignal).describe('Per-signal contributions, strongest first.'),
  judgment: z
    .object({
      provider: z.string(),
      model: z.string(),
      question: z.string(),
      probability: z.number(),
      confidence: z.number().nullable(),
      at: z.string(),
      current: z.boolean().describe('False when the evidence has moved since the answer.'),
    })
    .optional()
    .describe(
      'What the instance judgment provider said about this pair (ADR 0035). A line on the card and nothing more: the score, the priority and the order are the matcher’s, nothing in this release acts on a judgment, and the field is absent for a workspace that has not switched one on.',
    ),
  a: ReviewCard.describe('One side of the pair.'),
  b: ReviewCard.describe('The other side.'),
  actions: z
    .object({
      merge: z.string().describe('Exactly what a merge decision would write, in words.'),
      notSame: z.string().describe('Exactly what a not_same decision would write, in words.'),
      skip: z.string().describe('Exactly what a skip decision would write, in words.'),
    })
    .describe(
      'What each decision does to this pair, so a decision can be explained before it is made.',
    ),
});

export const GetReviewQueueInput = z.strictObject({
  max_score: z.number().min(0).max(1).optional().describe('Exclusive upper score bound (0–1).'),
  connection: z
    .uuid()
    .optional()
    .describe('Only pairs with an identity from this connection on either side.'),
  min_score: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Only items scoring at or above this (0–1). Use it to skim the confident end first.'),
  status: z
    .enum(['open', 'skipped', 'accepted', 'rejected', 'linked', 'stale'])
    .optional()
    .describe('Which items to read. Defaults to "open" — the ones still waiting on a decision.'),
  limit: limit.optional(),
  cursor: cursor.optional(),
  sort: z
    .enum(['priority', 'jev'])
    .optional()
    .describe(
      'How to order the page: `priority` (the default — score × recent activity) or `jev`, a judgment provider’s probability, highest first, with unjudged items keeping their priority order behind them. A sort, not a decision.',
    ),
  unmask: EmailUnmask.optional().describe(
    'Return full email addresses instead of j***@domain. Automatically audited; repeats coalesce per actor, member and surface for 15 minutes. Off by default everywhere. Over REST it needs the `write` scope — a caller who may decide the pair may see what it is deciding on — and a human reviewer usually does need it, because "same person?" is often the question of whether two addresses are one mailbox. Ask for it only when a person is going to read the answer.',
  ),
});

export const GetReviewQueueOutput = z.object({
  oldestOpenAt: z.iso
    .datetime()
    .nullable()
    .describe('Oldest open item in the workspace, regardless of filters; null when none are open.'),
  items: z
    .array(ReviewItemView)
    .describe(
      'Pairs awaiting a decision, best first. Email addresses are masked throughout unless `unmask` asked otherwise.',
    ),
  total: z
    .int()
    .describe('How many items match the status, score bounds and connection, before the limit.'),
  limit: z.int().describe('The page size that was applied.'),
  status: z.string().describe('The status that was read.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

// ---------------------------------------------------------------------------
// explain_link
// ---------------------------------------------------------------------------

export const ExplainLinkInput = z.strictObject({
  member_id: memberId.describe('The member to explain. Merged ids are followed to the survivor.'),
});

export const LinkExplanationView = z.object({
  members: z
    .array(memberId)
    .optional()
    .describe('Member ids named by the operator when a manual link was made, in request order.'),
  linkId: z.string().describe('The link id; removing this link is how a merge is undone.'),
  aLabel: z
    .string()
    .describe('`source:externalId` of one end, with any email address in the id masked.'),
  bLabel: z.string().describe('`source:externalId` of the other end, masked the same way.'),
  a: z.string().describe('Identity id of one end.'),
  b: z.string().describe('Identity id of the other end.'),
  confidence: z.number().describe('Probability recorded when the link was made, 0–1.'),
  method: z
    .string()
    .describe(
      'How it was made: deterministic:<rule>, probabilistic, review (a human or agent decision), manual, import or undo.',
    ),
  pinned: z
    .boolean()
    .describe('Pinned links survive re-matching and cannot be removed by a system actor.'),
  createdBy: z
    .object({
      type: z.string().describe('system, user, import or api.'),
      id: z.string().optional().describe('Which user or client, when known.'),
    })
    .describe('Who made the link.'),
  createdAt: z.iso.datetime().describe('When it was made.'),
  removedAt: z.iso.datetime().optional().describe('Set when the link has been removed (a split).'),
  removedBy: z
    .object({
      type: z.string().describe('system, user, import or api.'),
      id: z.string().optional().describe('Which user or client, when known.'),
    })
    .optional()
    .describe('Who removed it.'),
  reason: z.string().optional().describe('Removal reason when undone, otherwise the merge reason.'),
  mergeReason: z
    .string()
    .optional()
    .describe('Why the accounts were joined, with addresses masked.'),
  removalReason: z.string().optional().describe('Why the link was undone.'),
  evidence: z.array(z.string()).describe('The facts behind the link, emails masked.'),
  signals: z
    .array(
      z.object({
        signal: z.string().describe('Which signal.'),
        variant: z.string().optional().describe('How it fired.'),
        outcome: z.string().describe('agree or disagree.'),
        weight: z.number().describe('Log-odds contributed.'),
      }),
    )
    .describe('Per-signal contributions as they stood when the link was made.'),
  gate: z
    .array(z.string())
    .describe('Gate rules that changed the decision away from what the score alone implied.'),
  guards: z
    .array(z.string())
    .describe('Deterministic rules that matched but were blocked, and by what.'),
  tier: z.string().optional().describe('deterministic or probabilistic, when recorded.'),
  rule: z.string().optional().describe('The deterministic rule that fired, when recorded.'),
  judgment: z
    .object({
      provider: z.string(),
      model: z.string(),
      question: z.string(),
      probability: z.number(),
      confidence: z.number().nullable(),
      at: z.string(),
      current: z.boolean().describe('False when the evidence has moved since the answer.'),
    })
    .optional()
    .describe(
      'What the instance judgment provider said about this pair, and when (ADR 0035). Never a reason the link exists — nothing in this release acts on a judgment — and absent on every link made by a workspace that has not switched one on.',
    ),
});

export const ExplainLinkOutput = z.object({
  memberId: z.string().describe('The member explained (the survivor, if the id had been merged).'),
  requestedMemberId: z
    .string()
    .optional()
    .describe('The id you passed, when it differed from the member that holds the identities now.'),
  identities: z.array(IdentityView).describe('The accounts that make up this member.'),
  links: z
    .array(LinkExplanationView)
    .describe(
      'Every link touching those accounts, oldest first, removed ones included — the full history of why this is one person.',
    ),
  openReviewItems: z
    .array(
      z.object({
        id: z.string().describe('Review item id; decide it with resolve_review_item.'),
        a: z.string().describe('Identity id of one side.'),
        b: z.string().describe('Identity id of the other side.'),
        score: z.number().describe('Probability the pair is the same person.'),
        status: z.string().describe('open or skipped.'),
      }),
    )
    .describe('Pairs still proposing to attach something else to this member.'),
});

// ---------------------------------------------------------------------------
// resolve_review_item
// ---------------------------------------------------------------------------

export const ResolveReviewItemInput = z.strictObject({
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'Run the real decision and roll it back. A merge includes its resulting member and segment preview; nothing is persisted or relabelled.',
    ),
  id: z.uuid().describe('The review item id from get_review_queue.'),
  decision: z
    .enum(['merge', 'not_same', 'skip'])
    .describe(
      '"merge": the two accounts are the same person — writes one link and merges the members (reversible by removing the link). "not_same": they are different people — records negative assertions so no future match run proposes them again (revocable). "skip": defer; the item comes back only when its score climbs by 0.10.',
    ),
  /**
   * Optional so a queue worked with M/N/S needs no sentence on every keypress;
   * the engine accepts `reason ?? null`.
   */
  reason: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Why you decided this, in one sentence. Optional, and worth giving: it is stored on the link, the assertions and the audit row, and it is what the next person reads.',
    ),
});

const ReviewSegmentPreview = z.object({
  id: z.uuid(),
  name: z.string(),
  before: z.int(),
  after: z.int(),
});
export const ReviewMergePreview = z.object({
  member: z.object({
    name: z.string(),
    sources: z.array(z.string()),
    organisation: z.object({ key: z.string(), name: z.string() }).optional(),
  }),
  segments: z.object({
    entered: z.array(ReviewSegmentPreview),
    left: z.array(ReviewSegmentPreview),
  }),
});

const ReviewedAccount = z.object({ identityId: z.string(), memberId: z.string() });

export const ResolveReviewItemOutput = z.object({
  dryRun: z
    .boolean()
    .optional()
    .describe(
      'True means the decision was simulated and rolled back; status and preview describe what would happen.',
    ),
  preview: ReviewMergePreview.optional(),
  reviewItemId: z.string().describe('The item decided.'),
  decision: z.string().describe('The decision that was applied.'),
  status: z
    .string()
    .describe(
      'The resulting status: accepted, rejected or skipped. With dryRun, this is only the proposed status.',
    ),
  alreadyDecided: z
    .boolean()
    .describe('True when the item already carried this decision, so nothing new was written.'),
  a: ReviewedAccount.describe('The first account of the pair, and the member it was on.'),
  b: ReviewedAccount.describe('The second account of the pair, and the member it was on.'),
  memberId: z.string().optional().describe('After a merge: the member that now holds both sides.'),
  linkId: z
    .string()
    .optional()
    .describe('After a merge: the link that was written. Remove it to undo.'),
  negativeAssertions: z
    .int()
    .optional()
    .describe('After not_same: how many identity pairs were asserted apart.'),
  negativeGroupId: z
    .string()
    .optional()
    .describe(
      'After not_same: the assertion group. In a batch this is also its audit group, which an admin can reverse with undo_bulk_action. For a single decision, merge_members with override_assertion revokes the assertions between the members.',
    ),
  skippedAtScore: z
    .number()
    .optional()
    .describe('After skip: the score the reopen rule measures against.'),
  auditIds: z.array(z.string()).describe('The audit rows this decision wrote.'),
  profilesRebuilt: z.int().describe('Member golden records recomputed as a result.'),
});

export const ResolveReviewItemsInput = ResolveReviewItemInput.omit({ id: true }).extend({
  ids: z
    .array(z.uuid())
    .min(1)
    .max(500)
    .refine(
      (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
      'Review item ids must be distinct.',
    )
    .describe('Between 1 and 500 distinct review item ids.'),
});
export const ResolveReviewItemsOutput = z.object({
  dryRun: z
    .boolean()
    .optional()
    .describe(
      'True means the decision was simulated and rolled back; status and preview describe what would happen.',
    ),
  groupId: z
    .uuid()
    .optional()
    .describe(
      'Audit group to reverse with undo_bulk_action (admin); absent on dry runs or when nothing changed.',
    ),
  decided: z.array(ResolveReviewItemOutput),
  refused: z.array(
    z.object({ id: z.uuid(), code: z.enum(['CONFLICT', 'NOT_FOUND']), message: z.string() }),
  ),
  memberIdsChanged: z.array(z.uuid()),
  auditIds: z.array(z.uuid()),
  profilesRebuilt: z.int(),
  preview: z.array(z.object({ id: z.uuid(), preview: ReviewMergePreview })).optional(),
});

/**
 * `merge_members` (ADR 0036, decision 8): a person says two members are one.
 * `write`, with an optional reason. Undoing its pinned link still needs `admin` and a reason.
 */
export const MergeMembersInput = z.strictObject({
  member_id: memberId.describe('One of the two members. A merged-away id follows to its survivor.'),
  other_member_id: memberId.describe('The other member: the same person, by your account.'),
  reason: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .describe(
      'Optional explanation of why they are one person. When supplied, it is stored on the link and audit row.',
    ),
  override_assertion: z
    .boolean()
    .optional()
    .describe(
      'Somebody has said these two are not the same person, and you are overruling them. The assertion is revoked (never deleted) with any supplied reason. Without it, a standing "not the same" refuses the merge.',
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'Write nothing. Returns `preview`: whether the real call would merge or be refused and why, each standing "not the same" (who, when, reason), and the account count against the matcher cap.',
    ),
});
export const MergeMembersPreview = z.object({
  wouldMerge: z.boolean().describe('The real call, with the same arguments, would write the link.'),
  refusal: z
    .object({
      reason: z.enum(['not_same', 'erased', 'no_accounts']),
      message: z.string(),
      hint: z.string(),
    })
    .optional()
    .describe('Why the real call would be refused. Absent when it would not be.'),
  notSame: z
    .array(
      z.object({
        groupId: z.uuid(),
        byType: z.string().describe('user, api_key, system or import.'),
        byId: z.string().optional(),
        at: z.iso.datetime(),
        reason: z.string().optional(),
      }),
    )
    .describe('Standing "not the same" decisions between the two, newest first.'),
  accounts: z
    .object({
      before: z.tuple([z.int(), z.int()]),
      after: z.int(),
      matcherCap: z
        .int()
        .describe(
          'Explicit merges are not capped; past this the matcher sends further matches for the member to review.',
        ),
    })
    .optional(),
});
export const MergeMembersOutput = z.object({
  memberId: z.uuid().describe('The member that holds both now.'),
  merged: z
    .tuple([z.uuid(), z.uuid()])
    .describe('The two members as named, after following earlier merges.'),
  linkId: z
    .uuid()
    .optional()
    .describe('The pinned manual link. Undo it with unmerge_link (admin, with a reason).'),
  method: z.literal('manual'),
  pinned: z.literal(true),
  alreadyMerged: z.boolean().describe('They were already one member; nothing was written.'),
  assertionsRevoked: z
    .number()
    .int()
    .describe('"Not the same" rows revoked by override_assertion; 0 otherwise.'),
  auditIds: z.array(z.uuid()),
  profilesRebuilt: z.number().int(),
  dryRun: z.literal(true).optional().describe('Set on a dry run: nothing was written.'),
  preview: MergeMembersPreview.optional().describe('Only with dry_run.'),
});

export const LinkView = z.object({
  linkId: z.string().describe('The link id; pass it to unmerge_link to undo this merge.'),
  memberId: z.string().describe('The member this link currently holds together.'),
  aIdentityId: z.string().describe('One side, as an identity id.'),
  bIdentityId: z.string().describe('The other side, as an identity id.'),
  aLabel: z
    .string()
    .describe(
      '`source:externalId` for the a side, e.g. `github:octocat`; an email address in the id is masked.',
    ),
  bLabel: z.string().describe('`source:externalId` for the b side, masked the same way.'),
  confidence: z.number().describe('0–1, as the matcher scored the pair when it linked them.'),
  method: z
    .string()
    .describe('How it was decided: `deterministic`, `probabilistic`, `manual`, `import`.'),
  pinned: z.boolean().describe('Pinned links refuse removal by system and import actors.'),
  createdBy: linkActor.describe('Who or what made this merge.'),
  createdAt: z.iso.datetime().describe('When the merge was made (ISO 8601).'),
  removedAt: z.iso.datetime().optional().describe('Set when this merge has already been undone.'),
  removedBy: linkActor.optional().describe('Who undid it.'),
  reason: z.string().optional().describe('Removal reason when undone, otherwise the merge reason.'),
  mergeReason: z
    .string()
    .optional()
    .describe('Why the accounts were joined, with addresses masked.'),
  removalReason: z.string().optional().describe('Why the link was undone.'),
  evidence: z
    .array(z.string())
    .describe(
      'What the scorer recorded at link time, one line per fact — "same email hash", "handle equal, rarity 0.94". Reads as evidence, contains no addresses.',
    ),
});

export const ListLinksInput = z.strictObject({
  connection_id: z
    .uuid()
    .optional()
    .describe(
      'Only merges with an account from this source on either side; also accepted by bulk_unmerge.filter.',
    ),
  until: z.iso.datetime().optional().describe('Only merges made at or before this instant.'),
  member_id: z
    .uuid()
    .optional()
    .describe('Only the links holding this member together. Merged ids follow to the survivor.'),
  created_by: z
    .enum(['system', 'user', 'import', 'api', 'operator', 'scim'])
    .optional()
    .describe(
      'Only merges made by this kind of actor. `system` is the auto-merges — the ones a wrong-merge audit is about.',
    ),
  method: z
    .string()
    .optional()
    .describe(
      'Only merges decided this way: `deterministic`, `probabilistic`, `manual`, `import`.',
    ),
  since: z.iso
    .datetime()
    .optional()
    .describe('Only merges made at or after this instant, e.g. the start of last night’s run.'),
  max_confidence: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe('Only merges at or below this confidence. 0.9 is a reasonable audit floor.'),
  include_removed: z
    .boolean()
    .optional()
    .describe(
      'Include merges already undone, so a history read shows both halves. Off by default.',
    ),
  order: z
    .enum(['weakest', 'newest'])
    .optional()
    .describe(
      '`weakest` (default) is lowest confidence first, the order to audit in. `newest` is most recent first, the order to check a run in.',
    ),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListLinksOutput = z.object({
  links: z.array(LinkView).describe('The matching merges, in the order asked for.'),
  total: z.int().describe('How many match the filters in total, not just on this page.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const UnmergeLinkInput = z.strictObject({
  link_id: z
    .uuid()
    .describe(
      'The link to remove, as list_links or explain_link reports it. This undoes one merge.',
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Why. Stored on the link and on the audit row, and it is what the next person who wonders will read. Required for every undo.',
    ),
  allow_relink: z
    .boolean()
    .optional()
    .describe(
      'Let the matcher propose this pair again. By default an undo that actually separates two accounts also records that they are not the same person — otherwise the next match run re-creates exactly the merge you just undid. Pass true when the merge was undone because the evidence was thin rather than because they are definitely different people.',
    ),
});

export const UnmergeLinkOutput = z.object({
  linkId: z.string().describe('The link that was removed.'),
  removed: z
    .boolean()
    .describe('False when it had already been removed, in which case nothing was written.'),
  memberId: z.string().describe('The member the link used to hold together.'),
  members: z
    .array(z.string())
    .describe(
      'The members that exist now. One id means the pair is still one person — other links were holding it together — and two means it really split.',
    ),
  a: z.string().describe('One side, as `source:externalId`.'),
  b: z.string().describe('The other side.'),
  negativeGroupId: z
    .string()
    .optional()
    .describe(
      'Set when the undo also recorded that these two are not the same person — which is the default whenever the removal actually separated them. Until it is revoked the matcher will not propose the pair again; merge_members with override_assertion is what revokes it, for a pair that is one person after all. Absent when `allow_relink` was passed, when other links still hold the pair in one member, or when something already said so.',
    ),
  auditIds: z
    .array(z.string())
    .describe('The audit rows written, which is what names this action if it is itself undone.'),
});

export const SplitIdentityInput = z.strictObject({
  dry_run: z.boolean().optional().describe('Preview the split and roll back every change.'),
  member_id: z
    .uuid()
    .describe('The member to pull an account out of. Merged ids follow to the survivor.'),
  identity_id: z
    .uuid()
    .describe(
      'The account to pull out, as get_member or explain_link reports it. Every open link touching it is removed in one action.',
    ),
  reason: z.string().min(1).optional().describe('Why. Stored on the audit row.'),
  never_again: z
    .boolean()
    .optional()
    .describe(
      'Also record that this account is not any of its former siblings, so the matcher stops re-proposing it. Off by default: an account split because the evidence was thin should still be reconsidered when better evidence arrives.',
    ),
});

export const SplitIdentityOutput = z.object({
  dryRun: z.boolean().optional(),
  identityId: z.string().describe('The account that was pulled out.'),
  label: z.string().describe('`source:externalId` for it.'),
  fromMemberId: z.string().describe('The member it was part of.'),
  toMemberId: z.string().describe('The member it is on its own now.'),
  members: z.array(z.string()).describe('Every resulting member, including separated siblings.'),
  linksRemoved: z.int().describe('How many merges had to be undone to get it out.'),
  negativeGroupId: z
    .string()
    .optional()
    .describe(
      'Set when `never_again` was asked for and the account had former siblings: merge_members with override_assertion revokes them, for an account that belongs with a former sibling after all. Absent when it was already on its own, since nothing was asserted.',
    ),
  auditIds: z.array(z.string()).describe('The audit rows written.'),
});

// ---------------------------------------------------------------------------
// Bulk unmerge
// ---------------------------------------------------------------------------

/**
 * The selection, which is deliberately `list_links`'s filters and nothing more.
 *
 * "Show me what this would undo" and "undo it" therefore take the same words,
 * so an agent can read the rows, decide, and pass the identical filter to the
 * write — instead of translating between two vocabularies and hoping they mean
 * the same thing.
 *
 * There is no `ingest_run` or `match_run` here, and that is honest rather than
 * missing: a link carries no run id, because the matcher makes it some time
 * *after* an ingest, out of keys several ingests wrote. A run is selected by
 * the window it ran in (`since`/`until`) and, for an import, the connection its
 * accounts came from.
 */
export const BulkUnmergeFilter = z
  .strictObject({
    member_id: z
      .uuid()
      .optional()
      .describe('Only merges holding this member together. Merged ids follow to the survivor.'),
    connection_id: z
      .uuid()
      .optional()
      .describe(
        'Only merges with an account from this connection on either side. This is how "undo what that CSV import merged" is spelled — a link has no import id of its own.',
      ),
    created_by: z
      .enum(['system', 'user', 'import', 'api', 'operator', 'scim'])
      .optional()
      .describe(
        'Only merges made by this kind of actor. `system` is the matcher, which is what a bad-run undo almost always means.',
      ),
    method: z
      .string()
      .refine((method) => method.trim() !== '', 'Provide a merge method or omit it.')
      .optional()
      .describe('Only merges decided this way: `deterministic`, `probabilistic`, `manual`.'),
    since: z.iso
      .datetime()
      .optional()
      .describe(
        'Only merges made at or after this instant — the start of the run that went wrong.',
      ),
    until: z.iso
      .datetime()
      .optional()
      .describe(
        'Only merges made at or before this instant. Without it the window is open at the top and also catches every merge made by hand since.',
      ),
    max_confidence: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Only merges at or below this confidence, e.g. 0.9 to leave the certain ones.'),
  })
  .describe('Which merges to undo. At least one field; an empty filter is refused.');

export const BulkUnmergeInput = z.strictObject({
  scope_version: PreviewScopeVersion.optional().describe(
    'On confirmation pass scopeVersion to require the same removable links.',
  ),
  filter: BulkUnmergeFilter,
  reason: z
    .string()
    .min(1)
    .describe(
      'Why. Required — unlike a single undo — because the audit trail’s answer to "why is this community suddenly two thousand people bigger" must not be blank. Stored on every removal in the batch.',
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'Preview without writing. Pass until back in filter.until and scopeVersion in scope_version.',
    ),
  allow_relink: z
    .boolean()
    .optional()
    .describe(
      'Leave every separated pair open to being merged again. By default the batch records that the pairs it actually separated are not the same people, so the next match run does not simply put them back.',
    ),
  force: z
    .boolean()
    .optional()
    .describe(
      'Include merges somebody pinned. Off by default: a pin is a person’s explicit decision, so a filter that happens to catch one leaves it alone and counts it rather than overruling them.',
    ),
  preview_limit: z
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Rows of preview to return, 1–200. Defaults to 25.'),
});

export const BulkUnmergeOutput = z.object({
  until: z.iso.datetime().optional().describe('Inclusive upper bound used for this dry run.'),
  scopeVersion: PreviewScopeVersion.optional().describe(
    'Digest of the removable link IDs on a dry run.',
  ),
  groupId: z
    .string()
    .optional()
    .describe(
      'The one id this whole action answers to. Pass it to undo_bulk_action to put every one of these merges back. Absent on a dry run, which wrote nothing to name.',
    ),
  dryRun: z.boolean().describe('True when nothing was written.'),
  selected: z.int().describe('Merges the filter matched, pinned ones included.'),
  erased: z.int().describe('Otherwise eligible links left intact because an endpoint is erased.'),
  removed: z.int().describe('Merges actually undone.'),
  pinned: z
    .int()
    .describe('Matched but left alone because somebody pinned them. Pass force to include them.'),
  separated: z
    .int()
    .describe(
      'Pairs the batch actually pulled apart. Lower than `removed` when other links still held some of them together, which is the honest answer rather than an implied split.',
    ),
  members: z.array(z.string()).describe('The members this touched, as they stand afterwards.'),
  preview: z
    .array(LinkView)
    .describe('A page of the merges in question, weakest first — the order to read them in.'),
});

export const UndoBulkActionInput = z.strictObject({
  group_id: z
    .uuid()
    .describe(
      'The `groupId` a bulk undo, review batch or reversal returned. Every audit row of that action carries it, so `list_audit` shows it too.',
    ),
  reason: z
    .string()
    .min(1)
    .optional()
    .describe('Why the batch is being reversed. Stored on every row this writes.'),
  allow_relink: z
    .boolean()
    .optional()
    .describe(
      'When reversing added merges, omit new not-same assertions for separated pairs. Explicit assertion revocations in the group are still reversed.',
    ),
});

export const UndoBulkActionOutput = z.object({
  undoneGroupId: z.string().describe('The action that was reversed.'),
  groupId: z
    .string()
    .describe(
      'The audit group for this attempt. Pass it back to undo_bulk_action to reverse any changes.',
    ),
  unchanged: z
    .literal(true)
    .optional()
    .describe('Nothing was changed. The group records the attempt only.'),
  reviewsChanged: z.int().optional().describe('Review skips reversed or reapplied.'),
  skippedReviewItemIds: z
    .array(z.uuid())
    .optional()
    .describe('Reviews left alone because their state or accounts changed.'),
  relinked: z.int().describe('Merges put back.'),
  removed: z
    .int()
    .describe('Merges taken away again, when the group being undone was itself an undo.'),
  revoked: z
    .int()
    .describe('“Not the same person” assertions revoked, which is what lets the re-merge happen.'),
  skipped: z
    .array(
      z.object({
        linkId: z.string(),
        reason: z
          .string()
          .describe('Why nothing was done: already undone, merged again since, or no longer here.'),
      }),
    )
    .describe('Rows of the group that could not be reversed, each with the reason.'),
  members: z.array(z.string()).describe('The members this touched, as they stand afterwards.'),
});

export const ClassifyNonPersonAccountsInput = z.strictObject({
  dry_run: z
    .boolean()
    .optional()
    .describe(
      'Count what would change without writing anything. Do this first: the counts it returns are what the real call applies, because both make the same selection.',
    ),
  include_cleared: z
    .boolean()
    .optional()
    .describe(
      'Also classify accounts somebody cleared with clear_non_person_account. Off by default: a person who said an account is human is not overruled by a re-run.',
    ),
});
export const ClassifyNonPersonAccountsOutput = z.object({
  dryRun: z.boolean(),
  evidencedAccounts: z
    .number()
    .describe('Accounts on any connection that Slack’s own user list says are bots.'),
  classifiedAccounts: z
    .number()
    .describe('Accounts this call classifies (or would, on a dry run).'),
  alreadyClassifiedAccounts: z.number(),
  clearedByPersonAccounts: z
    .number()
    .describe('Accounts left alone because somebody cleared them.'),
  excludedMembers: z
    .number()
    .describe('Members this call takes out of community counts (or would, on a dry run).'),
  excludedMemberIds: z.array(z.uuid()).describe('The first 100 of them.'),
  organisationDissolves: z
    .number()
    .describe(
      'Records in a customer’s CRM or warehouse this call queues to dissolve (or would, on a dry run), because the company it describes would have nobody left but staff and bots. Check this before applying.',
    ),
  organisationDissolveIds: z
    .array(z.uuid())
    .describe('The first 100 organisations those records describe.'),
  mixedMembers: z
    .number()
    .describe(
      'Members holding a bot account and another that nothing says is a bot. Flagged, not changed: they stay in community counts.',
    ),
  mixedMemberIds: z.array(z.uuid()).describe('The first 100 of them.'),
  connectionsWithoutEvidence: z
    .array(z.uuid())
    .describe(
      'Slack connections with no evidence yet. Upload the export ZIP again, or re-walk the API connection with run_backfill from the start, then call this again.',
    ),
});
export const ClearNonPersonAccountInput = z.strictObject({
  member_id: z.uuid().describe('The member to count as community again. Merged ids follow.'),
  reason: z.string().min(1).optional().describe('Why, for the audit trail.'),
});
export const ClearNonPersonAccountOutput = z.object({
  memberId: z.uuid(),
  clearedAccounts: z.number().describe('Their accounts this call cleared.'),
});
