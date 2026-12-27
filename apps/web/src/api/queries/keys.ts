import type { operations } from '../schema.js';
import type { FeedFilter } from './activity.js';
import type { LinkFilter } from './identity.js';
import type { MembersFilter } from './members.js';
import type { OrganisationsFilter } from './organisations.js';
import type { QueueFilter } from './review.js';

export const queueKey = (filter: QueueFilter) =>
  [
    'review',
    filter.status,
    filter.minScore ?? null,
    ...(filter.unmask ? ['emails'] : []),
    ...(filter.maxScore === undefined ? [] : ['max', filter.maxScore]),
    ...(filter.limit === undefined ? [] : ['limit', filter.limit]),
  ] as const;

export const linkKey = (filter: LinkFilter) =>
  [
    'links',
    filter.memberId ?? null,
    filter.createdBy ?? null,
    filter.since ?? null,
    filter.maxConfidence ?? null,
    filter.includeRemoved ?? false,
    filter.order ?? 'weakest',
  ] as const;

/** Every column the table can draw. The screen narrows it to the ones on. */
export type MemberInclude = NonNullable<
  NonNullable<operations['search_members']['parameters']['query']>['include']
>[number];
export const MEMBER_INCLUDE: MemberInclude[] = [
  'activity',
  'accounts',
  'organisation',
  'tags',
  'review',
  'title',
];

export const membersKey = (filter: MembersFilter, include: MemberInclude[] = MEMBER_INCLUDE) =>
  [
    'members-table',
    filter.query ?? null,
    filter.source ?? null,
    filter.connection ?? null,
    filter.organisation ?? null,
    filter.tags ?? [],
    filter.team ?? null,
    filter.seenWithinDays ?? null,
    filter.contributedWithinDays ?? null,
    filter.segment ?? null,
    filter.segmentStatus ?? null,
    filter.showSnoozed ?? false,
    filter.filter === undefined ? null : JSON.stringify(filter.filter),
    filter.sort ?? 'last_seen',
    // The projection is part of the answer: a wide page served from a narrow
    // page's cache entry would draw with columns missing. Keep each requested
    // projection in its own cache entry.
    include,
  ] as const;

export const organisationsKey = (filter: OrganisationsFilter) =>
  [
    'organisations',
    filter.query ?? null,
    filter.minMembers ?? null,
    filter.corporateOnly ?? null,
    filter.tags ?? [],
    filter.team ?? null,
    filter.sort ?? 'members',
    filter.filter ?? null,
  ] as const;

export const feedKey = (filter: FeedFilter) =>
  [
    'activity-feed',
    filter.memberId ?? null,
    filter.tone ?? [],
    filter.segment ?? null,
    filter.actorTags ?? [],
    filter.tags ?? [],
    filter.team ?? null,
    filter.initiatedByMember ?? null,
    filter.source ?? null,
    filter.organisation ?? null,
    filter.type ?? null,
    filter.since ?? null,
    filter.needsReply ?? null,
    filter.title ?? null,
    filter.excludeActivityTags ?? [],
    filter.isContribution ?? null,
    filter.firstContribution ?? null,
    filter.until ?? null,
    filter.sort ?? 'newest',
  ] as const;

/** Detail and summary reads that derive their answer from who counts as team. */
export const TEAM_DERIVED_TOUCHES = [
  ['member'],
  ['organisation'],
  ['organisation-sets'],
  ['presence'],
  ['tone-summary'],
  ['report-run'],
];

/** Saved segments expose their stale marker; previews evaluate predicates now. */
export const SEGMENT_PREDICATE_TOUCHES = [['segments'], ['segment'], ['segment-preview']];

/** Aliases immediately regroup company reads; filter segments are marked stale. */
export const ORGANISATION_DERIVED_TOUCHES = [
  ['organisation'],
  ['organisations'],
  ['organisation-sets'],
  ['member'],
  ['members'],
  ['members-table'],
  ['stats'],
  ['activity-feed'],
  ['busy-threads'],
  ['tone-summary'],
  ['report-run'],
  ...SEGMENT_PREDICATE_TOUCHES,
];

/** Current membership feeds member chips, filtered activity, tone and analytics. */
export const SEGMENT_DERIVED_TOUCHES = [
  ['member'],
  ['members-table'],
  ['segment-preview'],
  ['activity-feed'],
  ['busy-threads'],
  ['tone-summary'],
  ['report-run'],
];

/**
 * Everything a tag can be on is invalidated together: a tag is a filter too.
 * That includes segments — tagging somebody moves them into or out of every
 * segment whose filter names the tag, in the same transaction — so their
 * counts and history move with it, not five minutes later when the segment
 * list next goes stale.
 */
export const TAG_TOUCHES = [
  ['digest'],
  // The reserved team tag changes the community count in the persistent sidebar.
  ['stats'],
  ['activity-feed'],
  ['busy-threads'],
  ['members-table'],
  ...TEAM_DERIVED_TOUCHES,
  ['tags'],
  ['organisations'],
  ...SEGMENT_PREDICATE_TOUCHES,
  ['segment-history'],
];

// ---------------------------------------------------------------------------
// Routing to Slack
// ---------------------------------------------------------------------------

export const ROUTING_RULES_KEY = ['routing-rules'] as const;

// ---------------------------------------------------------------------------
// Sinks (ADR 0031)
// ---------------------------------------------------------------------------

export const SINKS_KEY = ['sinks'] as const;
