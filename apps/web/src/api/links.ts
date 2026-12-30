/**
 * Tracked links (ADR 0046), as TanStack Query hooks over the generated client.
 *
 * Every call here is one of the nine link tools at its REST address; the
 * screen adds nothing the CLI and MCP do not have. Whether the feature is on,
 * and which hosts a link may use, come from `workspace_stats.trackedLinks`,
 * which the sidebar already reads on every page.
 */
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api, type Json200, type Json201, unwrap } from './client.js';
import { unwrapEdit } from './edit.js';
import { useStats } from './queries.js';
import type { operations } from './schema.js';
import { useScreenScope } from './screen-request.js';
import { sessionGeneration } from './session-cache.js';

export type TrackedLink = Json201<'create_tracked_link'>;
export type TrackedLinkPage = Json200<'list_tracked_links'>;
export type SlugCheck = Json200<'check_link_slug'>;
export type LinkHost = { host: string; kind: 'pool' | 'custom' | 'instance' };
export type CreateLinkBody =
  operations['create_tracked_link']['requestBody']['content']['application/json'];
export type UpdateLinkBody = Omit<
  operations['update_tracked_link']['requestBody']['content']['application/json'],
  'id'
>;
export type LinkChannel = CreateLinkBody['channel'];

/** The spec's closed vocabulary, in the order the picker shows it. */
export const CHANNELS: { value: LinkChannel; label: string }[] = [
  { value: 'newsletter', label: 'Newsletter' },
  { value: 'email', label: 'Email' },
  { value: 'slack', label: 'Slack' },
  { value: 'discord', label: 'Discord' },
  { value: 'social', label: 'Social' },
  { value: 'forum', label: 'Forum' },
  { value: 'event_page', label: 'Event page' },
  { value: 'docs', label: 'Docs' },
  { value: 'print', label: 'Print' },
  { value: 'partner', label: 'Partner' },
  { value: 'paid', label: 'Paid' },
  { value: 'other', label: 'Other' },
];

/** `goto.community/berlin`: a URL as people read it, without the scheme. */
export const bare = (url: string): string => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

export const channelLabel = (channel: string): string =>
  CHANNELS.find((c) => c.value === channel)?.label ?? channel;

/**
 * Whether links are on here, and the hosts in the picker's order. `enabled`
 * is false until the stats answer arrives, so nothing flashes a Links item an
 * instance with the switch off would then take away.
 */
export function useLinkSettings(keepReady = false): {
  enabled: boolean;
  hosts: LinkHost[];
  pending: boolean;
  ready: boolean;
} {
  const stats = useStats();
  const tracked = stats.data?.trackedLinks;
  return {
    enabled: tracked?.enabled === true,
    hosts: tracked?.hosts ?? [],
    pending: stats.isPending,
    ready: stats.isSuccess && (keepReady || stats.fetchStatus === 'idle'),
  };
}

const PAGE = 50;

