import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type CreatedSink,
  type SinkDeliveryList,
  type SinkList,
  type SinkTest,
  type SinkVerification,
  unwrap,
} from '../client.js';
import { expectedFor, unwrapEdit } from '../edit.js';
import type { operations } from '../schema.js';
import { useSessionScope } from '../screen-request.js';
import { SINKS_KEY } from './keys.js';

export type CreateSinkBody =
  operations['create_sink']['requestBody']['content']['application/json'];

export type UpdateSinkBody =
  operations['update_sink']['requestBody']['content']['application/json'];

/**
 * The sinks, with what each has verified and what it last could not write.
 *
 * A short cache for `useRoutingRules`' reason: somebody on this screen has just
 * verified or backfilled one and wants to know whether it worked, and a minute
 * of staleness reads as "nothing happened".
 */
export function useSinks(includeArchived = false, enabled = true) {
  return useQuery<SinkList, Error>({
    enabled,
    queryKey: includeArchived ? [...SINKS_KEY, { includeArchived }] : SINKS_KEY,
    staleTime: 5_000,
    // Read every page on the route's cursor, as `useRoutingRules` does, so
    // every sink can be seen, switched off or archived.
    queryFn: async ({ signal }) => {
      const read = async (cursor?: string) =>
        unwrap(
          await api.GET('/v1/sinks', {
            params: {
              query: {
                limit: 200,
                ...(includeArchived ? { include_archived: true } : {}),
                ...(cursor !== undefined ? { cursor } : {}),
              },
            },
            signal,
          }),
        );
      const { nextCursor: first, ...body } = await read();
      let cursor = body.sinks.length > 0 ? first : undefined;
      while (cursor !== undefined) {
        const page = await read(cursor);
        body.sinks.push(...page.sinks);
        cursor = page.sinks.length > 0 ? page.nextCursor : undefined;
      }
      return body;
    },
  });
}

/**
 * What a sink wrote and what it could not, for the section's failure line —
 * one state at a time. Reading all states together would let queued rows or
 * refusals push successful writes out of the page, making the row claim
 * "nothing written yet" despite earlier deliveries.
 * A state's `total` is its count; its newest row is the one to quote.
 */
export function useSinkDeliveries(
  sinkId: string | undefined,
  status?: 'pending' | 'sent' | 'skipped' | 'failed',
  limit = 1,
  since?: string,
  offset = 0,
) {
  return useQuery<SinkDeliveryList, Error>({
    queryKey: ['sink-deliveries', sinkId, status ?? null, limit, since ?? null, offset],
    enabled: sinkId !== undefined,
    staleTime: 10_000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/sink-deliveries', {
          params: {
            query: {
              sink_id: sinkId as string,
              limit,
              ...(offset ? { offset } : {}),
              ...(status ? { status } : {}),
              ...(since ? { since } : {}),
            },
          },
        }),
      ),
  });
}

/** Page receipts independently of the latest write shown in the delivery summary. */
export function useRequestedSinkErasures(sinkId: string, offset: number, limit: number) {
  return useQuery({
    queryKey: ['sink-deliveries', sinkId, 'requested-erasures', offset, limit],
    gcTime: 0,
    // Keep the current page on screen while the next one loads.
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      const page: SinkDeliveryList = unwrap(
        await api.GET('/v1/sink-deliveries', {
          params: { query: { sink_id: sinkId, requested_erasures: true, offset, limit } },
          signal,
        }),
      );
      // Project before caching. A receipt can include email addresses, custom
      // vendor IDs and an owner's confirmation even after a member is erased.
      const deliveries = page.deliveries.map(
        ({ id, memberId, sentAt, status, action, deletion }) => {
          // An older server may ignore the filter. Never label an unfiltered
          // page's total (or a partially accepted retry) as sent requests.
          if (status !== 'sent' || action !== 'redact' || deletion?.state !== 'requested')
            throw new Error('Expected sent erasure receipts');
          const { vendorStatus, days, day, references, counts } = deletion;
          return {
            id,
            memberId,
            sentAt,
            vendorStatus,
            days: days?.length ? days : day ? [day] : [],
            references,
            counts,
          };
        },
      );
      return { deliveries, total: page.total };
    },
  });
}

/** Erasures a vendor refused or a reconnect holds, until repaired or an owner closes them. */
export function useHeldSinkErasures(sinkId: string) {
  return useQuery<SinkDeliveryList, Error>({
    queryKey: ['sink-deliveries', sinkId, 'held-erasures'],
    staleTime: 10_000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/sink-deliveries', {
          params: { query: { sink_id: sinkId, held_erasures: true, limit: 20 } },
        }),
      ),
  });
}

/** Preview closing a held erasure, or close it with a reason. Closing erases nothing. */
export async function closeSinkErasure(
  deliveryId: string,
  reason?: string,
  action: 'close' | 'confirm_vendor_deletion' = 'close',
) {
  return unwrap(
    await api.POST('/v1/sink-deliveries/{id}/close-erasure', {
      params: { path: { id: deliveryId } },
      body: reason === undefined ? { confirm: false, action } : { confirm: true, reason, action },
    }),
  );
}

/**
 * Where one person ended up: "In HubSpot as 4207".
 *
 * The member page's read, modelled on `useMemberDeliveries` and honest in the
 * same way — it reports deliveries that *happened*, not the sinks whose filter
 * this person would match, because "we copied you there" and "we would" are
 * different sentences and only one belongs on a member page.
 */
