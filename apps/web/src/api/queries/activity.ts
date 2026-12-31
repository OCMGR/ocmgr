import type { ShownTone } from '@ocmgr/core/tone-confidence';
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { workspaceDownloadHref } from '../browser-session.js';
import { type ActivityPage, api, BASE_URL, unwrap } from '../client.js';
import { tagQuery } from '../tag-query.js';
import { feedKey } from './keys.js';
import { PAGE, type SourceKind } from './shared.js';

export interface FeedFilter {
  /** `unclear` selects labels under half sure, and only them. */
  tone?: ShownTone[] | undefined;
  memberId?: string | undefined;
  segment?: string | undefined;
  actorTags?: string[] | undefined;
  tags?: string[] | undefined;
  excludeActivityTags?: string[] | undefined;
  isContribution?: boolean | undefined;
  firstContribution?: boolean | undefined;
  until?: string | undefined;
  sort?: 'newest' | 'oldest' | undefined;
  /**
   * The team tri-state (ADR 0036, decision 4): `false` is the community — the
   * screen's default — `true` is the team alone, and absent is everybody.
   */
  team?: boolean | undefined;
  initiatedByMember?: boolean | undefined;
  source?: SourceKind | undefined;
  /** One organisation's people, by key: the organisation page's Activity tab. */
  organisation?: string | undefined;
  /** The connector's own type word: `message`, `pull_request`. */
  type?: string | undefined;
  /** An ISO instant; events at or after it. */
  since?: string | undefined;
  /** Only the unanswered questions the "Needs a reply" marker flags. */
  needsReply?: boolean | undefined;
  /** A substring of the thread's title — titles only, never message text. */
  title?: string | undefined;
}

export function activityExportHref(filter: FeedFilter): string {
  const params = new URLSearchParams({ format: 'csv', download: '1' });
  for (const [key, value] of Object.entries(filter)) {
    // The export refuses a blank filter; the feed on screen treats it as none.
    if (value === undefined || value === '') continue;
    if (key === 'sort') continue;
    if (key === 'tags' || key === 'actorTags' || key === 'excludeActivityTags') {
      for (const tag of value as string[])
        params.append(
          key === 'tags'
            ? 'tags'
            : key === 'excludeActivityTags'
              ? 'exclude_activity_tags'
              : 'actor_tags',
          tag,
        );
      continue;
    }
    params.set(
      key === 'firstContribution'
        ? 'first_contribution'
        : key === 'memberId'
          ? 'member_id'
          : key === 'initiatedByMember'
            ? 'initiated_by_member'
            : key === 'needsReply'
              ? 'needs_reply'
              : key === 'isContribution'
                ? 'is_contribution'
                : key,
      String(value),
    );
  }
  return workspaceDownloadHref(`${BASE_URL}v1/export/activity?${params}`);
}

/**
 * The Activity feed, with the actor and the two status markers.
 *
 * `totals` is asked for on every page and answered from a count over the same
 * filter — it is the header line, and a header that only appears once the first
 * page loads and then never updates is worse than one that re-counts.
 */
/**
 * `enabled` is how the Activity screen's other view stays quiet. Presence is a
 * view of the same screen (`?view=presence`), and the hook cannot be called
 * conditionally — so it is called and told not to ask, rather than the feed
 * being re-fetched behind a panel nobody is looking at.
 */