export function useTrackedLinks(query: string, includeArchived: boolean, enabled = true) {
  return useInfiniteQuery({
    queryKey: ['tracked-links', query, includeArchived],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      unwrap(
        await api.GET('/v1/tracked-links', {
          params: {
            query: {
              limit: PAGE,
              ...(query !== '' ? { query } : {}),
              ...(includeArchived ? { include_archived: true } : {}),
              ...(pageParam !== undefined ? { cursor: pageParam } : {}),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (last: TrackedLinkPage) => last.nextCursor ?? undefined,
  });
}

export type SignupScope = 'events' | 'all' | (string & {});

/**
 * Where signups came from, over whole UTC days up to today: event registrations and forms,
 * everything including joins, or one source's registrations and forms.
 */
export function useSignupSources(scope: SignupScope, days: number, enabled = true) {
  const since = `${new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
  return useQuery({
    queryKey: ['attribution', 'report', scope, since],
    enabled,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/attribution/report', {
          signal,
          params: {
            query: {
              by: 'link',
              since,
              ...(scope === 'all' ? {} : { types: 'events_and_forms' }),
              ...(scope === 'all' || scope === 'events' ? {} : { source: scope }),
            },
          },
        }),
      ),
  });
}

export function useTrackedLink(id: string, enabled = true) {
  return useQuery<TrackedLink, Error>({
    queryKey: ['tracked-link', id],
    enabled,
    queryFn: async ({ signal }) =>
      unwrap(await api.GET('/v1/tracked-links/{id}', { params: { path: { id } }, signal })),
  });
}

/**
 * The server's SVG for a link's current slug, as an `<img>` source. A data
 * URL rather than injected markup: the image is drawn, never parsed into the
 * document.
 */
export function useLinkQr(id: string, slug: string) {
  return useQuery<string, Error>({
    queryKey: ['tracked-link-qr', id, slug],
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      const qr = unwrap(
        await api.GET('/v1/tracked-links/{id}/qr', {
          params: { path: { id }, query: { format: 'svg', size: 512 } },
          signal,
        }),
      );
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.data ?? '')}`;
    },
  });
}

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** `goto.community-berlin`: the host and slug, safe as a file name. */
export const fileStem = (link: Pick<TrackedLink, 'host' | 'slug'>): string =>
  `${link.host}-${link.slug}`.replace(/[^a-z0-9.-]+/gi, '-');

/** Fetch the QR at print size and hand it to the browser as a file. */
export async function downloadQr(
  link: TrackedLink,
  format: 'svg' | 'png',
  currentSession: () => boolean,
): Promise<void> {
  const qr = unwrap(
    await api.GET('/v1/tracked-links/{id}/qr', {
      params: { path: { id: link.id }, query: { format, size: 1024 } },
    }),
  );
  if (!currentSession()) return;
  const data = qr.data ?? '';
  const blob =
    format === 'png'
      ? new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/png' })
      : new Blob([data], { type: 'image/svg+xml' });
  save(blob, `${fileStem(link)}-qr.${format}`);
}

function useLinkCacheUpdates() {
  const client = useQueryClient();
  return {
    onMutate: () => sessionGeneration(client),
    onSuccess: (link: TrackedLink, _variables: unknown, generation: number | undefined) => {
      if (generation !== sessionGeneration(client)) return;
      client.setQueryData(['tracked-link', link.id], link);
      // Reopening from the list before its refresh finishes must use the saved row.
      client.setQueriesData<InfiniteData<TrackedLinkPage>>(
        { queryKey: ['tracked-links'] },
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              links: page.links.map((row) => (row.id === link.id ? link : row)),
            })),
          },
      );
      void client.invalidateQueries({ queryKey: ['tracked-link', link.id], exact: true });
      void client.invalidateQueries({ queryKey: ['tracked-links'] });
    },
  };
}

export function useCreateTrackedLink() {
  return useMutation<TrackedLink, Error, CreateLinkBody, number>({
    ...useLinkCacheUpdates(),
    mutationFn: async (body) => unwrap(await api.POST('/v1/tracked-links', { body })),
  });
}

export function useUpdateTrackedLink(source: 'list' | 'detail' = 'detail') {
  const client = useQueryClient();
  return useMutation<TrackedLink, Error, { id: string; body: UpdateLinkBody }, number>({
    ...useLinkCacheUpdates(),
    mutationFn: async ({ id, body }) =>
      await unwrapEdit(
        client,
        source === 'list' ? ['tracked-links'] : ['tracked-link', id],
        await api.PATCH('/v1/tracked-links/{id}', {
          params: { path: { id } },
          body: { ...body, id },
        }),
      ),
  });
}

export function useArchiveTrackedLink() {
  return useMutation<TrackedLink, Error, { id: string }, number>({
    ...useLinkCacheUpdates(),
    mutationFn: async ({ id }) =>
      unwrap(
        await api.POST('/v1/tracked-links/{id}/archive', { params: { path: { id } }, body: {} }),
      ),
  });
}

/** One availability answer; the dialog debounces before it asks. */
export function useSlugCheck(host: string, slug: string, linkId: string | undefined) {
  return useQuery<SlugCheck, Error>({
    queryKey: ['tracked-link-slug', host, slug, linkId ?? null],
    enabled: host !== '' && slug !== '',
    staleTime: 10_000,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/tracked-links/slug-availability', {
          params: {
            query: { host, slug, ...(linkId !== undefined ? { link_id: linkId } : {}) },
          },
          signal,
        }),
      ),
  });
}

/** Mint one token per member of a segment and save the CSV the route returns. */
export function useMintRecipients() {
  const currentScreen = useScreenScope();
  return useMutation<
    Pick<Json200<'mint_link_recipients'>, 'recipients'>,
    Error,
    { link: TrackedLink; segment: string }
  >({
    mutationFn: async ({ link, segment }) => {
      const minted = unwrap(
        await api.POST('/v1/tracked-links/{id}/recipients', {
          params: { path: { id: link.id } },
          body: { segment },
        }),
      );
      if (!currentScreen()) return { recipients: minted.recipients };
      if (minted.csv === undefined) throw new Error('Recipient CSV is withheld by agent privacy.');
      save(
        new Blob([minted.csv], { type: 'text/csv;charset=utf-8' }),
        `${fileStem(link)}-recipients.csv`,
      );
      return { recipients: minted.recipients };
    },
  });
}
