import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  type AuditList,
  api,
  type BulkUndone,
  type BulkUnmerged,
  type LinkList,
  type Split,
  type Unmerged,
  unwrap,
} from '../client.js';
import type { paths } from '../schema.js';
import { linkKey } from './keys.js';
import { invalidate, PAGE, PEOPLE_CHANGED } from './shared.js';

export interface AuditFilter {
  kind?: NonNullable<paths['/v1/audit']['get']['parameters']['query']>['kind'];
  action?: string;
  actorType?: string;
  since?: string;
}

export function useAudit(filter: AuditFilter = {}) {
  return useInfiniteQuery<
    AuditList,
    Error,
    InfiniteData<AuditList>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: [
      'audit',
      filter.action ?? null,
      filter.actorType ?? null,
      filter.since ?? null,
      filter.kind ?? null,
    ],
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/audit', {
          params: {
            query: {
              limit: PAGE,
              ...(filter.kind !== undefined ? { kind: filter.kind } : {}),
              ...(filter.action !== undefined ? { action: filter.action } : {}),
              ...(filter.actorType !== undefined
                ? { actor_type: filter.actorType as 'system' }
                : {}),
              ...(filter.since !== undefined ? { since: filter.since } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

// ---------------------------------------------------------------------------
// Unmerge
// ---------------------------------------------------------------------------

export interface LinkFilter {
  memberId?: string;
  createdBy?: 'system' | 'user' | 'import' | 'api';
  since?: string;
  maxConfidence?: number;
  includeRemoved?: boolean;
  order?: 'weakest' | 'newest';
}

/**
 * The merges, weakest first — which is what "Recent auto-merges" is: this hook
 * with `createdBy: 'system'` and a `since`. There is no separate endpoint for
 * the wrong-merge report because it is not a separate question.
 */
export function useLinks(filter: LinkFilter) {
  return useInfiniteQuery<
    LinkList,
    Error,
    InfiniteData<LinkList>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: linkKey(filter),
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/links', {
          params: {
            query: {
              limit: PAGE,
              ...(filter.memberId !== undefined ? { member_id: filter.memberId } : {}),
              ...(filter.createdBy !== undefined ? { created_by: filter.createdBy } : {}),
              ...(filter.since !== undefined ? { since: filter.since } : {}),
              ...(filter.maxConfidence !== undefined
                ? { max_confidence: filter.maxConfidence }
                : {}),
              ...(filter.includeRemoved === true ? { include_removed: true } : {}),
              ...(filter.order !== undefined ? { order: filter.order } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/**
 * Undo one merge.
 *
 * Everything that could be showing this link is invalidated afterwards rather
 * than patched: an unmerge can split a member in two, which changes the member
 * list, that member's page, the explain view and the counts, and guessing at
 * all of those in the cache is how a UI ends up showing a member that no longer
 * exists.
 */
export function useUnmerge() {
  const client = useQueryClient();
  return useMutation<Unmerged, Error, { linkId: string; reason?: string }>({
    mutationFn: async ({ linkId, reason }) =>
      unwrap(
        await api.DELETE('/v1/links/{id}', {
          params: {
            path: { id: linkId },
            ...(reason === undefined ? {} : { query: { reason } }),
          },
        }),
      ),
    onSettled: () => {
      invalidate(client, PEOPLE_CHANGED);
    },
  });
}

/**
 * Undo every merge a filter selects, as one action.
 *
 * One hook for both halves — the dry run that fills the confirmation and the
 * write it confirms — because they must go through the same request shape or
 * the number in the dialog stops being the number of things that happen. The
 * caller passes `dryRun` and reads `selected` off the result.
 *
 * Everything is invalidated afterwards for the same reason a single undo is,
 * only more so: this can turn four hundred people into eight hundred.
 */
export function useBulkUnmerge() {
  const client = useQueryClient();
  return useMutation<
    BulkUnmerged,
    Error,
    {
      filter: NonNullable<
        paths['/v1/merges:bulk-undo']['post']['requestBody']
      >['content']['application/json']['filter'];
      reason: string;
      dryRun?: boolean;
      scopeVersion?: string;
    }
  >({
    mutationFn: async ({ filter, reason, dryRun, scopeVersion }) =>
      unwrap(
        await api.POST('/v1/merges:bulk-undo', {
          body: {
            filter,
            reason,
            ...(dryRun ? { dry_run: true } : {}),
            ...(scopeVersion ? { scope_version: scopeVersion } : {}),
          },
        }),
      ),
    onSettled: (result) => {
      // A dry run wrote nothing, so throwing the caches away would be a page
      // that reloads itself for asking a question.
      if (result?.dryRun === true) return;
      invalidate(client, PEOPLE_CHANGED);
    },
  });
}

/** Put back everything one bulk action did, by the id it returned. */
export function useUndoBulkAction() {
  const client = useQueryClient();
  return useMutation<BulkUndone, Error, { groupId: string; reason?: string }>({
    mutationFn: async ({ groupId, reason }) =>
      unwrap(
        await api.POST('/v1/audit-groups/{id}/undo', {
          params: { path: { id: groupId } },
          body: reason === undefined ? {} : { reason },
        }),
      ),
    onSettled: () => {
      invalidate(client, PEOPLE_CHANGED);
    },
  });
}

export function useSplitIdentity() {
  const client = useQueryClient();
  return useMutation<
    Split,
    Error,
    {
      memberId: string;
      identityId: string;
      reason?: string;
      neverAgain?: boolean;
      dryRun?: boolean;
    }
  >({
    mutationFn: async ({ memberId, identityId, reason, neverAgain, dryRun }) =>
      unwrap(
        await api.POST('/v1/members/{id}/split', {
          params: { path: { id: memberId } },
          body: {
            identity_id: identityId,
            dry_run: dryRun ?? false,
            ...(reason === undefined ? {} : { reason }),
            ...(neverAgain === undefined ? {} : { never_again: neverAgain }),
          },
        }),
      ),
    onSettled: (_data, _error, input) => {
      if (input.dryRun) return;
      invalidate(client, PEOPLE_CHANGED);
    },
  });
}
