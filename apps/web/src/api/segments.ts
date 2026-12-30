/**
 * Segments (ADR 0025), as TanStack Query hooks over the generated client.
 *
 * Calls use `api.GET`/`api.POST` against `schema.d.ts`: a field this file
 * reads exists because a tool returns it, and renaming one breaks
 * `pnpm typecheck` here rather than a page at runtime.
 *
 * A member's `segments` is read defensively: the member *view* returns objects
 * (`{id, name, kind, enteredAt}`) and a member *row* on the table returns names.
 * They are two projections of the same materialised membership, and the chip
 * renderer should not have to know which one it was handed.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type {
  SegmentCondition,
  SegmentDefinition,
  SegmentFieldDescriptor,
  SegmentFieldType,
  SegmentFilter,
} from '../lib/segment-filter.js';
import { api, type Json200, type Json201, unwrap } from './client.js';
import { unwrapEdit } from './edit.js';
import { SEGMENT_DERIVED_TOUCHES } from './queries/keys.js';
import { invalidate } from './queries/shared.js';
import { useSessionScope } from './screen-request.js';

export type SegmentPreview = Json200<'preview_segment'>;
export type CreatedSegment = Json201<'create_segment'>;
export type SegmentHistory = Json200<'segment_history'>;
export type SegmentTransition = SegmentHistory['transitions'][number];
export type SegmentRefresh = Json200<'refresh_segment'>;

/*
 * The OpenAPI schemas deliberately leave recursive filters and examples as
 * unknown records so the custom parser can keep its precise errors. Narrow
 * only those leaves to core's wire types; all surrounding response fields stay
 * checked against the generated client.
 */
function filterFromWire(value: unknown): SegmentFilter {
  return value as SegmentFilter;
}
function conditionFromWire(value: unknown): SegmentCondition {
  return value as SegmentCondition;
}
function definitionFromWire(value: WireSegment['definition']): SegmentDefinition {
  const { filter, ...legacy } = value;
  return { ...legacy, ...(filter === undefined ? {} : { filter: filterFromWire(filter) }) };
}
type WireSegment = Json200<'list_segments'>['segments'][number];
type WireStatus = Json200<'segment_status'>;

export interface SegmentFieldsResult {
  fields: SegmentFieldDescriptor[];
}

/**
 * A row of the list.
 *
 * `memberCount`, `enteredLast7d`, `leftLast7d` and `evaluatedAt` come off the
 * row itself: the list route carries them, out of the materialised membership,
 * in one statement for the page. Asking `segment_status` per row would add
 * a request for every segment on the screen.
 *
 * `evaluatedAt` is `undefined` when nothing has walked the segment yet, which
 * is not the same fact as a membership of zero. Null is accepted beside it
 * because an older body spelled the same thing that way.
 */
export interface SegmentView extends Omit<WireSegment, 'definition' | 'evaluatedAt'> {
  definition: SegmentDefinition;
  evaluatedAt?: string | null;
  /** Only the status route computes this one. */
  filterCount?: number;
}

export interface SegmentList {
  segments: SegmentView[];
  total?: number;
}

export interface SegmentStatus extends Omit<WireStatus, 'definition' | 'evaluatedAt'> {
  definition: SegmentDefinition;
  /** Absent — or null, from an older body — is "never walked", not "just now". */
  evaluatedAt?: string | null;
}

/** A member's segments, whichever of the two projections they arrived as. */
export interface MemberSegment {
  id: string;
  name: string;
  kind: 'filter' | 'explicit' | 'both';
  enteredAt?: string;
  status?: string;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The vocabulary. It is per workspace — the closed list plus one descriptor per
 * custom field — so it is a query rather than a constant, and it is the thing
 * the whole builder is drawn from: a field the server does not offer is a field
 * that cannot be picked.
 */
export function useSegmentFields() {
  return useQuery<SegmentFieldsResult, Error>({
    queryKey: ['segment-fields'],
    // The workspace's custom fields change about once a quarter.
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      const body = unwrap(await api.GET('/v1/segments/fields', {}));
      return {
        fields: body.fields.map((field) => ({
          ...field,
          type: field.type as SegmentFieldType,
          example: conditionFromWire(field.example),
        })),
      };
    },
  });
}

