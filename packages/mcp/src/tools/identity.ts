import {
  auditEmailReveal,
  bulkUnmerge,
  classifyNonPersonAccounts,
  clearNonPersonAccount,
  decodeCursor,
  encodeCursor,
  explainMember,
  listLinks,
  loadReviewQueue,
  mergeMembers,
  RequestRefusedError,
  resolveReviewItem,
  resolveReviewItems,
  splitMemberIdentity,
  undoGroup,
  unmergeLink,
} from '@ocmgr/engine';
import { ToolAccessError } from '../context.js';
import {
  ExplainLinkInput,
  ExplainLinkOutput,
  GetReviewQueueInput,
  GetReviewQueueOutput,
  ListLinksInput,
  ListLinksOutput,
  MergeMembersInput,
  MergeMembersOutput,
  ResolveReviewItemInput,
  ResolveReviewItemOutput,
  ResolveReviewItemsInput,
  ResolveReviewItemsOutput,
  SplitIdentityInput,
  SplitIdentityOutput,
  UnmergeLinkInput,
  UnmergeLinkOutput,
} from '../schemas.js';
import {
  BulkUnmergeInput,
  BulkUnmergeOutput,
  ClassifyNonPersonAccountsInput,
  ClassifyNonPersonAccountsOutput,
  ClearNonPersonAccountInput,
  ClearNonPersonAccountOutput,
  UndoBulkActionInput,
  UndoBulkActionOutput,
} from '../schemas-tail.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import {
  defineTool,
  READ,
  relabelCards,
  requireBulkAdmin,
  reviewItemView,
  WRITE,
} from './shared.js';

export const get_review_queue = defineTool({
  name: 'get_review_queue',
  privacy: TOOL_PRIVACY.get_review_queue,
  title: 'Get the review queue',
  description:
    'Pairs of accounts the matcher could not decide by itself, best first (score × recent activity). Each item puts the two identities side by side, with the per-signal score breakdown, the evidence lines behind it, the gate rules and guards that held it back, and a plain-English note of exactly what merge / not the same / skip would each write. Email addresses are masked (j***@domain) — enough to compare domains, not to contact anyone — unless you pass `unmask: "emails"`, which you should do only when a person is going to read the answer and needs whole addresses to judge the match. Every unmasked read is automatically audited, coalesced per actor, member and surface for 15 minutes. Read an item here, then decide it with resolve_review_item.',
  input: GetReviewQueueInput,
  output: GetReviewQueueOutput,
  annotations: READ('Get the review queue'),
  write: false,
  cli: 'ocmgr review list',
  route: 'GET /v1/review',
  handler: async (ctx, input) => {
    if (input.unmask === 'emails' && !ctx.writeEnabled)
      throw new ToolAccessError('FORBIDDEN', 'unmask=emails needs the write scope');
    const offset = decodeCursor(input.cursor);
    const limit = input.limit ?? 25;
    const queue = await ctx.run(async (tx) => {
      const page = await loadReviewQueue(tx, {
        limit,
        offset,
        status: input.status ?? 'open',
        // Masked unless this call said otherwise: the flag is per-request, so
        // an agent that never asks never sees an address.
        masking: input.unmask !== 'emails',
        ...(input.sort !== undefined ? { sort: input.sort } : {}),
        ...(input.max_score === undefined ? {} : { maxScore: input.max_score }),
        ...(input.connection === undefined ? {} : { connection: input.connection }),
        ...(input.min_score !== undefined ? { minScore: input.min_score } : {}),
      });
      if (input.unmask === 'emails')
        await auditEmailReveal(
          tx,
          page.items.flatMap((item) => [item.a.memberId, item.b.memberId]),
          ctx.actor,
          ctx.surface ?? 'mcp',
        );
      return page;
    });
    const items = queue.items.map(reviewItemView);
    return {
      items,
      total: queue.total,
      oldestOpenAt: queue.oldestOpenAt,
      limit,
      status: queue.status,
      ...(offset + items.length < queue.total && items.length > 0
        ? { nextCursor: encodeCursor(offset + items.length) }
        : {}),
    };
  },
});

