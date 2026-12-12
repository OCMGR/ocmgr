import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { encodeFilter } from '../../lib/filter-url.js';
import type { SegmentFilter } from '../../lib/segment-filter.js';
import { workspaceDownloadHref } from '../browser-session.js';
import {
  api,
  BASE_URL,
  type OrganisationDetail,
  type OrganisationPage,
  unwrap,
} from '../client.js';
import type { paths } from '../schema.js';
import { tagQuery } from '../tag-query.js';
import { ORGANISATION_DERIVED_TOUCHES, organisationsKey, TAG_TOUCHES } from './keys.js';
import { PAGE } from './shared.js';

export type OrganisationSort = NonNullable<
  NonNullable<paths['/v1/organisations']['get']['parameters']['query']>['sort']
>;

export interface OrganisationsFilter {
  filter?: SegmentFilter | undefined;
  query?: string | undefined;
  minMembers?: number | undefined;
  corporateOnly?: boolean | undefined;
  tags?: string[] | undefined;
  /**
   * `true` counts the workspace's own staff too. Absent is the server's
   * default — the community alone — which is what the screen shows until
   * somebody switches "Not a team member" off (ADR 0036, decision 7).
   */
  team?: true | undefined;
  sort?: OrganisationSort | undefined;
}

export function useOrganisations(filter: OrganisationsFilter, enabled = true) {
  return useInfiniteQuery<
    OrganisationPage,
    Error,
    InfiniteData<OrganisationPage>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: organisationsKey(filter),
    enabled,
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/organisations', {
          querySerializer: tagQuery({ tag: filter.tags }),
          params: {
            query: {
              limit: PAGE,
              ...(filter.filter !== undefined ? { filter: encodeFilter(filter.filter) } : {}),
              ...(filter.query !== undefined && filter.query !== '' ? { query: filter.query } : {}),
              min_members: filter.minMembers ?? 0,
              corporate_only: filter.corporateOnly ?? false,
              ...(filter.tags !== undefined && filter.tags.length > 0
                ? { tag: filter.tags.join(',') }
                : {}),
              ...(filter.team === true ? { team: true } : {}),
              ...(filter.sort !== undefined ? { sort: filter.sort } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** The same bargain as `membersExportHref`: `download=1` asks for the file. */
export function organisationsExportHref(filter: OrganisationsFilter): string {
  const params = new URLSearchParams({ format: 'csv', download: '1' });
  if (filter.filter !== undefined) params.set('filter', encodeFilter(filter.filter));
  if (filter.query !== undefined && filter.query !== '') params.set('query', filter.query);
  params.set('min_members', String(filter.minMembers ?? 0));
  params.set('corporate_only', String(filter.corporateOnly ?? false));
  for (const tag of filter.tags ?? []) params.append('tag', tag);
  if (filter.team === true) params.set('team', 'true');
  if (filter.sort !== undefined) params.set('sort', filter.sort);
  return workspaceDownloadHref(`${BASE_URL}v1/export/organisations?${params.toString()}`);
}

/**
 * One organisation. `team: false` is the page's default — its summary counts
 * and its people are the community's (ADR 0036).
 */
export function useOrganisation(id: string | undefined, options: { team?: boolean } = {}) {
  return useQuery<OrganisationDetail, Error>({
    queryKey: ['organisation', id, options.team ?? null],
    enabled: id !== undefined,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/organisations/{id}', {
          params: {
            path: { id: id ?? '' },
            query: { limit: 1, ...(options.team !== undefined ? { team: options.team } : {}) },
          },
        }),
      ),
  });
}

/**
 * The key of the organisation an id names, for a filter that has to outlive the
 * row. Organisations are derived and re-derived; an id is the
 * row's, and a rebuild can mint a new one for the same company, while the key
 * (`domain:acme.io`) is the company's and survives. `undefined` when the id
 * names nothing any more.
 */
export async function organisationKeyForId(id: string): Promise<string | undefined> {
  const { data } = await api.GET('/v1/organisations/{id}', {
    params: { path: { id }, query: { limit: 1 } },
  });
  return data?.key;
}

/** Put a tag on an organisation, or take it off (`remove`). */
export function useTagOrganisation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { organisation: string; tag: string; remove?: boolean }) =>
      input.remove === true
        ? unwrap(
            await api.POST('/v1/organisations/{id}/tags/remove', {
              params: { path: { id: input.organisation } },
              body: { tag: input.tag },
            }),
          )
        : unwrap(
            await api.POST('/v1/organisations/{id}/tags', {
              params: { path: { id: input.organisation } },
              body: { tag: input.tag },
            }),
          ),
    /*
     * Tagging a company re-evaluates the segments of the people who work there
     * in the same transaction (`organisation.tags` is a segment field), so
     * everything a member's tag reaches is reached here too: segment counts,
     * history and a member page's segment chips must reflect the new tags.
     */
    onSettled: () => {
      for (const queryKey of TAG_TOUCHES) void client.invalidateQueries({ queryKey });
    },
  });
}

export function useOrganisationAlias() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { canonical: string; alias: string; remove?: boolean }) =>
      unwrap(
        await api.POST(
          input.remove ? '/v1/organisations/aliases/remove' : '/v1/organisations/aliases',
          { body: { canonical: input.canonical, alias: input.alias } },
        ),
      ),
    onSettled: () => {
      for (const queryKey of ORGANISATION_DERIVED_TOUCHES)
        void client.invalidateQueries({ queryKey });
    },
  });
}

export function useTagOrganisations() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { organisations: string[]; tag: string }) =>
      unwrap(await api.POST('/v1/organisations/tags', { body: input })),
    onSettled: () => {
      for (const queryKey of TAG_TOUCHES) void client.invalidateQueries({ queryKey });
    },
  });
}