export function useMemberSinks(memberId: string | undefined) {
  return useQuery<SinkDeliveryList, Error>({
    queryKey: ['sink-deliveries', 'member', memberId],
    enabled: memberId !== undefined,
    staleTime: 15_000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/sink-deliveries', {
          params: { query: { member_id: memberId as string, limit: 25 } },
        }),
      ),
  });
}

/** What a sink's form sends: camelCase in, snake_case on the wire. */
export interface SinkDraft {
  config?: CreateSinkBody['config'];
  name: CreateSinkBody['name'];
  mapping: CreateSinkBody['mapping'];
  connectionId: CreateSinkBody['connection_id'];
  topics?: NonNullable<CreateSinkBody['topics']>;
  segmentId?: NonNullable<CreateSinkBody['filter']>['segment_id'];
  audienceFilter?: NonNullable<CreateSinkBody['filter']>['filter'];
  fields?: NonNullable<CreateSinkBody['fields']>;
  enabled?: NonNullable<CreateSinkBody['enabled']>;
}

export const sinkBody = (input: Partial<SinkDraft>) =>
  ({
    ...(input.config !== undefined ? { config: input.config } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.topics !== undefined ? { topics: input.topics } : {}),
    ...(input.fields !== undefined ? { fields: input.fields } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    // `{}` is the whole community and is a real answer, so an empty segment is
    // sent as an empty filter rather than left out — leaving it out would mean
    // "do not change the audience", which is not what clearing the picker meant.
    ...(input.audienceFilter !== undefined
      ? { filter: { filter: input.audienceFilter } }
      : input.segmentId !== undefined
        ? { filter: input.segmentId === '' ? {} : { segment_id: input.segmentId } }
        : {}),
  }) satisfies UpdateSinkBody;

export function useCreateSink() {
  const client = useQueryClient();
  return useMutation<CreatedSink, Error, SinkDraft>({
    mutationFn: async (input) =>
      unwrap(
        await api.POST('/v1/sinks', {
          body: {
            ...sinkBody(input),
            name: input.name,
            mapping: input.mapping,
            connection_id: input.connectionId,
          },
        }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: SINKS_KEY });
    },
  });
}

export function useUpdateSink() {
  const current = useSessionScope();
  const client = useQueryClient();
  return useMutation<
    CreatedSink,
    Error,
    { id: string; saved?: SinkList['sinks'][number] } & Partial<SinkDraft>
  >({
    mutationFn: async ({ id, saved, ...rest }) => {
      const patch = sinkBody(rest);
      const expected = saved && (expectedFor(patch, saved).expected as UpdateSinkBody['expected']);
      return unwrapEdit(
        client,
        SINKS_KEY,
        await api.PATCH('/v1/sinks/{id}', {
          params: { path: { id } },
          body: { ...patch, ...(expected ? { expected } : {}) },
        }),
      );
    },
    onSuccess: (updated, { id }) => {
      if (!current()) return;
      client.setQueriesData<SinkList>(
        { queryKey: SINKS_KEY },
        (data) =>
          data && {
            ...data,
            sinks: data.sinks.map((item) => (item.id === id ? { ...item, ...updated } : item)),
          },
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: SINKS_KEY });
    },
  });
}

export function useDeleteSink() {
  const client = useQueryClient();
  return useMutation<{ id: string }, Error, string>({
    mutationFn: async (id) =>
      unwrap(
        await api.POST('/v1/sinks/{id}/delete', { params: { path: { id } }, body: {} as never }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: SINKS_KEY });
    },
  });
}

/**
 * The three that reach the far side, as mutations rather than queries — which
 * is not a style choice. `verify` creates a property in somebody's CRM,
 * `backfill` walks a community into it and `test` upserts one real record; a
 * query would run each of those on render and again on window focus.
 */
export function useVerifySink() {
  const client = useQueryClient();
  return useMutation<SinkVerification, Error, string>({
    mutationFn: async (id) =>
      unwrap(
        await api.POST('/v1/sinks/{id}/verify', { params: { path: { id } }, body: {} as never }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: SINKS_KEY });
    },
  });
}

export function useBackfillSink() {
  const client = useQueryClient();
  return useMutation<{ id: string; queued: boolean }, Error, { id: string; scopeVersion: string }>({
    mutationFn: async ({ id, scopeVersion }) =>
      unwrap(
        await api.POST('/v1/sinks/{id}/backfill', {
          params: { path: { id } },
          body: { scope_version: scopeVersion },
        }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: SINKS_KEY });
      void client.invalidateQueries({ queryKey: ['sink-deliveries'] });
    },
  });
}

export function useSendSinkTest() {
  const client = useQueryClient();
  return useMutation<
    SinkTest,
    Error,
    { id: string; subject: 'member' | 'organisation'; subjectId: string }
  >({
    // The id goes under the key the tool documents for the sink's subject.
    mutationFn: async ({ id, subject, subjectId }) =>
      unwrap(
        await api.POST('/v1/sinks/{id}/test', {
          params: { path: { id } },
          body:
            subject === 'organisation' ? { organisation_id: subjectId } : { member_id: subjectId },
        }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: SINKS_KEY });
      void client.invalidateQueries({ queryKey: ['sink-deliveries'] });
    },
  });
}
