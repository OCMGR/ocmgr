import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type CreatedRoutingRule,
  type DeliveryList,
  type DiscoveredTargets,
  type RoutingRuleList,
  type RoutingTest,
  type SentCard,
  type SentOrganisationCard,
  unwrap,
} from '../client.js';
import { expectedFor, unwrapEdit } from '../edit.js';
import type { operations } from '../schema.js';
import { useSessionScope } from '../screen-request.js';
import { ROUTING_RULES_KEY } from './keys.js';

/**
 * The rules, with what each has delivered.
 *
 * Not cached for long: the delivery counts on a rule are the whole reason
 * somebody has this screen open — they have just created a rule and want to
 * know whether it worked — and a minute of staleness reads as "nothing
 * happened".
 */
export function useRoutingRules(enabled = true) {
  return useQuery<RoutingRuleList, Error>({
    queryKey: ROUTING_RULES_KEY,
    enabled,
    staleTime: 5_000,
    // Read every page on the route's cursor so every rule can be seen and
    // switched off, and the list agrees with `total`.
    queryFn: async ({ signal }) => {
      const read = async (cursor?: string) =>
        unwrap(
          await api.GET('/v1/routing-rules', {
            params: { query: { limit: 200, ...(cursor !== undefined ? { cursor } : {}) } },
            signal,
          }),
        );
      const { nextCursor: first, ...body } = await read();
      let cursor = body.rules.length > 0 ? first : undefined;
      while (cursor !== undefined) {
        const page = await read(cursor);
        body.rules.push(...page.rules);
        cursor = page.rules.length > 0 ? page.nextCursor : undefined;
      }
      return body;
    },
  });
}

export type CreateRoutingRuleBody =
  operations['create_routing_rule']['requestBody']['content']['application/json'];

export type UpdateRoutingRuleBody =
  operations['update_routing_rule']['requestBody']['content']['application/json'];

export interface RoutingRuleDraft {
  name: CreateRoutingRuleBody['name'];
  /** The source to watch; absent on a segment rule (ADR 0036). */
  source?: CreateRoutingRuleBody['source'];
  eventTypes?: NonNullable<CreateRoutingRuleBody['event_types']>;
  filter?: NonNullable<CreateRoutingRuleBody['filter']>;
  destinationConnectionId: CreateRoutingRuleBody['destination_connection_id'];
  /** A channel to post in. One of this and `destinationUserId`. */
  destinationChannelId?: NonNullable<CreateRoutingRuleBody['destination_channel_id']>;
  destinationChannelName?: NonNullable<CreateRoutingRuleBody['destination_channel_name']>;
  /** A person to direct-message instead, as Slack's U… id. */
  destinationUserId?: NonNullable<CreateRoutingRuleBody['destination_user_id']>;
  /** …or by their address, resolved server-side to a team member's Slack id. */
  destinationUserEmail?: NonNullable<CreateRoutingRuleBody['destination_user_email']>;
  destinationUserName?: NonNullable<CreateRoutingRuleBody['destination_user_name']>;
  enabled?: NonNullable<CreateRoutingRuleBody['enabled']>;
}

/** camelCase in, snake_case on the wire — the convention every write here uses. */
export const ruleBody = (input: Partial<RoutingRuleDraft>) =>
  ({
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.eventTypes !== undefined ? { event_types: input.eventTypes } : {}),
    ...(input.filter !== undefined ? { filter: input.filter } : {}),
    ...(input.destinationConnectionId !== undefined
      ? { destination_connection_id: input.destinationConnectionId }
      : {}),
    ...(input.destinationChannelId !== undefined
      ? { destination_channel_id: input.destinationChannelId }
      : {}),
    ...(input.destinationChannelName !== undefined
      ? { destination_channel_name: input.destinationChannelName }
      : {}),
    ...(input.destinationUserId !== undefined
      ? { destination_user_id: input.destinationUserId }
      : {}),
    ...(input.destinationUserName !== undefined
      ? { destination_user_name: input.destinationUserName }
      : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  }) satisfies UpdateRoutingRuleBody;

/** Only on create: the address form of a DM destination. */
const createOnly = (input: RoutingRuleDraft) =>
  input.destinationUserEmail !== undefined
    ? { destination_user_email: input.destinationUserEmail }
    : {};