export function useSegments(search?: string, enabled = true, pinned?: boolean) {
  return useQuery<SegmentList, Error>({
    queryKey: ['segments', search ?? null, pinned ?? null],
    enabled,
    queryFn: async ({ signal }) => {
      /*
       * Read every page on the route's cursor so the list, its count and the
       * builder's picker include segments beyond the first page.
       */
      const read = async (cursor?: string) =>
        unwrap(
          await api.GET('/v1/segments', {
            params: {
              query: {
                limit: 100,
                ...(pinned === undefined ? {} : { pinned }),
                ...(search !== undefined && search !== '' ? { query: search } : {}),
                ...(cursor !== undefined ? { cursor } : {}),
              },
            },
            signal,
          }),
        );
      const { nextCursor: first, ...body } = await read();
      let cursor = body.segments.length > 0 ? first : undefined;
      while (cursor !== undefined) {
        const page = await read(cursor);
        body.segments.push(...page.segments);
        cursor = page.segments.length > 0 ? page.nextCursor : undefined;
      }
      return {
        ...body,
        segments: body.segments.map((segment) => ({
          ...segment,
          definition: definitionFromWire(segment.definition),
        })),
      };
    },
  });
}

export function useSegmentStatus(id: string | undefined, interval = 10_000) {
  const client = useQueryClient();
  const wasRefreshing = useRef(false);
  const query = useQuery<SegmentStatus, Error>({
    queryKey: ['segment', id],
    refetchInterval: (query) => {
      const data = query.state.data;
      return data && !data.broken && (data.refresh?.inProgress || data.evaluatedAt == null)
        ? interval
        : false;
    },
    enabled: id !== undefined,
    queryFn: async () => {
      const body = unwrap(
        await api.GET('/v1/segments/{id}', { params: { path: { id: id ?? '' } } }),
      );
      return { ...body, definition: definitionFromWire(body.definition) };
    },
  });
  // A new segment's first walk is a refresh too, before its status says so.
  const refreshing =
    query.data !== undefined &&
    !query.data.broken &&
    (query.data.refresh?.inProgress === true || query.data.evaluatedAt == null);
  useEffect(() => {
    if (wasRefreshing.current && !refreshing) {
      invalidate(client, SEGMENT_DERIVED_TOUCHES);
      void client.invalidateQueries({ queryKey: ['segment-history', id] });
      void client.invalidateQueries({ queryKey: ['segments'] });
    }
    wasRefreshing.current = refreshing;
  }, [client, id, refreshing]);
  return query;
}

/**
 * The preview, on a filter that has not been saved.
 *
 * Keyed on the filter's JSON, so two edits that arrive at the same tree share
 * one answer and the count does not flicker while somebody undoes a change.
 * `enabled` is false for a null filter: "no filter" is not "everybody", and
 * asking the server to price the empty tree would return the whole community
 * under a heading that says it is the segment.
 */
export function useSegmentPreview(filter: SegmentFilter | null, enabled = true, team = false) {
  return useQuery<SegmentPreview, Error>({
    queryKey: ['segment-preview', filter === null ? null : JSON.stringify(filter), team],
    enabled: enabled && filter !== null,
    // A refused filter is an answer, not a blip: the message names the path in
    // the tree, and three attempts at it would only delay showing that.
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/segments/preview', {
          body: { filter: filter as Record<string, unknown>, team },
        }),
      ),
  });
}

export interface SegmentHistoryOptions {
  since?: string;
  direction?: 'entered' | 'left';
  include?: ('title' | 'organisation')[];
}

export function useSegmentHistory(
  id: string | undefined,
  cursor?: string,
  options: SegmentHistoryOptions = {},
) {
  return useQuery<SegmentHistory, Error>({
    queryKey: ['segment-history', id, cursor ?? null, options],
    enabled: id !== undefined,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/segments/{id}/history', {
          params: {
            path: { id: id ?? '' },
            query: { limit: 25, ...options, ...(cursor !== undefined ? { cursor } : {}) },
          },
        }),
      ),
  });
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** A status in a segment's vocabulary (ADR 0036, decision 6). */
export interface SegmentStatusDef {
  filter?: Record<string, unknown>;
  key: string;
  label: string;
  tone: 'accent' | 'healthy' | 'danger' | 'muted';
}

interface SegmentFields {
  name: string;
  description?: string;
  definition: SegmentDefinition;
  /** The status vocabulary, replaced whole; absent leaves it alone. */
  statuses?: SegmentStatusDef[];
}

// Each supplied definition or status list is a complete replacement. Omit
// untouched fields on update so a rename cannot revert a newer set of rules.
export type SaveSegmentInput =
  | (SegmentFields & { id?: never })
  | (Partial<SegmentFields> & { id: string; expected?: Partial<SegmentFields> | undefined });