export const explain_link = defineTool({
  name: 'explain_link',
  privacy: TOOL_PRIVACY.explain_link,
  title: 'Explain why a member is one person',
  description:
    'Why these accounts are treated as one person. Returns every link between the member’s identities with the evidence behind it, the method (a deterministic rule, a probabilistic score, a review decision, a manual link), who made it, whether it is pinned, and the gate rules that changed the decision from what the score alone implied. Removed links are included with the reason they were removed, so this answers "why were these joined" and "why were they separated" alike. Read this before proposing any merge or split.',
  input: ExplainLinkInput,
  output: ExplainLinkOutput,
  annotations: READ('Explain why a member is one person'),
  write: false,
  cli: 'ocmgr members explain',
  route: 'GET /v1/members/{id}/explain',
  // Addresses in the evidence and in an account id are masked by the engine.
  handler: (ctx, input) => ctx.run((tx) => explainMember(tx, input.member_id)),
});

export const resolve_review_item = defineTool({
  name: 'resolve_review_item',
  privacy: TOOL_PRIVACY.resolve_review_item,
  title: 'Decide a review item',
  description:
    'Decide one pair from the review queue. "merge" writes a single link and merges the two members — reversible by removing that link. "not_same" records that they are different people, which stops every future match run from proposing the pair again — revocable as one group. "skip" defers the item until its score climbs. Nothing is deleted by any of the three. A `reason` is optional and worth giving: it is stored on the link, the assertions and the audit row, and it is what the next person reads. Deciding the same item the same way twice is safe; deciding it the other way after it is settled is refused. With dry_run, the real decision is rolled back; merges include a resulting-member and community segment preview, and nothing is emitted or relabelled.',
  input: ResolveReviewItemInput,
  output: ResolveReviewItemOutput,
  annotations: { ...WRITE('Decide a review item', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr review decide',
  route: 'POST /v1/review/{id}:decide',
  handler: async (ctx, input) => {
    const result = await ctx.run((tx) =>
      resolveReviewItem(tx, {
        reviewItemId: input.id,
        ...(input.dry_run === undefined ? {} : { dryRun: input.dry_run }),
        decision: input.decision,
        // Spread rather than passed: `reason` is optional on both sides, and
        // under `exactOptionalPropertyTypes` "absent" and "present and
        // undefined" are different types.
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        actor: ctx.actor,
      }),
    );
    // A merge can make a posted card's account belong to another member;
    // `route.relabel` updates the card to name that member.
    if (!input.dry_run && result.linkId)
      await relabelCards(ctx, [result.memberId, result.a.memberId, result.b.memberId]);
    return result;
  },
});

export const resolve_review_items = defineTool({
  name: 'resolve_review_items',
  privacy: TOOL_PRIVACY.resolve_review_items,
  title: 'Decide a batch of review items',
  description:
    'Decide 1–500 distinct review pairs as one reversible audit group. Each pair uses the single-item merge, not_same or skip checks; conflicts and missing items are reported without stopping the rest. Repeated decisions are safe. An admin can reverse the group with undo_bulk_action. With dry_run, the whole batch is rolled back and each merge includes its resulting-member and community segment preview; nothing is emitted or relabelled.',
  input: ResolveReviewItemsInput,
  output: ResolveReviewItemsOutput,
  annotations: { ...WRITE('Decide a batch of review items', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr review decide',
  route: 'POST /v1/review:decide',
  handler: async (ctx, input) => {
    const result = await ctx.run((tx) =>
      resolveReviewItems(tx, {
        ids: input.ids,
        decision: input.decision,
        actor: ctx.actor,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.dry_run === undefined ? {} : { dryRun: input.dry_run }),
      }),
    );
    if (!input.dry_run) await relabelCards(ctx, result.memberIdsChanged);
    return result;
  },
});

export const merge_members = defineTool({
  name: 'merge_members',
  privacy: TOOL_PRIVACY.merge_members,
  title: 'Say two members are one person',
  description:
    'Merge two members because you know they are the same person, whether or not the matcher ever proposed them — the review queue decides the pairs the matcher found; this is for the ones it did not. It writes one pinned manual link (method "manual", confidence 1) through the same path a review decision uses, with any supplied reason on the link and audit row, and rebuilds the golden record. The reason is optional. Explicit merges have no account cap. Pinned means the matcher and imports cannot undo it; a person can, with unmerge_link, the admin scope and a reason — and that undo records that the two are not the same. Refused when somebody has already said the two are not the same person, unless override_assertion is true (the assertion is revoked, not deleted), or when either member was erased (redact_member). Naming the same member twice is a mistake and refused; two ids that already lead to one member write nothing and say `alreadyMerged`. With dry_run nothing is written: `preview` says whether the real call would be refused and why, so a person sees an earlier "not the same" before overruling it. Nothing is deleted: it is a link, listed in the member’s History.',
  input: MergeMembersInput,
  output: MergeMembersOutput,
  annotations: { ...WRITE('Say two members are one person', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr members merge',
  route: 'POST /v1/members/{id}/merge',
  handler: async (ctx, input) => {
    const result = await ctx.run((tx) =>
      mergeMembers(tx, {
        memberId: input.member_id,
        otherMemberId: input.other_member_id,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.override_assertion !== undefined
          ? { overrideAssertion: input.override_assertion }
          : {}),
        ...(input.dry_run === true ? { dryRun: true } : {}),
        actor: ctx.actor,
      }),
    );
    // Cards already posted about either side now name somebody we know.
    if (result.dryRun !== true) await relabelCards(ctx, [result.memberId, ...result.merged]);
    return result;
  },
});

export const list_links = // -------------------------------------------------------------------------
  // Unmerge (ADR 0016)
  //
  // A customer whose graph merged two people wrongly must be able to fix it
  // themselves. Every merge is a link row with an actor and evidence, so these
  // tools can remove links while keeping the decision history.
  //
  // Two of them are writes and neither sets `destructiveHint`: removing a link
  // is a soft removal with the remover and the reason recorded, and the audit
  // row it writes is itself the thing a later undo names.
  // -------------------------------------------------------------------------

  defineTool({
    name: 'list_links',
    privacy: TOOL_PRIVACY.list_links,
    title: 'List merges',
    description:
      'List the merges holding this community together, so you can audit them. Each row is one link: which two accounts, how confident the matcher was, what evidence it had, who or what decided, and when. The default order is weakest first, which is the order to audit in — read down it until the merges stop looking wrong and stop there. Filter by created_by=system for the auto-merges, by since for one night’s run, or by member_id for one person. Pass a link id to unmerge_link to undo that merge.',
    input: ListLinksInput,
    output: ListLinksOutput,
    annotations: READ('List merges'),
    write: false,
    cli: 'ocmgr merge list',
    route: 'GET /v1/links',
    handler: (ctx, input) =>
      ctx.run((tx) =>
        listLinks(tx, {
          ...(input.connection_id !== undefined ? { connectionId: input.connection_id } : {}),
          ...(input.until !== undefined ? { until: input.until } : {}),
          ...(input.member_id !== undefined ? { memberId: input.member_id } : {}),
          ...(input.created_by !== undefined ? { createdBy: input.created_by } : {}),
          ...(input.method !== undefined ? { method: input.method } : {}),
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.max_confidence !== undefined ? { maxConfidence: input.max_confidence } : {}),
          ...(input.include_removed !== undefined ? { includeRemoved: input.include_removed } : {}),
          ...(input.order !== undefined ? { order: input.order } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        }),
      ),
  });

export const unmerge_link = defineTool({
  name: 'unmerge_link',
  privacy: TOOL_PRIVACY.unmerge_link,
  title: 'Undo one merge',
  description:
    'Undo one merge: remove the link and re-split the member into whatever the remaining links still hold together. Removing one link is not always a split — a member held together by four links loses one and stays one person — so the result says which members exist afterwards rather than assuming. Notes, tags, segments and custom values that the merge moved go back with their account; what was added since stays with the member that keeps its id. When it does separate them, it also records that they are not the same person, so the next match run does not re-create the merge; pass allow_relink to leave the pair open to reconsideration instead. Already-removed links are a no-op, not an error. The removal is soft: the row keeps who removed it and why. A pinned merge is somebody’s explicit decision: undoing one needs the admin scope and a `reason`, and without admin — which a stdio server never holds — it is refused as CONFLICT.',
  input: UnmergeLinkInput,
  output: UnmergeLinkOutput,
  annotations: { ...WRITE('Undo one merge', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr merge undo',
  route: 'DELETE /v1/links/{id}',
  handler: async (ctx, input) => {
    const result = await ctx.run((tx) =>
      unmergeLink(tx, input.link_id, {
        by: ctx.actor,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.allow_relink !== undefined ? { allowRelink: input.allow_relink } : {}),
        // A pinned merge needs more than `write`; see `ToolContext.adminEnabled`.
        allowPinned: ctx.adminEnabled,
      }),
    );
    await relabelCards(ctx, [result.memberId, ...result.members]);
    return result;
  },
});

export const split_identity = defineTool({
  name: 'split_identity',
  privacy: TOOL_PRIVACY.split_identity,
  title: 'Split an account out of a member',
  description:
    'Pull one source account out of a member, removing every open link touching it in a single action. Use it when a person has collected several accounts and one of them is somebody else — undoing four merges in the right order is the same outcome and a worse way to get there. Labels and notes that a merge moved go back with the account. The account must be one of the named member’s own; splitting one out of a different member is refused. never_again additionally records that this account is not any of its former siblings, so the matcher stops re-proposing it; leave it off when the account was split because the evidence was thin rather than because it is definitely a different person. A pinned merge holding the account in place is somebody’s explicit decision: removing one needs the admin scope and a `reason`, and without admin — which a stdio server never holds — it is refused as CONFLICT.',
  input: SplitIdentityInput,
  output: SplitIdentityOutput,
  annotations: { ...WRITE('Split an account out of a member', false), openWorldHint: true },
  write: true,
  cli: 'ocmgr merge split',
  route: 'POST /v1/members/{id}/split',
  handler: async (ctx, input) => {
    const result = await ctx.run((tx) =>
      splitMemberIdentity(tx, input.identity_id, {
        by: ctx.actor,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.never_again !== undefined ? { neverAgain: input.never_again } : {}),
        // The member in the path is the member this happens to, or it does
        // not happen: `POST /v1/members/{id}/split` must not split an account
        // out of somebody else.
        expectMemberId: input.member_id,
        dryRun: input.dry_run ?? false,
        allowPinned: ctx.adminEnabled,
      }),
    );
    if (!input.dry_run) await relabelCards(ctx, result.members);
    return result;
  },
});

export const bulk_unmerge = defineTool({
  name: 'bulk_unmerge',
  privacy: TOOL_PRIVACY.bulk_unmerge,
  title: 'Undo every merge a filter selects',
  description:
    'Undo a whole run of merges at once — a bad night of matching, or everything a CSV import joined together. The filter is exactly list_links’s, so read the rows first, then pass the identical filter here. Call with dry_run first. Pass until back as filter.until and scopeVersion as scope_version. Keep force and allow_relink unchanged. The version checks only the IDs to remove. The whole batch gets one id, and passing that id to undo_bulk_action puts every one of the merges back, so this is reversible in one action rather than several hundred. Merges somebody pinned are left alone and counted unless you pass force. A reason is required.',
  input: BulkUnmergeInput,
  output: BulkUnmergeOutput,
  annotations: { ...WRITE('Undo every merge a filter selects', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr merge bulk-undo',
  route: 'POST /v1/merges:bulk-undo',
  handler: async (ctx, input) => {
    requireBulkAdmin(ctx, 'bulk_unmerge');
    const filter = input.filter;
    if (Object.values(filter).every((v) => v === undefined)) {
      throw new RequestRefusedError(
        'USAGE',
        'bulk_unmerge needs at least one filter: an empty one would undo every merge in the workspace, which is never what somebody meant to ask for.',
      );
    }
    const result = await ctx.run((tx) =>
      bulkUnmerge(tx, {
        ...(input.scope_version !== undefined ? { scopeVersion: input.scope_version } : {}),
        filter: {
          ...(filter.member_id !== undefined ? { memberId: filter.member_id } : {}),
          ...(filter.connection_id !== undefined ? { connectionId: filter.connection_id } : {}),
          ...(filter.created_by !== undefined ? { createdBy: filter.created_by } : {}),
          ...(filter.method !== undefined ? { method: filter.method } : {}),
          ...(filter.since !== undefined ? { since: filter.since } : {}),
          ...(filter.until !== undefined ? { until: filter.until } : {}),
          ...(filter.max_confidence !== undefined ? { maxConfidence: filter.max_confidence } : {}),
        },
        by: ctx.actor,
        reason: input.reason,
        ...(input.dry_run !== undefined ? { dryRun: input.dry_run } : {}),
        ...(input.allow_relink !== undefined ? { allowRelink: input.allow_relink } : {}),
        ...(input.force !== undefined ? { allowPinned: input.force } : {}),
        ...(input.preview_limit !== undefined ? { previewLimit: input.preview_limit } : {}),
      }),
    );
    if (!input.dry_run) await relabelCards(ctx, result.members);
    return result;
  },
});

export const classify_non_person_accounts = defineTool({
  name: 'classify_non_person_accounts',
  privacy: TOOL_PRIVACY.classify_non_person_accounts,
  title: 'Leave Slack bots out of community counts',
  description:
    'Repair bots imported before ingestion learned to drop them. Reads what Slack’s own user lists said (is_bot, or Slackbot) and takes each member whose every account is such a bot out of community counts and analytics. They do not become staff: contact.is_team, team-only views and direct-message checks still mean the customer’s own people. Deletes nothing here: identities, observations and history all stay. To find classified accounts, use search_members with filters.team set to "all". A member with a bot account and any other account is flagged in mixedMemberIds and not changed. Applying it can write outside this instance: a company left with nobody but staff and bots has its record dissolved in any organisation sink that holds one. Call it with dry_run first and check organisationDissolves, which counts those without sending or queueing anything. Safe to run again, and it leaves alone an account somebody cleared. If connectionsWithoutEvidence names a connection, upload its export ZIP again or re-walk it with run_backfill from the start, then call this again.',
  input: ClassifyNonPersonAccountsInput,
  output: ClassifyNonPersonAccountsOutput,
  annotations: WRITE('Leave Slack bots out of community counts', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr members classify-non-persons',
  route: 'POST /v1/non-person-accounts/classify',
  handler: async (ctx, input) => {
    requireBulkAdmin(ctx, 'classify_non_person_accounts');
    return ctx.run((tx) =>
      classifyNonPersonAccounts(tx, {
        by: ctx.actor,
        ...(input.dry_run !== undefined ? { dryRun: input.dry_run } : {}),
        ...(input.include_cleared !== undefined ? { includeCleared: input.include_cleared } : {}),
      }),
    );
  },
});

export const clear_non_person_account = defineTool({
  name: 'clear_non_person_account',
  privacy: TOOL_PRIVACY.clear_non_person_account,
  title: 'Count a member as community again',
  description:
    'Undo classify_non_person_accounts for one member: their accounts stop being classified and they count as community again. A later classify_non_person_accounts leaves them alone unless include_cleared is passed. Writes an audit row. Only their classification changes.',
  input: ClearNonPersonAccountInput,
  output: ClearNonPersonAccountOutput,
  annotations: WRITE('Count a member as community again', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr members clear-non-person',
  route: 'POST /v1/members/{id}/clear-non-person',
  handler: async (ctx, input) => {
    requireBulkAdmin(ctx, 'clear_non_person_account');
    return ctx.run((tx) =>
      clearNonPersonAccount(tx, {
        memberId: input.member_id,
        by: ctx.actor,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
    );
  },
});

export const undo_bulk_action = defineTool({
  name: 'undo_bulk_action',
  privacy: TOOL_PRIVACY.undo_bulk_action,
  title: 'Reverse a bulk action',
  description:
    'Reverse a bulk undo or review batch by its groupId. Revokes that action’s “not the same person” assertions and reverses its link changes, skipping links already changed since. Assertion revocations record the actor, reason and affected IDs; reversing them creates new assertions under the returned group, preserving history. Restoring assertions is refused if their accounts are now merged or erased. The reversal is itself one named action that can be reversed in turn.',
  input: UndoBulkActionInput,
  output: UndoBulkActionOutput,
  annotations: { ...WRITE('Reverse a bulk action', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr audit undo',
  route: 'POST /v1/audit-groups/{id}/undo',
  handler: async (ctx, input) => {
    requireBulkAdmin(ctx, 'undo_bulk_action');
    const result = await ctx.run((tx) =>
      undoGroup(tx, input.group_id, {
        by: ctx.actor,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.allow_relink !== undefined ? { allowRelink: input.allow_relink } : {}),
      }),
    );
    await relabelCards(ctx, result.members);
    return result;
  },
});
