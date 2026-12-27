import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { people } from '../../lib/counted.js';
import { encodeFilter } from '../../lib/filter-url.js';
import { memberTableFilter } from '../../lib/member-filter.js';
import type { SegmentFilter } from '../../lib/segment-filter.js';
import { daysAgo } from '../../lib/since.js';
import { workspaceDownloadHref } from '../browser-session.js';
import {
  type ActivitySummary,
  api,
  BASE_URL,
  type Explanation,
  type Member,
  type MemberReview,
  type MemberSearch,
  type MemberTablePage,
  unwrap,
} from '../client.js';
import type { paths } from '../schema.js';
import { tagQuery } from '../tag-query.js';
import { MEMBER_INCLUDE, membersKey, SEGMENT_DERIVED_TOUCHES, TAG_TOUCHES } from './keys.js';
import { invalidate, PAGE, PEOPLE_CHANGED, type SourceKind } from './shared.js';

export interface MemberFilter {
  source?: SourceKind | undefined;
  company?: string | undefined;
  team?: boolean | 'all' | undefined;
}

export function useMembers(query: string, filters: MemberFilter, { enabled = true } = {}) {
  return useInfiniteQuery<
    MemberSearch,
    Error,
    InfiniteData<MemberSearch>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: [
      'members',
      query,
      filters.source ?? null,
      filters.company ?? null,
      ...(filters.team === undefined ? [] : [filters.team]),
    ],
    enabled,
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/members', {
          params: {
            query: {
              limit: PAGE,
              ...(query !== '' ? { query } : {}),
              ...(filters.source !== undefined ? { source: filters.source } : {}),
              ...(filters.company !== undefined ? { company: filters.company } : {}),
              ...(filters.team !== undefined ? { team: filters.team } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/**
 * `fields` is one comma-separated string on the wire, not a repeated parameter:
 * the route reads it with the binding's `list()` helper, which accepts both,
 * and the OpenAPI document describes the comma form. Sending the array would
 * type-check against neither.
 */
export function useMember(id: string | undefined, fields: string[] = ['profile', 'urls']) {
  return useQuery<Member, Error>({
    queryKey: ['member', id, fields.join(',')],
    enabled: id !== undefined,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/members/{id}', {
          params: { path: { id: id ?? '' }, query: { fields: fields.join(',') } },
        }),
      ),
  });
}

export function useExplain(id: string | undefined) {
  return useQuery<Explanation, Error>({
    queryKey: ['explain', id],
    enabled: id !== undefined,
    queryFn: async () =>
      unwrap(await api.GET('/v1/members/{id}/explain', { params: { path: { id: id ?? '' } } })),
  });
}

/** Complete source counts in one request, with a stable cache key per window. */
export function useActivitySummary(
  memberId: string | undefined,
  days = 90,
  calendar?: { granularity: 'day'; until?: string; is_contribution?: boolean },
) {
  return useQuery<ActivitySummary, Error>({
    queryKey: calendar
      ? ['activity', memberId, days, 'day', calendar.until, calendar.is_contribution]
      : ['activity', memberId, days],
    enabled: memberId !== undefined,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/activity/summary', {
          params: {
            query: {
              member_id: memberId ?? '',
              days,
              ...calendar,
            },
          },
          signal,
        }),
      ),
  });
}

/**
 * `merge_members` with `dry_run`: what Merge would do, before it
 * is pressed. Nothing is written; a refusal — a standing "not the same", an
 * erased member — comes back as `preview.refusal` rather than as an error, so
 * the dialog can show the earlier decision (who, when, why) and the override
 * up front. A query rather than a mutation: it reads, and it is asked again
 * when either member changes.
 */
export function useMergePreview(memberId: string, otherMemberId: string) {
  return useQuery({
    queryKey: ['members', 'merge-preview', memberId, otherMemberId] as const,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.POST('/v1/members/{id}/merge', {
          params: { path: { id: memberId } },
          body: { other_member_id: otherMemberId, dry_run: true },
          signal,
        }),
      ),
    staleTime: 0,
    retry: false,
  });
}

/**
 * `merge_members` (ADR 0036, decision 8): a person's own "these two are one".
 *
 * One pinned manual link with an optional reason. `overrideAssertion` is sent
 * only when the person ticked the overrule box the dialog shows for a standing
 * "not the same" — read up front by `useMergePreview`, or from a refusal.
 */
export function useMergeMembers() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      memberId,
      otherMemberId,
      reason,
      overrideAssertion,
    }: {
      memberId: string;
      otherMemberId: string;
      reason?: string;
      overrideAssertion?: boolean;
    }) =>
      unwrap(
        await api.POST('/v1/members/{id}/merge', {
          params: { path: { id: memberId } },
          body: {
            other_member_id: otherMemberId,
            ...(reason === undefined ? {} : { reason }),
            ...(overrideAssertion === true ? { override_assertion: true } : {}),
          },
        }),
      ),
    onSettled: () => {
      // Plus the queue: a pair somebody merged by hand may have been waiting
      // in it, and its card is moot now.
      invalidate(client, PEOPLE_CHANGED);
    },
  });
}

