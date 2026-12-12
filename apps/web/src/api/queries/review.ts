import {
  type InfiniteData,
  type Query,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  type ActivitySummary,
  api,
  type Decision,
  type ReviewItem,
  type ReviewQueue,
  unwrap,
} from '../client.js';
import { sessionGeneration } from '../session-cache.js';
import { canonicalActivityMember, recordActivityMerge } from './activity-aliases.js';
import { queueKey } from './keys.js';
import { invalidate, PAGE, PEOPLE_CHANGED } from './shared.js';

export type QueueStatus = 'open' | 'skipped' | 'accepted' | 'rejected' | 'linked' | 'stale';

export interface QueueFilter {
  status: QueueStatus;
  unmask?: boolean;
  maxScore?: number;
  limit?: number;
  enabled?: boolean;
  minScore?: number | undefined;
}

export function useReviewQueue(filter: QueueFilter) {
  return useInfiniteQuery<
    ReviewQueue,
    Error,
    InfiniteData<ReviewQueue>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: queueKey(filter),
    initialPageParam: undefined,
    enabled: filter.enabled ?? true,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/review', {
          params: {
            query: {
              status: filter.status,
              limit: filter.limit ?? PAGE,
              sort: 'priority',
              ...(filter.maxScore !== undefined ? { max_score: filter.maxScore } : {}),
              ...(filter.unmask ? { unmask: 'emails' as const } : {}),
              ...(filter.minScore !== undefined ? { min_score: filter.minScore } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** The queue flattened, with the API's own rank preserved as list order. */
export function queueItems(pages: ReviewQueue[] | undefined): ReviewItem[] {
  return (pages ?? []).flatMap((p) => p.items);
}

/**
 * What a decision in the queue changes: who is one person, and the queue.
 * Bulk accept sends its decides around `useDecide` and refreshes the same set.
 */
export const DECIDED = PEOPLE_CHANGED.filter((key) => key[0] !== 'activity');

/** Only a merge changes these counts. Include old member aliases already in cache. */
function activityMatches(client: QueryClient, query: Query, ids: Set<string>): boolean {
  return (
    query.queryKey[0] === 'activity' &&
    (ids.has(canonicalActivityMember(client, String(query.queryKey[1]))) ||
      ids.has(
        canonicalActivityMember(
          client,
          (query.state.data as ActivitySummary | undefined)?.memberId ?? '',
        ),
      ))
  );
}

/** Record every merge, even with no cached member yet; late responses follow newer merges. */
export function recordReviewActivityMerge(
  client: QueryClient,
  memberIds: readonly string[],
  survivor: string,
): void {
  recordActivityMerge(client, memberIds, survivor);
}

export function invalidateReviewActivity(client: QueryClient, memberIds: readonly string[]): void {
  const ids = new Set(memberIds.map((id) => canonicalActivityMember(client, id)));
  void client.invalidateQueries({ predicate: (query) => activityMatches(client, query, ids) });
}

export interface DecideInput {
  id: string;
  decision: 'merge' | 'not_same' | 'skip';
  reason: string;
}

/**
 * Deciding is optimistic: the row leaves the queue the instant the key is
 * pressed, because a reviewer working with J/K/M/N/S is faster than a round
 * trip and a row that lingers gets decided twice. On failure only that row is
 * restored: other decisions can still be in flight, so restoring a whole
 * snapshot would undo their optimistic removals.
 */
export function useDecide(filter: QueueFilter) {
  const client = useQueryClient();
  const key = queueKey(filter);
  const generation = sessionGeneration(client);
  const mutationKey = ['review-decision', generation];
  return useMutation<
    Decision,
    Error,
    DecideInput,
    { generation: number; previous?: InfiniteData<ReviewQueue> }
  >({
    mutationKey,
    mutationFn: async (input) =>
      unwrap(
        await api.POST('/v1/review/{id}:decide', {
          params: { path: { id: input.id } },
          body: { decision: input.decision, reason: input.reason },
        }),
      ),
    onMutate: async (input) => {
      await client.cancelQueries({ queryKey: key });
      if (generation !== sessionGeneration(client)) return { generation };
      const previous = client.getQueryData<InfiniteData<ReviewQueue>>(key);
      client.setQueryData<InfiniteData<ReviewQueue>>(key, (old) =>
        old === undefined ||
        !old.pages.some((page) => page.items.some((item) => item.id === input.id))
          ? old
          : {
              ...old,
              pages: old.pages.map((page) => ({
                ...page,
                items: page.items.filter((i) => i.id !== input.id),
                total: Math.max(0, page.total - 1),
              })),
            },
      );
      return previous === undefined ? { generation } : { generation, previous };
    },
    onError: (_err, input, context) => {
      if (context?.generation !== sessionGeneration(client) || context.previous === undefined)
        return;
      const previous = context.previous;
      const pageIndex = previous.pages.findIndex((page) =>
        page.items.some((item) => item.id === input.id),
      );
      const original = previous.pages[pageIndex];
      const item = original?.items.find((item) => item.id === input.id);
      if (original === undefined || item === undefined) return;
      client.setQueryData<InfiniteData<ReviewQueue>>(key, (current) => {
        if (
          current === undefined ||
          current.pages[pageIndex] === undefined ||
          current.pages.some((page) => page.items.some((item) => item.id === input.id))
        )
          return current;
        return {
          ...current,
          pages: current.pages.map((page, index) => {
            if (index !== pageIndex) return { ...page, total: page.total + 1 };
            const items = [...page.items];
            const originalIndex = original.items.findIndex((row) => row.id === input.id);
            const successors = new Set(
              original.items.slice(originalIndex + 1).map((row) => row.id),
            );
            const next = items.findIndex((row) => successors.has(row.id));
            items.splice(next === -1 ? items.length : next, 0, item);
            return { ...page, items, total: page.total + 1 };
          }),
        };
      });
    },
    onSettled: (data, _err, input, context) => {
      if (context?.generation !== sessionGeneration(client)) return;
      // Invalidate each merge before the final-mutation gate: concurrent decisions
      // can touch different members, and all of their cached windows must move.
      if (input.decision === 'merge') {
        const item = context.previous?.pages
          .flatMap((page) => page.items)
          .find((row) => row.id === input.id);
        const affected = [
          ...(item === undefined ? [] : [item.a.memberId, item.b.memberId]),
          ...(data?.memberId === undefined ? [] : [data.memberId]),
        ];
        if (data?.memberId !== undefined)
          recordReviewActivityMerge(client, affected, data.memberId);
        invalidateReviewActivity(client, affected);
      }
      // Refetch only after the final decision settles, or a response can put
      // rows with pending decisions back into the visible queue.
      if (client.isMutating({ mutationKey }) > 1) return;
      // A merge is a link like any other: everything a merge, split or undo
      // refreshes moves with it — History's audit rows and links, the ⌘K
      // palette, a segment's counts — plus the queue itself.
      invalidate(client, DECIDED);
    },
  });
}