export function useCreateRoutingRule() {
  const client = useQueryClient();
  return useMutation<CreatedRoutingRule, Error, RoutingRuleDraft>({
    mutationFn: async (input) =>
      unwrap(
        await api.POST('/v1/routing-rules', {
          body: {
            ...(input.source !== undefined ? { source: input.source } : {}),
            ...ruleBody(input),
            ...createOnly(input),
            name: input.name,
            destination_connection_id: input.destinationConnectionId,
          },
        }),
      ),
    // The feed's chips read `deliveries`, so a new rule changes what that
    // screen shows the moment the first matching event lands.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ROUTING_RULES_KEY });
      void client.invalidateQueries({ queryKey: ['digest'] });
      void client.invalidateQueries({ queryKey: ['activity-feed'] });
    },
  });
}

export function useUpdateRoutingRule() {
  const current = useSessionScope();
  const client = useQueryClient();
  return useMutation<
    CreatedRoutingRule,
    Error,
    { id: string; saved?: RoutingRuleList['rules'][number] } & Partial<RoutingRuleDraft>
  >({
    mutationFn: async ({ id, saved, ...rest }) => {
      const patch = ruleBody(rest);
      const d = saved?.destination;
      const expected = saved &&
        d && {
          ...expectedFor(patch, {
            name: saved.name,
            event_types: saved.eventTypes,
            filter: saved.filter,
            enabled: saved.enabled,
          }).expected,
          ...(rest.destinationConnectionId !== undefined ||
          rest.destinationChannelId !== undefined ||
          rest.destinationUserId !== undefined
            ? {
                destination_connection_id: d.connectionId,
                ...(d.kind === 'channel'
                  ? {
                      destination_channel_id: d.channelId ?? null,
                      destination_channel_name: d.channelName ?? null,
                    }
                  : {
                      destination_user_id: d.userId ?? null,
                      destination_user_name: d.userName ?? null,
                    }),
              }
            : {}),
        };
      return unwrapEdit(
        client,
        ROUTING_RULES_KEY,
        await api.PATCH('/v1/routing-rules/{id}', {
          params: { path: { id } },
          body: { ...patch, ...(expected ? { expected } : {}) },
        }),
      );
    },
    onSuccess: (updated, { id }) => {
      if (!current()) return;
      client.setQueryData<RoutingRuleList>(
        ROUTING_RULES_KEY,
        (data) =>
          data && {
            ...data,
            rules: data.rules.map((item) => (item.id === id ? { ...item, ...updated } : item)),
          },
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ROUTING_RULES_KEY });
      void client.invalidateQueries({ queryKey: ['digest'] });
      void client.invalidateQueries({ queryKey: ['activity-feed'] });
      void client.invalidateQueries({ queryKey: ['routing-deliveries'] });
    },
  });
}

export function useDeleteRoutingRule() {
  const client = useQueryClient();
  return useMutation<{ id: string }, Error, string>({
    mutationFn: async (id) =>
      unwrap(
        // `body: {}` because every input this route takes comes from the path;
        // the generated client still requires the key.
        await api.POST('/v1/routing-rules/{id}/delete', {
          params: { path: { id } },
          body: {},
        }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ROUTING_RULES_KEY });
      void client.invalidateQueries({ queryKey: ['digest'] });
      void client.invalidateQueries({ queryKey: ['activity-feed'] });
      void client.invalidateQueries({ queryKey: ['routing-deliveries'] });
    },
  });
}

/**
 * Send one person's card into Slack, on demand.
 *
 * Nothing is invalidated afterwards: this posts a message and changes nothing
 * in the graph. The one thing it *can* leave behind is an audit row, and the
 * history tab reads that fresh when somebody opens it.
 */
export function useSendMemberCard() {
  return useMutation<
    SentCard,
    Error,
    { memberId: string; connectionId: string; channelId?: string; userId?: string; note?: string }
  >({
    mutationFn: async ({ memberId, connectionId, channelId, userId, note }) =>
      unwrap(
        await api.POST('/v1/members/{id}/send-card', {
          params: { path: { id: memberId } },
          body: {
            connection_id: connectionId,
            ...(channelId === undefined ? {} : { channel_id: channelId }),
            ...(userId === undefined ? {} : { user_id: userId }),
            ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }),
          },
        }),
      ),
  });
}