// ---------------------------------------------------------------------------
// Every hook here passes an explicit `include`, because the API's default
// projection is compact on purpose and these screens are the callers that
// actually need the extra columns. Sending the list from the screen rather than
// widening the default keeps the ⌘K palette, the review strip and every agent
// on the small answer.
// ---------------------------------------------------------------------------

export type MemberSort = NonNullable<
  NonNullable<paths['/v1/members']['get']['parameters']['query']>['sort']
>;

export interface MembersFilter {
  query?: string | undefined;
  source?: SourceKind | undefined;
  /** One connection, by id: two connections of one kind apart. */
  connection?: string | undefined;
  organisation?: string | undefined;
  tags?: string[] | undefined;
  /** `false` is the screen's default: "people" means the community. */
  team?: boolean | undefined;
  seenWithinDays?: number | undefined;
  contributedWithinDays?: number | undefined;
  /** Only the people in this segment now (ADR 0036, decision 1). */
  segment?: string | undefined;
  /** With `segment`: only people with this status in it (decision 6). */
  segmentStatus?: string | undefined;
  showSnoozed?: boolean | undefined;
  /** A tree in the segment language, compiled by the server's one compiler (decision 2). */
  filter?: SegmentFilter | undefined;
  sort?: MemberSort | undefined;
}

/**
 * The filters as `/v1/members` and `/v1/export` spell them, shared so the list
 * and the export cannot disagree about what is on screen.
 */
export function memberQuery(filter: MembersFilter): Record<string, string | boolean> {
  const table = memberTableFilter(filter.seenWithinDays, filter.filter);
  return {
    ...(filter.query !== undefined && filter.query !== '' ? { query: filter.query } : {}),
    ...(filter.source !== undefined ? { source: filter.source } : {}),
    ...(filter.connection !== undefined ? { connection: filter.connection } : {}),
    ...(filter.organisation !== undefined ? { organisation: filter.organisation } : {}),
    ...(filter.tags !== undefined && filter.tags.length > 0 ? { tag: filter.tags.join(',') } : {}),
    team: filter.team ?? 'all',
    ...(filter.contributedWithinDays !== undefined
      ? { contributed_since: daysAgo(filter.contributedWithinDays) }
      : {}),
    ...(table.seenSince !== undefined ? { seen_since: table.seenSince } : {}),
    ...(filter.segment !== undefined ? { segment: filter.segment } : {}),
    ...(filter.showSnoozed ? { show_snoozed: true } : {}),
    ...(filter.segmentStatus !== undefined ? { segment_status: filter.segmentStatus } : {}),
    ...(table.filter !== undefined ? { filter: encodeFilter(table.filter) } : {}),
  };
}

/**
 * The most people "select all" will gather (ADR 0036, decision 5). Past it the
 * selection is refused with the count — narrow the filter — rather than a
 * browser walking a whole community into memory to tag it.
 */
export const SELECT_ALL_LIMIT = 10_000;

/** What one bulk call takes; bigger selections go in chunks of this. */
export const BULK_CHUNK = 500;

/** A selection "select all" could not gather, and why. */
export class SelectAllRefusedError extends Error {
  constructor(
    readonly total: number,
    atLeast = false,
  ) {
    super(
      `This filter selects ${atLeast ? 'at least ' : ''}${people(total)}; a bulk action takes ${SELECT_ALL_LIMIT.toLocaleString('en-GB')} at most. Narrow the filter first.`,
    );
    this.name = 'SelectAllRefusedError';
  }
}

/**
 * Every member id a filter selects, walked through `/v1/members`' own keyset —
 * the server's filter, its own cursor, 200 at a time and nothing else asked
 * for. Refused, before the first page is fetched, when `total` is over the
 * limit: the count is already known, and a walk that would be refused anyway
 * should not cost the fifty requests it takes to find that out.
 */
export async function collectMemberIds(
  filter: MembersFilter,
  total: number,
  totalCapped = false,
): Promise<string[]> {
  if (totalCapped || total > SELECT_ALL_LIMIT)
    throw new SelectAllRefusedError(total + (totalCapped ? 1 : 0), totalCapped);
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = unwrap(
      await api.GET('/v1/members', {
        querySerializer: tagQuery({ tag: filter.tags }),
        params: {
          query: {
            limit: 200,
            ...memberQuery(filter),
            ...(cursor !== undefined ? { cursor } : {}),
          },
        },
      }),
    );
    // The displayed count may predate ingestion. Every response is newer
    // evidence, and a continuation at the cap is not a complete selection.
    if (page.totalCapped || page.total > SELECT_ALL_LIMIT)
      throw new SelectAllRefusedError(page.total + (page.totalCapped ? 1 : 0), page.totalCapped);
    for (const m of page.members) ids.push(m.memberId);
    const more = page.nextCursor !== undefined;
    if (ids.length > SELECT_ALL_LIMIT || (ids.length === SELECT_ALL_LIMIT && more))
      throw new SelectAllRefusedError(ids.length + (more ? 1 : 0), true);
    if (!more) break;
    cursor = page.nextCursor;
  }
  return ids;
}

