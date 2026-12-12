import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, type Json200, unwrap } from '../client.js';
import { useSession } from '../session.js';

export type Digest = Json200<'get_digest'>;
export type DigestPeriod = Digest['period']['kind'];
export type DigestItem = NonNullable<Digest['needs_you']>['items'][number];
export const needsYouKey = (workspace: string | null | undefined, period: DigestPeriod = 'week') =>
  ['digest', workspace, period, ['needs_you']] as const;

export async function readDigest(
  period: DigestPeriod,
  format: 'json' | 'text' = 'json',
  signal?: AbortSignal,
) {
  return unwrap(
    await api.GET('/v1/digest', {
      params: { query: { period, format } },
      ...(signal ? { signal } : {}),
    }),
  );
}

export function useNeedsYou(period: DigestPeriod = 'week') {
  const session = useSession();
  return useQuery<Digest, Error>({
    queryKey: needsYouKey(session.data?.activeWorkspaceId, period),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === session.data?.activeWorkspaceId ? previous : undefined,
    enabled: !!session.data?.activeWorkspaceId,
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/digest', {
          signal,
          params: { query: { period, sections: ['needs_you'] } },
          querySerializer: { array: { style: 'form', explode: false } },
        }),
      ),
  });
}

export function useDigest(period: DigestPeriod) {
  const session = useSession();
  const workspace = session.data?.activeWorkspaceId;
  const needs = useNeedsYou(period);
  // Ask alongside Needs you: on a busy workspace the queue can take tens of
  // seconds, so the KPIs must load independently. Join the responses only when
  // they describe the same closed period.
  const query = useQuery<Digest, Error>({
    queryKey: ['digest', workspace, period, ['kpis']],
    enabled: !!workspace,
    staleTime: 60_000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === workspace ? previous : undefined,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/digest', {
          signal,
          params: { query: { period, sections: ['kpis'] } },
          querySerializer: { array: { style: 'form', explode: false } },
        }),
      ),
  });
  const samePeriod =
    !!query.data &&
    !!needs.data &&
    query.data.period.start === needs.data.period.start &&
    query.data.period.end === needs.data.period.end;
  // A period boundary passed between the two reads (midnight UTC on a Monday,
  // say): read the KPIs again rather than show last period's numbers.
  const { refetch: refetchKpis, isFetching: kpisFetching } = query;
  const stale = !!query.data && !!needs.data && !samePeriod && !needs.isPlaceholderData;
  useEffect(() => {
    if (stale && !kpisFetching) void refetchKpis();
  }, [stale, kpisFetching, refetchKpis]);
  // Only this shared, polled query owns Needs you. A slower KPI response can
  // never write an older queue snapshot back into the sidebar, and Needs you
  // does not wait for the KPIs: the KPI tiles keep their own skeletons.
  return {
    ...query,
    data: needs.data
      ? { ...needs.data, ...(samePeriod && query.data?.kpis ? { kpis: query.data.kpis } : {}) }
      : undefined,
    isPending: needs.isPending,
    isError: query.isError || needs.isError,
    error: needs.error ?? query.error,
    isPlaceholderData: query.isPlaceholderData || needs.isPlaceholderData,
    refetch: () => Promise.all([query.refetch(), needs.refetch()]),
  };
}