export function useActivityFeed(filter: FeedFilter, enabled = true) {
  return useInfiniteQuery<
    ActivityPage,
    Error,
    InfiniteData<ActivityPage>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: feedKey(filter),
    enabled,
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/activity', {
          querySerializer: tagQuery({
            tags: filter.tags,
            actor_tags: filter.actorTags,
            exclude_activity_tags: filter.excludeActivityTags,
          }),
          params: {
            query: {
              limit: filter.memberId ? 200 : PAGE,
              ...activityParams(filter),
              include: ['actor', 'status', 'totals'],
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useBusyThreads(filter: FeedFilter) {
  return useInfiniteQuery({
    queryKey: ['busy-threads', filter],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/activity/threads', {
          querySerializer: tagQuery({
            tags: filter.tags,
            actor_tags: filter.actorTags,
            exclude_activity_tags: filter.excludeActivityTags,
          }),
          params: {
            query: {
              limit: PAGE,
              ...(filter.memberId === undefined ? {} : { member_id: filter.memberId }),
              ...(filter.initiatedByMember === undefined
                ? {}
                : { initiated_by_member: filter.initiatedByMember }),
              ...(filter.tone?.length ? { tone: filter.tone } : {}),
              ...(filter.segment === undefined ? {} : { segment: filter.segment }),
              ...(filter.actorTags === undefined ? {} : { actor_tags: filter.actorTags }),
              ...(filter.tags === undefined ? {} : { tags: filter.tags }),
              ...(filter.excludeActivityTags === undefined
                ? {}
                : { exclude_activity_tags: filter.excludeActivityTags }),
              ...(filter.isContribution === undefined
                ? {}
                : { is_contribution: filter.isContribution }),
              ...(filter.firstContribution === undefined
                ? {}
                : { first_contribution: filter.firstContribution }),
              ...(filter.until === undefined ? {} : { until: filter.until }),
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
              ...(filter.team === undefined ? {} : { team: filter.team }),
              ...(filter.source === undefined ? {} : { source: filter.source }),
              ...(filter.since === undefined ? {} : { since: filter.since }),
              ...(filter.type === undefined ? {} : { type: filter.type }),
              ...(filter.organisation === undefined ? {} : { organisation: filter.organisation }),
              ...(filter.needsReply === undefined ? {} : { needs_reply: filter.needsReply }),
              ...(filter.title === undefined ? {} : { title: filter.title }),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function useActivityTag() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      ids,
      tag,
      remove = false,
    }: {
      ids: string[];
      tag: string;
      remove?: boolean;
    }) => {
      for (const id of ids) {
        if (remove)
          unwrap(
            await api.DELETE('/v1/activity/{event_id}/tags/{tag}', {
              params: { path: { event_id: id, tag } },
            }),
          );
        else
          unwrap(
            await api.POST('/v1/activity/{event_id}/tags', {
              params: { path: { event_id: id } },
              body: { tag },
            }),
          );
      }
    },
    onSettled: async () => {
      for (const queryKey of [['activity-feed'], ['tags'], ['busy-threads'], ['digest']])
        await client.invalidateQueries({ queryKey });
    },
  });
}

/** The list, counts and histogram use the same filter vocabulary. */
export function activityParams(filter: FeedFilter) {
  return {
    ...(filter.memberId === undefined ? {} : { member_id: filter.memberId }),
    ...(filter.tone?.length ? { tone: filter.tone } : {}),
    ...(filter.segment === undefined ? {} : { segment: filter.segment }),
    ...(filter.actorTags === undefined ? {} : { actor_tags: filter.actorTags }),
    ...(filter.tags === undefined ? {} : { tags: filter.tags }),
    ...(filter.excludeActivityTags === undefined
      ? {}
      : { exclude_activity_tags: filter.excludeActivityTags }),
    ...(filter.isContribution === undefined ? {} : { is_contribution: filter.isContribution }),
    ...(filter.firstContribution === undefined
      ? {}
      : { first_contribution: filter.firstContribution }),
    ...(filter.until === undefined ? {} : { until: filter.until }),
    ...(filter.sort === undefined ? {} : { sort: filter.sort }),
    ...(filter.team !== undefined ? { team: filter.team } : {}),
    ...(filter.initiatedByMember === undefined
      ? {}
      : { initiated_by_member: filter.initiatedByMember }),
    ...(filter.source !== undefined ? { source: filter.source } : {}),
    ...(filter.organisation !== undefined ? { organisation: filter.organisation } : {}),
    ...(filter.type !== undefined ? { type: filter.type } : {}),
    ...(filter.since !== undefined ? { since: filter.since } : {}),
    ...(filter.needsReply === undefined ? {} : { needs_reply: filter.needsReply }),
    ...(filter.title !== undefined && filter.title !== '' ? { title: filter.title } : {}),
  };
}

export function useActivityCount(filter: FeedFilter, enabled = true, { throughNow = false } = {}) {
  return useQuery({
    queryKey: ['activity-feed', 'count', filter, throughNow],
    enabled,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/activity', {
          querySerializer: tagQuery({
            tags: filter.tags,
            actor_tags: filter.actorTags,
            exclude_activity_tags: filter.excludeActivityTags,
          }),
          params: {
            query: {
              ...activityParams(filter),
              // The API excludes 'until'. Use the first PostgreSQL microsecond
              // after this fetch's clock to include events exactly at now.
              ...(throughNow ? { until: new Date().toISOString().replace('Z', '001Z') } : {}),
              limit: 1,
              include: ['totals'],
            },
          },
        }),
      ),
  });
}

export function useActivityDaily(filter: FeedFilter, enabled = true) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return useQuery({
    queryKey: ['activity-feed', 'daily', filter, tz],
    enabled,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/activity', {
          querySerializer: tagQuery({
            tags: filter.tags,
            actor_tags: filter.actorTags,
            exclude_activity_tags: filter.excludeActivityTags,
          }),
          params: {
            query: { ...activityParams(filter), limit: 1, include: ['daily'], days: 30, tz },
          },
        }),
      ),
  });
}