function chunks<T>(items: readonly T[], size = BULK_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Everything a member row can be in changes when a bulk write lands. */
const BULK_TOUCHES = [
  ...SEGMENT_DERIVED_TOUCHES,
  ['tags'],
  ['segment'],
  ['segments'],
  ['segment-history'],
];

/** Tags and segment additions use one atomic selection of at most 10,000 members. */
export function useBulkTag() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      tag: string;
      memberIds: readonly string[];
      remove?: boolean;
      dryRun?: boolean;
    }) =>
      unwrap(
        await api.POST('/v1/tags/{id}/members', {
          params: { path: { id: input.tag } },
          body: {
            member_ids: [...input.memberIds],
            remove: input.remove ?? false,
            dry_run: input.dryRun ?? false,
          },
        }),
      ),
    onSettled: (_data, _error, input) => {
      if (!input.dryRun) invalidate(client, TAG_TOUCHES);
    },
  });
}

export function useBulkSegment() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      segment: string;
      memberIds: readonly string[];
      remove?: boolean;
      dryRun?: boolean;
    }) => {
      if (!input.remove) {
        const result = unwrap(
          await api.POST('/v1/segments/{id}/members', {
            params: { path: { id: input.segment } },
            body: { member_ids: [...input.memberIds], dry_run: input.dryRun ?? false },
          }),
        );
        return { moved: result.added };
      }
      let moved = 0;
      let processed = 0;
      let stillMatched = 0;
      let notMember = 0;
      try {
        for (const slice of chunks(input.memberIds)) {
          const result = unwrap(
            await api.POST('/v1/segments/{id}/members/remove', {
              params: { path: { id: input.segment } },
              body: { member_ids: slice },
            }),
          );
          moved += result.removed;
          stillMatched += result.stillMatched?.length ?? 0;
          notMember += result.notMember?.length ?? 0;
          processed += slice.length;
        }
      } catch (error) {
        if (processed === 0) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Processed ${processed.toLocaleString('en-GB')} of ${people(input.memberIds.length)} and removed ${moved.toLocaleString('en-GB')} manual ${moved === 1 ? 'assignment' : 'assignments'}. ${reason}`,
        );
      }
      return { moved, stillMatched, notMember };
    },
    onSettled: (_data, _error, input) => {
      if (!input.dryRun)
        for (const key of BULK_TOUCHES) void client.invalidateQueries({ queryKey: key });
    },
  });
}

/**
 * The export for an explicit selection: the ids themselves, which is what
 * "Export selected" means when the selection is a handful of rows somebody
 * ticked rather than a filter. At most `BULK_CHUNK`.
 */
export function selectedExportHref(memberIds: readonly string[]): string {
  const params = new URLSearchParams({ format: 'csv', download: '1' });
  params.set('member_ids', memberIds.join(','));
  params.set('team', 'all');
  return workspaceDownloadHref(`${BASE_URL}v1/export?${params.toString()}`);
}

/**
 * The Members table: one page, with the columns the screen is showing.
 *
 * `include` is the caller's, not a constant here, because `activity` is a
 * grouped scan over twelve weeks and `review` is a join — a column somebody
 * turned off should stop being computed, not just stop being drawn.
 */
export function useMembersTable(filter: MembersFilter, include: string = MEMBER_INCLUDE) {
  return useInfiniteQuery<
    MemberTablePage,
    Error,
    InfiniteData<MemberTablePage>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: membersKey(filter, include),
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/members', {
          querySerializer: tagQuery({ tag: filter.tags }),
          params: {
            query: {
              limit: PAGE,
              include,
              ...memberQuery(filter),
              ...(filter.sort !== undefined ? { sort: filter.sort } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/**
 * The export URL for the filters currently on screen.
 *
 * A link rather than a fetch: the browser's own download does content
 * disposition, progress and a filename, and doing it in JavaScript would mean
 * holding a whole community's CSV in memory to hand it back to the browser.
 *
 * `download=1` is what asks for the file rather than for `export_members`'s
 * JSON envelope, which is the right answer for an agent counting bytes and the
 * wrong one for a link somebody clicked. `apps/api/src/v1/router.ts` reads it;
 * `Accept: text/csv` says the same thing for a client that is not this one.
 */
export function membersExportHref(filter: MembersFilter): string {
  const params = new URLSearchParams({ format: 'csv', download: '1' });
  for (const [key, value] of Object.entries(memberQuery(filter))) {
    // The export refuses a blank filter; the table on screen treats it as none.
    if (key !== 'tag' && value !== '') params.set(key, String(value));
  }
  for (const tag of filter.tags ?? []) params.append('tag', tag);
  return workspaceDownloadHref(`${BASE_URL}v1/export?${params.toString()}`);
}

/** Review items with one foot in this member: the pending-account rows. */
export function useMemberReview(id: string | undefined) {
  return useQuery<MemberReview, Error>({
    queryKey: ['member-review', id],
    enabled: id !== undefined,
    queryFn: async () =>
      unwrap(await api.GET('/v1/members/{id}/review', { params: { path: { id: id ?? '' } } })),
  });
}
