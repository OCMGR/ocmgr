import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, type ReviewItem, unwrap } from '../client.js';
import { sessionGeneration } from '../session-cache.js';
import { DECIDED, invalidateReviewActivity, recordReviewActivityMerge } from './review.js';
import { invalidate, PEOPLE_CHANGED } from './shared.js';

export type BatchDecision = Json200<'resolve_review_items'>;

export function useReviewPreview(item: ReviewItem | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['review-preview', item?.id],
    enabled: enabled && item !== undefined,
    staleTime: 0,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/review/{id}:decide', {
          params: { path: { id: item?.id ?? '' } },
          body: { decision: 'merge', dry_run: true },
        }),
      ),
  });
}

export function useDecidedToday() {
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  return useQuery({
    queryKey: ['audit', 'review-today', since.toISOString()],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/audit', {
          params: { query: { action: 'review.decided', since: since.toISOString(), limit: 1 } },
        }),
      ),
  });
}

/** One transaction per chunk; callers retain every receipt, including before a failed chunk. */
export function useDecideBatch() {
  const client = useQueryClient();
  const generation = sessionGeneration(client);
  return useMutation({
    mutationFn: async ({ items, reason }: { items: ReviewItem[]; reason: string }) =>
      unwrap(
        await api.POST('/v1/review:decide', {
          body: {
            ids: items.map((item) => item.id),
            decision: 'merge',
            reason,
          },
        }),
      ),
    onSuccess: (result, { items }) => {
      if (generation !== sessionGeneration(client)) return;
      for (const decision of result.decided) {
        const item = items.find((item) => item.id === decision.reviewItemId);
        if (item && decision.memberId) {
          const affected = [item.a.memberId, item.b.memberId, decision.memberId];
          recordReviewActivityMerge(client, affected, decision.memberId);
          invalidateReviewActivity(client, affected);
        }
      }
      invalidate(client, DECIDED);
    },
  });
}

/** Review reversals allow the matcher to propose the pair again. */
export function useUndoReviewBatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(
        await api.POST('/v1/audit-groups/{id}/undo', {
          params: { path: { id } },
          body: { reason: 'undo batch merge', allow_relink: true },
        }),
      ),
    onSuccess: () => invalidate(client, PEOPLE_CHANGED),
  });
}

export function useUndoReviewMerge() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ linkId, reason }: { linkId: string; reason?: string }) =>
      unwrap(
        await api.DELETE('/v1/links/{id}', {
          params: {
            path: { id: linkId },
            query: { reason: reason ?? 'undo from review', allow_relink: true },
          },
        }),
      ),
    onSuccess: () => invalidate(client, PEOPLE_CHANGED),
  });
}

/** Audited reads deliberately bypass the query cache; return only this pair's accounts. */
export async function revealReviewEmails(item: ReviewItem): Promise<[string[], string[]]> {
  const ids = [...new Set([item.a.memberId, item.b.memberId])];
  const members = await Promise.all(
    ids.map(
      async (id) =>
        [
          id,
          unwrap(
            await api.GET('/v1/members/{id}', {
              params: { path: { id }, query: { fields: ['emails'] } },
            }),
          ),
        ] as const,
    ),
  );
  const addresses = (card: ReviewItem['a']) => {
    const member = members.find(([id]) => id === card.memberId)?.[1];
    // get_member has member-level addresses, not identity-level addresses.
    // Only reveal an unambiguous match to this account's masked addresses;
    // keep collisions masked rather than attribute another account's address.
    return (card.emails ?? []).map((masked) => {
      const matches = (member?.emails ?? []).filter((email) => {
        const at = email.lastIndexOf('@');
        return `${[...email.replace(/^"/, '')][0]}***${email.slice(at)}` === masked;
      });
      return matches.length === 1 ? (matches[0] as string) : masked;
    });
  };
  return [addresses(item.a), addresses(item.b)];
}