export function useSaveSegment() {
  const current = useSessionScope();
  const client = useQueryClient();
  return useMutation<{ id: string; name: string }, Error, SaveSegmentInput>({
    mutationFn: async (input) => {
      const body = {
        // An empty box clears the description; omitting it from the PATCH
        // would keep the existing description.
        ...(input.description !== undefined && (input.description !== '' || input.id !== undefined)
          ? { description: input.description }
          : {}),
        ...(input.definition !== undefined
          ? { definition: input.definition as Record<string, unknown> }
          : {}),
        ...(input.statuses !== undefined ? { statuses: input.statuses } : {}),
      };
      if (input.id === undefined) {
        /*
         * `create_segment` is idempotent on the name, case-insensitively: a
         * taken name answers 201 with the *existing* segment and ignores the
         * filter sent. Check for that name first so the form can keep the
         * filter somebody has built instead of opening the existing segment.
         */
        const name = input.name.trim().toLowerCase();
        /*
         * `query` is a substring match, so the exact name can be past the
         * first page of names that contain it ("Champions" behind a hundred
         * "Champions – …"): every page is read until it is found or there are
         * no more.
         */
        let same: { name: string } | undefined;
        let cursor: string | undefined;
        do {
          const page = unwrap(
            await api.GET('/v1/segments', {
              params: {
                query: {
                  query: input.name.trim(),
                  limit: 100,
                  ...(cursor !== undefined ? { cursor } : {}),
                },
              },
            }),
          );
          same = page.segments.find((s) => s.name.trim().toLowerCase() === name);
          cursor = page.nextCursor;
        } while (same === undefined && cursor !== undefined);
        const taken = (existing: string) =>
          new Error(
            `A segment called “${existing}” already exists. Choose another name, or open that one and change its filter.`,
          );
        if (same !== undefined) throw taken(same.name);
        const created = unwrap(
          await api.POST('/v1/segments', { body: { ...body, name: input.name } }),
        );
        // The server also finds a segment created since that check, and reads as
        // the same some letters that the check does not, such as “İ” and “i”.
        if (created.created === false) throw taken(created.name);
        return created;
      }
      const updated = await unwrapEdit(
        client,
        ['segment', input.id],
        await api.PATCH('/v1/segments/{id}', {
          params: { path: { id: input.id } },
          body: {
            ...body,
            ...(input.expected ? { expected: input.expected } : {}),
            ...(input.name !== undefined ? { name: input.name } : {}),
          },
        }),
      );
      if (current())
        client.setQueryData<SegmentStatus>(
          ['segment', input.id],
          (data) =>
            data && {
              ...data,
              ...updated,
              definition: updated.definition
                ? definitionFromWire(updated.definition)
                : (input.definition ?? data.definition),
            },
        );
      return updated;
    },
    onSuccess: (segment) => {
      void client.invalidateQueries({ queryKey: ['segments'] });
      void client.invalidateQueries({ queryKey: ['segment', segment.id] });
      // A changed filter is re-walked, so who is in it — the Members and
      // Activity tabs, and its history — may have moved too.
      void client.invalidateQueries({ queryKey: ['segment-history', segment.id] });
      invalidate(client, SEGMENT_DERIVED_TOUCHES);
    },
  });
}

/**
 * "Refresh now": walk the whole community against the saved filter.
 *
 * The answer is `walked` or `enqueued`, and the difference is worth showing —
 * a community too large to walk inside one request is handed to the worker, and
 * a screen that said "done" either way would be lying to whoever is watching
 * the count.
 */
export function useRefreshSegment() {
  const client = useQueryClient();
  return useMutation<SegmentRefresh, Error, string>({
    mutationKey: ['segment-refresh'],
    mutationFn: async (id) =>
      unwrap(await api.POST('/v1/segments/{id}/refresh', { params: { path: { id } }, body: {} })),
    onSuccess: (_result, id) => {
      void client.invalidateQueries({ queryKey: ['segment', id] });
      void client.invalidateQueries({ queryKey: ['segment-history', id] });
      void client.invalidateQueries({ queryKey: ['segments'] });
      // The walk is a new membership: the Members tab under the header that
      // just showed the new count is that list, and so is its Activity.
      invalidate(client, SEGMENT_DERIVED_TOUCHES);
    },
  });
}

/** Explicit membership, both directions. It never touches the saved filter. */
export function useSegmentMembership() {
  const client = useQueryClient();
  return useMutation<unknown, Error, { segmentId: string; memberIds: string[]; remove?: boolean }>({
    mutationFn: async ({ segmentId, memberIds, remove = false }) =>
      remove
        ? unwrap(
            await api.POST('/v1/segments/{id}/members/remove', {
              params: { path: { id: segmentId } },
              body: { member_ids: memberIds },
            }),
          )
        : unwrap(
            await api.POST('/v1/segments/{id}/members', {
              params: { path: { id: segmentId } },
              body: { member_ids: memberIds },
            }),
          ),
    onSuccess: (_result, variables) => {
      void client.invalidateQueries({ queryKey: ['segments'] });
      void client.invalidateQueries({ queryKey: ['segment', variables.segmentId] });
      // An explicit add or removal is an entry or departure in its history.
      void client.invalidateQueries({ queryKey: ['segment-history', variables.segmentId] });
      invalidate(client, SEGMENT_DERIVED_TOUCHES);
    },
  });
}