/** Send one organisation's card into Slack, on demand. Nothing is invalidated. */
export function useSendOrganisationCard() {
  return useMutation<
    SentOrganisationCard,
    Error,
    {
      organisation: string;
      connectionId: string;
      channelId?: string;
      userId?: string;
      note?: string;
    }
  >({
    mutationFn: async ({ organisation, connectionId, channelId, userId, note }) =>
      unwrap(
        await api.POST('/v1/organisations/{id}/send-card', {
          params: { path: { id: organisation } },
          body: {
            connection_id: connectionId,
            ...(channelId === undefined ? {} : { channel_id: channelId }),
            ...(userId === undefined ? {} : { user_id: userId }),
            ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }),
          },
        }),
      ),
  });
}

export function useSendRoutingTest() {
  return useMutation<RoutingTest, Error, string>({
    mutationFn: async (id) =>
      unwrap(
        await api.POST('/v1/routing-rules/{id}/test', {
          params: { path: { id } },
          body: {},
        }),
      ),
  });
}

/**
 * Deliveries for a page of activity events — what the feed's "Routed" chips
 * read.
 *
 * One query per page of the feed rather than one per row: a chip per event would
 * be twenty-five requests for a screen that has already made one. Not one for
 * the whole loaded feed either: the route answers at most 200 deliveries, newest
 * first, so one read for the whole feed would lose older events' chips and
 * grow the id list towards a URL the server refuses. Each page walks the
 * cursor, and a page already read stays cached as more load.
 */
export function useDeliveriesFor(activityIds: readonly string[]) {
  const pages: string[][] = [];
  for (let i = 0; i < activityIds.length; i += DELIVERY_PAGE)
    pages.push(activityIds.slice(i, i + DELIVERY_PAGE));
  return useQueries({
    queries: pages.map((ids) => ({
      queryKey: ['routing-deliveries', ...ids],
      staleTime: 5_000,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const deliveries: DeliveryList['deliveries'] = [];
        let cursor: string | undefined;
        do {
          const page: DeliveryList = unwrap(
            await api.GET('/v1/routing-deliveries', {
              params: {
                query: {
                  activity_ids: ids,
                  limit: 200,
                  ...(cursor !== undefined ? { cursor } : {}),
                },
              },
              signal,
            }),
          );
          deliveries.push(...page.deliveries);
          cursor = page.deliveries.length > 0 ? page.nextCursor : undefined;
        } while (cursor !== undefined);
        return deliveries;
      },
    })),
    combine: combineDeliveries,
  });
}

/** The activity ids one deliveries read covers: one page of the feed. */
const DELIVERY_PAGE = 25;

/** Module-level, so `useQueries` keeps the combined result while nothing changed. */
function combineDeliveries(results: { data?: DeliveryList['deliveries'] | undefined }[]) {
  return { data: { deliveries: results.flatMap((r) => r.data ?? []) } };
}

/** Everything routed about one person, for the member page's routing panel. */
export function useMemberDeliveries(memberId: string | undefined) {
  return useQuery<DeliveryList, Error>({
    queryKey: ['routing-deliveries', 'member', memberId],
    enabled: memberId !== undefined,
    staleTime: 15_000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/routing-deliveries', {
          params: { query: { member_id: memberId as string, limit: 25 } },
        }),
      ),
  });
}

/**
 * What a connection exposes, for the destination picker.
 *
 * Long `staleTime`, and only fetched when a connection is actually chosen: it
 * is a call to Slack, not to us, and a form that re-asked on every keystroke
 * would spend somebody's rate limit on a dropdown.
 */
export function useDiscoveredTargets(connectionId: string | undefined) {
  return useQuery<DiscoveredTargets, Error>({
    queryKey: ['discovered-targets', connectionId],
    enabled: connectionId !== undefined && connectionId !== '',
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/connections/{id}/discover', {
          headers: { 'X-OCMGR-Evaluation-Intent': 'evaluate' },
          params: { path: { id: connectionId as string } },
        }),
      ),
  });
}