/**
 * Set or clear a status in a segment, for one person or a selection (ADR 0036,
 * decision 6). One call either way: the bulk address takes up to 500, which is
 * what the action bar and the table's page ever hold at once.
 */
export function useSetSegmentStatus() {
  const client = useQueryClient();
  return useMutation<
    unknown,
    Error,
    { segmentId: string; memberIds: string[]; status?: string | null; snooze_until?: string | null }
  >({
    mutationFn: async ({ segmentId, memberIds, status, snooze_until }) =>
      memberIds.length === 1
        ? unwrap(
            await api.POST('/v1/segments/{segment}/members/{memberId}/status', {
              params: { path: { segment: segmentId, memberId: memberIds[0] as string } },
              body: {
                ...(status !== undefined ? { status } : {}),
                ...(snooze_until !== undefined ? { snooze_until } : {}),
              },
            }),
          )
        : unwrap(
            await api.POST('/v1/segments/{segment}/members/status', {
              params: { path: { segment: segmentId } },
              body: {
                memberIds,
                ...(status !== undefined ? { status } : {}),
                ...(snooze_until !== undefined ? { snooze_until } : {}),
              },
            }),
          ),
    onSuccess: (_result, variables) => {
      void client.invalidateQueries({ queryKey: ['segment', variables.segmentId] });
      // A status or a snooze is a `status` row in the segment's history.
      void client.invalidateQueries({ queryKey: ['segment-history', variables.segmentId] });
      void client.invalidateQueries({ queryKey: ['member'] });
      void client.invalidateQueries({ queryKey: ['members-table'] });
    },
  });
}

// ---------------------------------------------------------------------------
// The member view's half of it
// ---------------------------------------------------------------------------

/**
 * A member's segments, from whichever projection they arrived as.
 *
 * `GET /v1/members/{id}` returns `{id, name, kind, enteredAt}`; a row from
 * `GET /v1/members?include=segments` returns names, because the table's grouped
 * query aggregates them and a name is what a cell can show. Reading both here
 * means the chip renderer does not have to know which call it came from — and
 * the string form loses the id, so those chips do not link anywhere. That is
 * the honest rendering of what was sent.
 */
export function memberSegments(value: unknown): MemberSegment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): MemberSegment[] => {
    if (typeof entry === 'string') return [{ id: '', name: entry, kind: 'filter' }];
    if (typeof entry !== 'object' || entry === null) return [];
    const row = entry as Record<string, unknown>;
    const name = typeof row.name === 'string' ? row.name : undefined;
    if (name === undefined) return [];
    return [
      {
        id: typeof row.id === 'string' ? row.id : '',
        name,
        kind: row.kind === 'explicit' || row.kind === 'both' ? row.kind : 'filter',
        ...(typeof row.enteredAt === 'string' ? { enteredAt: row.enteredAt } : {}),
        ...(typeof row.status === 'string' ? { status: row.status } : {}),
      },
    ];
  });
}

export function usePinSegment() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, pinned }: { id: string; pinned: boolean }) =>
      unwrap(await api.PATCH('/v1/segments/{id}', { params: { path: { id } }, body: { pinned } })),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['segments'] });
      void client.invalidateQueries({ queryKey: ['segment'] });
    },
  });
}

export function useSegmentPresence() {
  return useQuery({
    queryKey: ['presence', 'sources'],
    queryFn: async () => unwrap(await api.GET('/v1/presence', { params: { query: { limit: 1 } } })),
  });
}

/** The screen pages on demand; pickers keep useSegments' complete vocabulary. */
export function useSegmentPages() {
  return useInfiniteQuery({
    queryKey: ['segments', 'pages'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const body = unwrap(
        await api.GET('/v1/segments', {
          params: { query: { limit: 100, ...(pageParam ? { cursor: pageParam } : {}) } },
          signal,
        }),
      );
      return {
        ...body,
        segments: body.segments.map((segment) => ({
          ...segment,
          definition: definitionFromWire(segment.definition),
        })),
      };
    },
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function useAppendSegmentStatus() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { id: string; status: SegmentStatusDef }) =>
      unwrap(
        await api.PATCH('/v1/segments/{id}', {
          params: { path: { id: input.id } },
          body: { append_status: input.status },
        }),
      ),
    onSuccess: (segment) => {
      void client.invalidateQueries({ queryKey: ['segments'] });
      void client.invalidateQueries({ queryKey: ['segment', segment.id] });
      invalidate(client, SEGMENT_DERIVED_TOUCHES);
    },
  });
}
